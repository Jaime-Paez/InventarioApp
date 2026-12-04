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
