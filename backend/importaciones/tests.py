from decimal import Decimal

from django.contrib.auth import get_user_model
from django.test import TestCase
from rest_framework.test import APIClient

from casa_comercial.models import CasaComercial
from inventario.models import Sucursal
from productos.models import Producto

from .models import Importacion, ImportacionEnvio, ImportacionEnvioDetalle

BASE_URL = "/importaciones/importaciones"


class BorradorRecepcionEnvioTests(TestCase):
    def setUp(self):
        User = get_user_model()
        self.admin = User.objects.create_superuser(
            username="admin@test.com", email="admin@test.com", password="x"
        )
        self.client = APIClient()
        self.client.force_authenticate(self.admin)
        self.sucursal = Sucursal.objects.create(nombre="Norte", direccion="Av 1")
        casa = CasaComercial.objects.create(nombre="Casa", codigo="C1")
        importacion = Importacion.objects.create(codigo="IMP-1", casa_comercial=casa)
        self.producto = Producto.objects.create(codigo="P-1", nombre="Filtro", precio=Decimal("10"))
        self.envio = ImportacionEnvio.objects.create(importacion=importacion, sucursal=self.sucursal)
        ImportacionEnvioDetalle.objects.create(envio=self.envio, producto=self.producto, cantidad=5)

    def _url(self, envio_id=None):
        return f"{BASE_URL}/envios/{envio_id or self.envio.id}/borrador-recepcion/"

    def test_guarda_y_devuelve_borrador_en_envios_pendientes(self):
        response = self.client.patch(
            self._url(),
            {
                "items": {
                    str(self.producto.id): {
                        "cantidad_recibida": 4,
                        "recepcion_revisada": True,
                        "novedad": " falta uno ",
                        "ubicaciones": [
                            {"subdivision_id": 7, "cantidad": 4},
                            {"subdivision_id": None, "cantidad": 1},
                        ],
                    }
                }
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200)

        listado = self.client.get(f"{BASE_URL}/envios-pendientes/")
        self.assertEqual(listado.status_code, 200)
        row = next(r for r in listado.json() if r["envio_id"] == self.envio.id)
        self.assertEqual(
            row["borrador_recepcion"],
            {
                str(self.producto.id): {
                    "cantidad_recibida": 4,
                    "recepcion_revisada": True,
                    "novedad": "falta uno",
                    "ubicaciones": [{"subdivision_id": 7, "cantidad": 4}],
                }
            },
        )

    def test_guarda_nota_general(self):
        response = self.client.patch(
            self._url(),
            {
                "items": {str(self.producto.id): {"cantidad_recibida": 5, "recepcion_revisada": True}},
                "tiene_novedad_general": True,
                "nota_general": "Caja golpeada",
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200)
        self.envio.refresh_from_db()
        self.assertEqual(
            self.envio.borrador_recepcion["__meta__"],
            {"tiene_novedad_general": True, "nota_general": "Caja golpeada"},
        )
        self.assertTrue(self.envio.borrador_recepcion[str(self.producto.id)]["recepcion_revisada"])

    def test_envio_recibido_no_acepta_borrador(self):
        ImportacionEnvio.objects.filter(pk=self.envio.pk).update(estado=ImportacionEnvio.ESTADO_RECIBIDO)
        response = self.client.patch(self._url(), {"items": {}}, format="json")
        self.assertEqual(response.status_code, 404)

    def test_items_invalidos(self):
        response = self.client.patch(self._url(), {"items": []}, format="json")
        self.assertEqual(response.status_code, 400)

    def test_usuario_sin_acceso_a_la_sucursal(self):
        otro = get_user_model().objects.create_user(
            username="otro@test.com", email="otro@test.com", password="x"
        )
        client = APIClient()
        client.force_authenticate(otro)
        response = client.patch(self._url(), {"items": {}}, format="json")
        self.assertIn(response.status_code, (403, 404))
        self.envio.refresh_from_db()
        self.assertEqual(self.envio.borrador_recepcion, {})


class SugerenciaProductosNuevosTests(TestCase):
    """En la sugerencia (borrador) los productos nuevos no entran al catalogo
    ni se exige cantidad; al pedir la cotizacion se exige la cantidad. Los
    productos nuevos se crean con su PVP aprox. recien al importar, y solo
    los que si se importan."""

    def setUp(self):
        User = get_user_model()
        self.admin = User.objects.create_superuser(
            username="admin-sug@test.com", email="admin-sug@test.com", password="x"
        )
        self.client = APIClient()
        self.client.force_authenticate(self.admin)
        self.casa = CasaComercial.objects.create(
            nombre="Casa Imp", codigo="CI", tipo=CasaComercial.TIPO_IMPORTACION
        )
        self.existente = Producto.objects.create(codigo="EX-1", nombre="Faro", precio=Decimal("20"))

    def _crear(self, cantidad_nuevo=0):
        response = self.client.post(
            f"{BASE_URL}/",
            {
                "casa_comercial_id": self.casa.id,
                "detalles": [
                    {"producto_id": self.existente.id, "cantidad": 0, "precio_estimado": "18.50"},
                    {
                        "codigo": "NUEVO-CI", "nombre": "Filtro nuevo", "referencia": "REF-NUEVO",
                        "oem": "OEM-NUEVO", "cantidad": cantidad_nuevo, "precio_estimado": "12.30",
                    },
                ],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 201, response.data)
        return Importacion.objects.get(pk=response.data["id"])

    def test_en_sugerencia_no_se_crea_el_producto_ni_se_exige_cantidad(self):
        importacion = self._crear()
        self.assertFalse(Producto.objects.filter(codigo="NUEVO-CI").exists())
        detalle = importacion.detalles.get(codigo="NUEVO-CI")
        self.assertIsNone(detalle.producto_id)
        self.assertEqual(detalle.precio_estimado, Decimal("12.30"))
        self.assertEqual(importacion.detalles.get(producto=self.existente).precio_estimado, Decimal("18.50"))

    def test_coincidencia_se_guarda_y_se_conserva_al_guardar(self):
        """El amarillo/naranja de la vista previa queda en la sugerencia solo
        como referencia (no crea el producto) y un guardado que no la manda
        no la borra."""
        response = self.client.post(
            f"{BASE_URL}/",
            {
                "casa_comercial_id": self.casa.id,
                "detalles": [{
                    "codigo": "SUG-CI", "nombre": "Copela", "oem": "516533", "cantidad": 0,
                    "coincidencia": "oem", "coincidencia_codigo": "C0583CL",
                    "coincidencia_casa": "Otra", "coincidencia_precio": "30.00",
                }],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 201, response.data)
        importacion = Importacion.objects.get(pk=response.data["id"])
        self.assertFalse(Producto.objects.filter(codigo="SUG-CI").exists())

        response = self.client.patch(
            f"{BASE_URL}/{importacion.id}/",
            {"detalles": [{"codigo": "SUG-CI", "nombre": "Copela", "cantidad": 2}]},
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        detalle = importacion.detalles.get(codigo="SUG-CI")
        self.assertEqual(detalle.coincidencia, "oem")
        self.assertEqual(detalle.coincidencia_codigo, "C0583CL")
        self.assertEqual(detalle.coincidencia_casa, "Otra")
        self.assertEqual(detalle.coincidencia_precio, Decimal("30.00"))

    def test_pedir_cotizacion_permite_cantidad_cero(self):
        """La cantidad se completa en la verificacion (Cant. aprox.)."""
        importacion = self._crear()
        response = self.client.post(f"{BASE_URL}/{importacion.id}/pedir-cotizacion/")
        self.assertEqual(response.status_code, 200, response.data)
        importacion.refresh_from_db()
        self.assertEqual(importacion.estado, Importacion.ESTADO_COTIZACION)
        self.assertFalse(Producto.objects.filter(codigo="NUEVO-CI").exists())

    def test_sugerencia_incompleta_se_crea_pero_no_pasa_a_cotizacion(self):
        """Un producto sin catalogo al que le falta codigo, referencia o
        descripcion no impide crear la sugerencia, solo pedir la cotizacion;
        completado, ya se puede (con cantidad 0). El OEM no es obligatorio:
        hay casas cuyos productos no tienen OEM."""
        response = self.client.post(
            f"{BASE_URL}/",
            {
                "casa_comercial_id": self.casa.id,
                "detalles": [
                    {"producto_id": self.existente.id, "cantidad": 0},
                    {"codigo": "INC-1", "nombre": "Sin referencia ni OEM", "cantidad": 0},
                    {"codigo": "", "nombre": "", "referencia": "REF-INC-2", "oem": "OEM-INC-2", "cantidad": 0},
                ],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 201, response.data)
        importacion = Importacion.objects.get(pk=response.data["id"])

        response = self.client.post(f"{BASE_URL}/{importacion.id}/pedir-cotizacion/")
        self.assertEqual(response.status_code, 400)
        for falta in ("1 sin referencia", "1 sin descripción"):
            self.assertIn(falta, response.data["detail"])
        # Ni el OEM ni el codigo JP son obligatorios (el codigo se completa al
        # confirmar la llegada).
        self.assertNotIn("OEM", response.data["detail"])
        self.assertNotIn("código", response.data["detail"])
        importacion.refresh_from_db()
        self.assertEqual(importacion.estado, Importacion.ESTADO_BORRADOR)

        # Sin OEM, pero con referencia: ya puede pasar a cotizacion.
        importacion.detalles.filter(codigo="INC-1").update(referencia="REF-INC-1")
        importacion.detalles.filter(referencia="REF-INC-2").update(nombre="Ya completo")
        response = self.client.post(f"{BASE_URL}/{importacion.id}/pedir-cotizacion/")
        self.assertEqual(response.status_code, 200, response.data)

    def _pedir_cotizacion(self, importacion):
        importacion.detalles.filter(producto=self.existente).update(cantidad=2)
        response = self.client.post(f"{BASE_URL}/{importacion.id}/pedir-cotizacion/")
        self.assertEqual(response.status_code, 200, response.data)

    def _importar(self, importacion, seleccionados):
        response = self.client.post(
            f"{BASE_URL}/{importacion.id}/importar/",
            {"numero_factura": "F-1", "detalles_seleccionados": seleccionados},
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)

    def test_pedir_cotizacion_no_crea_los_productos_nuevos(self):
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        self.assertFalse(Producto.objects.filter(codigo="NUEVO-CI").exists())
        self.assertIsNone(importacion.detalles.get(codigo="NUEVO-CI").producto_id)

    def test_guardar_en_verificacion_no_crea_productos(self):
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        response = self.client.patch(
            f"{BASE_URL}/{importacion.id}/",
            {
                "detalles": [
                    {"producto_id": self.existente.id, "cantidad": 2},
                    {"codigo": "NUEVO-CI", "nombre": "Filtro nuevo", "cantidad": 3},
                ],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertFalse(Producto.objects.filter(codigo="NUEVO-CI").exists())

    def test_codigo_existente_se_vincula_a_ese_producto(self):
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        otro = Producto.objects.create(codigo="OT-1", nombre="Bomba", precio=Decimal("9"))
        response = self.client.patch(
            f"{BASE_URL}/{importacion.id}/",
            {
                "detalles": [
                    {"producto_id": self.existente.id, "cantidad": 2},
                    {"codigo": "ot-1", "nombre": "Bomba", "cantidad": 1},
                ],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(importacion.detalles.get(codigo="ot-1").producto_id, otro.id)
        self.assertEqual(Producto.objects.filter(codigo__iexact="OT-1").count(), 1)

    def test_codigo_repetido_con_otra_referencia_pasa_a_confirmacion(self):
        """Mismo codigo dos veces con referencias distintas de la fabrica: se
        guarda en la verificacion y pasa a confirmacion, cada fila aparte."""
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        response = self.client.patch(
            f"{BASE_URL}/{importacion.id}/",
            {
                "detalles": [
                    {"producto_id": self.existente.id, "referencia": "QFA0332", "cantidad": 2,
                     "precio_estimado": "10.00", "cantidad_aproximada": 2},
                    {"codigo": "ex-1", "nombre": "Faro", "referencia": "QFA0677", "cantidad": 1,
                     "precio_estimado": "11.00", "cantidad_aproximada": 1},
                ],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        # El codigo escrito es ese mismo producto: quedan dos filas de EX-1.
        self.assertEqual(importacion.detalles.filter(producto=self.existente).count(), 2)
        response = self.client.post(f"{BASE_URL}/{importacion.id}/confirmar/")
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(
            sorted(importacion.detalles.values_list("referencia", flat=True)), ["QFA0332", "QFA0677"]
        )

    def test_codigo_repetido_con_la_misma_referencia_pasa_a_confirmacion(self):
        """El mismo codigo y la misma referencia en dos filas tampoco bloquea:
        cada fila sigue separada en toda la importacion."""
        detalles = [
            {"producto_id": self.existente.id, "referencia": "QFA0332", "cantidad": 5},
            {"producto_id": self.existente.id, "referencia": "QFA0332", "cantidad": 60},
        ]
        response = self.client.post(
            BASE_URL + "/", {"casa_comercial_id": self.casa.id, "detalles": detalles}, format="json"
        )
        self.assertEqual(response.status_code, 201, response.data)
        importacion = Importacion.objects.get(pk=response.data["id"])
        self._pedir_cotizacion(importacion)
        verificacion = [
            {**detalle, "precio_estimado": "10.00", "cantidad_aproximada": detalle["cantidad"],
             "seleccionado": None, "quitado": False}
            for detalle in detalles
        ]
        response = self.client.patch(f"{BASE_URL}/{importacion.id}/", {"detalles": verificacion}, format="json")
        self.assertEqual(response.status_code, 200, response.data)
        response = self.client.post(f"{BASE_URL}/{importacion.id}/confirmar/")
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(importacion.detalles.filter(producto=self.existente).count(), 2)

    def test_importar_deja_las_filas_separadas_y_revisa_cada_una(self):
        """Al importar, las filas del mismo producto no se juntan: cada una
        guarda su referencia y se marca (check / x) por separado."""
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        base = importacion.detalles.get(producto=self.existente)
        r9 = importacion.detalles.create(producto=self.existente, referencia="R9", cantidad=1)
        r10 = importacion.detalles.create(producto=self.existente, referencia="R10", cantidad=4)
        nuevo = importacion.detalles.get(codigo="NUEVO-CI")
        response = self.client.post(
            f"{BASE_URL}/{importacion.id}/importar/",
            {
                "numero_factura": "F-1",
                "detalles": [
                    {"detalle_id": base.id, "revision": "check"},
                    {"detalle_id": r9.id, "revision": "check", "referencia": "R9B"},
                    {"detalle_id": r10.id, "revision": "x"},
                    {"detalle_id": nuevo.id, "revision": None},
                ],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        filas = importacion.detalles.filter(producto=self.existente).order_by("id")
        self.assertEqual([f.id for f in filas], [base.id, r9.id])
        self.assertEqual(filas[1].referencia, "R9B")
        self.assertEqual(filas[1].cantidad, 1)
        # El catalogo recien recibe la referencia al dar "Importacion verificada".
        self.assertFalse(self.existente.referencias.filter(valor="R9B").exists())

    def test_confirmar_avisa_todos_los_codigos_nuevos_con_problema(self):
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        importacion.detalles.create(codigo="nuevo-ci", nombre="Otro", referencia="R2", cantidad=1)
        importacion.detalles.create(codigo="X" * 81, nombre="Largo", referencia="R3", cantidad=1)
        # Mismo código que un producto del catálogo que ya está en la lista.
        importacion.detalles.create(codigo="ex-1", nombre="Faro", referencia="R5", cantidad=1)
        # Los quitados no se revisan: no se van a crear.
        importacion.detalles.create(codigo="EX-1", nombre="Faro", referencia="R4", cantidad=1, quitado=True)
        response = self.client.post(f"{BASE_URL}/{importacion.id}/confirmar/")
        self.assertEqual(response.status_code, 400)
        motivos = {row["codigo"]: row["motivo"] for row in response.data["codigos_invalidos"]}
        # Los repetidos ya no son error: solo el código demasiado largo.
        self.assertEqual(set(motivos), {"X" * 81})
        self.assertIn("más de 80 caracteres", motivos["X" * 81])
        self.assertFalse(Producto.objects.filter(codigo__iexact="NUEVO-CI").exists())

    def test_confirmar_guarda_los_quitados_que_manda_el_guardado(self):
        """El guardado previo a confirmar manda los quitados con su marca, así
        llegan al historial antes de sacarlos."""
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        response = self.client.patch(
            f"{BASE_URL}/{importacion.id}/",
            {
                "detalles": [
                    {"producto_id": self.existente.id, "cantidad": 2, "precio_estimado": "18.50", "cantidad_aproximada": 2},
                    {"codigo": "NUEVO-CI", "nombre": "Filtro nuevo", "cantidad": 0, "quitado": True},
                ],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        response = self.client.post(f"{BASE_URL}/{importacion.id}/confirmar/")
        self.assertEqual(response.status_code, 200, response.data)
        importacion.refresh_from_db()
        estados = {row["codigo"]: row["estado"] for row in importacion.historial_verificacion}
        self.assertEqual(estados, {"EX-1": "pedido", "NUEVO-CI": "quitado"})

    def test_guardar_sin_precio_casa_conserva_la_casa_del_precio(self):
        importacion = self._crear(cantidad_nuevo=3)
        importacion.detalles.filter(codigo="NUEVO-CI").update(precio_casa="TECNOVA")
        response = self.client.patch(
            f"{BASE_URL}/{importacion.id}/",
            {
                "detalles": [
                    {"producto_id": self.existente.id, "cantidad": 2},
                    {"codigo": "NUEVO-CI", "nombre": "Filtro nuevo", "cantidad": 3, "precio_estimado": "12.30"},
                ],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(importacion.detalles.get(codigo="NUEVO-CI").precio_casa, "TECNOVA")

    def test_confirmar_guarda_que_se_pidio_y_que_no(self):
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        importacion.detalles.filter(codigo="NUEVO-CI").update(quitado=True)
        importacion.detalles.filter(producto=self.existente).update(precio_estimado=Decimal("18.50"), cantidad_aproximada=2)
        response = self.client.post(f"{BASE_URL}/{importacion.id}/confirmar/")
        self.assertEqual(response.status_code, 200, response.data)
        importacion.refresh_from_db()
        estados = {row["codigo"]: row["estado"] for row in importacion.historial_verificacion}
        self.assertEqual(estados, {"EX-1": "pedido", "NUEVO-CI": "quitado"})
        self.assertFalse(importacion.detalles.filter(codigo="NUEVO-CI").exists())

    def test_verificacion_guarda_sin_cantidades_pero_no_confirma_incompleta(self):
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        response = self.client.patch(
            f"{BASE_URL}/{importacion.id}/",
            {
                "detalles": [
                    {"producto_id": self.existente.id, "cantidad": 0, "precio_estimado": "18.50"},
                    {"codigo": "NUEVO-CI", "nombre": "Filtro nuevo", "cantidad": 0},
                ],
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        response = self.client.post(f"{BASE_URL}/{importacion.id}/confirmar/")
        self.assertEqual(response.status_code, 400)
        self.assertIn("2 sin completar", response.data["detail"])
        importacion.refresh_from_db()
        self.assertEqual(importacion.estado, "cotizacion")

    def test_importar_no_crea_los_productos_negados(self):
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        self._importar(importacion, [str(self.existente.id)])
        self.assertFalse(Producto.objects.filter(codigo="NUEVO-CI").exists())

    def test_importar_no_crea_los_productos_hasta_verificar(self):
        """Los productos nuevos recien se crean al dar "Importacion
        verificada" (marcar-llegada), no al importar."""
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        detalle_nuevo = importacion.detalles.get(codigo="NUEVO-CI")
        self._importar(importacion, [f"sc_{detalle_nuevo.id}"])
        self.assertFalse(Producto.objects.filter(codigo="NUEVO-CI").exists())
        self.assertIsNone(importacion.detalles.get(codigo="NUEVO-CI").producto_id)

    def test_importar_un_codigo_nuevo_repetido_crea_un_solo_producto(self):
        """El mismo código nuevo en dos filas: se crea un solo producto y las
        dos filas quedan separadas, vinculadas a él."""
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        otro = importacion.detalles.create(codigo="OTRO-CI", nombre="Otro", referencia="R2", cantidad=1)
        repetido = importacion.detalles.create(codigo="nuevo-ci", nombre="Repetido", referencia="R3", cantidad=1)
        detalle_nuevo = importacion.detalles.get(codigo="NUEVO-CI")
        self._importar(importacion, [f"sc_{detalle_nuevo.id}", f"sc_{otro.id}", f"sc_{repetido.id}"])
        self.assertEqual(Producto.objects.filter(codigo__iexact="NUEVO-CI").count(), 1)
        producto = Producto.objects.get(codigo__iexact="NUEVO-CI")
        detalle_nuevo.refresh_from_db()
        repetido.refresh_from_db()
        self.assertEqual(detalle_nuevo.producto_id, producto.id)
        self.assertEqual(repetido.producto_id, producto.id)
        self.assertTrue(Producto.objects.filter(codigo="OTRO-CI").exists())

    def test_importar_vincula_un_codigo_creado_mientras_tanto(self):
        importacion = self._crear(cantidad_nuevo=3)
        self._pedir_cotizacion(importacion)
        detalle_nuevo = importacion.detalles.get(codigo="NUEVO-CI")
        creado = Producto.objects.create(codigo="NUEVO-CI", nombre="Creado aparte", precio=Decimal("5"))
        self._importar(importacion, [f"sc_{detalle_nuevo.id}"])
        self.assertEqual(Producto.objects.filter(codigo__iexact="NUEVO-CI").count(), 1)
        self.assertEqual(importacion.detalles.get(codigo="NUEVO-CI").producto_id, creado.id)


class ExcelRecomendacionesPorReferenciaTests(TestCase):
    """Las recomendaciones del Excel salen tanto de la columna OEM como de la
    columna Referencia, comparando contra los OEM y las referencias del
    catalogo (un producto puede tener la referencia guardada y no el OEM)."""

    def setUp(self):
        from productos.models import OEM, OEMProducto, ProductoReferencia

        self.amerigo = CasaComercial.objects.create(nombre="AMERIGO", codigo="AM", tipo=CasaComercial.TIPO_IMPORTACION)
        tecnova = CasaComercial.objects.create(nombre="TECNOVA", codigo="CL")
        # Solo referencia guardada (sin OEM).
        self.solo_ref = Producto.objects.create(codigo="C0513CL", nombre="Soporte", precio=Decimal("60"))
        self.solo_ref.casas_comerciales.add(tecnova)
        ProductoReferencia.objects.create(producto=self.solo_ref, valor="513A9")
        # Solo OEM guardado (sin esa referencia).
        self.solo_oem = Producto.objects.create(codigo="C0583CL", nombre="Copela", precio=Decimal("30"))
        self.solo_oem.casas_comerciales.add(tecnova)
        OEMProducto.objects.create(producto=self.solo_oem, oem=OEM.objects.create(codigo="516533"))

    def _parse(self, headers, rows):
        import io
        from unittest import mock

        import openpyxl

        from .models import ImportacionExcelJob
        from .viewsets import _run_parse_excel_job

        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(headers)
        for row in rows:
            ws.append(row)
        buffer = io.BytesIO()
        wb.save(buffer)
        job = ImportacionExcelJob.objects.create()
        # El job cierra las conexiones al terminar (corre en un thread); en la
        # prueba eso romperia la transaccion.
        with mock.patch("importaciones.viewsets.connections"):
            _run_parse_excel_job(job.id, buffer.getvalue(), self.amerigo.id)
        job.refresh_from_db()
        self.assertEqual(job.estado, ImportacionExcelJob.ESTADO_LISTO, job.error)
        return {row["referencia"] or row["oem"]: row for row in job.resultado["rows"]}

    def test_solo_referencia_recomienda_por_referencia_y_por_oem(self):
        rows = self._parse(["REFERENCIA", "PVP"], [["513A9", 40], ["516533", 15]])
        self.assertEqual([m["codigo"] for m in rows["513A9"]["oem_matches"]], ["C0513CL"])
        self.assertEqual([m["codigo"] for m in rows["516533"]["oem_matches"]], ["C0583CL"])
        match = rows["516533"]["oem_matches"][0]
        self.assertEqual(match["oems"], ["516533"])
        self.assertEqual(match["precio"], 30.0)

    def test_solo_oem_tambien_encuentra_la_referencia(self):
        rows = self._parse(["OEM"], [["513A9"]])
        self.assertEqual([m["codigo"] for m in rows["513A9"]["oem_matches"]], ["C0513CL"])
        self.assertEqual(rows["513A9"]["oem_matches"][0]["referencias"], ["513A9"])


class PendienteImportacionesTests(TestCase):
    """Lo que viene en otras importaciones para la 'i' de coincidencias."""

    def test_en_camino_y_solicitado_por_producto_y_por_codigo(self):
        from .models import ImportacionDetalle
        from .viewsets import _pendiente_importaciones

        casa = CasaComercial.objects.create(nombre="Casa P", codigo="CP")
        producto = Producto.objects.create(codigo="SAS-1", nombre="Anillo", precio=Decimal("10"))
        en_camino = Importacion.objects.create(codigo="IMP-A", casa_comercial=casa, estado=Importacion.ESTADO_EN_CAMINO)
        ImportacionDetalle.objects.create(importacion=en_camino, producto=producto, cantidad=50)
        # Producto nuevo en otra importacion (aun sin producto): por codigo.
        ImportacionDetalle.objects.create(importacion=en_camino, codigo="sas-1", cantidad=5)
        confirmacion = Importacion.objects.create(codigo="IMP-B", casa_comercial=casa, estado=Importacion.ESTADO_CONFIRMACION)
        ImportacionDetalle.objects.create(importacion=confirmacion, producto=producto, cantidad=30, cantidad_confirmada=20)
        importada = Importacion.objects.create(codigo="IMP-C", casa_comercial=casa, estado=Importacion.ESTADO_IMPORTADA)
        ImportacionDetalle.objects.create(importacion=importada, producto=producto, cantidad=99)
        abierta = Importacion.objects.create(codigo="IMP-D", casa_comercial=casa, estado=Importacion.ESTADO_EN_CAMINO)
        ImportacionDetalle.objects.create(importacion=abierta, producto=producto, cantidad=7)

        resultado = _pendiente_importaciones({producto.id: "SAS-1"}, excluir_importacion_id=abierta.id)

        self.assertEqual(resultado[producto.id]["en_camino"], 55)
        self.assertEqual(resultado[producto.id]["solicitado"], 20)
