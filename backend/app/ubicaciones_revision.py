"""Quita de las revisiones de inventario las ubicaciones que ya no existen.

Si un administrador quita una ubicacion de un producto (o la cambia por otra)
mientras se cuenta, o cuando el conteo ya se envio y esta por verificar, la
ubicacion vieja seguia saliendo en la revision con 0 y "No lo encontro aqui".
Esto la elimina del conteo, pero solo si no cuenta para nada: sin unidades
contadas, sin unidades en el sistema y sin unidades que pasaron a TEMPORAL.
Los conteos ya verificados (aprobados o rechazados) no se tocan.
"""

from django.db import transaction
from django.db.models import F


def _is_zero(value):
    try:
        return int(value or 0) == 0
    except (TypeError, ValueError):
        return False


def prune_removed_locations(*, sucursal_id, producto_id, dry_run=False):
    """Devuelve cuantas ubicaciones quito (o quitaria con dry_run)."""
    from inventario.models import Inventario

    from .models import InspeccionAleatoriaDiaria, InspeccionAleatoriaItem

    items = list(
        InspeccionAleatoriaItem.objects.filter(sucursal_id=sucursal_id, producto_id=producto_id)
        .exclude(
            verificacion_estado__in=[
                InspeccionAleatoriaItem.EstadosVerificacion.APROBADA,
                InspeccionAleatoriaItem.EstadosVerificacion.RECHAZADA,
            ]
        )
        .exclude(inspeccion__disculpada=True)
    )
    if not items:
        return 0
    existing = set(
        Inventario.objects.filter(
            producto_id=producto_id,
            subdivision__division__bodega__sucursal_id=sucursal_id,
        ).values_list("subdivision_id", flat=True)
    )
    removed = 0
    for item in items:
        entries = item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else []
        kept = []
        for entry in entries:
            if not isinstance(entry, dict):
                kept.append(entry)
                continue
            sub_id = entry.get("subdivision_id")
            try:
                sub_id = int(sub_id) if sub_id not in (None, "") else None
            except (TypeError, ValueError):
                sub_id = None
            removable = (
                sub_id is not None
                and sub_id not in existing
                and _is_zero(entry.get("cantidad_contada"))
                and _is_zero(entry.get("cantidad_sistema"))
                and _is_zero(entry.get("a_temporal"))
                # Producto agregado o movido por el revisor: es parte de lo que conto.
                and not item.agregado_por_revisor
                and not item.movido_por_revisor
            )
            if removable:
                removed += 1
            else:
                kept.append(entry)
        if len(kept) != len(entries) and not dry_run:
            with transaction.atomic():
                item.conteo_ubicaciones = kept
                item.save(update_fields=["conteo_ubicaciones", "updated_at"])
                # Los dispositivos del revisor con el borrador abierto se enteran.
                InspeccionAleatoriaDiaria.objects.filter(pk=item.inspeccion_id).update(
                    borrador_version=F("borrador_version") + 1
                )
    return removed


def prune_removed_locations_on_commit(sucursal_id, producto_id):
    transaction.on_commit(
        lambda: prune_removed_locations(sucursal_id=sucursal_id, producto_id=producto_id)
    )


def notify_open_reviews(*, sucursal_id, producto_id, subdivision_id=None):
    """Una ubicacion o cantidad cambio en Inventario: las revisiones abiertas
    que cuentan ese producto (o recorren esa percha) suben su version para que
    las pantallas abiertas traigan lo nuevo en segundos, sin recargar.

    Abiertas = pendientes y no disculpadas: las que ya se enviaron a verificar
    siguen su curso. Devuelve cuantas revisiones se avisaron.
    """
    from django.db.models import Q

    from inventario.models import SubDivision

    from .models import InspeccionAleatoriaDiaria

    if not sucursal_id or not producto_id:
        return 0
    division_id = None
    if subdivision_id:
        division_id = (
            SubDivision.objects.filter(pk=subdivision_id).values_list("division_id", flat=True).first()
        )
    scope = Q(items__producto_id=producto_id, items__sucursal_id=sucursal_id)
    if division_id:
        scope |= Q(es_por_division=True, division_id=division_id)
    ids = list(
        InspeccionAleatoriaDiaria.objects.filter(scope)
        .exclude(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA)
        .exclude(disculpada=True)
        .values_list("pk", flat=True)
        .distinct()
    )
    if not ids:
        return 0
    return InspeccionAleatoriaDiaria.objects.filter(pk__in=ids).update(
        borrador_version=F("borrador_version") + 1
    )


def notify_open_reviews_on_commit(sucursal_id, producto_id, subdivision_id=None):
    def run():
        try:
            notify_open_reviews(
                sucursal_id=sucursal_id, producto_id=producto_id, subdivision_id=subdivision_id
            )
        except Exception:  # pragma: no cover - avisar nunca debe romper un guardado
            pass

    transaction.on_commit(run)


def add_product_to_open_lists(*, sucursal_id, producto_id, subdivision_id):
    """A un producto le acaban de ubicar stock en una percha: se agrega SOLO ese
    producto a las revisiones por lista abiertas que ya recorren esa percha
    (tienen otros productos con stock ahi) y todavia no lo traen.

    Nunca se agregan los demas productos de la percha (eso agrandaba las
    listas); solo el producto que se acaba de ubicar. Devuelve cuantas listas
    se tocaron.
    """
    from django.db.models import Sum

    from inventario.models import Inventario

    from . import views
    from .models import InspeccionAleatoriaDiaria, InspeccionAleatoriaItem

    if not sucursal_id or not producto_id or not subdivision_id:
        return 0
    from inventario.models import SubDivision
    from inventario.por_ubicar import is_special_subdivision

    sub = SubDivision.objects.select_related("division").filter(pk=subdivision_id).first()
    if sub is None or is_special_subdivision(sub):
        return 0
    if str(sub.division.nombre or "").strip().upper() == "SIN UBICACION":
        return 0
    touched = 0
    candidates = (
        InspeccionAleatoriaDiaria.objects.filter(es_por_lista=True, sucursal_id=sucursal_id)
        .exclude(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA)
        .exclude(disculpada=True)
        .values_list("pk", flat=True)
    )
    for inspection_id in list(candidates):
        with transaction.atomic():
            inspection = views._lock_random_inspection(inspection_id)
            if inspection is None or not views._is_random_inspection_pending(inspection):
                continue
            listed = set(inspection.items.values_list("producto_id", flat=True))
            if int(producto_id) in listed:
                continue
            covers_shelf = Inventario.objects.filter(
                subdivision_id=subdivision_id, producto_id__in=listed, cantidad__gt=0
            ).exists()
            if not covers_shelf:
                continue
            total = (
                Inventario.objects.filter(
                    producto_id=producto_id, subdivision__division__bodega__sucursal_id=sucursal_id
                ).aggregate(total=Sum("cantidad"))["total"]
                or 0
            )
            InspeccionAleatoriaItem.objects.bulk_create(
                [
                    views._build_random_inspection_item(
                        inspection,
                        {"producto_id": int(producto_id), "cantidad_esperada": max(0, int(total))},
                        sucursal_id=int(sucursal_id),
                    )
                ],
                ignore_conflicts=True,
            )
            inspection.total_items = inspection.items.count()
            inspection.borrador_version = int(inspection.borrador_version or 0) + 1
            inspection.save(update_fields=["total_items", "borrador_version", "updated_at"])
            touched += 1
    return touched


def add_product_to_open_lists_on_commit(sucursal_id, producto_id, subdivision_id):
    def run():
        try:
            add_product_to_open_lists(
                sucursal_id=sucursal_id, producto_id=producto_id, subdivision_id=subdivision_id
            )
        except Exception:  # pragma: no cover - avisar nunca debe romper un guardado
            pass

    transaction.on_commit(run)
