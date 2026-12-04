import re
import uuid

from django.db import transaction
from django.db.models import CharField, Count, F, Q, Sum, Value
from django.db.models.functions import Coalesce, Concat
from django.utils import timezone
from django.utils.dateparse import parse_date
from rest_framework import filters, status, viewsets
from rest_framework.decorators import action
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response

from core.table_filters import apply_column_filters, parse_column_filters
from casa_comercial.models import CasaComercial
from inventario.models import Inventario, Sucursal
from productos.models import OEM, Producto
from usuarios.models import RolPermiso
from usuarios.permissions import ClientesModulePermission, SolicitudesModulePermission
from usuarios.sucursal_scope import apply_sucursal_scope, ensure_sucursal_allowed

from .models import Cliente, OEMProductoSolicitado, ProductoSolicitado, RevisionReferencia, Solicitud
from .serializers import (
    ClienteSerializer,
    ClienteLiteSerializer,
    OEMProductoSolicitadoSerializer,
    ProductoSolicitadoSerializer,
    RevisionReferenciaSerializer,
    SolicitudSerializer,
)


class ClienteViewSet(viewsets.ModelViewSet):
    queryset = Cliente.objects.all().order_by("-id")
    serializer_class = ClienteSerializer
    permission_classes = [IsAuthenticated, ClientesModulePermission]
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]
    search_fields = ["nombres", "apellidos", "correo", "telefono", "cedula_ruc", "direccion"]
    ordering_fields = [
        "nombres",
        "apellidos",
        "correo",
        "telefono",
        "cedula_ruc",
        "direccion",
        "autos_count_backend",
    ]

    def get_queryset(self):
        # prefetch_related evita una consulta de autos por cada cliente de la pagina.
        queryset = (
            super()
            .get_queryset()
            .prefetch_related("autos")
            .annotate(autos_count_backend=Count("autos", distinct=True))
        )
        params = self.request.query_params

        nombres = (params.get("nombres") or "").strip()
        if nombres:
            queryset = queryset.filter(nombres__icontains=nombres)

        apellidos = (params.get("apellidos") or "").strip()
        if apellidos:
            queryset = queryset.filter(apellidos__icontains=apellidos)

        cedula_ruc = (params.get("cedula_ruc") or "").strip()
        if cedula_ruc:
            queryset = queryset.filter(cedula_ruc__icontains=cedula_ruc)

        correo = (params.get("correo") or "").strip()
        if correo:
            queryset = queryset.filter(correo__icontains=correo)

        telefono = (params.get("telefono") or "").strip()
        if telefono:
            queryset = queryset.filter(telefono__icontains=telefono)

        direccion = (params.get("direccion") or "").strip()
        if direccion:
            queryset = queryset.filter(direccion__icontains=direccion)

        queryset = apply_column_filters(
            queryset,
            parse_column_filters(params.get("column_filters")),
            {
                "nombres": "nombres",
                "apellidos": "apellidos",
                "cedula_ruc": "cedula_ruc",
                "correo": "correo",
                "telefono": "telefono",
                "direccion": "direccion",
                "autos_count": {"lookup": "autos_count_backend", "type": "number"},
            },
        )

        return queryset

    def destroy(self, request, *args, **kwargs):
        instance = self.get_object()
        linked_entities = []

        if instance.autos.exists():
            linked_entities.append("autos")
        if instance.solicitudes.exists():
            linked_entities.append("solicitudes")

        if linked_entities:
            joined_entities = " y ".join(linked_entities)
            return Response(
                {
                    "detail": (
                        "No se puede eliminar el cliente porque tiene "
                        f"{joined_entities} asociados."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        return super().destroy(request, *args, **kwargs)


class ProductoSolicitadoViewSet(viewsets.ModelViewSet):
    queryset = ProductoSolicitado.objects.select_related("producto", "casa_comercial").all().order_by("-id")
    serializer_class = ProductoSolicitadoSerializer
    permission_classes = [IsAuthenticated, SolicitudesModulePermission]
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]
    search_fields = ["nombre", "casa_comercial__nombre", "producto__nombre", "producto__codigo"]
    ordering_fields = ["nombre", "casa_comercial__nombre", "conseguido", "producto__nombre"]


class OEMProductoSolicitadoViewSet(viewsets.ModelViewSet):
    queryset = (
        OEMProductoSolicitado.objects.select_related("producto_solicitado", "oem")
        .all()
        .order_by("-id")
    )
    serializer_class = OEMProductoSolicitadoSerializer
    permission_classes = [IsAuthenticated, SolicitudesModulePermission]
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]
    search_fields = [
        "producto_solicitado__nombre",
        "oem__codigo",
    ]
    ordering_fields = ["producto_solicitado__nombre", "oem__codigo"]


class SolicitudViewSet(viewsets.ModelViewSet):
    queryset = (
        Solicitud.objects.select_related(
            "cliente",
            "sucursal",
            "producto",
            "producto_solicitado",
            "producto_solicitado__casa_comercial",
            "producto_solicitado__producto",
        )
        .prefetch_related(
            "producto_solicitado__oem_relaciones__oem",
            "producto__oem_productos__oem",
            "producto__casas_comerciales",
            "revisiones__casa_comercial",
        )
        .all()
        .order_by("-fecha", "-id")
    )
    serializer_class = SolicitudSerializer
    permission_classes = [IsAuthenticated, SolicitudesModulePermission]
    filter_backends = [filters.SearchFilter, filters.OrderingFilter]
    search_fields = [
            "codigo",
            "comentario",
            "marca",
            "modelo",
            "motor",
            "anio",
            "cliente__nombres",
            "cliente__apellidos",
            "cliente__cedula_ruc",
            "producto__nombre",
            "producto__codigo",
            "producto__referencia",
            "producto__referencias__valor",
            "producto__oem_productos__oem__codigo",
            "producto_solicitado__nombre",
            "producto_solicitado__codigo",
            "producto_solicitado__casa_comercial__nombre",
            "producto_solicitado__oem_relaciones__oem__codigo",
            "sucursal__nombre",
        ]
    ordering_fields = [
        "codigo",
        "fecha",
        "cliente__nombres",
        "cliente__apellidos",
        "cliente__cedula_ruc",
        "sucursal__nombre",
        "producto_referencia_text",
        "cliente_nombre_text",
        "marca",
        "modelo",
        "motor",
        "anio",
    ]

    def destroy(self, request, *args, **kwargs):
        instance = self.get_object()
        grupo_codigo = str(getattr(instance, "grupo_codigo", "") or "").strip()
        queryset = (
            Solicitud.objects.filter(grupo_codigo=grupo_codigo)
            if grupo_codigo
            else Solicitud.objects.filter(pk=instance.pk)
        )

        with transaction.atomic():
            queryset.delete()

        return Response(status=status.HTTP_204_NO_CONTENT)

    def get_queryset(self):
        queryset = super().get_queryset().annotate(
            cliente_nombre_text=Concat(
                Coalesce("cliente__nombres", Value("")),
                Value(" "),
                Coalesce("cliente__apellidos", Value("")),
                output_field=CharField(),
            ),
            producto_referencia_text=Coalesce("producto_solicitado__nombre", "producto__nombre", Value("")),
        )
        queryset = apply_sucursal_scope(
            queryset,
            self.request.user,
            RolPermiso.Modulos.SOLICITUDES,
            "sucursal_id",
            action_key="puede_leer",
        )

        params = self.request.query_params

        tabla = (params.get("tabla") or "").strip()
        if tabla in {Solicitud.Tabla.PRODUCTO, Solicitud.Tabla.PRODUCTO_SOLICITADO}:
            queryset = queryset.filter(tabla=tabla)

        sucursal_id = (params.get("sucursal_id") or "").strip()
        if sucursal_id:
            queryset = queryset.filter(sucursal_id=sucursal_id)

        cliente_id = (params.get("cliente_id") or "").strip()
        if cliente_id:
            queryset = queryset.filter(cliente_id=cliente_id)

        grupo_codigo = (params.get("grupo_codigo") or "").strip()
        if grupo_codigo:
            queryset = queryset.filter(grupo_codigo__iexact=grupo_codigo)

        cedula_ruc = (params.get("cedula_ruc") or "").strip()
        if cedula_ruc:
            queryset = queryset.filter(cliente__cedula_ruc__icontains=cedula_ruc)

        fecha_desde = parse_date((params.get("fecha_desde") or "").strip())
        if fecha_desde:
            queryset = queryset.filter(fecha__gte=fecha_desde)

        fecha_hasta = parse_date((params.get("fecha_hasta") or "").strip())
        if fecha_hasta:
            queryset = queryset.filter(fecha__lte=fecha_hasta)

        estado_param = (params.get("estado") or "").strip().lower()
        if estado_param:
            estados = [e.strip() for e in estado_param.split(",") if e.strip()]
            valid_estados = {choice[0] for choice in Solicitud.Estado.choices}
            estados = [e for e in estados if e in valid_estados]
            if estados:
                queryset = queryset.filter(estado__in=estados)

        if params.get("exclude_importados", "").strip() in ("1", "true"):
            from importaciones.models import Importacion
            queryset = queryset.exclude(
                importacion_detalles__importacion__estado__in=[
                    Importacion.ESTADO_EN_CAMINO,
                    Importacion.ESTADO_IMPORTADA,
                ]
            )

        conseguido = self._parse_bool_param(params.get("conseguido"))
        if conseguido is True:
            queryset = queryset.filter(
                Q(tabla=Solicitud.Tabla.PRODUCTO)
                | Q(
                    tabla=Solicitud.Tabla.PRODUCTO_SOLICITADO,
                    producto_solicitado__conseguido=True,
                )
            )
        elif conseguido is False:
            queryset = queryset.filter(
                tabla=Solicitud.Tabla.PRODUCTO_SOLICITADO,
                producto_solicitado__conseguido=False,
            )

        queryset = apply_column_filters(
            queryset,
            parse_column_filters(params.get("column_filters")),
            {
                "codigo": "codigo",
                "fecha": {"lookup": "fecha", "type": "date"},
                "cliente_nombre": "cliente_nombre_text",
                "cedula_ruc": "cliente__cedula_ruc",
                "sucursal_nombre": "sucursal__nombre",
                "producto_solicitado_nombre": "producto_referencia_text",
                "marca": "marca",
                "modelo": "modelo",
                "motor": "motor",
                "anio": "anio",
            },
        )

        return queryset

    def list(self, request, *args, **kwargs):
        grupo_codigo = (request.query_params.get("grupo_codigo") or "").strip()
        if grupo_codigo:
            return super().list(request, *args, **kwargs)

        # Los apoyos no son pedidos nuevos: se ven dentro de la solicitud que apoyan.
        queryset = self.filter_queryset(self.get_queryset()).filter(apoya_a__isnull=True)

        flat = request.query_params.get("flat", "").strip() in ("1", "true")
        if flat:
            page = self.paginate_queryset(queryset)
            if page is not None:
                serializer = self.get_serializer(page, many=True)
                return self.get_paginated_response(self._attach_flat_repeats(page, serializer.data))
            rows = list(queryset)
            serializer = self.get_serializer(rows, many=True)
            return Response(self._attach_flat_repeats(rows, serializer.data))

        grouped_rows = self._build_grouped_list_payload(queryset)

        page = self.paginate_queryset(grouped_rows)
        if page is not None:
            return self.get_paginated_response(page)

        return Response(grouped_rows)

    def perform_create(self, serializer):
        sucursal = serializer.validated_data.get("sucursal")
        ensure_sucursal_allowed(
            self.request.user,
            RolPermiso.Modulos.SOLICITUDES,
            getattr(sucursal, "id", None),
            action_key="puede_crear",
        )
        serializer.save(
            fecha=timezone.localdate(),
            creado_por=self.request.user if getattr(self.request.user, "is_authenticated", False) else None,
        )

    def perform_update(self, serializer):
        sucursal = serializer.validated_data.get("sucursal", serializer.instance.sucursal)
        ensure_sucursal_allowed(
            self.request.user,
            RolPermiso.Modulos.SOLICITUDES,
            getattr(sucursal, "id", None),
            action_key="puede_actualizar",
        )
        with transaction.atomic():
            instance = serializer.save()
            self._sync_group_shared_fields(instance, self.request.data)

    def update(self, request, *args, **kwargs):
        return super().update(request, *args, **kwargs)

    def partial_update(self, request, *args, **kwargs):
        return super().partial_update(request, *args, **kwargs)

    @action(detail=False, methods=["get"], url_path="buscar-cliente")
    def buscar_cliente(self, request):
        raw_query = (
            request.query_params.get("q")
            or request.query_params.get("search")
            or request.query_params.get("cedula_ruc")
            or ""
        )
        query = str(raw_query).strip()
        if not query:
            return Response({"results": []}, status=status.HTTP_200_OK)

        tokens = [token for token in query.split() if token]
        search_q = Q(cedula_ruc__icontains=query)
        if tokens:
            for token in tokens:
                search_q |= Q(nombres__icontains=token) | Q(apellidos__icontains=token)
        else:
            search_q |= Q(nombres__icontains=query) | Q(apellidos__icontains=query)

        queryset = Cliente.objects.filter(search_q).order_by("nombres", "apellidos").distinct()[:10]
        serializer = ClienteLiteSerializer(queryset, many=True)
        return Response({"results": serializer.data}, status=status.HTTP_200_OK)

    @action(detail=False, methods=["get"], url_path="stock-producto")
    def stock_producto(self, request):
        raw_producto_id = request.query_params.get("producto_id")
        try:
            producto_id = int(raw_producto_id)
        except (TypeError, ValueError):
            return Response(
                {"producto_id": "Debe enviar un producto_id valido."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if not Producto.objects.filter(pk=producto_id).exists():
            return Response(
                {"producto_id": "Producto no encontrado."},
                status=status.HTTP_404_NOT_FOUND,
            )

        sucursales_stock = self._get_producto_stock_por_sucursal(producto_id)
        stock_total = sum(item.get("cantidad", 0) for item in sucursales_stock)
        return Response(
            {
                "producto_id": producto_id,
                "stock_total": stock_total,
                "tiene_stock": stock_total > 0,
                "sucursales_stock": sucursales_stock,
            },
            status=status.HTTP_200_OK,
        )

    @action(detail=True, methods=["post"], url_path="ligar-producto-creado")
    def ligar_producto_creado(self, request, pk=None):
        solicitud = self.get_object()
        ensure_sucursal_allowed(
            request.user,
            RolPermiso.Modulos.SOLICITUDES,
            getattr(solicitud, "sucursal_id", None),
            action_key="puede_actualizar",
        )

        if (
            solicitud.tabla != Solicitud.Tabla.PRODUCTO_SOLICITADO
            or solicitud.producto_solicitado_id is None
        ):
            return Response(
                {
                    "detail": (
                        "Solo las solicitudes de producto solicitado pueden ligarse a un producto creado."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        raw_producto_id = request.data.get("producto_id")
        try:
            producto = Producto.objects.get(pk=int(raw_producto_id))
        except Producto.DoesNotExist:
            return Response(
                {"producto_id": "Producto no encontrado."},
                status=status.HTTP_404_NOT_FOUND,
            )
        except (TypeError, ValueError):
            return Response(
                {"producto_id": "Debe enviar un producto_id valido."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        producto_solicitado = solicitud.producto_solicitado
        with transaction.atomic():
            update_fields = []
            if producto_solicitado.producto_id != producto.id:
                producto_solicitado.producto = producto
                update_fields.append("producto")
            if not producto_solicitado.conseguido:
                producto_solicitado.conseguido = True
                update_fields.append("conseguido")
            if update_fields:
                producto_solicitado.save(update_fields=update_fields)

        solicitud.refresh_from_db()
        serializer = self.get_serializer(solicitud)
        return Response(serializer.data, status=status.HTTP_200_OK)

    @action(detail=True, methods=["post"], url_path="revisar")
    def revisar(self, request, pk=None):
        solicitud = self.get_object()
        ensure_sucursal_allowed(
            request.user,
            RolPermiso.Modulos.SOLICITUDES,
            getattr(solicitud, "sucursal_id", None),
            action_key="puede_actualizar",
        )

        referencias_raw = request.data.get("referencias", [])
        producto_solicitado = getattr(solicitud, "producto_solicitado", None)
        producto_resuelto_id = getattr(producto_solicitado, "producto_id", None)
        # Pedido con referencia y su casa comercial: ya se sabe a quien
        # pedirlo, en la revision no se eligen casas comerciales.
        referencia_propia = str(getattr(producto_solicitado, "referencia", "") or "").strip()
        casa_propia_id = getattr(producto_solicitado, "casa_comercial_id", None)
        tiene_referencia_y_casa = bool(referencia_propia and casa_propia_id)
        puede_revisar_sin_referencias = bool(
            solicitud.tabla == Solicitud.Tabla.PRODUCTO
            or producto_resuelto_id
            or tiene_referencia_y_casa
        )

        if not isinstance(referencias_raw, list):
            return Response(
                {"referencias": "Debe enviar una lista valida de referencias."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if not referencias_raw and not puede_revisar_sin_referencias:
            return Response(
                {"referencias": "Debe agregar al menos una referencia."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if not referencias_raw and tiene_referencia_y_casa and not producto_resuelto_id:
            referencias_raw = [{"casa_comercial_id": casa_propia_id, "referencia": referencia_propia}]

        with transaction.atomic():
            RevisionReferencia.objects.filter(solicitud=solicitud).delete()
            for item in referencias_raw:
                casa_comercial_id = item.get("casa_comercial_id") or item.get("casa_comercial")
                referencia = str(item.get("referencia") or "").strip()
                casa_comercial = None
                if casa_comercial_id:
                    try:
                        casa_comercial = CasaComercial.objects.get(pk=int(casa_comercial_id))
                    except (CasaComercial.DoesNotExist, TypeError, ValueError):
                        pass
                RevisionReferencia.objects.create(
                    solicitud=solicitud,
                    casa_comercial=casa_comercial,
                    referencia=referencia,
                )
            solicitud.estado = Solicitud.Estado.REVISADO
            solicitud.save(update_fields=["estado"])
            # Los apoyos siguen el estado de la solicitud que apoyan.
            solicitud.apoyos.update(estado=Solicitud.Estado.REVISADO)

        solicitud.refresh_from_db()
        serializer = self.get_serializer(solicitud)
        return Response(serializer.data, status=status.HTTP_200_OK)

    @action(detail=True, methods=["post"], url_path="archivar")
    def archivar(self, request, pk=None):
        solicitud = self.get_object()
        ensure_sucursal_allowed(
            request.user,
            RolPermiso.Modulos.SOLICITUDES,
            getattr(solicitud, "sucursal_id", None),
            action_key="puede_actualizar",
        )

        referencias_raw = request.data.get("referencias", [])
        if not isinstance(referencias_raw, list):
            return Response(
                {"referencias": "Debe enviar una lista valida de referencias."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        with transaction.atomic():
            RevisionReferencia.objects.filter(solicitud=solicitud).delete()
            for item in referencias_raw:
                casa_comercial_id = item.get("casa_comercial_id") or item.get("casa_comercial")
                referencia = str(item.get("referencia") or "").strip()
                casa_comercial = None
                if casa_comercial_id:
                    try:
                        casa_comercial = CasaComercial.objects.get(pk=int(casa_comercial_id))
                    except (CasaComercial.DoesNotExist, TypeError, ValueError):
                        pass
                RevisionReferencia.objects.create(
                    solicitud=solicitud,
                    casa_comercial=casa_comercial,
                    referencia=referencia,
                )
            solicitud.estado = Solicitud.Estado.ARCHIVADO
            solicitud.save(update_fields=["estado"])
            solicitud.apoyos.update(estado=Solicitud.Estado.ARCHIVADO)

        solicitud.refresh_from_db()
        serializer = self.get_serializer(solicitud)
        return Response(serializer.data, status=status.HTTP_200_OK)

    @action(detail=False, methods=["post"], url_path="crear-lote")
    def crear_lote(self, request):
        payload = request.data or {}

        sucursal_id = payload.get("sucursal_id")
        if not sucursal_id:
            return Response(
                {"sucursal_id": "Debe seleccionar una sucursal."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        sucursal = Sucursal.objects.filter(pk=sucursal_id).first()
        if not sucursal:
            return Response(
                {"sucursal_id": "Sucursal no encontrada."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        ensure_sucursal_allowed(
            request.user,
            RolPermiso.Modulos.SOLICITUDES,
            getattr(sucursal, "id", None),
            action_key="puede_crear",
        )

        fecha = timezone.localdate()
        marca = str(payload.get("marca") or "").strip()
        modelo = str(payload.get("modelo") or "").strip()
        motor = str(payload.get("motor") or "").strip()
        anio = str(payload.get("anio") or "").strip()

        cliente, cliente_error = self._resolve_cliente(payload)
        if cliente_error:
            return Response(cliente_error, status=status.HTTP_400_BAD_REQUEST)

        productos_raw = payload.get("productos")
        if not isinstance(productos_raw, list) or not productos_raw:
            return Response(
                {"productos": "Debe agregar al menos un producto solicitado."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        productos_normalizados = []
        producto_ids_en_lote = set()
        codigos_nuevos = set()
        oems_nuevos = set()
        for index, item in enumerate(productos_raw):
            if not isinstance(item, dict):
                return Response(
                    {"productos": f"Elemento invalido en la posicion {index + 1}."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            cantidad_raw = item.get("cantidad", 1)
            try:
                cantidad = int(cantidad_raw)
            except (TypeError, ValueError):
                return Response(
                    {"productos": f"La cantidad de la fila {index + 1} es invalida."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            if cantidad <= 0:
                return Response(
                    {"productos": f"La cantidad de la fila {index + 1} debe ser mayor a 0."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            comentario = str(item.get("comentario") or "").strip()
            producto_id = item.get("producto_id")

            if producto_id not in (None, ""):
                try:
                    producto_id = int(producto_id)
                except (TypeError, ValueError):
                    return Response(
                        {"productos": f"El producto de la fila {index + 1} es invalido."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )

                if producto_id in producto_ids_en_lote:
                    return Response(
                        {"productos": f"El producto de la fila {index + 1} ya esta en la tabla."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )

                producto = Producto.objects.filter(pk=producto_id).first()
                if not producto:
                    return Response(
                        {"productos": f"El producto de la fila {index + 1} no existe."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )

                producto_ids_en_lote.add(producto_id)
                productos_normalizados.append(
                    {
                        "tipo": Solicitud.Tabla.PRODUCTO,
                        "es_apoyo": bool(item.get("apoyo")),
                        "apoya_a_id": item.get("apoya_a_id"),
                        "producto": producto,
                        "cantidad": cantidad,
                        "comentario": comentario,
                    }
                )
                continue

            nombre = str(item.get("nombre") or "").strip()
            if not nombre:
                return Response(
                    {"productos": f"El nombre es obligatorio en la fila {index + 1}."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            codigo = str(item.get("codigo") or "").strip()

            # El formulario la manda como producto_casa_comercial_id.
            casa_comercial_id = item.get("casa_comercial_id") or item.get("producto_casa_comercial_id")
            casa_comercial = None
            if casa_comercial_id not in (None, ""):
                try:
                    casa_comercial = CasaComercial.objects.filter(pk=int(casa_comercial_id)).only("id", "nombre").first()
                except (TypeError, ValueError):
                    casa_comercial = None

            oem_codigos = self._parse_oem_codes(item.get("oems"))

            if codigo:
                codigo_key = codigo.lower()
                if codigo_key in codigos_nuevos:
                    return Response(
                        {"productos": f"Fila {index + 1}: ya existe este producto."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                if Producto.objects.filter(codigo__iexact=codigo).exists():
                    return Response(
                        {"productos": f"Fila {index + 1}: ya existe este producto."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                codigos_nuevos.add(codigo_key)

            for oem_codigo in oem_codigos:
                oem_key = oem_codigo.lower()
                if oem_key in oems_nuevos:
                    return Response(
                        {"productos": f"Fila {index + 1}: ya existe este producto."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                if Producto.objects.filter(oem_productos__oem__codigo__iexact=oem_codigo).exists():
                    return Response(
                        {"productos": f"Fila {index + 1}: ya existe este producto."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                oems_nuevos.add(oem_key)

            productos_normalizados.append(
                {
                    "tipo": Solicitud.Tabla.PRODUCTO_SOLICITADO,
                    "es_apoyo": bool(item.get("apoyo")),
                    "apoya_a_id": item.get("apoya_a_id"),
                    "codigo": codigo,
                    "referencia": str(item.get("referencia") or "").strip()[:255],
                    "nombre": nombre,
                    "casa_comercial": casa_comercial,
                    "oem_codigos": oem_codigos,
                    "cantidad": cantidad,
                    "comentario": comentario,
                }
            )

        creado_por = request.user if getattr(request.user, "is_authenticated", False) else None
        with transaction.atomic():
            solicitudes = []
            grupo_codigo = uuid.uuid4().hex
            codigo_solicitud = Solicitud.generate_next_codigo(sucursal)
            for item in productos_normalizados:
                # Apoyo a una solicitud que ya existe: se suma a esa (no sale
                # como pedido nuevo) y toma su estado.
                apoya_a = None
                if item.get("apoya_a_id") not in (None, ""):
                    try:
                        apoya_a = (
                            Solicitud.objects.exclude(estado=Solicitud.Estado.ARCHIVADO)
                            .filter(pk=int(item["apoya_a_id"]))
                            .first()
                        )
                    except (TypeError, ValueError):
                        apoya_a = None
                    if apoya_a is not None and apoya_a.apoya_a_id:
                        apoya_a = apoya_a.apoya_a
                apoyo_fields = {
                    "es_apoyo": bool(item.get("es_apoyo")) or apoya_a is not None,
                    "apoya_a": apoya_a,
                    "estado": apoya_a.estado if apoya_a is not None else Solicitud.Estado.SOLICITADO,
                }
                if item["tipo"] == Solicitud.Tabla.PRODUCTO:
                    solicitud = Solicitud.objects.create(
                        codigo=codigo_solicitud,
                        grupo_codigo=grupo_codigo,
                        cantidad=item["cantidad"],
                        tabla=Solicitud.Tabla.PRODUCTO,
                        fecha=fecha,
                        comentario=item.get("comentario", ""),
                        marca=marca,
                        modelo=modelo,
                        motor=motor,
                        anio=anio,
                        sucursal=sucursal,
                        cliente=cliente,
                        producto=item["producto"],
                        creado_por=creado_por,
                        **apoyo_fields,
                    )
                else:
                    producto_solicitado = ProductoSolicitado.objects.create(
                        codigo=item.get("codigo") or "",
                        referencia=item.get("referencia") or "",
                        nombre=item["nombre"],
                        casa_comercial=item.get("casa_comercial"),
                    )
                    for oem_codigo in item.get("oem_codigos", []):
                        oem, _ = OEM.objects.get_or_create(
                            codigo=oem_codigo,
                        )
                        OEMProductoSolicitado.objects.get_or_create(
                            producto_solicitado=producto_solicitado,
                            oem=oem,
                        )

                    solicitud = Solicitud.objects.create(
                        codigo=codigo_solicitud,
                        grupo_codigo=grupo_codigo,
                        cantidad=item["cantidad"],
                        tabla=Solicitud.Tabla.PRODUCTO_SOLICITADO,
                        fecha=fecha,
                        comentario=item.get("comentario", ""),
                        marca=marca,
                        modelo=modelo,
                        motor=motor,
                        anio=anio,
                        sucursal=sucursal,
                        cliente=cliente,
                        producto_solicitado=producto_solicitado,
                        creado_por=creado_por,
                        **apoyo_fields,
                    )
                solicitudes.append(solicitud)

        serializer = self.get_serializer(solicitudes, many=True)
        grouped_results = self._build_grouped_list_payload(
            SolicitudViewSet.queryset.filter(grupo_codigo=grupo_codigo)
        )
        return Response(
            {
                "count": len(grouped_results),
                "results": grouped_results,
                "items": serializer.data,
            },
            status=status.HTTP_201_CREATED,
        )

    @action(detail=False, methods=["post"], url_path="ya-pedido")
    def ya_pedido(self, request):
        """Antes de pedir un producto: si alguien ya lo pidio (mismo codigo JP,
        OEM o referencia) o ya se esta importando. Body: {producto_id, codigo,
        referencia, oems}."""
        from importaciones.models import Importacion, ImportacionDetalle

        payload = request.data if isinstance(request.data, dict) else {}
        keys = set()
        producto = None
        raw_producto_id = payload.get("producto_id")
        if raw_producto_id not in (None, ""):
            try:
                producto = (
                    Producto.objects.prefetch_related("oem_productos__oem", "referencias")
                    .filter(pk=int(raw_producto_id))
                    .first()
                )
            except (TypeError, ValueError):
                producto = None
        if producto is not None:
            keys |= self._producto_repeat_keys(producto)
        raw_oems = payload.get("oems") or []
        if isinstance(raw_oems, str):
            raw_oems = re.split(r"[,;]", raw_oems)
        for value in [payload.get("codigo"), payload.get("referencia"), *raw_oems]:
            key = self._normalize_repeat_key(value)
            if key:
                keys.add(key)
        if not keys:
            return Response({"solicitudes": [], "importaciones": []})

        index = self._build_repeat_index()
        matched = {}
        for key in keys:
            for row in index["by_key"].get(key, []):
                if row.estado == Solicitud.Estado.ARCHIVADO:
                    continue
                matched[row.pk] = row
        estado_labels = {
            Solicitud.Estado.SOLICITADO: "Pendiente de revisar",
            Solicitud.Estado.REVISADO: "Revisada",
        }
        solicitudes = [
            {
                "solicitud_id": row.pk,
                "solicitud_codigo": str(row.codigo or "").strip(),
                "fecha": row.fecha.isoformat() if row.fecha else "",
                "usuario": self._user_display_name(row.creado_por),
                "sucursal": str(getattr(row.sucursal, "nombre", "") or ""),
                "estado": str(row.estado or ""),
                "estado_label": estado_labels.get(row.estado, str(row.estado or "")),
                "cantidad": int(row.cantidad or 0),
                "producto": self._row_product_label(row),
                "es_apoyo": bool(row.es_apoyo),
                "apoya_a_id": row.apoya_a_id,
            }
            for row in sorted(
                (Solicitud.objects.select_related("sucursal", "creado_por", "producto", "producto_solicitado", "producto_solicitado__producto")
                 .prefetch_related("producto_solicitado__oem_relaciones__oem")
                 .filter(pk__in=list(matched))),
                key=lambda item: (item.fecha, item.pk),
            )
        ]

        importaciones = {}
        activos = [
            Importacion.ESTADO_BORRADOR,
            Importacion.ESTADO_COTIZACION,
            Importacion.ESTADO_CONFIRMACION,
            Importacion.ESTADO_EN_CAMINO,
        ]
        detalles = ImportacionDetalle.objects.filter(
            importacion__estado__in=activos, quitado=False
        ).values_list(
            "importacion_id", "producto_id", "codigo", "referencia", "oem", "cantidad",
            "importacion__codigo", "importacion__estado", "importacion__casa_comercial__nombre",
        )
        producto_key = f"#P{producto.pk}" if producto is not None else None
        for imp_id, det_producto_id, codigo, referencia, oem, cantidad, imp_codigo, imp_estado, casa in detalles:
            det_keys = {self._normalize_repeat_key(codigo), self._normalize_repeat_key(referencia)}
            det_keys |= {self._normalize_repeat_key(part) for part in re.split(r"[,;/]", str(oem or ""))}
            det_keys.discard("")
            if det_producto_id:
                det_keys.add(f"#P{det_producto_id}")
            if not (det_keys & keys) and not (producto_key and producto_key in det_keys):
                continue
            entry = importaciones.setdefault(imp_id, {
                "importacion_id": imp_id,
                "codigo": str(imp_codigo or "").strip(),
                "estado": str(imp_estado or ""),
                "estado_label": dict(Importacion.ESTADO_CHOICES).get(imp_estado, imp_estado),
                "casa_comercial": str(casa or "").strip(),
                "cantidad": 0,
            })
            entry["cantidad"] += int(cantidad or 0)

        return Response({
            "solicitudes": solicitudes,
            "importaciones": sorted(importaciones.values(), key=lambda item: item["importacion_id"], reverse=True),
        })

    @action(detail=False, methods=["get"], url_path="aceptados-por-casa")
    def aceptados_por_casa(self, request):
        raw_id = (request.query_params.get("casa_comercial_id") or "").strip()
        if not raw_id:
            return Response(
                {"detail": "Debe enviar casa_comercial_id."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        try:
            casa_id = int(raw_id)
        except (TypeError, ValueError):
            return Response(
                {"detail": "casa_comercial_id invalido."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        q_producto = Q(tabla=Solicitud.Tabla.PRODUCTO) & (
            Q(producto__casas_comerciales__id=casa_id)
            | Q(revisiones__casa_comercial_id=casa_id)
        )
        q_solicitado = Q(
            tabla=Solicitud.Tabla.PRODUCTO_SOLICITADO,
        ) & (
            Q(producto_solicitado__casa_comercial_id=casa_id)
            | Q(revisiones__casa_comercial_id=casa_id)
        )

        queryset = (
            Solicitud.objects.select_related(
                "producto",
                "producto_solicitado",
                "producto_solicitado__producto",
            )
            .prefetch_related(
                "producto__oem_productos__oem",
                "producto_solicitado__producto__oem_productos__oem",
                "producto_solicitado__oem_relaciones__oem",
                "revisiones",
            )
            .filter(estado=Solicitud.Estado.REVISADO, apoya_a__isnull=True)
            .filter(q_producto | q_solicitado)
            .exclude(
                importacion_detalles__importacion__estado__in=["en_camino", "importada"]
            )
            .distinct()
            .order_by("codigo", "id")
        )
        queryset = apply_sucursal_scope(
            queryset,
            request.user,
            RolPermiso.Modulos.SOLICITUDES,
            "sucursal_id",
            action_key="puede_leer",
        )

        results = []
        for sol in queryset:
            revision_ref = next(
                (str(r.referencia or "").strip() for r in sol.revisiones.all() if getattr(r, "casa_comercial_id", None) == casa_id),
                "",
            )

            if sol.tabla == Solicitud.Tabla.PRODUCTO:
                producto = sol.producto
                if not producto:
                    continue
                producto_id = producto.id
                codigo = str(producto.codigo or "").strip()
                nombre = str(producto.nombre or "").strip()
                referencia = revision_ref or str(producto.referencia or "").strip()
                precio = float(producto.precio) if producto.precio is not None else None
                oem_codigos = [
                    str(r.oem.codigo)
                    for r in producto.oem_productos.all()
                    if getattr(r, "oem", None)
                ]
            else:
                ps = sol.producto_solicitado
                if not ps:
                    continue
                if ps.producto_id and ps.producto:
                    producto_id = ps.producto_id
                    codigo = str(getattr(ps.producto, "codigo", "") or ps.codigo or "").strip()
                    nombre = str(getattr(ps.producto, "nombre", "") or ps.nombre or "").strip()
                    referencia = revision_ref or str(getattr(ps.producto, "referencia", "") or "").strip()
                    precio = float(ps.producto.precio) if ps.producto.precio is not None else None
                    oem_codigos = [
                        str(r.oem.codigo)
                        for r in ps.producto.oem_productos.all()
                        if getattr(r, "oem", None)
                    ]
                else:
                    producto_id = None
                    codigo = str(ps.codigo or "").strip()
                    nombre = str(ps.nombre or "").strip()
                    referencia = revision_ref or str(ps.referencia or "").strip()
                    precio = None
                    oem_codigos = [
                        str(r.oem.codigo)
                        for r in ps.oem_relaciones.all()
                        if getattr(r, "oem", None)
                    ]

            results.append({
                "solicitud_id": sol.id,
                "solicitud_codigo": str(sol.codigo or "").strip(),
                "producto_id": producto_id,
                "codigo": codigo,
                "nombre": nombre,
                "referencia": referencia,
                "precio": precio,
                "oem_codigos": oem_codigos,
                "cantidad": int(sol.cantidad or 0),
            })

        return Response({"count": len(results), "results": results})

    @action(detail=False, methods=["get"], url_path="importados")
    def importados(self, request):
        from importaciones.models import Importacion, ImportacionDetalle

        detalles = (
            ImportacionDetalle.objects.filter(
                solicitud__isnull=False,
                importacion__estado__in=[Importacion.ESTADO_EN_CAMINO, Importacion.ESTADO_IMPORTADA],
            )
            .select_related(
                "solicitud",
                "importacion",
                "importacion__casa_comercial",
                "producto",
            )
            .order_by("-importacion__id", "id")
        )

        results = []
        for d in detalles:
            sol = d.solicitud
            imp = d.importacion
            results.append({
                "detalle_id": d.id,
                "producto_id": d.producto_id,
                "referencia": (d.producto.referencia if d.producto_id and d.producto else None) or d.referencia or "",
                "solicitud_id": sol.id,
                "solicitud_codigo": str(sol.codigo or sol.grupo_codigo or "").strip(),
                "nombre": (d.producto.nombre if d.producto_id and d.producto else None) or d.nombre or "",
                "codigo": (d.producto.codigo if d.producto_id and d.producto else None) or d.codigo or "",
                "oem": (d.producto.oem if d.producto_id and d.producto else None) or d.oem or "",
                "cantidad": d.cantidad,
                "fecha": str(sol.fecha),
                "importacion_id": imp.id,
                "importacion_codigo": imp.codigo,
                "importacion_estado": imp.estado,
                "importacion_fecha": str(imp.fecha_importacion or imp.fecha or ""),
                "importacion_casa": imp.casa_comercial.nombre if imp.casa_comercial else "",
                "importacion_numero_factura": imp.numero_factura or "",
            })

        from core.search_utils import attach_product_search

        attach_product_search(results)
        return Response({"count": len(results), "results": results})

    def _build_grouped_list_payload(self, queryset):
        filtered_rows = list(queryset)
        if not filtered_rows:
            return []

        ordered_group_keys = []
        representatives = {}
        requested_group_codes = []
        for row in filtered_rows:
            group_key = self._get_group_key(row)
            if group_key not in representatives:
                ordered_group_keys.append(group_key)
                representatives[group_key] = row
            group_code = str(getattr(row, "grupo_codigo", "") or "").strip()
            if group_code:
                requested_group_codes.append(group_code)

        members_by_group = {group_key: [] for group_key in ordered_group_keys}
        if requested_group_codes:
            members_queryset = (
                Solicitud.objects.select_related(
                    "cliente",
                    "sucursal",
                    "producto",
                    "producto_solicitado",
                    "producto_solicitado__producto",
                )
                .prefetch_related(
                    "producto_solicitado__oem_relaciones__oem",
                    "producto__oem_productos__oem",
                    "producto__casas_comerciales",
                )
                .filter(grupo_codigo__in=list(dict.fromkeys(requested_group_codes)))
                .filter(apoya_a__isnull=True)
                .order_by("id")
            )
            for row in members_queryset:
                group_key = self._get_group_key(row)
                if group_key in members_by_group:
                    members_by_group[group_key].append(row)

        repeat_index = self._build_repeat_index()

        payload = []
        for group_key in ordered_group_keys:
            representative = representatives[group_key]
            group_rows = members_by_group.get(group_key) or [representative]
            row_payload = self._serialize_group_row_payload(group_rows)
            row_payload.update(self._build_group_repeats(group_rows, repeat_index))
            payload.append(row_payload)

        return payload

    def _attach_flat_repeats(self, rows, data):
        """Lista plana (Aceptados/Archivados): por fila, quien pidio y quien
        mas pidio el mismo producto."""
        if not rows:
            return data
        repeat_index = self._build_repeat_index()
        enriched = []
        for row, item in zip(rows, data):
            item = dict(item)
            item.update(self._build_group_repeats([row], repeat_index))
            enriched.append(item)
        return enriched

    # ---- Mismo producto pedido varias veces --------------------------------
    # Dos pedidos son del mismo producto si comparten codigo JP, un OEM o una
    # referencia (comparados sin espacios, guiones ni mayusculas).

    @staticmethod
    def _normalize_repeat_key(value):
        key = re.sub(r"[^A-Z0-9]", "", str(value or "").upper())
        return key if len(key) >= 3 else ""

    @classmethod
    def _producto_repeat_keys(cls, producto):
        if producto is None:
            return set()
        values = [producto.codigo, getattr(producto, "referencia", "")]
        values += [r.oem.codigo for r in producto.oem_productos.all() if getattr(r, "oem", None)]
        values += [r.valor for r in producto.referencias.all()]
        keys = {key for key in (cls._normalize_repeat_key(v) for v in values) if key}
        keys.add(f"#P{producto.pk}")
        return keys

    @classmethod
    def _row_repeat_keys(cls, row):
        if row.tabla == Solicitud.Tabla.PRODUCTO:
            return cls._producto_repeat_keys(row.producto)
        ps = row.producto_solicitado
        if ps is None:
            return set()
        values = [ps.codigo, ps.referencia]
        values += [r.oem.codigo for r in ps.oem_relaciones.all() if getattr(r, "oem", None)]
        keys = {key for key in (cls._normalize_repeat_key(v) for v in values) if key}
        if ps.producto_id:
            keys |= cls._producto_repeat_keys(ps.producto)
        return keys

    @staticmethod
    def _user_display_name(user):
        if user is None:
            return ""
        full = f"{user.first_name or ''} {user.last_name or ''}".strip()
        return full or str(user.email or user.username or "").strip()

    @classmethod
    def _row_product_label(cls, row):
        if row.tabla == Solicitud.Tabla.PRODUCTO and row.producto:
            return str(row.producto.codigo or row.producto.nombre or "").strip()
        ps = row.producto_solicitado
        if ps is None:
            return ""
        if ps.producto_id and ps.producto:
            return str(ps.producto.codigo or ps.nombre or "").strip()
        oems = [str(r.oem.codigo) for r in ps.oem_relaciones.all() if getattr(r, "oem", None)]
        return str(ps.referencia or (oems[0] if oems else "") or ps.codigo or ps.nombre or "").strip()

    def _build_repeat_index(self):
        rows = list(
            Solicitud.objects.select_related(
                "creado_por",
                "producto",
                "producto_solicitado",
                "producto_solicitado__producto",
            ).prefetch_related(
                "producto__oem_productos__oem",
                "producto__referencias",
                "producto_solicitado__oem_relaciones__oem",
                "producto_solicitado__producto__oem_productos__oem",
                "producto_solicitado__producto__referencias",
            )
        )
        # Lo que ya se importo quedo atendido: no cuenta como "ya pedido".
        imported_ids = set(
            Solicitud.objects.filter(importacion_detalles__importacion__estado="importada").values_list("id", flat=True)
        )
        by_key = {}
        keys_by_row = {}
        for row in rows:
            if row.pk in imported_ids:
                continue
            keys = self._row_repeat_keys(row)
            keys_by_row[row.pk] = keys
            for key in keys:
                by_key.setdefault(key, []).append(row)
        return {"by_key": by_key, "keys_by_row": keys_by_row}

    def _build_group_repeats(self, group_rows, repeat_index):
        """Quien pidio esta solicitud y, por producto, si alguien mas pidio lo
        mismo en otra solicitud (con quien, cuando y en que estado)."""
        sorted_rows = sorted(group_rows, key=lambda item: int(getattr(item, "id", 0) or 0))
        lead = sorted_rows[0]
        group_code = str(getattr(lead, "grupo_codigo", "") or "").strip()
        pedido_por = self._user_display_name(getattr(lead, "creado_por", None))

        repetidos = []
        usuarios = [pedido_por] if pedido_por else []
        for row in sorted_rows:
            keys = repeat_index["keys_by_row"].get(row.pk) or self._row_repeat_keys(row)
            matches = {}
            for key in keys:
                for other in repeat_index["by_key"].get(key, []):
                    if other.pk == row.pk:
                        continue
                    if group_code and str(other.grupo_codigo or "").strip() == group_code:
                        continue
                    # Una pendiente y una ya aceptada no se comparan entre si (la
                    # aceptada ya esta atendida, solo falta importarla). Dentro de
                    # Aceptados si se ven entre si (apoyos incluidos).
                    if {row.estado, other.estado} == {Solicitud.Estado.SOLICITADO, Solicitud.Estado.REVISADO}:
                        continue
                    matches[other.pk] = other
            if not matches:
                continue
            pedidos = []
            for other in sorted([row, *matches.values()], key=lambda item: (item.fecha, item.pk)):
                nombre = self._user_display_name(other.creado_por)
                if nombre and nombre not in usuarios:
                    usuarios.append(nombre)
                pedidos.append({
                    "solicitud_id": other.pk,
                    "solicitud_codigo": str(other.codigo or "").strip(),
                    "fecha": other.fecha.isoformat() if other.fecha else "",
                    "usuario": nombre,
                    "estado": str(other.estado or ""),
                    "cantidad": int(other.cantidad or 0),
                    "es_esta": other.pk == row.pk,
                    "es_apoyo": bool(other.es_apoyo),
                })
            repetidos.append({
                "producto": self._row_product_label(row),
                "veces": len(pedidos),
                "pedidos": pedidos,
            })

        return {
            "es_apoyo": any(bool(row.es_apoyo) for row in sorted_rows),
            "pedido_por": pedido_por,
            "usuarios_pidieron": usuarios if repetidos else ([pedido_por] if pedido_por else []),
            "repetidos": repetidos,
        }

    def _serialize_group_row_payload(self, group_rows):
        sorted_rows = sorted(group_rows, key=lambda item: int(getattr(item, "id", 0) or 0))
        lead = sorted_rows[0]
        data = dict(self.get_serializer(lead).data)

        total_cantidad = 0
        nombres = []

        for row in sorted_rows:
            total_cantidad += int(getattr(row, "cantidad", 0) or 0)

            nombre = self._resolve_row_product_name(row)
            if nombre:
                nombres.append(nombre)

        estado_counts = {Solicitud.Estado.SOLICITADO: 0, Solicitud.Estado.REVISADO: 0, Solicitud.Estado.ARCHIVADO: 0}
        for row in sorted_rows:
            row_estado = str(getattr(row, "estado", Solicitud.Estado.SOLICITADO) or Solicitud.Estado.SOLICITADO)
            if row_estado in estado_counts:
                estado_counts[row_estado] += 1

        detalles = []
        for row in sorted_rows:
            tabla = str(getattr(row, "tabla", "") or "")
            if tabla == Solicitud.Tabla.PRODUCTO:
                producto = getattr(row, "producto", None)
                referencia = str(getattr(producto, "referencia", "") or "").strip() if producto else ""
                codigo = str(getattr(producto, "codigo", "") or "").strip() if producto else ""
                nombre = str(getattr(producto, "nombre", "") or "").strip() if producto else ""
                oem_codigos = (
                    list(producto.oem_productos.values_list("oem__codigo", flat=True))
                    if producto else []
                )
            else:
                ps = getattr(row, "producto_solicitado", None)
                referencia = str(getattr(ps, "referencia", "") or "").strip() if ps else ""
                codigo = str(getattr(ps, "codigo", "") or "").strip() if ps else ""
                nombre = str(getattr(ps, "nombre", "") or "").strip() if ps else ""
                oem_codigos = (
                    [str(r.oem.codigo) for r in ps.oem_relaciones.all() if getattr(r, "oem", None)]
                    if ps else []
                )
            detalles.append({
                "producto_codigo": codigo,
                "producto_nombre": nombre,
                "referencia": referencia,
                "oem": ", ".join(filter(None, oem_codigos)),
                "cantidad": int(getattr(row, "cantidad", 0) or 0),
                "comentario": str(getattr(row, "comentario", "") or "").strip(),
            })

        data["id"] = int(getattr(lead, "id", 0) or 0)
        data["codigo"] = str(data.get("codigo") or f"Solicitud #{lead.pk}").strip()
        data["grupo_codigo"] = str(getattr(lead, "grupo_codigo", "") or "").strip()
        data["cantidad"] = total_cantidad
        data["producto_referencia"] = self._build_preview_text(nombres)
        data["producto_solicitado_nombre"] = self._build_preview_text(nombres)
        data.pop("conseguido", None)
        data.pop("conseguido_label", None)
        data["detalle_count"] = len(sorted_rows)
        data["estado_counts"] = estado_counts
        data["detalles"] = detalles
        return data

    @staticmethod
    def _get_group_key(instance):
        grupo_codigo = str(getattr(instance, "grupo_codigo", "") or "").strip()
        if grupo_codigo:
            return grupo_codigo
        codigo = str(getattr(instance, "codigo", "") or "").strip()
        if codigo:
            return codigo
        return f"solicitud-{getattr(instance, 'pk', '0')}"

    @staticmethod
    def _build_preview_text(values, empty_value="-", max_items=3):
        unique_values = []
        seen = set()
        for value in values:
            text = str(value or "").strip()
            if not text:
                continue
            key = text.lower()
            if key in seen:
                continue
            seen.add(key)
            unique_values.append(text)

        if not unique_values:
            return empty_value

        preview = ", ".join(unique_values[:max_items])
        if len(unique_values) > max_items:
            preview = f"{preview} +{len(unique_values) - max_items}"
        return preview

    @staticmethod
    def _resolve_row_product_name(row):
        if getattr(row, "tabla", "") == Solicitud.Tabla.PRODUCTO and getattr(row, "producto", None):
            return str(getattr(row.producto, "nombre", "") or "").strip()
        if getattr(row, "producto_solicitado", None):
            return str(getattr(row.producto_solicitado, "nombre", "") or "").strip()
        return ""

    @staticmethod
    def _resolve_row_resolved_product(row):
        if getattr(row, "tabla", "") == Solicitud.Tabla.PRODUCTO and getattr(row, "producto", None):
            codigo = str(getattr(row.producto, "codigo", "") or "").strip()
            nombre = str(getattr(row.producto, "nombre", "") or "").strip()
            return f"{codigo} {nombre}".strip()

        producto_solicitado = getattr(row, "producto_solicitado", None)
        producto_resuelto = getattr(producto_solicitado, "producto", None)
        if producto_resuelto is None:
            return ""

        codigo = str(getattr(producto_resuelto, "codigo", "") or "").strip()
        nombre = str(getattr(producto_resuelto, "nombre", "") or "").strip()
        return f"{codigo} {nombre}".strip()

    @staticmethod
    def _sync_group_shared_fields(instance, payload):
        grupo_codigo = str(getattr(instance, "grupo_codigo", "") or "").strip()
        if not grupo_codigo:
            return

        sync_sucursal = "sucursal_id" in payload
        sync_auto = any(k in payload for k in ("marca", "modelo", "motor", "anio"))
        sync_cliente = any(
            key in payload
            for key in (
                "cliente_id",
                "cliente_nombres",
                "cliente_apellidos",
                "cliente_cedula_ruc",
                "cliente_correo",
                "cliente_telefono",
                "cliente_direccion",
            )
        )

        if not any((sync_sucursal, sync_auto, sync_cliente)):
            return

        siblings = (
            Solicitud.objects.select_related("cliente", "sucursal")
            .filter(grupo_codigo=grupo_codigo)
            .exclude(pk=instance.pk)
        )
        for sibling in siblings:
            update_fields = []

            if sync_sucursal and sibling.sucursal_id != instance.sucursal_id:
                sibling.sucursal = instance.sucursal
                update_fields.append("sucursal")
            if sync_sucursal and sibling.codigo != instance.codigo:
                sibling.codigo = instance.codigo
                update_fields.append("codigo")

            if sync_auto:
                for field in ("marca", "modelo", "motor", "anio"):
                    if getattr(sibling, field) != getattr(instance, field):
                        setattr(sibling, field, getattr(instance, field))
                        update_fields.append(field)

            if sync_cliente and sibling.cliente_id != instance.cliente_id:
                sibling.cliente = instance.cliente
                update_fields.append("cliente")

            if update_fields:
                sibling.save(update_fields=update_fields)

    @staticmethod
    def _parse_bool_param(raw_value):
        if raw_value is None:
            return None
        value = str(raw_value).strip().lower()
        if value in {"1", "true", "t", "si", "yes"}:
            return True
        if value in {"0", "false", "f", "no"}:
            return False
        return None

    @staticmethod
    def _parse_oem_codes(raw_value):
        if isinstance(raw_value, list):
            raw_items = raw_value
        else:
            raw_items = str(raw_value or "").replace(";", ",").replace("\n", ",").split(",")

        codes = []
        seen = set()
        for value in raw_items:
            code = str(value or "").strip()
            if not code:
                continue
            key = code.lower()
            if key in seen:
                continue
            seen.add(key)
            codes.append(code)
        return codes

    @staticmethod
    def _get_producto_stock_total(producto_id):
        if not producto_id:
            return 0
        aggregated = (
            Inventario.objects.filter(
                producto_id=producto_id,
            ).aggregate(total=Coalesce(Sum("cantidad"), Value(0)))
        )
        return int(aggregated.get("total") or 0)

    @staticmethod
    def _get_producto_stock_por_sucursal(producto_id):
        if not producto_id:
            return []
        rows = (
            Inventario.objects.filter(producto_id=producto_id)
            .values(
                sucursal_id=F("subdivision__division__bodega__sucursal_id"),
                sucursal_nombre=F("subdivision__division__bodega__sucursal__nombre"),
            )
            .annotate(cantidad=Coalesce(Sum("cantidad"), Value(0)))
            .filter(cantidad__gt=0)
            .order_by("-cantidad", "sucursal_nombre")
        )
        return [
            {
                "sucursal_id": int(row.get("sucursal_id") or 0),
                "sucursal_nombre": str(row.get("sucursal_nombre") or "").strip(),
                "cantidad": int(row.get("cantidad") or 0),
            }
            for row in rows
            if int(row.get("cantidad") or 0) > 0
        ]

    @staticmethod
    def _format_stock_por_sucursal(sucursales_stock):
        partes = []
        for item in sucursales_stock:
            nombre = str(item.get("sucursal_nombre") or "Sucursal").strip() or "Sucursal"
            cantidad = int(item.get("cantidad") or 0)
            if cantidad <= 0:
                continue
            partes.append(f"{nombre}: {cantidad}")
        return ", ".join(partes) if partes else "inventario general"

    def _resolve_cliente(self, payload):
        cliente_id = payload.get("cliente_id")
        if cliente_id:
            cliente = Cliente.objects.filter(pk=cliente_id).first()
            if not cliente:
                return None, {"cliente_id": "Cliente no encontrado."}
            return cliente, None

        cliente_data = payload.get("cliente")
        if cliente_data in (None, "", {}):
            return None, None
        if not isinstance(cliente_data, dict):
            return None, {"cliente": "Formato invalido para cliente."}

        cedula_ruc = str(cliente_data.get("cedula_ruc") or "").strip()
        nombres = str(cliente_data.get("nombres") or "").strip()
        apellidos = str(cliente_data.get("apellidos") or "").strip()
        correo = str(cliente_data.get("correo") or "").strip()
        telefono = str(cliente_data.get("telefono") or "").strip()
        direccion = str(cliente_data.get("direccion") or "").strip()

        missing_fields = []
        if not nombres:
            missing_fields.append("nombres")
        if not apellidos:
            missing_fields.append("apellidos")
        if not cedula_ruc:
            missing_fields.append("cedula/ruc")

        if missing_fields:
            return None, {"cliente": f"Faltan campos obligatorios del cliente: {', '.join(missing_fields)}."}

        if cedula_ruc:
            cliente_existente = Cliente.objects.filter(cedula_ruc__iexact=cedula_ruc).first()
            if cliente_existente:
                return cliente_existente, None

        cliente = Cliente.objects.create(
            nombres=nombres,
            apellidos=apellidos,
            correo=correo,
            telefono=telefono,
            direccion=direccion,
            cedula_ruc=cedula_ruc,
        )
        return cliente, None
