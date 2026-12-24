import io
import statistics
import threading
import unicodedata
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import connections, transaction
from django.utils import timezone

from core.search_utils import attach_product_search
from rest_framework import filters, status, viewsets
from rest_framework.decorators import action
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from usuarios.models import RolPermiso, UsuarioModuloSucursal
from usuarios.permissions import ImportacionesModulePermission
from usuarios.sucursal_scope import get_allowed_sucursal_ids, get_readable_sucursal_ids
from usuarios.utils import is_app_admin

from django.db.models import F, Func, Prefetch, Q, Sum
from django.db.models.functions import Trim, Upper
from collections import defaultdict

from app.models import ReminderState
from casa_comercial.models import CasaComercial
from configuracion.models import ConfiguracionSistema
from inventario.models import Inventario, SubDivision
from inventario.por_ubicar import (
    RecepcionDesactualizada,
    RecepcionError,
    add_stock,
    get_por_ubicar_subdivision,
    normalize_progress,
    received_by_product,
    receive_items,
    serialize_progress,
    serialize_progress_many,
    store_items,
    take_stock,
)
from movimientos.inconveniente_borrador import parse_borrador_items
from productos.models import OEM, OEMProducto, Producto, ProductoAlterno, ProductoReferencia, add_producto_referencia

from .importacion_movimientos import (
    MovimientosImportacionError,
    cerrar_movimientos_envio,
    crear_movimientos_importacion,
)
from .models import (
    Importacion,
    ImportacionDetalle,
    ImportacionEnvio,
    ImportacionEnvioDetalle,
    ImportacionExcelJob,
    ImportacionInconveniente,
    ImportacionInconvenienteHistorial,
)
from .serializers import ImportacionDetalleSerializer, ImportacionSerializer, generate_next_importacion_code



# Nota que el frontend pone en el comentario de lo agregado durante la
# verificacion (NOTA_AGREGADO_VERIFICACION en ImportacionesTable.jsx).
NOTA_AGREGADO_VERIFICACION = "Agregado en la verificación"


def get_matriz_sucursal():
    """Sucursal desde la que se reparten las importaciones (la "matriz", igual
    que en el reparto de ImportacionesTable): de ahi salen los envios."""
    from inventario.models import Sucursal

    return Sucursal.objects.filter(nombre__icontains="matriz").order_by("id").first()


def get_envio_origen_sucursal(envio):
    """Sucursal de la que salio el envio: la de la compra local, o la matriz
    si viene de una importacion."""
    if envio.compra_local_id:
        return envio.compra_local.sucursal
    return get_matriz_sucursal()


def create_envio_reminder(*, recipients, actor_user, description, context_type, context_id, label, sucursal_id):
    """Recordatorio de un envio a sucursales (importacion o compra local)."""
    if not recipients:
        return
    actor_name = f"{actor_user.first_name} {actor_user.last_name}".strip() or actor_user.username
    actor = {"id": str(actor_user.pk), "name": actor_name}
    now = timezone.localtime(timezone.now())
    created_at = timezone.now().isoformat()
    reminder = {
        "id": str(uuid4()),
        "date": now.strftime("%Y-%m-%d"),
        "time": now.strftime("%H:%M"),
        "description": description,
        "creator": actor,
        "recipients": recipients,
        "context": {
            "type": context_type,
            "id": str(context_id),
            "label": label,
            "sucursal_destino_id": str(sucursal_id) if sucursal_id is not None else "",
        },
        "kind": "recordatorio_general",
        "createdAt": created_at,
        "decision": {"status": "enviado", "reason": "", "by": actor, "at": created_at, "assignedRecipients": []},
        "transferHistory": [{"stage": "enviado", "label": "Enviado", "description": description, "at": created_at, "actor": actor}],
        "completedBy": [],
    }

    with transaction.atomic():
        store = ReminderState.get_global(for_update=True)
        payload = store.payload if isinstance(store.payload, list) else []
        payload.insert(0, reminder)
        store.payload = payload
        store.save(update_fields=["payload", "updated_at"])


def create_envio_shortage_issues(envio, recibido_por_producto, *, actor=None, novedades=None):
    """Crea un inconveniente de FALTANTE por cada producto del envio a la
    sucursal que llego de menos. No duplica: si ya hay uno de este envio para
    ese producto, no crea otro. Devuelve los inconvenientes creados."""
    novedades = novedades or {}
    sucursal_nombre = str(getattr(envio.sucursal, "nombre", "") or "").strip() or f"sucursal {envio.sucursal_id}"
    detalle_importacion_por_producto = (
        {
            int(detalle.producto_id): detalle
            for detalle in envio.importacion.detalles.filter(producto_id__isnull=False)
        }
        if envio.importacion_id
        else {}
    )
    marca = f"envio #{int(envio.id)}"
    creados = []
    for detalle in envio.detalles.select_related("producto"):
        product_id = int(detalle.producto_id)
        enviado = int(detalle.cantidad or 0)
        recibido = max(0, int(recibido_por_producto.get(product_id, 0) or 0))
        if recibido >= enviado:
            continue
        ya_existe = ImportacionInconveniente.objects.filter(
            importacion_id=envio.importacion_id,
            compra_local_id=envio.compra_local_id,
            producto_id=product_id,
            tipo=ImportacionInconveniente.Tipos.FALTANTE,
        ).filter(Q(envio_id=envio.id) | Q(motivo__icontains=marca)).exists()
        if ya_existe:
            continue
        diferencia = enviado - recibido
        novedad = str(novedades.get(product_id) or "").strip()
        motivo = f"Faltante al recibir en {sucursal_nombre} ({marca})." + (f" Novedad: {novedad}" if novedad else "")
        inconveniente = ImportacionInconveniente.objects.create(
            importacion_id=envio.importacion_id,
            compra_local_id=envio.compra_local_id,
            envio=envio,
            detalle=detalle_importacion_por_producto.get(product_id),
            producto_id=product_id,
            tipo=ImportacionInconveniente.Tipos.FALTANTE,
            cantidad_esperada=enviado,
            cantidad_recibida=recibido,
            cantidad_diferencia=diferencia,
            estado=ImportacionInconveniente.Estados.PENDIENTE,
            motivo=motivo,
            creado_por=actor,
        )
        ImportacionInconvenienteHistorial.objects.create(
            inconveniente=inconveniente,
            accion="detectado",
            detalle=(
                f"Faltante de {diferencia} unidades al recibir el envio en {sucursal_nombre}. "
                f"Enviado: {enviado}, recibido: {recibido}."
            ),
            actor=actor,
        )
        creados.append(inconveniente)
    return creados


def sent_by_product(envio):
    sent = {}
    for row in envio.detalles.values("producto_id", "cantidad"):
        pid = int(row["producto_id"])
        sent[pid] = sent.get(pid, 0) + int(row["cantidad"] or 0)
    return sent


def finish_envio_count(envio, *, actor=None):
    """Cierra el conteo de un envio que ya llego (llamar dentro de una
    transaccion, con el envio bloqueado): lo que sigue en POR UBICAR por este
    envio (no se vendio ni se encontro al contar) es faltante. Se quita del
    stock y queda en Inconvenientes con el detalle (enviados, vendidos antes
    de contar, contados). Devuelve los inconvenientes creados."""
    progreso = normalize_progress(envio.recepcion_progreso)
    pendientes = serialize_progress(progreso, envio.sucursal_id)
    por_ubicar_sub = get_por_ubicar_subdivision(envio.sucursal_id, create=False)
    recibido_final = {}
    novedades = {}
    for pid, enviado in sent_by_product(envio).items():
        entry = progreso.setdefault(str(pid), {"recibido": 0, "por_ubicar": 0})
        no_encontrado = int((pendientes.get(str(pid)) or {}).get("pendiente_guardar") or 0)
        vendidos = max(0, entry["por_ubicar"] - no_encontrado)
        guardados = max(0, entry["recibido"] - entry["por_ubicar"])
        if no_encontrado and por_ubicar_sub is not None:
            no_encontrado = take_stock(por_ubicar_sub.id, pid, no_encontrado)
        entry["recibido"] = max(0, entry["recibido"] - no_encontrado)
        entry["por_ubicar"] = 0
        recibido_final[pid] = entry["recibido"]
        if no_encontrado:
            novedades[pid] = (
                f"Al contar no se encontraron {no_encontrado}: enviados {enviado}, "
                f"vendidos antes de contar {vendidos}, contados y guardados {guardados}."
            )
    envio.recepcion_progreso = progreso
    envio.estado = ImportacionEnvio.ESTADO_RECIBIDO
    envio.fecha_recepcion = timezone.localdate()
    envio.recibido_por = actor
    envio.save(update_fields=["recepcion_progreso", "estado", "fecha_recepcion", "recibido_por"])
    cerrar_movimientos_envio(envio, recibido_final)
    return create_envio_shortage_issues(envio, recibido_final, actor=actor, novedades=novedades)


class _StripLeadingZerosSQL(Func):
    """Quita ceros a la izquierda de una referencia en la base (deja al menos
    un caracter) para poder comparar '0042' con '42' como la misma referencia.
    """

    function = "REGEXP_REPLACE"
    template = "%(function)s(%(expressions)s, '^0+(?=.)', '')"


def _strip_leading_zeros(value):
    text = str(value or "").strip()
    return text.lstrip("0") or text


def _pick_producto_match(candidates, casa_comercial_id):
    """Cuando el mismo código/referencia existe en más de un producto (uno por
    casa comercial), prioriza el que ya pertenece a la casa que se está
    importando en vez de tomar el primero al azar -- así no se marca como
    'conflicto de otra casa' un producto que en realidad sí calza.
    """
    if not candidates:
        return None
    if casa_comercial_id:
        for candidate in candidates:
            if candidate.casas_comerciales.filter(id=casa_comercial_id).exists():
                return candidate
    return candidates[0]


def _productos_by_referencia(referencia):
    if not referencia:
        return []
    # Un producto puede tener varias referencias (ProductoReferencia): hay
    # que buscar en todas, no solo en Producto.referencia (que es nada más
    # una copia de la primera, ver sync_producto_referencia_primary).
    candidates = list(Producto.objects.filter(activo=True, referencias__valor__iexact=referencia).distinct())
    if not candidates:
        # Los ceros a la izquierda no distinguen la referencia ('0042' es lo
        # mismo que '42'), sin importar de qué lado (Excel o catálogo) estén
        # de más -- pero solo se usan para buscar el match, el valor tal cual
        # vino del Excel se sigue guardando sin tocar.
        stripped = _strip_leading_zeros(referencia)
        candidates = list(
            Producto.objects.filter(activo=True)
            .annotate(referencia_sin_ceros=_StripLeadingZerosSQL("referencias__valor"))
            .filter(referencia_sin_ceros__iexact=stripped)
            .distinct()
        )
    return candidates


def _resolve_producto_by_referencia(referencia, casa_comercial_id):
    return _pick_producto_match(_productos_by_referencia(referencia), casa_comercial_id)


def _split_codes(value):
    return [code.strip() for code in str(value or "").split(",") if code.strip()]


# Grupo de un producto: los primeros 5 caracteres del codigo mas la variante
# que va despues del guion, si la tiene (P2484QH -> P2484, P2265QH-A ->
# P2265-A). Los productos del mismo grupo son la misma pieza en otras casas
# (P2265QH-A <-> P2265CL-A); otra variante (P2265S-D) es otra pieza.
CODIGO_BASE_LENGTH = 5


def _codigo_base(codigo):
    codigo = str(codigo or "").strip().upper()
    if len(codigo) <= CODIGO_BASE_LENGTH:
        return ""
    resto = codigo[CODIGO_BASE_LENGTH:]
    if "-" in resto:
        variante = resto[resto.index("-"):]
        return f"{codigo[:CODIGO_BASE_LENGTH]}{variante}" if len(variante) > 1 else ""
    return codigo[:CODIGO_BASE_LENGTH]


def _match_rows(rows, casa_comercial_id, on_progress=None, solo_coincidencias=False, excluir_importacion_id=None):
    """Busca en el catalogo cada fila de una sugerencia (codigo, referencia,
    OEM) y devuelve, por fila, el producto vinculado, las coincidencias por
    OEM/referencia y si ya existe en otra casa. Lo usa el Excel de sugerencia
    y tambien las filas que se agregan a mano (ver accion "coincidencias").
    Cada fila: {fila_excel, orden, codigo, referencia, oem, descripcion,
    cantidad, pvp, sucursal_quantities}.
    solo_coincidencias: solo las coincidencias por OEM/referencia (la "i" de
    las tablas), sin vincular cada fila: son pocas consultas para todas las
    filas en vez de varias por fila.
    """
    from django.db.models.functions import Lower, Substr, Upper

    # Junta los códigos OEM y las referencias para resolverlos en pocas
    # consultas (en vez de una por fila). Referencia y OEM se tratan igual:
    # un valor de cualquiera de las dos se busca tanto entre los OEM como
    # entre las referencias del catálogo, así basta con que traiga una.
    all_codes_lower = set()
    for item in rows:
        for column in ("oem", "referencia"):
            for code in _split_codes(item.get(column)):
                all_codes_lower.add(code.lower())

    iva_rate = ConfiguracionSistema.get_solo().iva_rate or 0

    def with_iva(precio):
        return round(float(precio) * (1 + float(iva_rate)), 2) if precio is not None else None

    def match_payload(producto):
        precio = float(producto.precio) if producto.precio is not None else None
        # Productos "alternos" (ProductoAlterno, en cualquiera de las dos
        # direcciones): aunque no compartan este mismo OEM, son la MISMA
        # pieza física en otras casas comerciales, así que también sirven
        # como fuente del patrón <base><sufijo> para sugerir un código
        # nuevo cuando el match directo no alcanza otra casa.
        alterno_productos = [rel.alterno for rel in producto.alternativas.all()]
        alterno_productos += [rel.producto for rel in producto.alternativas_para.all()]
        alterno_productos = [alt for alt in alterno_productos if getattr(alt, "activo", True)]
        alternos_payload = []
        for alt in alterno_productos:
            alt_precio = float(alt.precio) if alt.precio is not None else None
            alternos_payload.append({
                "producto_id": alt.id,
                "codigo": alt.codigo,
                "nombre": alt.nombre,
                "referencia": alt.referencia,
                "casas_comerciales_codigos": [
                    c.codigo for c in alt.casas_comerciales.all() if c.codigo
                ],
                "casas_comerciales_nombres": [
                    c.nombre for c in alt.casas_comerciales.all() if c.nombre
                ],
                "precio": alt_precio,
                "precio_con_iva": with_iva(alt_precio),
            })
        return {
            "producto_id": producto.id,
            "codigo": producto.codigo,
            "nombre": producto.nombre,
            "referencia": producto.referencia,
            # Todas las referencias y OEM del producto, para mostrarlas en
            # el hover de recomendaciones.
            "referencias": [r.valor for r in producto.referencias.all()],
            "oems": [link.oem.codigo for link in producto.oem_productos.all()],
            # Códigos JP se arman como <base><sufijo de la casa comercial>;
            # se manda el sufijo de cada casa a la que pertenece este
            # producto para que el frontend pueda inferir la base y
            # sugerir el código con el sufijo de la casa actual.
            "casas_comerciales_codigos": [
                c.codigo for c in producto.casas_comerciales.all() if c.codigo
            ],
            # Nombres completos (para mostrarlos en el hover de OEMs,
            # a diferencia de los códigos de arriba que son para lógica).
            "casas_comerciales_nombres": [
                c.nombre for c in producto.casas_comerciales.all() if c.nombre
            ],
            "alternos": alternos_payload,
            "precio": precio,
            "precio_con_iva": with_iva(precio),
        }

    # codigo (en minúsculas) -> ids de los productos que lo tienen como
    # OEM o como referencia.
    product_ids_by_code = {}
    if all_codes_lower:
        for codigo_lower, producto_id in (
            OEMProducto.objects.annotate(codigo_lower=Lower("oem__codigo"))
            .filter(codigo_lower__in=all_codes_lower)
            .values_list("codigo_lower", "producto_id")
        ):
            product_ids_by_code.setdefault(codigo_lower, set()).add(producto_id)
        for valor_lower, producto_id in (
            ProductoReferencia.objects.annotate(valor_lower=Lower("valor"))
            .filter(valor_lower__in=all_codes_lower)
            .values_list("valor_lower", "producto_id")
        ):
            product_ids_by_code.setdefault(valor_lower, set()).add(producto_id)

    # Mismo codigo base (P2484QH <-> P2484S): tambien son coincidencias, asi
    # la fila muestra el OEM y los precios de esa pieza en las otras casas.
    grupo_by_base = {}
    bases = {_codigo_base(item.get("codigo")) for item in rows} - {""}
    if bases:
        for producto_id, codigo_producto in (
            Producto.objects.annotate(base=Upper(Substr("codigo", 1, CODIGO_BASE_LENGTH)))
            .filter(base__in={base[:CODIGO_BASE_LENGTH] for base in bases})
            .values_list("id", "codigo")
        ):
            base = _codigo_base(codigo_producto)
            if base in bases:
                grupo_by_base.setdefault(base, []).append((producto_id, str(codigo_producto).strip().upper()))

    def grupo_matches(codigo):
        codigo = str(codigo or "").strip().upper()
        return [
            payload_by_product_id[producto_id]
            for producto_id, codigo_producto in sorted(grupo_by_base.get(_codigo_base(codigo), []), key=lambda x: x[1])
            if codigo_producto != codigo and producto_id in payload_by_product_id
        ]

    def ordenar(matches, grupo_ids=()):
        # Primero las coincidencias por OEM/referencia y despues las del
        # grupo; dentro de cada una, COMPRA LOCAL primero.
        return sorted(
            matches,
            key=lambda m: (
                m["producto_id"] in grupo_ids,
                "COMPRA LOCAL" not in (m.get("casas_comerciales_nombres") or []),
            ),
        )

    payload_by_product_id = {}
    matched_ids = set().union(*product_ids_by_code.values()) if product_ids_by_code else set()
    matched_ids |= {producto_id for grupo in grupo_by_base.values() for producto_id, _ in grupo}
    if matched_ids:
        for producto in (
            # Los inactivos no salen como coincidencias.
            Producto.objects.filter(pk__in=matched_ids, activo=True).prefetch_related(
                "casas_comerciales",
                "referencias",
                "oem_productos__oem",
                "alternativas__alterno__casas_comerciales",
                "alternativas_para__producto__casas_comerciales",
            )
        ):
            payload_by_product_id[producto.id] = match_payload(producto)

    total_rows = max(len(rows), 1)
    parsed = []
    for i, item in enumerate(rows, start=1):
        codigo = str(item.get("codigo") or "").strip()
        referencia = str(item.get("referencia") or "").strip()
        oem = str(item.get("oem") or "").strip()
        descripcion = str(item.get("descripcion") or "").strip()
        cantidad = item.get("cantidad") or 0
        pvp = float(item.get("pvp") or 0)
        orden = item.get("orden")

        if solo_coincidencias:
            matches = {}
            for code in _split_codes(oem) + _split_codes(referencia):
                for producto_id in sorted(product_ids_by_code.get(code.lower(), ())):
                    if producto_id in payload_by_product_id:
                        matches[producto_id] = payload_by_product_id[producto_id]
            grupo_ids = set()
            for match in grupo_matches(codigo):
                if match["producto_id"] not in matches:
                    matches[match["producto_id"]] = match
                    grupo_ids.add(match["producto_id"])
            parsed.append({
                "fila_excel": item.get("fila_excel"),
                "oem_matches": ordenar(matches.values(), grupo_ids),
            })
            continue

        matched = None
        # Un match por código o referencia es una identidad fuerte (ese
        # código/referencia es unico de ese producto), asi que si resulta
        # ser de otra casa es un conflicto real. Un match por OEM en
        # cambio solo indica que el repuesto es compatible/equivalente:
        # es normal que el mismo OEM lo fabriquen o lo cataloguen varias
        # casas, asi que por si solo NO implica que sea el mismo producto
        # de esa otra casa (ver mas abajo).
        matched_via_identity = False
        conflicto_casa = False
        conflicto_casa_nombre = ""
        conflicto_precio = None
        if codigo:
            matched = _pick_producto_match(
                list(Producto.objects.filter(activo=True, codigo__iexact=codigo)), casa_comercial_id
            )
            if matched:
                matched_via_identity = True
        if not matched and referencia:
            matched = _resolve_producto_by_referencia(referencia, casa_comercial_id)
            if matched:
                matched_via_identity = True

        # Recomendaciones: productos del catálogo que tienen como OEM o como
        # referencia cualquiera de los valores de las columnas OEM o
        # Referencia de esta fila.
        oem_matches_dict = {}
        for code in _split_codes(oem) + _split_codes(referencia):
            for producto_id in sorted(product_ids_by_code.get(code.lower(), ())):
                if producto_id in payload_by_product_id:
                    oem_matches_dict[producto_id] = payload_by_product_id[producto_id]
        oem_matches = list(oem_matches_dict.values())

        # Si el Excel solo trae OEM (sin código ni referencia, o con datos
        # que no encontraron producto), y ese OEM identifica sin ambigüedad
        # un único producto del catálogo, se usa para vincular la fila igual
        # que si hubiera traído código o referencia. Referencia u OEM son
        # identificadores alternativos: basta con uno de los dos.
        if not matched and len(oem_matches) == 1:
            matched = Producto.objects.filter(pk=oem_matches[0]["producto_id"]).first()
            # matched_via_identity se deja en False: ver comentario arriba.

        if matched and casa_comercial_id:
            casas_ids = list(matched.casas_comerciales.values_list("id", flat=True))
            if casas_ids and casa_comercial_id not in casas_ids:
                if matched_via_identity:
                    # Product is linked to other casa(s) but not the selected one
                    otra = matched.casas_comerciales.exclude(id=casa_comercial_id).first()
                    conflicto_casa = True
                    conflicto_casa_nombre = otra.nombre if otra else "otra casa comercial"
                    # Precio de ese producto de la otra casa: se muestra
                    # como PVP JP para compararlo con el del Excel.
                    conflicto_precio = float(matched.precio) if matched.precio is not None else None
                    # Las recomendaciones solo buscan el valor exacto: si
                    # la referencia calzo ignorando ceros a la izquierda
                    # ('248L6' vs '0248L6') o por codigo, la fila quedaba
                    # naranja sin recomendaciones y sin codigo sugerido.
                    # Se agregan el producto encontrado y los demas con esa
                    # misma referencia (la misma pieza en otras casas).
                    extras = [matched] + _productos_by_referencia(referencia)
                    for producto in extras:
                        if producto.id not in oem_matches_dict:
                            oem_matches_dict[producto.id] = payload_by_product_id.get(
                                producto.id
                            ) or match_payload(producto)
                    oem_matches = list(oem_matches_dict.values())
                # Si el match fue solo por OEM, no es un conflicto: se
                # descarta el match (matched = None) y la fila sigue como
                # sin catálogo, para que el frontend pueda sugerir un
                # código nuevo a partir de oem_matches (igual que cuando
                # el OEM es ambiguo entre varias casas).
                matched = None  # treat as unmatched so it never enters the import

        # Mismo codigo base: se agregan al final (despues de vincular, para no
        # cambiar que producto se vincula ni el codigo sugerido).
        grupo_ids = set()
        for match in grupo_matches(matched.codigo if matched else codigo):
            if match["producto_id"] not in oem_matches_dict and (not matched or match["producto_id"] != matched.id):
                oem_matches_dict[match["producto_id"]] = match
                grupo_ids.add(match["producto_id"])
        oem_matches = list(oem_matches_dict.values())

        # Si el producto ya existe (por código, referencia u OEM), completa
        # código/referencia/descripción con los datos del catálogo cuando el
        # Excel no los trae: cualquiera de esos identificadores solo ya
        # identifica el producto.
        if matched:
            if not codigo:
                codigo = matched.codigo
            if not referencia:
                referencia = matched.referencia or ""
            if not descripcion:
                descripcion = matched.nombre or ""

        faltan_datos = []
        if not conflicto_casa:
            # Referencia u OEM identifican el producto (ver
            # ImportacionDetalleSerializer.validate): basta con que el Excel
            # traiga uno de los dos, no hace falta ambos ni que el producto
            # ya exista en el catálogo.
            if not referencia and not oem:
                faltan_datos.append("Referencia u OEM")
            # La cantidad no es obligatoria: basta con lo que identifica el
            # producto. Las unidades se completan después dentro de la
            # importación (ver ImportacionDetalleSerializer.validate).
            # La descripción de un producto pendiente ya no bloquea este
            # paso: se completa directamente en la revisión (paso 3), igual
            # que el precio de un producto nuevo con código sugerido.

        parsed.append({
            "fila_excel": item.get("fila_excel"),
            # Orden real del producto (de la columna "Orden" del Excel si
            # ya la traía, o la fila del archivo si es la primera vez que
            # se sube) -- se guarda sin mostrarse en ninguna tabla de la
            # app, solo para poder exportarlo de vuelta como primera
            # columna al descargar el Excel de una importacion.
            "orden": orden,
            "codigo": codigo,
            "referencia": referencia,
            "oem": oem,
            "descripcion": descripcion,
            "cantidad": cantidad,
            "pvp": round(pvp, 2),
            "matched_producto_id": matched.id if matched else None,
            "matched_producto_codigo": matched.codigo if matched else None,
            "matched_producto_nombre": matched.nombre if matched else None,
            "matched_producto_referencia": matched.referencia if matched else None,
            # Lista completa (un producto puede tener varias referencias)
            # -- se usa para no marcar "conflicto" cuando la referencia
            # del Excel es una de las que el producto ya tiene, aunque no
            # sea la primera/principal.
            "matched_producto_referencias": (
                list(matched.referencias.values_list("valor", flat=True)) if matched else []
            ),
            "matched_producto_precio": float(matched.precio) if matched and matched.precio is not None else None,
            # Los productos de COMPRA LOCAL van primero: de la primera
            # coincidencia salen el codigo sugerido y el PVP JP.
            "oem_matches": ordenar(oem_matches, grupo_ids),
            "sucursal_quantities": item.get("sucursal_quantities") or {},
            "conflicto_casa": conflicto_casa,
            "conflicto_casa_nombre": conflicto_casa_nombre,
            "conflicto_precio": conflicto_precio,
            "faltan_datos": faltan_datos,
        })


        if on_progress and (i % 10 == 0 or i == total_rows):
            on_progress(i / total_rows)
    _attach_stock_y_ventas(parsed, excluir_importacion_id=excluir_importacion_id)
    return parsed


VENTAS_DIAS = 90


def _pendiente_importaciones(productos, excluir_importacion_id=None):
    """Lo que aun no esta en stock pero viene: por producto, lo que esta "en
    camino" (comprado, incluso si llego y falta verificarlo) y lo "solicitado"
    (en confirmacion con el proveedor), con el detalle de cada importacion.
    Los productos nuevos de otras importaciones aun no tienen producto: se
    emparejan por codigo. productos = {id: codigo}."""
    vacio = {}
    if not productos:
        return vacio
    por_codigo = {}
    for pid, codigo in productos.items():
        clave = str(codigo or "").strip().upper()
        if clave:
            por_codigo.setdefault(clave, set()).add(pid)
    qs = (
        ImportacionDetalle.objects.filter(
            importacion__estado__in=[Importacion.ESTADO_EN_CAMINO, Importacion.ESTADO_CONFIRMACION],
        )
        .annotate(codigo_mayus=Upper(Trim("codigo")))
        .filter(Q(producto_id__in=list(productos)) | Q(producto__isnull=True, codigo_mayus__in=list(por_codigo)))
        .values(
            "producto_id", "codigo", "cantidad", "cantidad_confirmada",
            "importacion_id", "importacion__codigo", "importacion__estado",
        )
    )
    if excluir_importacion_id:
        qs = qs.exclude(importacion_id=excluir_importacion_id)
    resultado = {}
    for det in qs:
        if det["producto_id"]:
            pids = {int(det["producto_id"])} & set(productos)
        else:
            pids = por_codigo.get(str(det["codigo"] or "").strip().upper(), set())
        en_camino = det["importacion__estado"] == Importacion.ESTADO_EN_CAMINO
        cantidad = int(
            (det["cantidad"] if en_camino or det["cantidad_confirmada"] is None else det["cantidad_confirmada"]) or 0
        )
        if cantidad <= 0:
            continue
        for pid in pids:
            entry = resultado.setdefault(pid, {"en_camino": 0, "solicitado": 0, "detalle": []})
            entry["en_camino" if en_camino else "solicitado"] += cantidad
            entry["detalle"].append({
                "importacion": str(det["importacion__codigo"] or "").strip() or f"#{det['importacion_id']}",
                "estado": "en_camino" if en_camino else "solicitado",
                "cantidad": cantidad,
            })
    return resultado


def _attach_stock_y_ventas(parsed, excluir_importacion_id=None):
    """Para decidir cuanto traer: a cada coincidencia (y a sus alternos) le
    agrega su stock en todas las sucursales (con el detalle por sucursal), lo
    vendido en los ultimos 90 dias y lo que viene en otras importaciones (en
    camino / solicitado). Pocas consultas para todas las filas."""
    from datetime import timedelta

    from django.utils import timezone

    from movimientos.models import DetalleMovimiento

    payloads = []
    for row in parsed:
        for match in row.get("oem_matches") or []:
            payloads.append(match)
            payloads.extend(match.get("alternos") or [])
    ids = {int(p["producto_id"]) for p in payloads if p.get("producto_id")}
    ids |= {int(row["matched_producto_id"]) for row in parsed if row.get("matched_producto_id")}
    if not ids:
        return
    stock = defaultdict(lambda: {"total": 0, "por_sucursal": {}})
    for item in (
        Inventario.objects.filter(producto_id__in=sorted(ids), cantidad__gt=0)
        .values("producto_id", "subdivision__division__bodega__sucursal__nombre")
        .annotate(total=Sum("cantidad"))
    ):
        entry = stock[int(item["producto_id"])]
        nombre = str(item["subdivision__division__bodega__sucursal__nombre"] or "").strip() or "Sucursal"
        cantidad = int(item["total"] or 0)
        entry["total"] += cantidad
        entry["por_sucursal"][nombre] = entry["por_sucursal"].get(nombre, 0) + cantidad
    desde = timezone.localdate() - timedelta(days=VENTAS_DIAS)
    ventas = {
        int(item["producto_id"]): int(item["total"] or 0)
        for item in DetalleMovimiento.objects.filter(
            producto_id__in=sorted(ids),
            movimiento_inventario__tipo_movimiento__nombre__istartswith="sal",
            movimiento_inventario__sub_tipo_movimiento__nombre__iexact="venta",
            movimiento_inventario__fecha__gte=desde,
        )
        .values("producto_id")
        .annotate(total=Sum("cantidad"))
    }

    pendiente = _pendiente_importaciones(
        {
            int(p["producto_id"]): p.get("codigo")
            for p in payloads
            if p.get("producto_id")
        },
        excluir_importacion_id=excluir_importacion_id,
    )

    def datos(pid):
        entry = stock.get(int(pid)) or {"total": 0, "por_sucursal": {}}
        viene = pendiente.get(int(pid)) or {"en_camino": 0, "solicitado": 0, "detalle": []}
        return {
            "en_camino": viene["en_camino"],
            "solicitado": viene["solicitado"],
            "pendiente_detalle": viene["detalle"],
            "stock": entry["total"],
            "stock_sucursales": [
                {"sucursal": nombre, "cantidad": cantidad}
                for nombre, cantidad in sorted(entry["por_sucursal"].items())
            ],
            "ventas_90d": ventas.get(int(pid), 0),
        }

    for payload in payloads:
        if payload.get("producto_id"):
            payload.update(datos(payload["producto_id"]))
    for row in parsed:
        if row.get("matched_producto_id"):
            info = datos(row["matched_producto_id"])
            row["matched_stock"] = info["stock"]
            row["matched_stock_sucursales"] = info["stock_sucursales"]
            row["matched_ventas_90d"] = info["ventas_90d"]


def _run_parse_excel_job(job_id, file_bytes, casa_comercial_id):
    """Procesa el Excel de sugerencia en un thread aparte, reportando progreso
    incremental en el job (0-100) para que el frontend pueda hacer polling.
    """
    import openpyxl

    def set_progress(pct):
        ImportacionExcelJob.objects.filter(pk=job_id).update(progreso=min(99, max(0, int(pct))))

    try:
        try:
            wb = openpyxl.load_workbook(io.BytesIO(file_bytes), read_only=True, data_only=True)
            ws = wb.active
        except Exception:
            raise ValueError("No se pudo leer el archivo. Asegúrate de que sea un .xlsx válido.")
        all_rows = list(ws.iter_rows(values_only=True))
        if not all_rows:
            raise ValueError("El archivo está vacío.")

        set_progress(5)

        def normalize_header(val):
            text = str(val or "").strip().upper()
            text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
            return text

        header = [normalize_header(h) for h in all_rows[0]]
        # Known columns can appear in any order; anything left over (after the
        # known ones) is treated as a per-sucursal quantity column.
        known_aliases = {
            "codigo": ["CODIGO JP", "CODIGO"],
            "referencia": ["REFERENCIA"],
            "oem": ["OEM"],
            "descripcion": ["DESCRIPCION"],
            "cantidad": ["CANTIDAD"],
            "pvp": ["PVP", "PVP APROX", "PVP APROXIMADO"],
        }
        col_idx_by_field = {}
        known_col_indexes = set()
        for field, aliases in known_aliases.items():
            for idx, name in enumerate(header):
                if name in aliases:
                    col_idx_by_field[field] = idx
                    known_col_indexes.add(idx)
                    break

        sucursal_cols = [(idx, name) for idx, name in enumerate(header) if idx not in known_col_indexes and name]

        from inventario.models import Sucursal as SucursalModel
        suc_by_name = {s.nombre.strip().upper(): s.id for s in SucursalModel.objects.all()}
        sucursal_col_ids = {idx: suc_by_name.get(name) for idx, name in sucursal_cols}

        def cell(row, field):
            idx = col_idx_by_field.get(field)
            if idx is None or idx >= len(row):
                return None
            return row[idx]

        def safe_str(val):
            return str(val or "").strip()

        def safe_code(val):
            # Código/referencia/OEM son identificadores, pero si en el Excel
            # la columna quedó con formato numérico (común cuando el código
            # es solo dígitos, p. ej. un OEM "9822498280"), Excel lo guarda
            # como float y str(9822498280.0) da "9822498280.0" — ese ".0" de
            # más rompe la comparación exacta contra el código real en la
            # base de datos. Si es un float entero, se descarta el ".0".
            if isinstance(val, float) and val.is_integer():
                return str(int(val)).strip()
            return str(val or "").strip()

        def safe_int(val):
            try:
                return int(float(val))
            except (TypeError, ValueError):
                return 0

        def safe_float(val):
            try:
                return float(val or 0)
            except (TypeError, ValueError):
                return 0.0

        set_progress(10)

        data_rows = all_rows[1:]
        rows = []
        for i, (fila_excel, row) in enumerate(enumerate(data_rows, start=2), start=1):
            codigo = safe_code(cell(row, "codigo"))
            referencia = safe_code(cell(row, "referencia"))
            oem = safe_code(cell(row, "oem"))
            descripcion = safe_str(cell(row, "descripcion"))
            cantidad = safe_int(cell(row, "cantidad"))
            pvp = safe_float(cell(row, "pvp"))
            if not codigo and not referencia and not oem and not descripcion and cantidad <= 0 and pvp <= 0:
                continue  # fully blank template row

            suc_quantities = {}
            for idx, suc_id in sucursal_col_ids.items():
                if suc_id is None or idx >= len(row):
                    continue
                qty = safe_int(row[idx])
                if qty > 0:
                    suc_quantities[str(suc_id)] = qty

            rows.append({
                "fila_excel": fila_excel,
                # Fila en la que cayó el producto dentro de este archivo.
                "orden": i,
                "codigo": codigo,
                "referencia": referencia,
                "oem": oem,
                "descripcion": descripcion,
                "cantidad": cantidad,
                "pvp": pvp,
                "sucursal_quantities": suc_quantities,
            })

        set_progress(20)
        parsed = _match_rows(rows, casa_comercial_id, on_progress=lambda f: set_progress(20 + f * 75))

        if not parsed:
            raise ValueError("No se encontraron filas con datos válidos.")

        ImportacionExcelJob.objects.filter(pk=job_id).update(
            estado=ImportacionExcelJob.ESTADO_LISTO,
            progreso=100,
            resultado={"rows": parsed, "total": len(parsed)},
        )
    except Exception as exc:
        ImportacionExcelJob.objects.filter(pk=job_id).update(
            estado=ImportacionExcelJob.ESTADO_ERROR,
            progreso=100,
            error=str(exc) or "No se pudo procesar el archivo.",
        )
    finally:
        connections.close_all()


class ImportacionViewSet(viewsets.ModelViewSet):
    serializer_class = ImportacionSerializer
    permission_classes = [IsAuthenticated, ImportacionesModulePermission]
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]

    def get_permissions(self):
        if self.action in (
            "envios_pendientes",
            "guardar_borrador_recepcion_envio",
            "recibir_parcial_envio",
            "guardar_ubicaciones_envio",
            "confirmar_recepcion_envio",
            "confirmar_llegada_envio",
            "terminar_conteo_envio",
            "faltante_producto_envio",
            "importacion_inconvenientes",
            "resolver_importacion_inconveniente",
        ):
            return [IsAuthenticated()]
        return super().get_permissions()

    @staticmethod
    def _resolve_user_display(user):
        if user is None:
            return ""
        full_name = str(getattr(user, "get_full_name", lambda: "")() or "").strip()
        if full_name:
            return full_name
        return str(getattr(user, "email", "") or "").strip()

    def _envio_origin_payload(self, inconveniente):
        if not inconveniente.envio_id:
            return {"sucursal_origen_id": None, "sucursal_origen_nombre": ""}
        if inconveniente.envio.compra_local_id:
            origen = inconveniente.envio.compra_local.sucursal
        else:
            if not hasattr(self, "_matriz_cache"):
                self._matriz_cache = get_matriz_sucursal()
            origen = self._matriz_cache
        if origen is None or int(origen.id) == int(inconveniente.envio.sucursal_id):
            return {"sucursal_origen_id": None, "sucursal_origen_nombre": ""}
        return {"sucursal_origen_id": int(origen.id), "sucursal_origen_nombre": str(origen.nombre or "").strip()}

    def _llegada_sucursal_payload(self, inconveniente):
        if inconveniente.envio_id:
            return {"sucursal_llegada_id": None, "sucursal_llegada_nombre": ""}
        if not hasattr(self, "_matriz_cache"):
            self._matriz_cache = get_matriz_sucursal()
        matriz = self._matriz_cache
        if matriz is None:
            return {"sucursal_llegada_id": None, "sucursal_llegada_nombre": ""}
        return {"sucursal_llegada_id": int(matriz.id), "sucursal_llegada_nombre": str(matriz.nombre or "").strip()}

    def _serialize_importacion_inconveniente(self, inconveniente):
        historial_rows = list(
            sorted(
                inconveniente.historial.all(), key=lambda row: (row.created_at, row.id), reverse=True
            )
        )
        historial_payload = [
            {
                "id": int(row.id),
                "accion": str(row.accion or "").strip(),
                "detalle": str(row.detalle or "").strip(),
                "actor_id": int(row.actor_id) if row.actor_id else None,
                "actor_nombre": self._resolve_user_display(getattr(row, "actor", None)),
                "created_at": row.created_at,
            }
            for row in historial_rows
        ]
        origen_documento = inconveniente.compra_local if inconveniente.compra_local_id else inconveniente.importacion

        return {
            "id": int(inconveniente.id),
            "importacion_id": int(inconveniente.importacion_id) if inconveniente.importacion_id else None,
            "compra_local_id": int(inconveniente.compra_local_id) if inconveniente.compra_local_id else None,
            "importacion_codigo": str(
                getattr(origen_documento, "no_documento" if inconveniente.compra_local_id else "codigo", "") or ""
            ).strip(),
            "casa_comercial_nombre": str(
                getattr(getattr(origen_documento, "casa_comercial", None), "nombre", "") or ""
            ).strip(),
            "producto_id": int(inconveniente.producto_id),
            # Faltante del envio a una sucursal: se resuelve como traslado
            # (sumar en esa sucursal o desaparecido), no con reclamo.
            "envio_id": int(inconveniente.envio_id) if inconveniente.envio_id else None,
            "sucursal_solicitante_id": (
                int(inconveniente.envio.sucursal_id) if inconveniente.envio_id else None
            ),
            "sucursal_solicitante_nombre": (
                str(getattr(inconveniente.envio.sucursal, "nombre", "") or "").strip()
                if inconveniente.envio_id
                else ""
            ),
            # De donde salio el envio (la matriz): si las unidades nunca
            # salieron, se suman ahi.
            **self._envio_origin_payload(inconveniente),
            # Llegada desde la casa comercial: llega a la matriz (sucursal por
            # defecto al corregir la cantidad).
            **self._llegada_sucursal_payload(inconveniente),
            # Conteo de la llegada a la matriz de ese producto (facturado vs
            # recibido): si ya ahi vino de menos, el faltante del envio es del
            # proveedor (reclamo), no del envio.
            "llegada_facturado": (
                int(inconveniente.detalle.cantidad or 0) if inconveniente.detalle_id else None
            ),
            "llegada_recibido": (
                int(inconveniente.detalle.cantidad_recibida)
                if inconveniente.detalle_id and inconveniente.detalle.cantidad_recibida is not None
                else None
            ),
            "producto_codigo": str(getattr(getattr(inconveniente, "producto", None), "codigo", "") or "").strip(),
            "producto_nombre": str(getattr(getattr(inconveniente, "producto", None), "nombre", "") or "").strip(),
            "tipo": str(inconveniente.tipo or "faltante").strip(),
            "cantidad_esperada": int(inconveniente.cantidad_esperada or 0),
            "cantidad_recibida": int(inconveniente.cantidad_recibida or 0),
            "cantidad_diferencia": int(inconveniente.cantidad_diferencia or 0),
            "estado": str(inconveniente.estado or "").strip(),
            "resolucion": str(inconveniente.resolucion or "").strip(),
            "motivo": str(inconveniente.motivo or "").strip(),
            "cantidad_prometida": (
                int(inconveniente.cantidad_prometida) if inconveniente.cantidad_prometida is not None else None
            ),
            "fecha_entrega_prometida": inconveniente.fecha_entrega_prometida,
            "borrador": inconveniente.borrador if isinstance(inconveniente.borrador, dict) else {},
            "creado_por_id": int(inconveniente.creado_por_id) if inconveniente.creado_por_id else None,
            "creado_por_nombre": self._resolve_user_display(getattr(inconveniente, "creado_por", None)),
            "resuelto_por_id": int(inconveniente.resuelto_por_id) if inconveniente.resuelto_por_id else None,
            "resuelto_por_nombre": self._resolve_user_display(getattr(inconveniente, "resuelto_por", None)),
            "created_at": inconveniente.created_at,
            "updated_at": inconveniente.updated_at,
            "historial": historial_payload,
        }

    def _check_specific_importacion_permission(self, request, flag_name):
        """Verifica un permiso específico de importaciones (puede_importar, puede_marcar_llegada)."""
        if is_app_admin(request.user):
            return True
        return UsuarioModuloSucursal.objects.filter(
            usuario=request.user,
            modulo=RolPermiso.Modulos.IMPORTACIONES,
            **{flag_name: True},
        ).exists()

    search_fields = [
        "codigo",
        "casa_comercial__nombre",
        "detalles__producto__codigo",
        "detalles__producto__nombre",
        "detalles__producto__referencia",
        "detalles__producto__referencias__valor",
        "detalles__producto__oem_productos__oem__codigo",
        "detalles__codigo",
        "detalles__nombre",
        "detalles__oem",
        "detalles__referencia",
    ]
    ordering_fields = ["codigo", "fecha", "creado_en", "casa_comercial__nombre"]

    @transaction.atomic
    def create(self, request, *args, **kwargs):
        detalles_raw = request.data.get("detalles") if isinstance(request.data, dict) else []
        referencia_updates = {}
        for item in (detalles_raw or []):
            pid = item.get("producto_id")
            nueva_ref = str(item.get("nueva_referencia") or "").strip()
            if pid and item.get("update_referencia") and nueva_ref:
                try:
                    referencia_updates[int(pid)] = nueva_ref
                except (ValueError, TypeError):
                    pass
        response = super().create(request, *args, **kwargs)
        if referencia_updates and response.status_code == status.HTTP_201_CREATED:
            # Un producto puede tener varias referencias: la del Excel se
            # agrega a la lista del producto sin borrar las que ya tenía
            # (add_producto_referencia deduplica si ya la tiene).
            for pid, nueva_ref in referencia_updates.items():
                producto = Producto.objects.filter(pk=pid).first()
                if producto:
                    add_producto_referencia(producto, nueva_ref)
        return response

    def get_queryset(self):
        # Todo lo que serializa ProductoSerializer por cada detalle (pais de
        # sus casas, referencias, alternativas) va precargado: sin esto el
        # listado hacia 3-4 consultas por producto y una importacion con
        # cientos de productos tardaba minutos en cargar.
        queryset = (
            Importacion.objects.select_related("casa_comercial__pais", "origen")
            .prefetch_related(
                "detalles",
                "detalles__producto",
                Prefetch(
                    "detalles__producto__casas_comerciales",
                    queryset=CasaComercial.objects.select_related("pais"),
                ),
                "detalles__producto__oem_productos__oem",
                "detalles__producto__referencias",
                Prefetch(
                    "detalles__producto__alternativas",
                    queryset=ProductoAlterno.objects.select_related("alterno"),
                ),
                "en_camino_generadas",
                Prefetch(
                    "envios",
                    queryset=ImportacionEnvio.objects.select_related("sucursal").prefetch_related(
                        "detalles__producto"
                    ),
                ),
            )
            .all()
            .distinct()
        )
        estado = str(self.request.query_params.get("estado") or "").strip()
        if estado:
            queryset = queryset.filter(estado=estado)
        casa_comercial_id = str(self.request.query_params.get("casa_comercial_id") or "").strip()
        if casa_comercial_id:
            queryset = queryset.filter(casa_comercial_id=casa_comercial_id)
        return queryset

    @action(detail=False, methods=["get"], url_path="buscar")
    def buscar(self, request):
        """
        Busca importaciones (en cualquier paso) por codigo de producto,
        nombre, referencia u OEM -- ya sea del catalogo o de una linea sin
        vincular (importacion pendiente/en camino/etc). Devuelve un listado
        liviano con el paso (estado) en el que esta cada resultado.
        """
        term = (request.query_params.get("q") or "").strip()
        if len(term) < 2:
            return Response([])

        matches = (
            Importacion.objects.select_related("casa_comercial")
            .prefetch_related(
                "detalles__producto__oem_productos__oem",
                "detalles__producto__referencias",
            )
            .filter(
                Q(codigo__icontains=term)
                | Q(detalles__producto__codigo__icontains=term)
                | Q(detalles__producto__nombre__icontains=term)
                | Q(detalles__producto__referencia__icontains=term)
                | Q(detalles__producto__referencias__valor__icontains=term)
                | Q(detalles__producto__oem_productos__oem__codigo__icontains=term)
                | Q(detalles__codigo__icontains=term)
                | Q(detalles__nombre__icontains=term)
                | Q(detalles__oem__icontains=term)
                | Q(detalles__referencia__icontains=term)
            )
            .distinct()
            .order_by("-creado_en")[:30]
        )

        term_lower = term.lower()

        def detalle_matches(detalle):
            candidates = [detalle.codigo, detalle.nombre, detalle.oem, detalle.referencia]
            producto = detalle.producto
            if producto is not None:
                candidates.extend([producto.codigo, producto.nombre, producto.referencia])
                candidates.extend(
                    op.oem.codigo for op in producto.oem_productos.all() if op.oem_id
                )
                candidates.extend(
                    ref.valor for ref in producto.referencias.all() if ref.valor
                )
            return any(term_lower in str(candidate or "").lower() for candidate in candidates)

        payload = []
        for imp in matches:
            matched_detalle = next(
                (d for d in imp.detalles.all() if detalle_matches(d)), None
            )
            producto = getattr(matched_detalle, "producto", None) if matched_detalle else None
            payload.append(
                {
                    "id": int(imp.id),
                    "codigo": str(imp.codigo or "").strip(),
                    "estado": imp.estado,
                    "estado_label": imp.get_estado_display(),
                    "casa_comercial_nombre": str(
                        getattr(imp.casa_comercial, "nombre", "") or ""
                    ).strip(),
                    "producto_codigo": str(
                        (producto.codigo if producto else getattr(matched_detalle, "codigo", "")) or ""
                    ).strip(),
                    "producto_nombre": str(
                        (producto.nombre if producto else getattr(matched_detalle, "nombre", "")) or ""
                    ).strip(),
                }
            )
        return Response(payload)

    @transaction.atomic
    @action(detail=True, methods=["post"], url_path="pedir-cotizacion")
    def pedir_cotizacion(self, request, pk=None):
        if not self._check_specific_importacion_permission(request, "puede_importar"):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )
        instance = self.get_object()
        if instance.estado != Importacion.ESTADO_BORRADOR:
            return Response(
                {"detail": "Solo se puede pedir cotización desde estado borrador."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # La cantidad puede quedar en 0: se completa en la verificacion (Cant.
        # aprox.) y se exige al pedir la confirmacion.
        # La sugerencia se puede crear con productos incompletos; antes de
        # pedir la cotizacion cada producto sin catalogo debe tener referencia
        # y descripcion. El codigo JP no: se completa al confirmar la llegada
        # (sin codigo queda como pendiente). El OEM tampoco: hay casas cuyos
        # productos no tienen OEM (p. ej. Loma Hermosa Plast).
        faltan = []
        for campo, etiqueta in (
            ("referencia", "referencia"),
            ("nombre", "descripción"),
        ):
            cuantos = sum(
                1
                for valor in instance.detalles.filter(producto__isnull=True).values_list(campo, flat=True)
                if not str(valor or "").strip()
            )
            if cuantos:
                faltan.append(f"{cuantos} sin {etiqueta}")
        if faltan:
            return Response(
                {"detail": f"Antes de pedir la cotización, completa los productos: {', '.join(faltan)}."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Los productos nuevos todavia no entran al catalogo: se crean al importar.
        # Lo que se sugirio queda guardado para el Historial de las etapas
        # siguientes.
        instance.historial_sugerencia = [
            {
                "codigo": (detalle.producto.codigo if detalle.producto_id else detalle.codigo) or "",
                "nombre": (detalle.producto.nombre if detalle.producto_id else detalle.nombre) or "",
                "referencia": detalle.referencia or (detalle.producto.referencia if detalle.producto_id else "") or "",
                "oem": detalle.oem or "",
                "cantidad": detalle.cantidad,
                "precio_estimado": str(detalle.precio_estimado) if detalle.precio_estimado is not None else None,
                "comentario": detalle.comentario or "",
                "nuevo": not detalle.producto_id,
            }
            for detalle in instance.detalles.select_related("producto").order_by("orden", "id")
        ]
        instance.estado = Importacion.ESTADO_COTIZACION
        instance.save(update_fields=["estado", "historial_sugerencia"])
        serializer = self.get_serializer(instance)
        return Response(serializer.data)

    @transaction.atomic
    @action(detail=True, methods=["post"], url_path="confirmar")
    def confirmar(self, request, pk=None):
        if not self._check_specific_importacion_permission(request, "puede_importar"):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )
        instance = self.get_object()
        if instance.estado != Importacion.ESTADO_COTIZACION:
            return Response(
                {"detail": "Solo se puede confirmar desde estado cotización."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Los productos quitados durante la verificacion ya no van.
        if not instance.detalles.filter(quitado=False).exists():
            return Response(
                {"detail": "Todos los productos están quitados: deja al menos uno para pedir confirmación."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Los códigos nuevos se revisan aquí porque es el último paso donde
        # todavía se pueden cambiar (al importar se vuelven a revisar).
        vigentes = instance.detalles.filter(quitado=False)
        # Los códigos repetidos (misma u otra referencia) pasan: cada fila
        # sigue separada y solo en el inventario se suman.
        invalidos = ImportacionSerializer.validar_codigos_nuevos(
            vigentes.filter(producto__isnull=True).values_list("codigo", "nombre", "referencia"),
        )
        if invalidos:
            return Response(
                ImportacionSerializer.codigos_invalidos_response_data(invalidos),
                status=status.HTTP_400_BAD_REQUEST,
            )
        # En la verificacion se puede guardar sin PVP Aprox. ni Cant. aprox.;
        # para pasar a confirmacion tienen que estar todos completos.
        incompletos = vigentes.filter(
            Q(precio_estimado__isnull=True) | Q(precio_estimado__lte=0)
            | Q(cantidad_aproximada__isnull=True) | Q(cantidad_aproximada__lte=0)
        ).count()
        if incompletos:
            return Response(
                {"detail": f"Completa el PVP Aprox. y la Cant. aprox. de todos los productos ({incompletos} sin completar) antes de pedir la confirmación."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        ImportacionSerializer.vincular_codigos_existentes(vigentes.filter(producto__isnull=True))
        # Antes de sacar los quitados se guarda que se pidio y que no, para
        # poder verlo siempre (los quitados ya no siguen en la importacion).
        instance.historial_verificacion = [
            {
                "codigo": (detalle.producto.codigo if detalle.producto_id else detalle.codigo) or "",
                "nombre": (detalle.producto.nombre if detalle.producto_id else detalle.nombre) or "",
                "referencia": (detalle.producto.referencia if detalle.producto_id else detalle.referencia) or "",
                "oem": detalle.oem or "",
                "cantidad": detalle.cantidad,
                "cantidad_aproximada": detalle.cantidad_aproximada,
                "precio_estimado": str(detalle.precio_estimado) if detalle.precio_estimado is not None else None,
                "comentario": detalle.comentario or "",
                "estado": (
                    "quitado" if detalle.quitado
                    else "agregado" if NOTA_AGREGADO_VERIFICACION in (detalle.comentario or "")
                    else "pedido"
                ),
            }
            for detalle in instance.detalles.select_related("producto").order_by("orden", "id")
        ]
        instance.detalles.filter(quitado=True).delete()
        instance.estado = Importacion.ESTADO_CONFIRMACION
        instance.save(update_fields=["estado", "historial_verificacion"])
        serializer = self.get_serializer(instance)
        return Response(serializer.data)

    @staticmethod
    @transaction.atomic
    def _alternos_sugeridos(instance):
        """Productos que se crearon en esta importacion con un codigo sugerido
        de otro producto (misma pieza en otra casa, por OEM/codigo base):
        candidatos a quedar como alternos de ese producto. No incluye los que
        ya estan en su grupo de alternos."""
        from productos.viewsets import get_alterno_group_ids

        sugeridos = []
        vistos = set()
        detalles = (
            instance.detalles.filter(producto__creado_desde_importacion=instance)
            .exclude(coincidencia_codigo="")
            .select_related("producto")
        )
        # Tambien los nuevos sin codigo sugerido: alterno del producto que ya
        # existe con el mismo codigo base (misma pieza en otra casa), mejor si
        # comparte un OEM.
        sin_sugerido = (
            instance.detalles.filter(producto__creado_desde_importacion=instance, coincidencia_codigo="")
            .select_related("producto")
        )
        for detalle in sin_sugerido:
            producto = detalle.producto
            base = _codigo_base(producto.codigo)
            if not base:
                continue
            candidatos = [
                p for p in Producto.objects.filter(codigo__istartswith=base[:CODIGO_BASE_LENGTH], activo=True)
                .exclude(creado_desde_importacion=instance)
                .exclude(id=producto.id)
                .prefetch_related("oem_productos__oem")
                if _codigo_base(p.codigo) == base
            ]
            if not candidatos:
                continue
            oems = {o.strip().upper() for o in str(detalle.oem or "").replace(";", ",").split(",") if o.strip()}
            candidatos.sort(key=lambda p: (
                not (oems & {op.oem.codigo.upper() for op in p.oem_productos.all()}),
                p.codigo,
            ))
            origen = candidatos[0]
            if (producto.id, origen.id) in vistos or producto.id in get_alterno_group_ids(origen.id):
                continue
            vistos.add((producto.id, origen.id))
            sugeridos.append({
                "producto_id": producto.id,
                "codigo": producto.codigo,
                "nombre": producto.nombre,
                "alterno_id": origen.id,
                "alterno_codigo": origen.codigo,
                "alterno_nombre": origen.nombre,
                "alterno_casa": ", ".join(origen.casas_comerciales.values_list("nombre", flat=True)),
            })
        for detalle in detalles:
            producto = detalle.producto
            origen = Producto.objects.filter(codigo__iexact=str(detalle.coincidencia_codigo).strip()).first()
            if origen is None or origen.id == producto.id or (producto.id, origen.id) in vistos:
                continue
            vistos.add((producto.id, origen.id))
            if producto.id in get_alterno_group_ids(origen.id):
                continue
            sugeridos.append({
                "producto_id": producto.id,
                "codigo": producto.codigo,
                "nombre": producto.nombre,
                "alterno_id": origen.id,
                "alterno_codigo": origen.codigo,
                "alterno_nombre": origen.nombre,
                "alterno_casa": str(detalle.coincidencia_casa or "").strip()
                or ", ".join(origen.casas_comerciales.values_list("nombre", flat=True)),
            })
        return sugeridos

    @action(detail=True, methods=["get"], url_path="alternos-sugeridos")
    def alternos_sugeridos(self, request, pk=None):
        instance = self.get_object()
        return Response({"alternos_sugeridos": self._alternos_sugeridos(instance)})

    @action(detail=True, methods=["post"], url_path="vincular-alternos")
    def vincular_alternos(self, request, pk=None):
        """Vincula cada producto nuevo con el grupo de alternos del producto
        del que salio su codigo (todos con todos) y les reparte los OEM, igual
        que "Mismo codigo base" en la ficha del producto.
        Body: {pares: [{producto_id, alterno_id}]}"""
        from productos.viewsets import get_alterno_group_ids, sync_group_oems

        if not (
            self._check_specific_importacion_permission(request, "puede_importar")
            or self._check_specific_importacion_permission(request, "puede_actualizar")
        ):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )
        self.get_object()
        pares = request.data.get("pares") or []
        if not isinstance(pares, list):
            return Response({"detail": "pares debe ser una lista."}, status=status.HTTP_400_BAD_REQUEST)
        creados = 0
        with transaction.atomic():
            for par in pares:
                try:
                    producto_id = int(par.get("producto_id"))
                    alterno_id = int(par.get("alterno_id"))
                except (AttributeError, TypeError, ValueError):
                    continue
                if producto_id == alterno_id:
                    continue
                ids = set(get_alterno_group_ids(alterno_id)) | {producto_id}
                ids = set(Producto.objects.filter(id__in=ids).values_list("id", flat=True))
                if len(ids) < 2 or producto_id not in ids:
                    continue
                ya = set(
                    ProductoAlterno.objects.filter(producto_id__in=ids, alterno_id__in=ids)
                    .values_list("producto_id", "alterno_id")
                )
                nuevos = [
                    ProductoAlterno(producto_id=a, alterno_id=b)
                    for a in ids
                    for b in ids
                    if a != b and (a, b) not in ya
                ]
                if nuevos:
                    ProductoAlterno.objects.bulk_create(nuevos, ignore_conflicts=True)
                    creados += len(nuevos)
                sync_group_oems(get_alterno_group_ids(producto_id))
        return Response({"creados": creados}, status=status.HTTP_200_OK)

    @action(detail=True, methods=["post"], url_path="importar")
    def importar(self, request, pk=None):
        if not self._check_specific_importacion_permission(request, "puede_importar"):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )
        instance = self.get_object()
        if instance.estado not in (Importacion.ESTADO_COTIZACION, Importacion.ESTADO_CONFIRMACION):
            return Response(
                {"detail": "Solo se puede importar desde estado cotización o confirmación."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if instance.numero_factura:
            return Response(
                {"detail": "Esta importación ya fue importada."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        numero_factura = str(request.data.get("numero_factura") or "").strip()
        if not numero_factura:
            return Response(
                {"detail": "El número de factura es requerido."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Los códigos repetidos (misma u otra referencia) se importan: cada
        # fila sigue separada en la importación y en el inventario se suman.

        fecha_raw = str(request.data.get("fecha_importacion") or "").strip()
        try:
            from datetime import date
            fecha_importacion = date.fromisoformat(fecha_raw) if fecha_raw else timezone.localdate()
        except ValueError:
            fecha_importacion = timezone.localdate()

        # Keys of reviewed items: String(producto_id) or "sc_{detalle_id}"
        # (clientes viejos). Un producto en varias filas llega como "<id>~2".
        # Los clientes nuevos mandan la revision de cada fila en `detalles`
        # (`revision`: check / x / null, con su detalle_id), asi cada fila del
        # mismo producto se marca por separado.
        selected_keys = set(str(k).split("~")[0] for k in (request.data.get("detalles_seleccionados") or []))
        x_keys = set(str(k).split("~")[0] for k in (request.data.get("detalles_x") or []))
        revision_por_detalle = {}
        for d in request.data.get("detalles") or []:
            if d.get("detalle_id") is None or "revision" not in d:
                continue
            try:
                revision_por_detalle[int(d["detalle_id"])] = d.get("revision") if d.get("revision") in ("check", "x") else None
            except (TypeError, ValueError):
                continue

        def revision_de(detalle):
            if detalle.id in revision_por_detalle:
                return revision_por_detalle[detalle.id]
            key = str(detalle.producto_id) if detalle.producto_id else f"sc_{detalle.id}"
            if key in selected_keys:
                return "check"
            if key in x_keys:
                return "x"
            return None

        if not selected_keys and "check" not in revision_por_detalle.values():
            return Response(
                {"detail": "Selecciona al menos un producto para importar."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Build confirmed-data lookup from submitted detalles. detalle_id is the
        # authoritative key (unambiguous for both catalogued and sin-catálogo
        # items); producto_id is kept only as a fallback for older clients.
        detalles_payload = request.data.get("detalles") or []
        confirmed_by_detalle_id = {}
        confirmed_by_producto_id = {}
        for d in detalles_payload:
            if d.get("detalle_id") is not None:
                confirmed_by_detalle_id[str(d["detalle_id"])] = d
            if d.get("producto_id"):
                confirmed_by_producto_id[str(d["producto_id"])] = d

        # El código de un producto nuevo se puede corregir en la confirmación
        # (p. ej. si alguien creó ese código mientras tanto): se toma el que
        # viene, y todos los que se van a crear se revisan antes de tocar nada.
        detalles = list(instance.detalles.select_related("producto").all())
        for detalle in detalles:
            confirmed = confirmed_by_detalle_id.get(str(detalle.id))
            if not detalle.producto_id and confirmed and confirmed.get("codigo") is not None:
                detalle.codigo = str(confirmed["codigo"]).strip()
            # La referencia de la fila se puede escoger en la confirmacion
            # (entre las del producto).
            if confirmed and confirmed.get("referencia") is not None:
                detalle.referencia = str(confirmed["referencia"]).strip()
        invalidos = ImportacionSerializer.validar_codigos_nuevos(
            [
                (detalle.codigo, detalle.nombre, detalle.referencia or "")
                for detalle in detalles
                if not detalle.producto_id and revision_de(detalle) == "check"
            ],
        )
        if invalidos:
            return Response(
                ImportacionSerializer.codigos_invalidos_response_data(invalidos),
                status=status.HTTP_400_BAD_REQUEST,
            )

        # 1. Snapshot every reviewed detalle (checked, x'd, or untouched) with its
        # confirmed price/quantity/comment before anything is removed, so the
        # confirmación review (checks, x's, comments) stays visible via "Historial"
        # even after this importación moves past confirmación — no second record
        # is spawned anymore.
        historial = []
        detalles_to_delete = []
        for detalle in detalles:
            key = str(detalle.producto_id) if detalle.producto_id else f"sc_{detalle.id}"
            confirmed = confirmed_by_detalle_id.get(str(detalle.id)) or confirmed_by_producto_id.get(key, {})
            precio_raw = confirmed.get("precio_confirmado")
            cant_raw = confirmed.get("cantidad_confirmada")
            if precio_raw not in (None, ""):
                try:
                    detalle.precio_confirmado = float(precio_raw)
                except (TypeError, ValueError):
                    pass
            if cant_raw not in (None, ""):
                try:
                    detalle.cantidad_confirmada = int(cant_raw)
                except (TypeError, ValueError):
                    pass
            comentario = confirmed.get("comentario")
            if comentario is not None:
                detalle.comentario = str(comentario)

            revision = revision_de(detalle)
            detalle.seleccionado = revision == "check"

            historial.append({
                "codigo": (detalle.producto.codigo if detalle.producto_id else detalle.codigo) or "",
                "nombre": (detalle.producto.nombre if detalle.producto_id else detalle.nombre) or "",
                "referencia": (detalle.referencia or (detalle.producto.referencia if detalle.producto_id else "")) or "",
                "cantidad": detalle.cantidad,
                "cantidad_confirmada": detalle.cantidad_confirmada,
                "precio_confirmado": str(detalle.precio_confirmado) if detalle.precio_confirmado is not None else None,
                "comentario": detalle.comentario or "",
                "estado": revision,
            })

            if revision == "check":
                detalle.cantidad = detalle.cantidad_confirmada if detalle.cantidad_confirmada is not None else detalle.cantidad
                detalle.precio_pvp_snapshot = detalle.producto.precio if detalle.producto_id else None
                detalle.save(update_fields=["codigo", "referencia", "precio_confirmado", "cantidad_confirmada", "comentario", "seleccionado", "cantidad", "precio_pvp_snapshot"])
            else:
                detalles_to_delete.append(detalle.id)

        # Items left unchecked or marked with "x" don't continue in the actual
        # shipment; their review data already lives in historial_confirmacion.
        if detalles_to_delete:
            ImportacionDetalle.objects.filter(id__in=detalles_to_delete).delete()

        # Los productos nuevos NO se crean aqui: recien se crean (y el catalogo
        # recibe las referencias/OEM de cada fila) al dar "Importacion
        # verificada" (marcar_llegada). Hasta entonces quedan como detalles
        # pendientes con su codigo.

        # El precio se actualiza al marcar llegada (ver marcar_llegada), que es
        # cuando se reparten las cantidades a las sucursales -- no aqui.

        # 2. Transition this same importación into en_camino instead of spawning
        # a separate record for it.
        instance.estado = Importacion.ESTADO_EN_CAMINO
        instance.numero_factura = numero_factura
        instance.fecha_importacion = fecha_importacion
        instance.fecha = fecha_importacion
        instance.historial_confirmacion = historial
        instance.save(update_fields=["estado", "numero_factura", "fecha_importacion", "fecha", "historial_confirmacion"])

        serializer = self.get_serializer(instance)
        return Response(serializer.data)

    def _crear_productos_al_verificar(self, instance):
        """"Importacion verificada": recien aqui los productos nuevos entran al
        catalogo (un codigo en varias filas queda en un solo producto con
        todas sus referencias) y cada producto recibe la referencia y los OEM
        escogidos en su fila (los que ya tenia se mantienen)."""
        self.get_serializer(instance).crear_productos_pendientes(instance)
        for detalle in instance.detalles.select_related("producto").filter(producto__isnull=False):
            for token in str(detalle.referencia or "").split(","):
                add_producto_referencia(detalle.producto, token)
            for oem_codigo in str(detalle.oem or "").split(","):
                oem_codigo = oem_codigo.strip()
                if not oem_codigo:
                    continue
                oem_obj, _ = OEM.objects.get_or_create(codigo=oem_codigo)
                OEMProducto.objects.get_or_create(producto=detalle.producto, oem=oem_obj)

    @staticmethod
    def _smart_average(tiempos):
        """
        Weighted average that discards outliers using Modified Z-score (MAD method).
        With values like [1, 41, 42, 42, 43] it excludes the lone 1 and returns ~42.
        """
        if not tiempos:
            return None
        if len(tiempos) <= 2:
            return round(sum(tiempos) / len(tiempos))

        med = statistics.median(tiempos)
        deviations = [abs(x - med) for x in tiempos]
        mad = statistics.median(deviations)

        if mad == 0:
            return round(med)

        scale = 1.4826 * mad
        filtered = [x for x, d in zip(tiempos, deviations) if (d / scale) <= 3.5]

        if not filtered:
            filtered = tiempos

        return round(sum(filtered) / len(filtered))

    @transaction.atomic
    def _recalcular_dias_entrega_casa(self, casa_comercial):
        """Promedio de los ultimos 5 tiempos reales de entrega de la casa."""
        if casa_comercial is None:
            return
        # Con el historico oficial (ECUAPASS) y las importaciones nuevas: los
        # mismos dias reales que usa Reposicion, no solo los ultimos 5 de Kava.
        from app.reposicion import _real_supplier_days

        real = _real_supplier_days().get(int(casa_comercial.id))
        if real:
            nuevo_promedio = int(round(real[0]))
            ultimos = None
        else:
            ultimos = list(
                Importacion.objects.filter(
                    casa_comercial=casa_comercial,
                    dias_reales_entrega__isnull=False,
                )
                .order_by("-id")
                .values_list("dias_reales_entrega", flat=True)[:5]
            )
            nuevo_promedio = self._smart_average(ultimos)
        if nuevo_promedio is not None and nuevo_promedio > 0:
            casa_comercial.dias_entrega = nuevo_promedio
            casa_comercial.save(update_fields=["dias_entrega"])

    @action(detail=True, methods=["post"], url_path="marcar-llego")
    def marcar_llego(self, request, pk=None):
        """Primer paso al llegar: "¿La importación llegó?". Solo guarda la fecha
        de llegada (sigue en camino hasta verificar lo que llegó). Con
        `llego: false` se deshace mientras no se haya verificado."""
        if not self._check_specific_importacion_permission(request, "puede_marcar_llegada"):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )
        instance = self.get_object()
        if instance.estado != Importacion.ESTADO_EN_CAMINO:
            return Response(
                {"detail": "Solo se puede marcar la llegada mientras la importación está en camino."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        llego = request.data.get("llego", True)
        llego = str(llego).strip().lower() not in {"false", "0", "no", ""}
        if not llego:
            instance.fecha_llegada = None
            instance.dias_reales_entrega = None
            instance.save(update_fields=["fecha_llegada", "dias_reales_entrega"])
            self._recalcular_dias_entrega_casa(instance.casa_comercial)
            return Response(self.get_serializer(instance).data)

        if not instance.fecha_puerto:
            return Response(
                {"detail": "Registra la fecha de llegada a puerto en el seguimiento del envío antes de marcar que llegó."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        fecha_raw = str(request.data.get("fecha_llegada") or "").strip()
        try:
            from datetime import date
            fecha_llegada = date.fromisoformat(fecha_raw) if fecha_raw else timezone.localdate()
        except ValueError:
            return Response({"detail": "Fecha inválida."}, status=status.HTTP_400_BAD_REQUEST)
        if fecha_llegada < instance.fecha_puerto:
            return Response(
                {"detail": "La fecha de llegada no puede ser anterior a la llegada a puerto."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        start = instance.fecha_importacion or instance.fecha
        instance.fecha_llegada = fecha_llegada
        instance.dias_reales_entrega = (fecha_llegada - start).days if start else None
        instance.save(update_fields=["fecha_llegada", "dias_reales_entrega"])
        self._recalcular_dias_entrega_casa(instance.casa_comercial)
        return Response(self.get_serializer(instance).data)

    @transaction.atomic
    @action(detail=True, methods=["post"], url_path="marcar-llegada")
    def marcar_llegada(self, request, pk=None):
        """"Importación verificada": con lo que llegó (precio y cantidad final,
        con comentario si cambian) se reparte a las sucursales y pasa a
        importada. Antes hay que haber marcado que llegó (marcar-llego)."""
        if not self._check_specific_importacion_permission(request, "puede_marcar_llegada"):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )
        instance = self.get_object()
        if instance.estado != Importacion.ESTADO_EN_CAMINO:
            return Response(
                {"detail": "Solo se puede marcar llegada desde estado en camino."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if not instance.fecha_llegada:
            return Response(
                {"detail": "Primero marca que la importación llegó (pestaña General)."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Precio final y cantidad final de cada producto (y comentario si
        # alguno cambia): sin eso no pasa a importada.
        from decimal import Decimal, InvalidOperation

        revisiones = {}
        for revision in request.data.get("revisiones", []) or []:
            try:
                revisiones[int(revision.get("detalle_id"))] = revision
            except (TypeError, ValueError):
                continue
        detalles_llegada = list(instance.detalles.select_related("producto").all())
        faltan = []
        sin_comentario = []
        datos_llegada = {}
        for detalle in detalles_llegada:
            etiqueta = (detalle.producto.codigo if detalle.producto_id else detalle.codigo) or f"#{detalle.id}"
            revision = revisiones.get(detalle.id) or {}
            try:
                cantidad_recibida = int(revision.get("cantidad_recibida"))
                precio_final = Decimal(str(revision.get("precio_final"))).quantize(Decimal("0.01"))
            except (TypeError, ValueError, InvalidOperation):
                faltan.append(etiqueta)
                continue
            if cantidad_recibida < 0 or precio_final <= 0:
                faltan.append(etiqueta)
                continue
            comentario = str(revision.get("comentario") or "").strip()
            precio_antes = detalle.precio_confirmado if detalle.precio_confirmado is not None else detalle.precio_estimado
            cambio = cantidad_recibida != int(detalle.cantidad or 0) or (
                precio_antes is not None and Decimal(precio_antes).quantize(Decimal("0.01")) != precio_final
            )
            if cambio and not comentario:
                sin_comentario.append(etiqueta)
            datos_llegada[detalle.id] = (cantidad_recibida, precio_final, comentario)
        if faltan or sin_comentario:
            partes = []
            if faltan:
                partes.append(f"Completa el precio final y la cantidad final de: {', '.join(faltan)}.")
            if sin_comentario:
                partes.append(f"Escribe por qué cambió el precio o la cantidad de: {', '.join(sin_comentario)}.")
            return Response({"detail": " ".join(partes)}, status=status.HTTP_400_BAD_REQUEST)

        # Una fila sin producto y sin codigo no se puede crear: se completa en
        # el paso "Productos nuevos".
        sin_codigo = [
            d.nombre or d.referencia or f"#{d.id}"
            for d in detalles_llegada
            if not d.producto_id and not str(d.codigo or "").strip()
        ]
        if sin_codigo:
            return Response(
                {"detail": f"Completa los datos de los productos sin código: {', '.join(sin_codigo)}."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        invalidos = ImportacionSerializer.validar_codigos_nuevos(
            [(d.codigo, d.nombre, d.referencia or "") for d in detalles_llegada if not d.producto_id],
        )
        if invalidos:
            return Response(
                ImportacionSerializer.codigos_invalidos_response_data(invalidos),
                status=status.HTTP_400_BAD_REQUEST,
            )
        # Recien ahora se crean los productos nuevos en el catalogo.
        self._crear_productos_al_verificar(instance)
        detalles_llegada = list(instance.detalles.select_related("producto").all())

        instance.estado = Importacion.ESTADO_IMPORTADA
        instance.fecha_organizado = timezone.localdate()
        instance.borrador_llegada = None
        instance.save()

        # Se guarda lo que llego (cantidad y precio final y comentario). Ya no
        # se crean inconvenientes: lo que llego se confirmo en En camino, y las
        # diferencias se ven en la tabla "Llegaron diferente" de la importada.
        # (Los inconvenientes quedan para los traslados/envios a sucursales.)
        inconvenientes_resumen = []
        for detalle in detalles_llegada:
            cantidad_recibida, precio_final, comentario = datos_llegada[detalle.id]
            detalle.cantidad_recibida = cantidad_recibida
            detalle.precio_final = precio_final
            detalle.comentario_llegada = comentario
            detalle.save(update_fields=["cantidad_recibida", "precio_final", "comentario_llegada"])

        # (Los dias reales de entrega ya se calcularon al marcar que llego.)

        # Group distributions by sucursal and create ImportacionEnvio records
        envios_by_sucursal = {}
        reparto_por_detalle = {}
        for dist in request.data.get("distribuciones", []):
            try:
                detalle_id = dist.get("detalle_id")
                sucursal_id = int(dist.get("sucursal_id") or 0)
                cantidad = int(dist.get("cantidad") or 0)
                if cantidad <= 0 or not detalle_id or not sucursal_id:
                    continue
                detalle = instance.detalles.select_related("producto").get(pk=detalle_id)
                if not detalle.producto_id:
                    continue
                # Varias filas del mismo producto (otra referencia) se suman:
                # en el inventario es un solo producto.
                por_producto = envios_by_sucursal.setdefault(sucursal_id, {})
                por_producto[detalle.producto_id] = por_producto.get(detalle.producto_id, 0) + cantidad
                reparto = reparto_por_detalle.setdefault(detalle.id, {})
                reparto[str(sucursal_id)] = reparto.get(str(sucursal_id), 0) + cantidad
            except Exception:
                continue
        # Se guarda cuanto de cada fila (referencia) fue a cada sucursal.
        for detalle_id, reparto in reparto_por_detalle.items():
            ImportacionDetalle.objects.filter(pk=detalle_id).update(reparto_sucursales=reparto)

        envios_creados = []
        for sucursal_id, items in envios_by_sucursal.items():
            envio = ImportacionEnvio.objects.create(
                importacion=instance,
                sucursal_id=sucursal_id,
            )
            ImportacionEnvioDetalle.objects.bulk_create([
                ImportacionEnvioDetalle(
                    envio=envio,
                    producto_id=producto_id,
                    cantidad=cantidad,
                )
                for producto_id, cantidad in items.items()
            ])
            envios_creados.append(envio)

        # Todo entra a la matriz y lo de otras sucursales sale como traslado.
        try:
            crear_movimientos_importacion(instance, envios_creados, actor=request.user)
        except MovimientosImportacionError as exc:
            transaction.set_rollback(True)
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)

        # Lo de 9 de Octubre (matriz) ya esta ahi: no se pide confirmar la
        # llegada, entra directo a POR UBICAR para contarlo y guardarlo.
        matriz = get_matriz_sucursal()
        for envio in envios_creados:
            if matriz is not None and int(envio.sucursal_id) == int(matriz.id):
                try:
                    self._confirmar_llegada(envio, request.user)
                except RecepcionError as exc:
                    transaction.set_rollback(True)
                    return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)

        # El precio se aplica al catalogo justo aqui -- el mismo momento en que
        # se reparten las cantidades a las sucursales -- no antes (al aceptar,
        # cuando el precio todavia puede ajustarse) ni despues (al confirmar
        # recepcion en cada sucursal, que puede tardar dias/semanas).
        # Es el precio final (el que se verifico al llegar), o el confirmado si
        # una fila vieja no lo tiene.
        # (Consulta nueva: instance.detalles puede venir precargado de antes de
        # crear los productos nuevos y dejarlos sin precio final.)
        precio_by_producto = {
            d.producto_id: d.precio_final if d.precio_final is not None else d.precio_confirmado
            for d in ImportacionDetalle.objects.filter(importacion=instance).order_by("orden", "id")
            if d.producto_id and (d.precio_final is not None or d.precio_confirmado is not None)
        }
        for product_id, nuevo_precio in precio_by_producto.items():
            Producto.objects.filter(pk=product_id).update(precio=nuevo_precio)

        # Create reminders for selected recipients per sucursal
        for dest in request.data.get("destinatarios_por_sucursal", []):
            sucursal_id = dest.get("sucursal_id")
            user_ids = dest.get("user_ids", [])
            if user_ids and sucursal_id:
                self._create_importacion_reminder(instance, sucursal_id, user_ids, request.user)

        # Single reminder to all admins automatically
        User = get_user_model()
        admin_ids = [u.pk for u in User.objects.filter(is_active=True) if is_app_admin(u)]
        if admin_ids:
            self._create_importacion_reminder(
                instance, None, admin_ids, request.user, inconvenientes_resumen=inconvenientes_resumen
            )

        serializer = self.get_serializer(instance)
        data = dict(serializer.data)
        # Productos nuevos con codigo sugerido de otra casa: el frontend
        # pregunta si se agregan como alternos de ese producto.
        data["alternos_sugeridos"] = self._alternos_sugeridos(instance)
        return Response(data)

    @action(detail=True, methods=["post"], url_path="guardar-borrador-llegada")
    def guardar_borrador_llegada(self, request, pk=None):
        """Guarda el progreso del asistente de llegada (paso, revisados, cantidades
        recibidas, distribución, destinatarios) para poder continuarlo al reabrirlo."""
        if not self._check_specific_importacion_permission(request, "puede_marcar_llegada"):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )
        instance = self.get_object()
        if instance.estado != Importacion.ESTADO_EN_CAMINO:
            return Response(
                {"detail": "Solo se puede guardar el progreso desde estado en camino."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        instance.borrador_llegada = request.data.get("borrador") or None
        instance.save(update_fields=["borrador_llegada"])

        serializer = self.get_serializer(instance)
        return Response(serializer.data)

    @action(detail=True, methods=["post"], url_path="actualizar-fecha-tracker")
    def actualizar_fecha_tracker(self, request, pk=None):
        """Edita las fechas de una importacion.

        - El administrador cambia cualquier fecha (creacion, salida del
          proveedor, llegada a puerto, llego, organizado) en cualquier etapa.
        - Los demas (con permiso de marcar la llegada) solo pueden registrar
          la salida del proveedor o la llegada a puerto cuando todavia estan
          vacias y la importacion esta en camino; cambiar una fecha ya
          registrada es solo del administrador."""
        es_admin = is_app_admin(request.user)
        if not es_admin and not self._check_specific_importacion_permission(request, "puede_marcar_llegada"):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )
        instance = self.get_object()

        campos_admin = {"fecha", "fecha_importacion", "fecha_puerto", "fecha_llegada", "fecha_organizado"}
        campo = str(request.data.get("campo") or "").strip()
        if campo not in campos_admin:
            return Response({"detail": "Campo de fecha inválido."}, status=status.HTTP_400_BAD_REQUEST)

        if not es_admin:
            if campo not in {"fecha_importacion", "fecha_puerto"} or instance.estado != Importacion.ESTADO_EN_CAMINO:
                return Response(
                    {"detail": "Solo el administrador puede cambiar las fechas de la importación."},
                    status=status.HTTP_403_FORBIDDEN,
                )
            if getattr(instance, campo) is not None:
                return Response(
                    {"detail": "Esa fecha ya está registrada: solo el administrador puede cambiarla."},
                    status=status.HTTP_403_FORBIDDEN,
                )

        fecha_raw = str(request.data.get("fecha") or "").strip()
        fecha_valor = None
        if fecha_raw:
            try:
                from datetime import date
                fecha_valor = date.fromisoformat(fecha_raw)
            except ValueError:
                return Response({"detail": "Fecha inválida."}, status=status.HTTP_400_BAD_REQUEST)

        # Fechas que no pueden quedar vacias.
        obligatoria = campo == "fecha" or (
            instance.estado == Importacion.ESTADO_IMPORTADA and campo in {"fecha_llegada", "fecha_organizado"}
        )
        if fecha_valor is None and obligatoria:
            return Response({"detail": "Esta fecha no puede quedar vacía."}, status=status.HTTP_400_BAD_REQUEST)

        update_fields = [campo]
        setattr(instance, campo, fecha_valor)
        if campo == "fecha_importacion" and fecha_valor is not None:
            instance.fecha = fecha_valor
            update_fields.append("fecha")
        # Dias reales de entrega: de la salida (o la fecha) a la llegada.
        if campo in {"fecha", "fecha_importacion", "fecha_llegada"}:
            start = instance.fecha_importacion or instance.fecha
            instance.dias_reales_entrega = (
                max(0, (instance.fecha_llegada - start).days) if instance.fecha_llegada and start else None
            )
            update_fields.append("dias_reales_entrega")
        instance.save(update_fields=update_fields)
        if "dias_reales_entrega" in update_fields:
            self._recalcular_dias_entrega_casa(instance.casa_comercial)

        serializer = self.get_serializer(instance)
        return Response(serializer.data)

    @action(detail=False, methods=["get"], url_path="inconvenientes")
    def importacion_inconvenientes(self, request):
        if not is_app_admin(request.user):
            return Response(
                {"detail": "Solo los administradores pueden consultar inconvenientes de importaciones."},
                status=status.HTTP_403_FORBIDDEN,
            )

        queryset = (
            ImportacionInconveniente.objects.select_related(
                "importacion",
                "importacion__casa_comercial",
                "compra_local__casa_comercial",
                "producto",
                "creado_por",
                "resuelto_por",
                "envio__sucursal",
                "envio__compra_local__sucursal",
                "detalle",
            )
            .prefetch_related("historial__actor")
            .order_by("-created_at", "-id")
        )

        estado = str(request.query_params.get("estado") or "").strip().lower()
        if estado in {
            ImportacionInconveniente.Estados.PENDIENTE,
            ImportacionInconveniente.Estados.RECLAMADO,
            ImportacionInconveniente.Estados.RESUELTO,
            ImportacionInconveniente.Estados.PERDIDO,
        }:
            queryset = queryset.filter(estado=estado)

        # El detalle de un inconveniente muestra todos sus productos (tambien
        # los ya resueltos).
        importacion_id = str(request.query_params.get("importacion_id") or "").strip()
        if importacion_id.isdigit():
            queryset = queryset.filter(importacion_id=int(importacion_id))
        compra_local_id = str(request.query_params.get("compra_local_id") or "").strip()
        if compra_local_id.isdigit():
            queryset = queryset.filter(compra_local_id=int(compra_local_id))

        # La barra lateral solo necesita saber si hay pendientes.
        if str(request.query_params.get("solo_conteo") or "").strip() in {"1", "true"}:
            return Response({"count": queryset.count()}, status=status.HTTP_200_OK)

        payload = [self._serialize_importacion_inconveniente(row) for row in queryset]
        attach_product_search(payload)
        return Response(payload, status=status.HTTP_200_OK)

    @action(detail=False, methods=["post"], url_path="inconvenientes/borradores")
    def guardar_borradores_importacion_inconvenientes(self, request):
        """Guarda la solucion elegida de cada producto sin aplicarla.
        `{"items": [{"id": 1, "borrador": {...}}]}`; `{}` borra el borrador."""
        if not is_app_admin(request.user):
            return Response(
                {"detail": "Solo los administradores pueden resolver inconvenientes de importaciones."},
                status=status.HTTP_403_FORBIDDEN,
            )
        items, error = parse_borrador_items(request.data)
        if error:
            return Response({"detail": error}, status=status.HTTP_400_BAD_REQUEST)
        guardados = []
        with transaction.atomic():
            for inconveniente in ImportacionInconveniente.objects.select_for_update().filter(
                pk__in=sorted(items),
                estado__in=[
                    ImportacionInconveniente.Estados.PENDIENTE,
                    ImportacionInconveniente.Estados.RECLAMADO,
                ],
            ):
                inconveniente.borrador = items[inconveniente.id]
                inconveniente.save(update_fields=["borrador", "updated_at"])
                guardados.append(int(inconveniente.id))
        return Response({"guardados": sorted(guardados)}, status=status.HTTP_200_OK)

    @action(
        detail=False,
        methods=["post"],
        url_path=r"inconvenientes/(?P<inconveniente_id>\d+)/resolver",
    )
    def resolver_importacion_inconveniente(self, request, inconveniente_id=None):
        if not is_app_admin(request.user):
            return Response(
                {"detail": "Solo los administradores pueden resolver inconvenientes de importaciones."},
                status=status.HTTP_403_FORBIDDEN,
            )

        inconveniente = (
            ImportacionInconveniente.objects.select_related("importacion", "producto", "envio__sucursal")
            .filter(pk=inconveniente_id)
            .first()
        )
        if inconveniente is None:
            return Response(
                {"detail": "No se encontro el inconveniente de importacion."},
                status=status.HTTP_404_NOT_FOUND,
            )
        estados_accionables = {
            ImportacionInconveniente.Estados.PENDIENTE,
            ImportacionInconveniente.Estados.RECLAMADO,
        }
        if inconveniente.estado not in estados_accionables:
            return Response(
                {"detail": "Este inconveniente ya fue resuelto."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        decision = str(request.data.get("decision") or "").strip().lower()
        motivo = str(request.data.get("motivo") or "").strip()

        envio_subdivision = None
        if inconveniente.envio_id and inconveniente.estado == ImportacionInconveniente.Estados.PENDIENTE:
            # Faltante del envio a una sucursal: como un faltante de traslado,
            # o, si vino de menos del proveedor (no se perdio en el envio),
            # se reclama al proveedor como un faltante de la llegada.
            valid_decisions = {"sumar_solicitante", "sumar_origen", "perdido", "reportado_proveedor"}
            usar_por_ubicar = bool(request.data.get("por_ubicar"))
            if decision == "sumar_origen":
                # Nunca salieron de la matriz (o de la sucursal de la compra
                # local): se suman en su ubicacion de ahi.
                matriz = get_envio_origen_sucursal(inconveniente.envio)
                if usar_por_ubicar and matriz is not None:
                    por_ubicar_sub = get_por_ubicar_subdivision(matriz.id)
                    subdivision_override = por_ubicar_sub.id if por_ubicar_sub else 0
                else:
                    subdivision_override = None
                try:
                    subdivision_id = (
                        int(subdivision_override)
                        if subdivision_override is not None
                        else int(request.data.get("subdivision_id"))
                    )
                except (TypeError, ValueError):
                    subdivision_id = 0
                envio_subdivision = (
                    SubDivision.objects.select_related("division__bodega__sucursal")
                    .filter(pk=subdivision_id, division__bodega__sucursal_id=getattr(matriz, "id", None))
                    .first()
                    if matriz is not None
                    else None
                )
                if envio_subdivision is None:
                    return Response(
                        {"detail": "Elige la ubicacion de la matriz donde sumar las unidades."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
            if decision == "sumar_solicitante":
                try:
                    if usar_por_ubicar:
                        por_ubicar_sub = get_por_ubicar_subdivision(inconveniente.envio.sucursal_id)
                        subdivision_id = por_ubicar_sub.id if por_ubicar_sub else 0
                    else:
                        subdivision_id = int(request.data.get("subdivision_id"))
                except (TypeError, ValueError):
                    subdivision_id = 0
                envio_subdivision = (
                    SubDivision.objects.select_related("division")
                    .filter(pk=subdivision_id, division__bodega__sucursal_id=inconveniente.envio.sucursal_id)
                    .first()
                )
                if envio_subdivision is None:
                    return Response(
                        {"detail": "Elige la ubicacion de la sucursal destino donde sumar las unidades."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
        elif inconveniente.estado == ImportacionInconveniente.Estados.RECLAMADO:
            valid_decisions = {"olvidar", "solucion", "corregir_cantidad"}
        else:
            es_sobrante = inconveniente.tipo == ImportacionInconveniente.Tipos.SOBRANTE
            valid_decisions = {"devolver_proveedor", "aceptado"} if es_sobrante else {"aceptado", "reportado_proveedor"}
            valid_decisions.add("corregir_cantidad")
        if decision not in valid_decisions:
            return Response(
                {"detail": f"Debes enviar una decision valida: {' o '.join(sorted(valid_decisions))}."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Corregir cantidad (llegada desde la casa comercial): cuantas
        # llegaron de verdad, con comentario; la diferencia contra lo que se
        # registro se suma (o resta) en la ubicacion escogida.
        cantidad_real = None
        corregir_delta = 0
        corregir_subdivision = None
        if decision == "corregir_cantidad":
            try:
                cantidad_real = int(str(request.data.get("cantidad_real")).strip())
            except (TypeError, ValueError):
                cantidad_real = None
            if cantidad_real is None or cantidad_real < 0:
                return Response(
                    {"detail": "Escribe cuantas unidades llegaron realmente."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if not motivo:
                return Response(
                    {"detail": "Escribe un comentario de por que se corrige la cantidad."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            recibido_actual = (
                int(inconveniente.detalle.cantidad_recibida)
                if inconveniente.detalle_id and inconveniente.detalle.cantidad_recibida is not None
                else int(inconveniente.cantidad_recibida or 0)
            )
            corregir_delta = cantidad_real - recibido_actual
            if corregir_delta:
                try:
                    subdivision_id = int(request.data.get("subdivision_id"))
                except (TypeError, ValueError):
                    subdivision_id = 0
                corregir_subdivision = (
                    SubDivision.objects.select_related("division__bodega__sucursal")
                    .filter(pk=subdivision_id)
                    .first()
                )
                if corregir_subdivision is None:
                    return Response(
                        {
                            "detail": (
                                "Elige la ubicacion donde sumar las unidades."
                                if corregir_delta > 0
                                else "Elige la ubicacion de donde restar las unidades."
                            )
                        },
                        status=status.HTTP_400_BAD_REQUEST,
                    )

        cantidad_prometida = None
        fecha_entrega_prometida = None
        if decision == "solucion":
            try:
                cantidad_prometida = int(request.data.get("cantidad_prometida"))
            except (TypeError, ValueError):
                cantidad_prometida = None
            if not cantidad_prometida or cantidad_prometida <= 0:
                return Response(
                    {"detail": "Debes indicar la cantidad que enviara el proveedor."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            fecha_raw = str(request.data.get("fecha_entrega_prometida") or "").strip()
            try:
                from datetime import date as date_cls
                fecha_entrega_prometida = date_cls.fromisoformat(fecha_raw) if fecha_raw else None
            except ValueError:
                fecha_entrega_prometida = None
            if fecha_entrega_prometida is None:
                return Response(
                    {"detail": "Debes indicar la fecha de entrega acordada con el proveedor."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

        with transaction.atomic():
            inconveniente_locked = (
                ImportacionInconveniente.objects.select_for_update(of=("self",))
                .select_related("importacion", "importacion__casa_comercial", "producto")
                .filter(pk=inconveniente.id)
                .first()
            )
            if inconveniente_locked is None or inconveniente_locked.estado not in estados_accionables:
                return Response(
                    {"detail": "Este inconveniente ya fue resuelto."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            if decision in {"sumar_solicitante", "sumar_origen"}:
                # Aparecieron (en la sucursal destino, o nunca salieron de la
                # matriz): se suman donde se encontraron.
                inv, _ = Inventario.objects.select_for_update().get_or_create(
                    producto_id=inconveniente_locked.producto_id,
                    subdivision_id=envio_subdivision.id,
                    referencia="",
                    defaults={"cantidad": 0},
                )
                Inventario.objects.filter(pk=inv.pk).update(
                    cantidad=F("cantidad") + int(inconveniente_locked.cantidad_diferencia or 0)
                )
                resolucion = (
                    ImportacionInconveniente.Resoluciones.SUMADO_SUCURSAL
                    if decision == "sumar_solicitante"
                    else ImportacionInconveniente.Resoluciones.SUMADO_ORIGEN
                )
                estado_resultado = ImportacionInconveniente.Estados.RESUELTO
                action_label = "sumado_a_sucursal" if decision == "sumar_solicitante" else "sumado_a_origen"
            elif decision == "perdido":
                resolucion = ImportacionInconveniente.Resoluciones.PERDIDO
                estado_resultado = ImportacionInconveniente.Estados.PERDIDO
                action_label = "marcado_como_perdido"
            elif decision == "corregir_cantidad":
                if corregir_delta:
                    inv = (
                        Inventario.objects.select_for_update()
                        .filter(
                            producto_id=inconveniente_locked.producto_id,
                            subdivision_id=corregir_subdivision.id,
                            referencia="",
                        )
                        .first()
                    )
                    if corregir_delta < 0 and (inv is None or int(inv.cantidad or 0) < -corregir_delta):
                        disponible = int(inv.cantidad or 0) if inv else 0
                        return Response(
                            {
                                "detail": (
                                    f"En esa ubicacion solo hay {disponible}: no se pueden restar "
                                    f"{-corregir_delta}. Escoge otra ubicacion."
                                )
                            },
                            status=status.HTTP_400_BAD_REQUEST,
                        )
                    if inv is None:
                        inv = Inventario.objects.create(
                            producto_id=inconveniente_locked.producto_id,
                            subdivision_id=corregir_subdivision.id,
                            referencia="",
                            cantidad=0,
                        )
                    Inventario.objects.filter(pk=inv.pk).update(cantidad=F("cantidad") + corregir_delta)
                if inconveniente_locked.detalle_id:
                    detalle_corr = inconveniente_locked.detalle
                    detalle_corr.cantidad_recibida = cantidad_real
                    detalle_corr.save(update_fields=["cantidad_recibida"])
                recibido_antes = int(inconveniente_locked.cantidad_recibida or 0)
                inconveniente_locked.cantidad_recibida = cantidad_real
                resolucion = ImportacionInconveniente.Resoluciones.CANTIDAD_CORREGIDA
                estado_resultado = ImportacionInconveniente.Estados.RESUELTO
                action_label = "cantidad_corregida"
            elif decision == "reportado_proveedor":
                resolucion = ImportacionInconveniente.Resoluciones.REPORTADO_PROVEEDOR
                estado_resultado = ImportacionInconveniente.Estados.RECLAMADO
                action_label = "reclamado_a_proveedor"
            elif decision == "devolver_proveedor":
                resolucion = ImportacionInconveniente.Resoluciones.DEVOLVER_PROVEEDOR
                estado_resultado = ImportacionInconveniente.Estados.RESUELTO
                action_label = "devuelto_a_proveedor"
            elif decision == "olvidar":
                resolucion = ImportacionInconveniente.Resoluciones.PERDIDO
                estado_resultado = ImportacionInconveniente.Estados.PERDIDO
                action_label = "olvidado"
            elif decision == "solucion":
                resolucion = ImportacionInconveniente.Resoluciones.REPOSICION_ACORDADA
                estado_resultado = ImportacionInconveniente.Estados.RESUELTO
                action_label = "solucion_acordada"
            else:
                resolucion = ImportacionInconveniente.Resoluciones.ACEPTADO
                estado_resultado = ImportacionInconveniente.Estados.RESUELTO
                action_label = "aceptado_sin_cambios"

            inconveniente_locked.estado = estado_resultado
            inconveniente_locked.resolucion = resolucion
            # En los del envio el motivo es la novedad de la recepcion: no se
            # pisa con la nota de la resolucion (esa va al historial).
            if not inconveniente_locked.envio_id or not inconveniente_locked.motivo:
                inconveniente_locked.motivo = motivo
            inconveniente_locked.resuelto_por = request.user
            inconveniente_locked.borrador = {}
            update_fields = ["estado", "resolucion", "motivo", "resuelto_por", "borrador", "updated_at"]
            if decision == "corregir_cantidad":
                update_fields.append("cantidad_recibida")
            if decision == "solucion":
                inconveniente_locked.cantidad_prometida = cantidad_prometida
                inconveniente_locked.fecha_entrega_prometida = fecha_entrega_prometida
                update_fields += ["cantidad_prometida", "fecha_entrega_prometida"]
            inconveniente_locked.save(update_fields=update_fields)

            tipo_label = "faltante" if inconveniente_locked.tipo == ImportacionInconveniente.Tipos.FALTANTE else "sobrante"
            if decision == "sumar_solicitante":
                detail_text = (
                    f"Las {inconveniente_locked.cantidad_diferencia} unidades faltantes aparecieron y se "
                    f"sumaron en {inconveniente_locked.envio.sucursal.nombre} "
                    f"({envio_subdivision.division.nombre} / {envio_subdivision.nombre})."
                )
            elif decision == "sumar_origen":
                detail_text = (
                    f"Las {inconveniente_locked.cantidad_diferencia} unidades nunca salieron de "
                    f"{envio_subdivision.division.bodega.sucursal.nombre}: se sumaron ahi "
                    f"({envio_subdivision.division.nombre} / {envio_subdivision.nombre})."
                )
            elif decision == "corregir_cantidad":
                detail_text = (
                    f"Se corrigio la cantidad que llego: {recibido_antes} -> {cantidad_real} "
                    f"(pedido: {inconveniente_locked.cantidad_esperada})."
                )
                if corregir_delta:
                    ubicacion = (
                        f"{corregir_subdivision.division.bodega.sucursal.nombre} "
                        f"({corregir_subdivision.division.nombre} / {corregir_subdivision.nombre})"
                    )
                    detail_text += (
                        f" Se sumaron {corregir_delta} en {ubicacion}."
                        if corregir_delta > 0
                        else f" Se restaron {-corregir_delta} de {ubicacion}."
                    )
            elif decision == "perdido":
                detail_text = (
                    f"Las {inconveniente_locked.cantidad_diferencia} unidades faltantes del envio se marcaron "
                    "como desaparecidas."
                )
            elif decision == "reportado_proveedor" and inconveniente_locked.envio_id:
                detail_text = (
                    f"Las {inconveniente_locked.cantidad_diferencia} unidades faltantes del envio vinieron de menos "
                    "en la importacion (culpa del proveedor, no del envio): se genero un reclamo al proveedor."
                )
            elif decision == "reportado_proveedor":
                detail_text = (
                    f"Se genero un reclamo al proveedor por el {tipo_label} de "
                    f"{inconveniente_locked.cantidad_diferencia} unidades."
                )
            elif decision == "olvidar":
                detail_text = (
                    f"Se decidio olvidar el proceso; el {tipo_label} de "
                    f"{inconveniente_locked.cantidad_diferencia} unidades queda como perdida."
                )
            elif decision == "solucion":
                detail_text = (
                    f"El proveedor acordo enviar {cantidad_prometida} unidades con fecha de entrega "
                    f"{fecha_entrega_prometida.isoformat()}."
                )
            else:
                detail_text = (
                    f"Se resolvio el {tipo_label} de {inconveniente_locked.cantidad_diferencia} unidades "
                    f"({resolucion})."
                )
            if motivo:
                detail_text = f"{detail_text} Motivo: {motivo}"

            ImportacionInconvenienteHistorial.objects.create(
                inconveniente=inconveniente_locked,
                accion=action_label,
                detalle=detail_text,
                actor=request.user,
            )

            inconveniente_out = (
                ImportacionInconveniente.objects.select_related("importacion", "importacion__casa_comercial", "producto")
                .prefetch_related("historial__actor")
                .filter(pk=inconveniente_locked.id)
                .first()
            )

        return Response(
            {
                "detail": "Inconveniente resuelto correctamente.",
                "inconveniente": self._serialize_importacion_inconveniente(inconveniente_out),
            },
            status=status.HTTP_200_OK,
        )

    def _create_importacion_reminder(
        self, importacion, sucursal_id, user_ids, actor_user, inconvenientes_resumen=None
    ):
        User = get_user_model()
        recipient_users = User.objects.filter(id__in=user_ids, is_active=True)
        recipients = [
            {"id": str(u.pk), "name": f"{u.first_name} {u.last_name}".strip() or u.username}
            for u in recipient_users
        ]
        if not recipients:
            return

        label = f"Importación {importacion.codigo}"
        if sucursal_id is None:
            if inconvenientes_resumen:
                description = (
                    f"La {label} ha sido recibida con inconvenientes de cantidad. "
                    f"{'; '.join(inconvenientes_resumen)}."
                )
            else:
                description = f"La {label} ha sido recibida y está siendo distribuida."
        else:
            description = f"Hay un envío en camino de {label} hacia tu sucursal."
        create_envio_reminder(
            recipients=recipients,
            actor_user=actor_user,
            description=description,
            context_type="importacion",
            context_id=importacion.pk,
            label=label,
            sucursal_id=sucursal_id,
        )

    def _create_envio_admin_reminder(self, envio, admin_ids, actor_user):
        if envio.importacion_id:
            self._create_importacion_reminder(envio.importacion, None, admin_ids, actor_user)
            return
        User = get_user_model()
        recipients = [
            {"id": str(u.pk), "name": f"{u.first_name} {u.last_name}".strip() or u.username}
            for u in User.objects.filter(id__in=admin_ids, is_active=True)
        ]
        create_envio_reminder(
            recipients=recipients,
            actor_user=actor_user,
            description=f"El envío de la {envio.origen_label} a {envio.sucursal.nombre} fue recibido.",
            context_type="entrada",
            context_id=envio.compra_local_id,
            label=envio.origen_label,
            sucursal_id=None,
        )

    @action(detail=False, methods=["post"], url_path="coincidencias")
    def coincidencias(self, request):
        """Coincidencias del catalogo para filas sueltas de una sugerencia
        (producto agregado a mano o sugerencia ya guardada), igual que las de
        una fila del Excel: {casa_comercial_id, rows: [{key, codigo,
        referencia, oem, descripcion}]} -> {rows: [... con fila_excel = key]}.
        """
        casa_comercial_id = request.data.get("casa_comercial_id")
        try:
            casa_comercial_id = int(casa_comercial_id) if casa_comercial_id else None
        except (TypeError, ValueError):
            casa_comercial_id = None
        raw_rows = request.data.get("rows") or []
        if not isinstance(raw_rows, list):
            return Response({"detail": "rows debe ser una lista."}, status=status.HTTP_400_BAD_REQUEST)
        rows = [
            {
                "fila_excel": item.get("key"),
                "codigo": item.get("codigo") or "",
                "referencia": item.get("referencia") or "",
                "oem": item.get("oem") or "",
                "descripcion": item.get("descripcion") or "",
            }
            for item in raw_rows[:2000]
            if isinstance(item, dict)
        ]
        solo = str(request.data.get("solo_coincidencias") or "").lower() in ("1", "true")
        try:
            excluir = int(request.data.get("importacion_id") or 0) or None
        except (TypeError, ValueError):
            excluir = None
        return Response({"rows": _match_rows(
            rows, casa_comercial_id, solo_coincidencias=solo, excluir_importacion_id=excluir,
        )})

    @action(detail=False, methods=["post"], url_path="parse-excel-iniciar")
    def parse_excel_iniciar(self, request):
        file = request.FILES.get("file")
        if not file:
            return Response({"detail": "No se envió ningún archivo."}, status=status.HTTP_400_BAD_REQUEST)
        try:
            file_bytes = file.read()
        except Exception:
            return Response({"detail": "No se pudo leer el archivo."}, status=status.HTTP_400_BAD_REQUEST)
        if not file_bytes:
            return Response({"detail": "El archivo está vacío."}, status=status.HTTP_400_BAD_REQUEST)

        try:
            casa_comercial_id = int(request.data.get("casa_comercial_id") or 0) or None
        except (ValueError, TypeError):
            casa_comercial_id = None

        job = ImportacionExcelJob.objects.create(
            creado_por=request.user if request.user.is_authenticated else None,
        )
        thread = threading.Thread(
            target=_run_parse_excel_job,
            args=(job.id, file_bytes, casa_comercial_id),
            daemon=True,
        )
        thread.start()
        return Response({"job_id": str(job.id)}, status=status.HTTP_202_ACCEPTED)

    @action(detail=False, methods=["get"], url_path=r"parse-excel-estado/(?P<job_id>[0-9a-fA-F-]+)")
    def parse_excel_estado(self, request, job_id=None):
        try:
            job = ImportacionExcelJob.objects.get(pk=job_id)
        except (ImportacionExcelJob.DoesNotExist, DjangoValidationError):
            return Response({"detail": "No se encontró el proceso solicitado."}, status=status.HTTP_404_NOT_FOUND)

        payload = {"job_id": str(job.id), "estado": job.estado, "progreso": job.progreso}
        if job.estado == ImportacionExcelJob.ESTADO_LISTO:
            resultado = job.resultado or {}
            payload["rows"] = resultado.get("rows", [])
            payload["total"] = resultado.get("total", 0)
        elif job.estado == ImportacionExcelJob.ESTADO_ERROR:
            payload["detail"] = job.error or "No se pudo procesar el archivo."
        return Response(payload, status=status.HTTP_200_OK)

    @action(detail=False, methods=["get"], url_path="envios-pendientes")
    def envios_pendientes(self, request):
        if is_app_admin(request.user):
            qs = ImportacionEnvio.objects.filter(estado=ImportacionEnvio.ESTADO_PENDIENTE)
        else:
            allowed_ids = get_readable_sucursal_ids(
                request.user, RolPermiso.Modulos.MOVIMIENTOS_ENTRADAS
            )
            if allowed_ids is None:
                qs = ImportacionEnvio.objects.filter(estado=ImportacionEnvio.ESTADO_PENDIENTE)
            elif not allowed_ids:
                qs = ImportacionEnvio.objects.none()
            else:
                qs = ImportacionEnvio.objects.filter(
                    estado=ImportacionEnvio.ESTADO_PENDIENTE,
                    sucursal_id__in=allowed_ids,
                )

        # Ya se confirmo que llego: se guarda desde "Por guardar".
        qs = qs.filter(llegada_confirmada_en__isnull=True)
        qs = qs.select_related("importacion", "compra_local", "sucursal").prefetch_related(
            "detalles__producto"
        ).order_by("-fecha", "-id")

        payload = []
        for envio in qs:
            detalles_payload = [
                {
                    "detalle_id": int(d.id),
                    "producto_id": int(d.producto_id),
                    "producto_codigo": str(getattr(d.producto, "codigo", "") or "").strip(),
                    "producto_nombre": str(getattr(d.producto, "nombre", "") or "").strip(),
                    "cantidad_enviada": int(d.cantidad or 0),
                    "valor": 0,
                }
                for d in envio.detalles.all()
            ]
            payload.append({
                "id": int(envio.id),
                "envio_id": int(envio.id),
                "no_documento": envio.documento,
                "fecha": envio.fecha,
                "sucursal_solicitante_id": int(envio.sucursal_id),
                "sucursal_solicitante": str(getattr(envio.sucursal, "nombre", "") or "").strip(),
                "sucursal_proveedora_id": None,
                "sucursal_proveedora": "Compra local" if envio.compra_local_id else "Importación",
                "movimiento_salida_id": None,
                "movimiento_entrada_id": None,
                "estado_entrada": "Pendiente",
                "descripcion": f"Envío de {envio.origen_label}",
                "detalles": detalles_payload,
                "inconvenientes_pendientes": 0,
                "borrador_recepcion": envio.borrador_recepcion or {},
                "recepcion_progreso": (envio.recepcion_progreso, envio.sucursal_id),
                "_source": "importacion",
            })

        # Avance de todos los envios de una vez (antes 2 consultas por envio).
        for row, progreso in zip(payload, serialize_progress_many([row["recepcion_progreso"] for row in payload])):
            row["recepcion_progreso"] = progreso

        attach_product_search([detalle for row in payload for detalle in row.get("detalles", [])])
        return Response(payload, status=status.HTTP_200_OK)

    def _get_pending_envio_for_user(self, request, envio_id, *, lock=False):
        queryset = ImportacionEnvio.objects.filter(pk=envio_id, estado=ImportacionEnvio.ESTADO_PENDIENTE)
        if lock:
            queryset = queryset.select_for_update()
        envio = queryset.first()
        if envio is None:
            return None, Response(
                {"detail": "Envío no encontrado o ya recibido."},
                status=status.HTTP_404_NOT_FOUND,
            )
        if not is_app_admin(request.user):
            allowed_ids = get_readable_sucursal_ids(
                request.user, RolPermiso.Modulos.MOVIMIENTOS_ENTRADAS
            )
            if allowed_ids is not None and int(envio.sucursal_id) not in set(allowed_ids):
                return None, Response(
                    {"detail": "Envío no encontrado o ya recibido."},
                    status=status.HTTP_404_NOT_FOUND,
                )
        return envio, None

    @staticmethod
    def _sent_by_product(envio):
        return sent_by_product(envio)

    def _confirmar_llegada(self, envio, user):
        """Todo lo enviado entra al stock de la sucursal en POR UBICAR."""
        sent = self._sent_by_product(envio)
        recibido = received_by_product(envio.recepcion_progreso)
        items = [
            {"producto_id": pid, "cantidad": qty - int(recibido.get(pid, 0))}
            for pid, qty in sent.items()
            if qty - int(recibido.get(pid, 0)) > 0
        ]
        if items:
            envio.recepcion_progreso = receive_items(
                progress=envio.recepcion_progreso,
                sucursal_id=envio.sucursal_id,
                items=items,
                sent_by_product=sent,
            )
        envio.llegada_confirmada_en = timezone.now()
        envio.llegada_confirmada_por = user
        envio.save(update_fields=["llegada_confirmada_en", "llegada_confirmada_por", "recepcion_progreso"])

    @action(detail=False, methods=["post"], url_path=r"envios/(?P<envio_id>\d+)/confirmar-llegada")
    def confirmar_llegada_envio(self, request, envio_id=None):
        """Paso 1 de la recepcion: el envio llego. Todo lo enviado entra al
        stock de la sucursal en POR UBICAR (entre parentesis en el inventario)
        y ya se puede vender sin esperar a contarlo. Despues, en "Por ubicar",
        se cuenta lo que queda y se guarda en su ubicacion."""
        with transaction.atomic():
            envio, error = self._get_pending_envio_for_user(request, envio_id, lock=True)
            if error is not None:
                return error
            if not envio.llegada_confirmada_en:
                try:
                    self._confirmar_llegada(envio, request.user)
                except RecepcionError as exc:
                    transaction.set_rollback(True)
                    return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        return Response({"llegada_confirmada_en": envio.llegada_confirmada_en}, status=status.HTTP_200_OK)

    @action(detail=True, methods=["get"], url_path="ubicaciones")
    def ubicaciones(self, request, pk=None):
        """Donde se guardo cada producto de la importacion en cada sucursal
        (para el Excel de importadas): lo registrado al guardar desde "Por
        ubicar"; si no hay registro (envios anteriores), las ubicaciones
        actuales del producto en esa sucursal (sin POR UBICAR/TEMPORAL).
        Respuesta: {"productos": {producto_id: [{sucursal_id, sucursal_nombre,
        ubicacion, cantidad}]}}"""
        from inventario.models import Inventario, SubDivision
        from inventario.por_ubicar import is_special_subdivision, normalize_progress

        instance = self.get_object()
        envios = list(instance.envios.select_related("sucursal").prefetch_related("detalles"))
        registrado = {}  # (sucursal_id, producto_id) -> {subdivision_id: cantidad}
        for envio in envios:
            for pid, entry in normalize_progress(envio.recepcion_progreso).items():
                for sub_id, qty in (entry.get("ubicaciones") or {}).items():
                    bucket = registrado.setdefault((envio.sucursal_id, int(pid)), {})
                    bucket[int(sub_id)] = bucket.get(int(sub_id), 0) + int(qty)
        pares = {(envio.sucursal_id, int(det.producto_id)) for envio in envios for det in envio.detalles.all()}
        sucursales = {envio.sucursal_id: envio.sucursal.nombre for envio in envios}
        sub_ids = {sub for bucket in registrado.values() for sub in bucket}
        actuales = {}
        faltan = {par for par in pares if par not in registrado}
        if faltan:
            for inv in (
                Inventario.objects.filter(
                    producto_id__in={pid for _, pid in faltan},
                    subdivision__division__bodega__sucursal_id__in={sid for sid, _ in faltan},
                    cantidad__gt=0,
                )
                .select_related("subdivision__division__bodega")
                .order_by("id")
            ):
                par = (inv.subdivision.division.bodega.sucursal_id, inv.producto_id)
                if par not in faltan or is_special_subdivision(inv.subdivision):
                    continue
                bucket = actuales.setdefault(par, {})
                bucket[inv.subdivision_id] = bucket.get(inv.subdivision_id, 0) + int(inv.cantidad or 0)
                sub_ids.add(inv.subdivision_id)
        etiquetas = {
            sub.id: f"{sub.division.nombre}:{sub.nombre}"
            for sub in SubDivision.objects.filter(id__in=sub_ids).select_related("division")
        }
        productos = {}
        for (sucursal_id, pid), bucket in {**actuales, **registrado}.items():
            for sub_id, qty in bucket.items():
                productos.setdefault(str(pid), []).append(
                    {
                        "sucursal_id": sucursal_id,
                        "sucursal_nombre": sucursales.get(sucursal_id, ""),
                        "ubicacion": etiquetas.get(sub_id, ""),
                        "cantidad": qty,
                    }
                )
        return Response({"productos": productos})

    @action(detail=False, methods=["post"], url_path=r"envios/(?P<envio_id>\d+)/terminar-conteo")
    def terminar_conteo_envio(self, request, envio_id=None):
        """Cierra un envio que ya llego: lo que sigue en POR UBICAR por este
        envio (no se vendio ni se encontro al contar) es faltante. Se quita del
        stock y queda en Inconvenientes con el detalle (enviados, vendidos antes
        de contar, contados) para decidir si se perdio en el envio o si vino
        de menos del proveedor (reclamo)."""
        with transaction.atomic():
            envio, error = self._get_pending_envio_for_user(request, envio_id, lock=True)
            if error is not None:
                return error
            if not envio.llegada_confirmada_en:
                transaction.set_rollback(True)
                return Response(
                    {"detail": "Primero confirma la llegada del envio."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            faltantes = finish_envio_count(envio, actor=request.user)

        User = get_user_model()
        admin_ids = [u.pk for u in User.objects.filter(is_active=True) if is_app_admin(u)]
        if admin_ids:
            self._create_envio_admin_reminder(envio, admin_ids, request.user)

        return Response(
            {
                "detail": (
                    f"Envio terminado con {len(faltantes)} producto(s) faltante(s): quedaron en Inconvenientes."
                    if faltantes
                    else "Envio terminado: todo contado."
                ),
                "faltantes": len(faltantes),
            },
            status=status.HTTP_200_OK,
        )

    @action(detail=False, methods=["post"], url_path=r"envios/(?P<envio_id>\d+)/faltante-producto")
    def faltante_producto_envio(self, request, envio_id=None):
        """Por ubicar: al marcar el check con menos de lo que quedaba, lo que
        no se encontro de ESE producto sale del stock (POR UBICAR) y queda de
        una vez como faltante en Inconvenientes. Body: {producto_id}."""
        try:
            pid = int(request.data.get("producto_id"))
        except (TypeError, ValueError):
            return Response({"detail": "Falta el producto."}, status=status.HTTP_400_BAD_REQUEST)
        with transaction.atomic():
            envio, error = self._get_pending_envio_for_user(request, envio_id, lock=True)
            if error is not None:
                return error
            if not envio.llegada_confirmada_en:
                transaction.set_rollback(True)
                return Response({"detail": "Primero confirma la llegada del envio."}, status=status.HTTP_400_BAD_REQUEST)
            progreso = normalize_progress(envio.recepcion_progreso)
            entry = progreso.get(str(pid))
            enviado = int(sent_by_product(envio).get(pid, 0))
            if entry is None or not enviado:
                transaction.set_rollback(True)
                return Response({"detail": "Ese producto no es de este envio."}, status=status.HTTP_400_BAD_REQUEST)
            pendiente = int((serialize_progress(progreso, envio.sucursal_id).get(str(pid)) or {}).get("pendiente_guardar") or 0)
            vendidos = max(0, entry["por_ubicar"] - pendiente)
            guardados = max(0, entry["recibido"] - entry["por_ubicar"])
            por_ubicar_sub = get_por_ubicar_subdivision(envio.sucursal_id, create=False)
            faltan = take_stock(por_ubicar_sub.id, pid, pendiente) if pendiente and por_ubicar_sub is not None else 0
            entry["recibido"] = max(0, entry["recibido"] - faltan)
            entry["por_ubicar"] = 0
            envio.recepcion_progreso = progreso
            envio.save(update_fields=["recepcion_progreso"])
            creados = []
            if faltan:
                creados = create_envio_shortage_issues(
                    envio,
                    received_by_product(progreso),
                    actor=request.user,
                    novedades={
                        pid: (
                            f"Al contar no se encontraron {faltan}: enviados {enviado}, "
                            f"vendidos antes de contar {vendidos}, contados y guardados {guardados}."
                        )
                    },
                )
            from inventario.models import BorradorUbicacionPorUbicar

            BorradorUbicacionPorUbicar.objects.filter(envio_id=envio.id, producto_id=pid).delete()
        return Response(
            {"faltante": faltan, "inconvenientes": len(creados)},
            status=status.HTTP_200_OK,
        )

    @action(detail=False, methods=["post"], url_path=r"envios/(?P<envio_id>\d+)/sobrante-producto")
    def sobrante_producto_envio(self, request, envio_id=None):
        """Por ubicar: al marcar el check con MAS de lo que quedaba, lo de mas
        de ESE producto entra al inventario en la(s) ubicacion(es) escogida(s)
        y queda de una vez como sobrante en Inconvenientes.
        Body: {producto_id, items: [{subdivision_id, cantidad}]} (solo el extra)."""
        from inventario.ajustes import registrar_ajuste_inventario
        from inventario.por_ubicar import _record_location, _validated_subdivision

        try:
            pid = int(request.data.get("producto_id"))
        except (TypeError, ValueError):
            return Response({"detail": "Falta el producto."}, status=status.HTTP_400_BAD_REQUEST)
        items = request.data.get("items")
        if not isinstance(items, list) or not items:
            return Response({"detail": "Indica donde se guarda lo que sobra."}, status=status.HTTP_400_BAD_REQUEST)
        with transaction.atomic():
            envio, error = self._get_pending_envio_for_user(request, envio_id, lock=True)
            if error is not None:
                return error
            if not envio.llegada_confirmada_en:
                transaction.set_rollback(True)
                return Response({"detail": "Primero confirma la llegada del envio."}, status=status.HTTP_400_BAD_REQUEST)
            progreso = normalize_progress(envio.recepcion_progreso)
            entry = progreso.get(str(pid))
            enviado = int(sent_by_product(envio).get(pid, 0))
            if entry is None or not enviado:
                transaction.set_rollback(True)
                return Response({"detail": "Ese producto no es de este envio."}, status=status.HTTP_400_BAD_REQUEST)
            planned = []
            for raw in items:
                try:
                    cantidad = int(raw.get("cantidad"))
                except (AttributeError, TypeError, ValueError):
                    cantidad = 0
                destino = _validated_subdivision(raw.get("subdivision_id") if isinstance(raw, dict) else None, envio.sucursal_id)
                if cantidad <= 0 or destino is None:
                    transaction.set_rollback(True)
                    return Response({"detail": "Cantidad o ubicacion no valida."}, status=status.HTTP_400_BAD_REQUEST)
                planned.append((destino, cantidad))
            extra = sum(cantidad for _, cantidad in planned)
            for destino, cantidad in planned:
                add_stock(destino.id, pid, cantidad)
                _record_location(entry, destino.id, cantidad)
            entry["recibido"] += extra
            envio.recepcion_progreso = progreso
            envio.save(update_fields=["recepcion_progreso"])
            sucursal_nombre = str(getattr(envio.sucursal, "nombre", "") or "").strip() or f"sucursal {envio.sucursal_id}"
            detalle_imp = (
                envio.importacion.detalles.filter(producto_id=pid).first() if envio.importacion_id else None
            )
            inconveniente = ImportacionInconveniente.objects.create(
                importacion_id=envio.importacion_id,
                compra_local_id=envio.compra_local_id,
                envio=envio,
                detalle=detalle_imp,
                producto_id=pid,
                tipo=ImportacionInconveniente.Tipos.SOBRANTE,
                cantidad_esperada=enviado,
                cantidad_recibida=enviado + extra,
                cantidad_diferencia=extra,
                estado=ImportacionInconveniente.Estados.PENDIENTE,
                motivo=f"Sobrante al contar en {sucursal_nombre} (envio #{int(envio.id)}): se contaron {extra} de mas.",
                creado_por=request.user,
            )
            ImportacionInconvenienteHistorial.objects.create(
                inconveniente=inconveniente,
                accion="detectado",
                detalle=(
                    f"Sobrante de {extra} unidades al contar el envio en {sucursal_nombre}. "
                    f"Enviado: {enviado}, contado: {enviado + extra}."
                ),
                actor=request.user,
            )
            registrar_ajuste_inventario(
                producto_id=pid,
                sucursal_id=envio.sucursal_id,
                diferencia=extra,
                motivo=f"Sobrante al contar el envio {envio.documento}",
                usuario=request.user,
            )
        return Response({"sobrante": extra, "inconveniente_id": inconveniente.id}, status=status.HTTP_200_OK)

    @action(detail=False, methods=["post"], url_path=r"envios/(?P<envio_id>\d+)/recibir-parcial")
    def recibir_parcial_envio(self, request, envio_id=None):
        """Recibe por partes: lo marcado entra ya al stock (en su ubicacion o
        en POR UBICAR) y se puede vender aunque falte guardarlo."""
        with transaction.atomic():
            envio, error = self._get_pending_envio_for_user(request, envio_id, lock=True)
            if error is not None:
                return error
            sent = {
                int(row["producto_id"]): int(row["cantidad"] or 0)
                for row in envio.detalles.values("producto_id", "cantidad")
            }
            try:
                progreso = receive_items(
                    progress=envio.recepcion_progreso,
                    sucursal_id=envio.sucursal_id,
                    items=request.data.get("items"),
                    sent_by_product=sent,
                )
            except RecepcionDesactualizada as exc:
                # Peticion repetida o vieja: no se suma nada y se devuelve el
                # avance real para que la pantalla se ponga al dia.
                # Se lee antes de marcar el rollback (despues ya no se puede consultar).
                progreso_actual = serialize_progress(envio.recepcion_progreso, envio.sucursal_id)
                transaction.set_rollback(True)
                return Response(
                    {
                        "detail": str(exc),
                        "desactualizada": True,
                        "recepcion_progreso": progreso_actual,
                    },
                    status=status.HTTP_409_CONFLICT,
                )
            except RecepcionError as exc:
                transaction.set_rollback(True)
                return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
            envio.recepcion_progreso = progreso
            envio.save(update_fields=["recepcion_progreso"])
        return Response(
            {"recepcion_progreso": serialize_progress(progreso, envio.sucursal_id)},
            status=status.HTTP_200_OK,
        )

    @action(detail=False, methods=["post"], url_path=r"envios/(?P<envio_id>\d+)/guardar-ubicaciones")
    def guardar_ubicaciones_envio(self, request, envio_id=None):
        """Mueve desde POR UBICAR a la ubicacion definitiva lo ya recibido."""
        with transaction.atomic():
            envio, error = self._get_pending_envio_for_user(request, envio_id, lock=True)
            if error is not None:
                return error
            try:
                progreso, _moved = store_items(
                    progress=envio.recepcion_progreso,
                    sucursal_id=envio.sucursal_id,
                    items=request.data.get("items"),
                )
            except RecepcionError as exc:
                transaction.set_rollback(True)
                return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
            envio.recepcion_progreso = progreso
            envio.save(update_fields=["recepcion_progreso"])
            # Ya se guardo: lo escogido en borrador ("Por ubicar") se limpia.
            from inventario.models import BorradorUbicacionPorUbicar

            BorradorUbicacionPorUbicar.objects.filter(
                envio_id=envio.id, producto_id__in=[int(pid) for pid in _moved.keys()]
            ).delete()
        return Response(
            {"recepcion_progreso": serialize_progress(progreso, envio.sucursal_id)},
            status=status.HTTP_200_OK,
        )

    @action(detail=False, methods=["patch"], url_path=r"envios/(?P<envio_id>\d+)/borrador-recepcion")
    def guardar_borrador_recepcion_envio(self, request, envio_id=None):
        envio = ImportacionEnvio.objects.filter(
            pk=envio_id, estado=ImportacionEnvio.ESTADO_PENDIENTE
        ).first()
        if envio is None:
            return Response(
                {"detail": "Envío no encontrado o ya recibido."},
                status=status.HTTP_404_NOT_FOUND,
            )
        if not is_app_admin(request.user):
            allowed_ids = get_readable_sucursal_ids(
                request.user, RolPermiso.Modulos.MOVIMIENTOS_ENTRADAS
            )
            if allowed_ids is not None and int(envio.sucursal_id) not in set(allowed_ids):
                return Response(
                    {"detail": "Envío no encontrado o ya recibido."},
                    status=status.HTTP_404_NOT_FOUND,
                )

        items = request.data.get("items")
        if not isinstance(items, dict):
            return Response(
                {"detail": "Se esperaba un objeto en `items`."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        def _to_int(value):
            try:
                return int(value)
            except (TypeError, ValueError):
                return None

        borrador = {}
        for producto_id, data in items.items():
            if not isinstance(data, dict):
                continue
            qty = _to_int(data.get("cantidad_recibida"))
            ubicaciones = []
            for loc in data.get("ubicaciones") or []:
                if not isinstance(loc, dict):
                    continue
                subdivision_id = _to_int(loc.get("subdivision_id"))
                cantidad = _to_int(loc.get("cantidad"))
                if subdivision_id and cantidad is not None:
                    ubicaciones.append({"subdivision_id": subdivision_id, "cantidad": max(0, cantidad)})
            borrador[str(producto_id)] = {
                "cantidad_recibida": max(0, qty) if qty is not None else None,
                "recepcion_revisada": bool(data.get("recepcion_revisada", False)),
                "novedad": str(data.get("novedad") or "").strip(),
                "ubicaciones": ubicaciones,
            }

        # Nota general del envio ("hay una novedad general" + texto): tambien
        # va al servidor, no solo las filas. Se guarda bajo "__meta__", que no
        # choca con los ids de producto.
        if "nota_general" in request.data or "tiene_novedad_general" in request.data:
            borrador["__meta__"] = {
                "tiene_novedad_general": bool(request.data.get("tiene_novedad_general")),
                "nota_general": str(request.data.get("nota_general") or ""),
            }

        envio.borrador_recepcion = borrador
        envio.save(update_fields=["borrador_recepcion"])
        return Response({"ok": True}, status=status.HTTP_200_OK)

    @transaction.atomic
    @action(detail=False, methods=["post"], url_path=r"envios/(?P<envio_id>\d+)/confirmar-recepcion")
    def confirmar_recepcion_envio(self, request, envio_id=None):
        try:
            envio = (
                ImportacionEnvio.objects.select_related("importacion", "compra_local", "sucursal")
                .prefetch_related("detalles__producto")
                .get(pk=envio_id, estado=ImportacionEnvio.ESTADO_PENDIENTE)
            )
        except ImportacionEnvio.DoesNotExist:
            return Response(
                {"detail": "Envío no encontrado o ya recibido."},
                status=status.HTTP_404_NOT_FOUND,
            )

        items = request.data.get("items")
        if not isinstance(items, list) or not items:
            return Response(
                {"detail": "Debes enviar la lista de productos en `items`."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        detalles_by_producto = {int(d.producto_id): d for d in envio.detalles.all()}
        seen_product_ids = set()
        for raw_item in items:
            try:
                product_id = int(raw_item.get("producto_id"))
            except (TypeError, ValueError):
                return Response(
                    {"detail": "Cada item debe tener producto_id válido."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if product_id in seen_product_ids:
                return Response(
                    {"detail": "No puedes repetir el mismo producto."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            seen_product_ids.add(product_id)
            if product_id not in detalles_by_producto:
                return Response(
                    {"detail": f"El producto {product_id} no pertenece a este envío."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            # El envio a la sucursal sale de lo ya recibido de la importacion:
            # recibir mas de lo enviado duplicaria stock.
            detalle = detalles_by_producto[product_id]
            try:
                cantidad_recibida = int(raw_item.get("cantidad_recibida") or 0)
            except (TypeError, ValueError):
                cantidad_recibida = -1
            if cantidad_recibida < 0:
                return Response(
                    {"detail": f"La cantidad recibida del producto {product_id} no es valida."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if cantidad_recibida > int(detalle.cantidad or 0):
                return Response(
                    {
                        "detail": (
                            f"No se puede recibir mas de lo enviado del producto "
                            f"{getattr(detalle.producto, 'codigo', product_id)}: se enviaron "
                            f"{int(detalle.cantidad or 0)} y se intento recibir {cantidad_recibida}."
                        )
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )

        with transaction.atomic():
            envio_locked = ImportacionEnvio.objects.select_for_update().get(pk=envio.pk)
            if envio_locked.estado != ImportacionEnvio.ESTADO_PENDIENTE:
                return Response(
                    {"detail": "El envío ya fue recibido.", "ya_registrada": True},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            # Proceso en dos pasos: cerrar la recepcion ("llego") ya no exige
            # haber guardado lo de POR UBICAR; eso se hace despues en "Por guardar".
            # Lo recibido por partes ya esta en el stock: solo se suma la diferencia.
            ya_recibido_por_producto = received_by_product(envio_locked.recepcion_progreso)
            # Total recibido por producto (para los faltantes); lo que no vino
            # en `items` cuenta con lo ya recibido por partes.
            recibido_total_por_producto = dict(ya_recibido_por_producto)
            novedad_por_producto = {}

            for raw_item in items:
                product_id = int(raw_item.get("producto_id"))
                cantidad_recibida = int(raw_item.get("cantidad_recibida") or 0)
                recibido_total_por_producto[product_id] = cantidad_recibida
                novedad_por_producto[product_id] = str(raw_item.get("novedad") or "").strip()
                ya_recibido = int(ya_recibido_por_producto.get(product_id, 0))
                if cantidad_recibida < ya_recibido:
                    transaction.set_rollback(True)
                    return Response(
                        {
                            "detail": (
                                f"La cantidad recibida del producto {product_id} no puede ser menor "
                                f"a lo que ya se recibio ({ya_recibido})."
                            )
                        },
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                cantidad_recibida -= ya_recibido
                ubicaciones_raw = raw_item.get("ubicaciones") or []
                if ya_recibido and cantidad_recibida <= 0:
                    ubicaciones_raw = []

                ubicado = 0
                if isinstance(ubicaciones_raw, list) and ubicaciones_raw:
                    for ub in ubicaciones_raw:
                        subdivision_id = int(ub.get("subdivision_id") or 0)
                        qty = int(ub.get("cantidad") or 0)
                        if subdivision_id and qty > 0:
                            inv, _ = Inventario.objects.get_or_create(
                                producto_id=product_id,
                                subdivision_id=subdivision_id,
                                referencia="",
                                defaults={"cantidad": 0},
                            )
                            Inventario.objects.filter(pk=inv.pk).update(cantidad=F("cantidad") + qty)
                            ubicado += qty
                # Lo que no se ubico entra a POR UBICAR (paso 1 "llego"); antes
                # iba a la primera subdivision cualquiera de la sucursal, o se
                # perdia si las ubicaciones sumaban menos.
                resto = cantidad_recibida - ubicado
                if resto > 0:
                    por_ubicar_sub = get_por_ubicar_subdivision(envio.sucursal_id)
                    if por_ubicar_sub is None:
                        transaction.set_rollback(True)
                        return Response(
                            {"detail": "La sucursal de destino no tiene bodegas para recibir."},
                            status=status.HTTP_400_BAD_REQUEST,
                        )
                    add_stock(por_ubicar_sub.id, product_id, resto)

            envio_locked.estado = ImportacionEnvio.ESTADO_RECIBIDO
            envio_locked.fecha_recepcion = timezone.localdate()
            envio_locked.recibido_por = request.user
            envio_locked.save(update_fields=["estado", "fecha_recepcion", "recibido_por"])
            cerrar_movimientos_envio(envio_locked, recibido_total_por_producto)

            # Lo que llego de menos a la sucursal queda como inconveniente
            # (antes solo se sumaba al stock y el faltante no aparecia en
            # Inconvenientes).
            faltantes = create_envio_shortage_issues(
                envio_locked,
                recibido_total_por_producto,
                actor=request.user,
                novedades=novedad_por_producto,
            )

            # El precio ya se aplico al catalogo al aceptar la importacion (ver
            # ImportacionViewSet.importar) -- no se vuelve a tocar aqui para no
            # pisar un ajuste manual de precio hecho despues de aceptarla y
            # antes de que la sucursal confirme su envio.

        User = get_user_model()
        admin_ids = [u.pk for u in User.objects.filter(is_active=True) if is_app_admin(u)]
        if admin_ids:
            self._create_envio_admin_reminder(envio, admin_ids, request.user)

        return Response(
            {
                "detail": (
                    f"Recepción registrada con {len(faltantes)} producto(s) faltante(s): quedaron en Inconvenientes."
                    if faltantes
                    else "Recepción registrada correctamente."
                ),
                "recordatorio_enviado": bool(admin_ids),
                "faltantes": len(faltantes),
            },
            status=status.HTTP_200_OK,
        )

    def perform_destroy(self, instance):
        if instance.estado not in (Importacion.ESTADO_BORRADOR, Importacion.ESTADO_COTIZACION, Importacion.ESTADO_CONFIRMACION):
            from rest_framework.exceptions import ValidationError
            raise ValidationError("Solo se pueden eliminar importaciones en estado borrador, cotización o confirmación.")
        instance.delete()

    @transaction.atomic
    @action(detail=True, methods=["patch"], url_path=r"detalles/(?P<detalle_id>\d+)")
    def patch_detalle(self, request, pk=None, detalle_id=None):
        instance = self.get_object()
        try:
            detalle = instance.detalles.get(pk=detalle_id)
        except ImportacionDetalle.DoesNotExist:
            return Response({"detail": "Detalle no encontrado."}, status=status.HTTP_404_NOT_FOUND)
        producto_id = request.data.get("producto_id")
        if producto_id is not None:
            try:
                producto = Producto.objects.get(pk=producto_id)
            except Producto.DoesNotExist:
                return Response({"detail": "Producto no encontrado."}, status=status.HTTP_404_NOT_FOUND)
            detalle.producto = producto
            detalle.save(update_fields=["producto"])
            # Si el producto se acaba de crear en el paso "completar datos" de
            # marcar llegada, se marca como generado por esta importación para
            # poder resaltarlo en amarillo en los demás pasos.
            if request.data.get("nuevo") and producto.creado_desde_importacion_id is None:
                producto.creado_desde_importacion = instance
                producto.save(update_fields=["creado_desde_importacion"])
        if "referencia" in request.data:
            # Cual de las referencias del producto se importa en esta fila
            # (en camino tambien se puede escoger); ya importada no cambia.
            if instance.estado == Importacion.ESTADO_IMPORTADA:
                return Response(
                    {"detail": "La importación ya está importada: no se puede cambiar la referencia."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            detalle.referencia = str(request.data.get("referencia") or "").strip()[:500]
            detalle.save(update_fields=["referencia"])
        if "nombre" in request.data:
            # Descripcion de un producto nuevo (sin catalogo): se escoge de las
            # coincidencias o se escribe (tambien en camino). La de un producto
            # del catalogo es la del catalogo; ya importada no cambia.
            if instance.estado == Importacion.ESTADO_IMPORTADA:
                return Response(
                    {"detail": "La importación ya está importada: no se puede cambiar la descripción."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            nombre = str(request.data.get("nombre") or "").strip()
            if not nombre:
                return Response({"detail": "Escribe la descripción."}, status=status.HTTP_400_BAD_REQUEST)
            if detalle.producto_id:
                # Producto del catalogo: la descripcion es su nombre en el
                # catalogo (se cambia ahi, para todos los modulos).
                producto = detalle.producto
                max_len = Producto._meta.get_field("nombre").max_length or 255
                producto.nombre = nombre[:max_len]
                producto.save(update_fields=["nombre", "actualizado_en"])
            else:
                detalle.nombre = nombre[:255]
                detalle.save(update_fields=["nombre"])
        serializer = ImportacionDetalleSerializer(detalle)
        return Response(serializer.data)

    @action(detail=False, methods=["get"], url_path="next-code")
    def next_code(self, request):
        from casa_comercial.models import CasaComercial
        casa_id = request.query_params.get("casa_id")
        casa = None
        if casa_id:
            try:
                casa = CasaComercial.objects.get(pk=casa_id)
            except CasaComercial.DoesNotExist:
                pass
        return Response({"codigo": generate_next_importacion_code(casa)}, status=status.HTTP_200_OK)
