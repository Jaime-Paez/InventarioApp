from decimal import Decimal

from django.contrib.auth import get_user_model
from django.test import TestCase
from rest_framework.test import APIClient

from inventario.models import Sucursal
from productos.models import Producto

from .models import Solicitud

BASE = "/solicitudes/solicitudes/"


class PedidosRepetidosTests(TestCase):
    """Mismo producto pedido varias veces (codigo JP, OEM o referencia): la
    tabla dice quienes lo pidieron."""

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
