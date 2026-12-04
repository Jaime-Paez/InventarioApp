from decimal import Decimal

from django.contrib.auth import get_user_model
from django.test import TestCase
from rest_framework.test import APIClient

from inventario.models import Sucursal
from productos.models import Producto

from .models import Solicitud

BASE = "/solicitudes/solicitudes/"


class PedidosRepetidosBase(TestCase):
    """Datos comunes: dos usuarios, una sucursal y un producto de catalogo."""

    def setUp(self):
        User = get_user_model()
        self.ana = User.objects.create_superuser(
            username="ana@test.com", email="ana@test.com", password="x", first_name="Ana", last_name="Perez"
        )
        self.luis = User.objects.create_superuser(
            username="luis@test.com", email="luis@test.com", password="x", first_name="Luis", last_name="Mora"
        )
        self.sucursal = Sucursal.objects.create(nombre="9 de Octubre", direccion="Av 1")
        self.producto = Producto.objects.create(codigo="451104", nombre="Filtro", precio=Decimal("10"))

    def _client(self, user):
        client = APIClient()
        client.force_authenticate(user)
        return client

    def _crear(self, user, productos):
        response = self._client(user).post(
            f"{BASE}crear-lote/",
            {"sucursal_id": self.sucursal.id, "productos": productos},
            format="json",
        )
        self.assertEqual(response.status_code, 201, response.data)
        return response.data["results"][0]

    def _lista(self):
        response = self._client(self.ana).get(BASE, {"estado": "solicitado"})
        self.assertEqual(response.status_code, 200, response.data)
        data = response.data
        rows = data["results"] if isinstance(data, dict) else data
        return {row["codigo"]: row for row in rows}


class PedidosRepetidosTests(PedidosRepetidosBase):
    """Mismo producto pedido varias veces (codigo JP, OEM o referencia): la
    tabla dice quienes lo pidieron."""

    def test_guarda_quien_pidio_y_la_referencia(self):
        row = self._crear(self.ana, [{"nombre": "Bomba", "referencia": "AB-123", "oems": ["OEM9"], "cantidad": 1}])
        solicitud = Solicitud.objects.get(pk=row["id"])
        self.assertEqual(solicitud.creado_por, self.ana)
        self.assertEqual(solicitud.producto_solicitado.referencia, "AB-123")
        self.assertEqual(row["pedido_por"], "Ana Perez")
        self.assertEqual(row["detalles"][0]["referencia"], "AB-123")
        self.assertEqual(row["repetidos"], [])

    def test_mismo_codigo_jp_dos_veces(self):
        self._crear(self.ana, [{"producto_id": self.producto.id, "cantidad": 1}])
        self._crear(self.luis, [{"producto_id": self.producto.id, "cantidad": 2}])
        rows = self._lista()
        self.assertEqual(len(rows), 2)
        for row in rows.values():
            self.assertEqual(sorted(row["usuarios_pidieron"]), ["Ana Perez", "Luis Mora"])
            self.assertEqual(row["repetidos"][0]["veces"], 2)

    def test_misma_referencia_sin_importar_guiones(self):
        self._crear(self.ana, [{"nombre": "Bomba", "referencia": "AB-123", "cantidad": 1}])
        self._crear(self.luis, [{"nombre": "Bomba agua", "referencia": "ab 123", "cantidad": 1}])
        rows = self._lista()
        for row in rows.values():
            self.assertEqual(len(row["repetidos"]), 1)

    def test_mismo_oem(self):
        self._crear(self.ana, [{"nombre": "Bomba", "oems": ["9801234"], "cantidad": 1}])
        self._crear(self.luis, [{"nombre": "Otra", "oems": ["98-01234"], "cantidad": 1}])
        rows = self._lista()
        for row in rows.values():
            self.assertEqual(row["repetidos"][0]["veces"], 2)

    def test_productos_distintos_no_se_marcan(self):
        self._crear(self.ana, [{"nombre": "Bomba", "referencia": "AB-123", "cantidad": 1}])
        self._crear(self.luis, [{"nombre": "Otra", "referencia": "XY-999", "cantidad": 1}])
        rows = self._lista()
        for row in rows.values():
            self.assertEqual(row["repetidos"], [])
            self.assertEqual(len(row["usuarios_pidieron"]), 1)


class RevisionSinCasasTests(TestCase):
    """Con codigo JP o con referencia + casa comercial no se eligen casas en
    la revision; solo con OEM sigue el proceso normal."""

    def setUp(self):
        from casa_comercial.models import CasaComercial

        User = get_user_model()
        self.admin = User.objects.create_superuser(username="adm@test.com", email="adm@test.com", password="x")
        self.client_api = APIClient()
        self.client_api.force_authenticate(self.admin)
        self.sucursal = Sucursal.objects.create(nombre="Valle", direccion="Av 1")
        self.casa = CasaComercial.objects.create(nombre="Mann Filter", codigo="MF")

    def _crear(self, producto):
        response = self.client_api.post(
            f"{BASE}crear-lote/",
            {"sucursal_id": self.sucursal.id, "productos": [producto]},
            format="json",
        )
        self.assertEqual(response.status_code, 201, response.data)
        return Solicitud.objects.get(pk=response.data["results"][0]["id"])

    def _revisar(self, solicitud, referencias=None):
        return self.client_api.post(
            f"{BASE}{solicitud.id}/revisar/", {"referencias": referencias or []}, format="json"
        )

    def test_guarda_la_casa_comercial_que_manda_el_formulario(self):
        solicitud = self._crear({
            "nombre": "Filtro aire", "referencia": "8A0172", "producto_casa_comercial_id": self.casa.id, "cantidad": 1,
        })
        self.assertEqual(solicitud.producto_solicitado.casa_comercial, self.casa)

    def test_con_referencia_y_casa_se_acepta_sin_elegir_casas(self):
        solicitud = self._crear({
            "nombre": "Filtro aire", "referencia": "8A0172", "producto_casa_comercial_id": self.casa.id, "cantidad": 1,
        })
        response = self._revisar(solicitud)
        self.assertEqual(response.status_code, 200, response.data)
        solicitud.refresh_from_db()
        self.assertEqual(solicitud.estado, Solicitud.Estado.REVISADO)
        revision = solicitud.revisiones.get()
        self.assertEqual((revision.casa_comercial, revision.referencia), (self.casa, "8A0172"))
        aceptados = self.client_api.get(f"{BASE}aceptados-por-casa/", {"casa_comercial_id": self.casa.id})
        self.assertEqual([r["referencia"] for r in aceptados.data["results"]], ["8A0172"])

    def test_solo_oem_pide_referencias(self):
        solicitud = self._crear({"nombre": "Bomba", "oems": ["9801234"], "cantidad": 1})
        self.assertEqual(self._revisar(solicitud).status_code, 400)
        response = self._revisar(solicitud, [{"casa_comercial_id": self.casa.id, "referencia": "X1"}])
        self.assertEqual(response.status_code, 200, response.data)


class YaPedidoTests(PedidosRepetidosBase):
    """Antes de pedir: avisa si ya lo pidieron o si ya se esta importando; se
    puede pedir igual como apoyo."""

    def _ya_pedido(self, body):
        response = self._client(self.luis).post(f"{BASE}ya-pedido/", body, format="json")
        self.assertEqual(response.status_code, 200, response.data)
        return response.data

    def test_avisa_si_alguien_ya_lo_pidio(self):
        self._crear(self.ana, [{"nombre": "Bomba", "referencia": "AB-123", "cantidad": 2}])
        data = self._ya_pedido({"referencia": "ab123"})
        self.assertEqual(len(data["solicitudes"]), 1)
        self.assertEqual(data["solicitudes"][0]["usuario"], "Ana Perez")
        self.assertEqual(self._ya_pedido({"referencia": "ZZ-999"})["solicitudes"], [])

    def test_avisa_si_ya_se_esta_importando(self):
        from importaciones.models import Importacion, ImportacionDetalle

        from casa_comercial.models import CasaComercial

        casa = CasaComercial.objects.create(nombre="Mann", codigo="MN")
        importacion = Importacion.objects.create(codigo="IMP-1", estado=Importacion.ESTADO_EN_CAMINO, casa_comercial=casa)
        ImportacionDetalle.objects.create(importacion=importacion, producto=self.producto, cantidad=5)
        data = self._ya_pedido({"producto_id": self.producto.id})
        self.assertEqual([i["codigo"] for i in data["importaciones"]], ["IMP-1"])
        self.assertEqual(data["importaciones"][0]["cantidad"], 5)

    def test_apoyar_queda_marcado(self):
        self._crear(self.ana, [{"producto_id": self.producto.id, "cantidad": 1}])
        row = self._crear(self.luis, [{"producto_id": self.producto.id, "cantidad": 1, "apoyo": True}])
        self.assertTrue(Solicitud.objects.get(pk=row["id"]).es_apoyo)
        self.assertTrue(row["es_apoyo"])
        apoyos = [p["es_apoyo"] for p in row["repetidos"][0]["pedidos"]]
        self.assertEqual(sorted(apoyos), [False, True])


class AceptadosPedidoPorTests(PedidosRepetidosBase):
    def test_lista_plana_trae_pedido_por_y_repetidos(self):
        self._crear(self.ana, [{"producto_id": self.producto.id, "cantidad": 1}])
        self._crear(self.luis, [{"producto_id": self.producto.id, "cantidad": 1}])
        response = self._client(self.ana).get(BASE, {"flat": "1"})
        self.assertEqual(response.status_code, 200, response.data)
        rows = response.data["results"] if isinstance(response.data, dict) else response.data
        self.assertEqual(len(rows), 2)
        for row in rows:
            self.assertEqual(sorted(row["usuarios_pidieron"]), ["Ana Perez", "Luis Mora"])
            self.assertEqual(row["repetidos"][0]["veces"], 2)


class YaImportadoNoCuentaTests(PedidosRepetidosBase):
    def test_lo_ya_importado_no_cuenta_como_repetido(self):
        from casa_comercial.models import CasaComercial
        from importaciones.models import Importacion, ImportacionDetalle

        primera = self._crear(self.ana, [{"producto_id": self.producto.id, "cantidad": 1}])
        casa = CasaComercial.objects.create(nombre="Mann", codigo="MN")
        importacion = Importacion.objects.create(codigo="IMP-9", estado="importada", casa_comercial=casa)
        ImportacionDetalle.objects.create(
            importacion=importacion, producto=self.producto, cantidad=1, solicitud_id=primera["id"]
        )
        segunda = self._crear(self.luis, [{"producto_id": self.producto.id, "cantidad": 1}])
        self.assertEqual(segunda["repetidos"], [])
        data = self._client(self.luis).post(
            f"{BASE}ya-pedido/", {"producto_id": self.producto.id}, format="json"
        ).data
        # Solo aparece la pendiente; la ya importada no.
        self.assertEqual([r["solicitud_id"] for r in data["solicitudes"]], [segunda["id"]])
        self.assertEqual(data["importaciones"], [])


class ApoyoSeSumaTests(PedidosRepetidosBase):
    """El apoyo a una solicitud ya aceptada no sale como pedido nuevo: se ve
    en esa solicitud (Aceptados) como otra persona que lo pidio."""

    def test_apoyo_a_solicitud_aceptada(self):
        original = self._crear(self.ana, [{"producto_id": self.producto.id, "cantidad": 1}])
        revisar = self._client(self.ana).post(f"{BASE}{original['id']}/revisar/", {"referencias": []}, format="json")
        self.assertEqual(revisar.status_code, 200, revisar.data)

        apoyo = self._crear(self.luis, [{
            "producto_id": self.producto.id, "cantidad": 3, "apoyo": True, "apoya_a_id": original["id"],
        }])
        apoyo_obj = Solicitud.objects.get(pk=apoyo["id"])
        self.assertEqual(apoyo_obj.apoya_a_id, original["id"])
        self.assertEqual(apoyo_obj.estado, Solicitud.Estado.REVISADO)

        # No aparece como pedido nuevo en Solicitudes.
        grouped = self._client(self.ana).get(BASE).data
        grouped_rows = grouped["results"] if isinstance(grouped, dict) else grouped
        self.assertEqual([r["id"] for r in grouped_rows], [original["id"]])

        # En Aceptados (lista plana) sale una sola fila, con los dos que lo pidieron.
        flat = self._client(self.ana).get(BASE, {"flat": "1", "estado": "revisado"}).data
        flat_rows = flat["results"] if isinstance(flat, dict) else flat
        self.assertEqual([r["id"] for r in flat_rows], [original["id"]])
        self.assertEqual(sorted(flat_rows[0]["usuarios_pidieron"]), ["Ana Perez", "Luis Mora"])
        pedidos = flat_rows[0]["repetidos"][0]["pedidos"]
        self.assertEqual([(p["usuario"], p["es_apoyo"]) for p in pedidos], [("Ana Perez", False), ("Luis Mora", True)])


class PendienteNoSeCompararConAceptadasTests(PedidosRepetidosBase):
    def test_pendiente_no_cuenta_pedido_si_la_otra_ya_esta_aceptada(self):
        original = self._crear(self.ana, [{"producto_id": self.producto.id, "cantidad": 1}])
        revisar = self._client(self.ana).post(f"{BASE}{original['id']}/revisar/", {"referencias": []}, format="json")
        self.assertEqual(revisar.status_code, 200, revisar.data)
        nueva = self._crear(self.luis, [{"producto_id": self.producto.id, "cantidad": 1}])
        self.assertEqual(nueva["repetidos"], [])
