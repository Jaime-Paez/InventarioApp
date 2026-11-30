"""Un administrador puede eliminar un traslado aprobado: el stock vuelve a como estaba."""

from decimal import Decimal

from django.contrib.auth import get_user_model
from django.db.models import Sum
from rest_framework.test import APITestCase

from inventario.models import Bodega, Division, Inventario, SubDivision, Sucursal
from productos.models import Producto
from tipos.models import EstadoMovimiento, EstadoProducto, SubTipoMovimiento, TipoDivision, TipoMovimiento

from .models import DetalleMovimiento, MovimientoInventario, SolicitudTraslado, SolicitudTrasladoDetalle

BASE = "/movimientos/movimiento_inventario/solicitudes-traslado"


class EliminarTrasladoAprobadoTests(APITestCase):
    def setUp(self):
        User = get_user_model()
        self.admin = User.objects.create_superuser(
            username="admin-del@test.com", email="admin-del@test.com", password="x"
        )
        self.normal = User.objects.create_user(
            username="normal-del@test.com", email="normal-del@test.com", password="x"
        )
        self.origen = Sucursal.objects.create(nombre="Origen", direccion="Dir 1")
        self.destino = Sucursal.objects.create(nombre="Destino", direccion="Dir 2")
        tipo, _ = TipoDivision.objects.get_or_create(nombre="General")
        self.nivel_origen = self._nivel(self.origen, "Origen")
        self.nivel_destino = self._nivel(self.destino, "Destino")
        self.producto = Producto.objects.create(codigo="DEL-1", nombre="Filtro", precio=Decimal("10"))

        tipo_entrada, _ = TipoMovimiento.objects.get_or_create(nombre="Entrada")
        tipo_salida, _ = TipoMovimiento.objects.get_or_create(nombre="Salida")
        sub_salida, _ = SubTipoMovimiento.objects.get_or_create(tipo_movimiento=tipo_salida, nombre="Traslado")
        sub_entrada, _ = SubTipoMovimiento.objects.get_or_create(tipo_movimiento=tipo_entrada, nombre="Traslado")
        self.recibido, _ = EstadoMovimiento.objects.get_or_create(nombre="Recibido")
        estado_producto, _ = EstadoProducto.objects.get_or_create(nombre="Nuevo")

        # Antes del traslado: 5 en el origen. Despues: 3 en el origen y 2 en el destino.
        Inventario.objects.create(subdivision=self.nivel_origen, producto=self.producto, cantidad=3)
        Inventario.objects.create(subdivision=self.nivel_destino, producto=self.producto, cantidad=2)

        self.solicitud = SolicitudTraslado.objects.create(
            sucursal_solicitante=self.destino,
            sucursal_proveedora=self.origen,
            fecha="2026-11-30",
            no_documento="TR-DEL-1",
            estado=SolicitudTraslado.Estados.APROBADA,
        )
        SolicitudTrasladoDetalle.objects.create(
            solicitud=self.solicitud, producto=self.producto, cantidad=2, valor=Decimal("1")
        )
        self.salida = MovimientoInventario.objects.create(
            sucursal=self.origen, sucursal_objetivo=self.destino, tipo_movimiento=tipo_salida,
            sub_tipo_movimiento=sub_salida, estado_movimiento=self.recibido, fecha="2026-11-30",
            no_documento="TR-DEL-1",
        )
        self.entrada = MovimientoInventario.objects.create(
            sucursal=self.destino, sucursal_objetivo=self.origen, tipo_movimiento=tipo_entrada,
            sub_tipo_movimiento=sub_entrada, estado_movimiento=self.recibido, fecha="2026-11-30",
            no_documento="TR-DEL-1",
        )
        for movimiento in (self.salida, self.entrada):
            DetalleMovimiento.objects.create(
                movimiento_inventario=movimiento, producto=self.producto, cantidad=2,
                estado_producto=estado_producto, valor=Decimal("1"), valor_total=Decimal("2"),
            )
        self.solicitud.movimiento_salida = self.salida
        self.solicitud.movimiento_entrada = self.entrada
        self.solicitud.save(update_fields=["movimiento_salida", "movimiento_entrada"])

    def _nivel(self, sucursal, nombre):
        tipo, _ = TipoDivision.objects.get_or_create(nombre="General")
        bodega = Bodega.objects.create(sucursal=sucursal, nombre=f"Almacen {nombre}")
        division = Division.objects.create(bodega=bodega, tipo_division=tipo, nombre="P1")
        return SubDivision.objects.create(division=division, nombre="F1")

    def _stock(self, sucursal):
        return (
            Inventario.objects.filter(
                producto=self.producto, subdivision__division__bodega__sucursal=sucursal
            ).aggregate(total=Sum("cantidad"))["total"]
            or 0
        )

    def test_admin_elimina_y_el_stock_vuelve_a_como_estaba(self):
        self.client.force_authenticate(self.admin)
        response = self.client.delete(f"{BASE}/{self.solicitud.id}/")
        self.assertEqual(response.status_code, 204, getattr(response, "data", None))
        self.assertFalse(SolicitudTraslado.objects.filter(pk=self.solicitud.id).exists())
        self.assertFalse(
            MovimientoInventario.objects.filter(pk__in=[self.salida.id, self.entrada.id]).exists()
        )
        self.assertEqual(self._stock(self.origen), 5)
        self.assertEqual(self._stock(self.destino), 0)

    def test_usuario_no_administrador_no_puede(self):
        self.client.force_authenticate(self.normal)
        response = self.client.delete(f"{BASE}/{self.solicitud.id}/")
        self.assertIn(response.status_code, (403, 404))
        self.assertTrue(SolicitudTraslado.objects.filter(pk=self.solicitud.id).exists())
        self.assertEqual(self._stock(self.origen), 3)
        self.assertEqual(self._stock(self.destino), 2)

    def test_si_lo_recibido_ya_se_movio_no_se_elimina_y_nada_cambia(self):
        Inventario.objects.filter(subdivision=self.nivel_destino).update(cantidad=1)
        self.client.force_authenticate(self.admin)
        response = self.client.delete(f"{BASE}/{self.solicitud.id}/")
        self.assertEqual(response.status_code, 400)
        self.assertTrue(SolicitudTraslado.objects.filter(pk=self.solicitud.id).exists())
        self.assertEqual(self._stock(self.origen), 3)
        self.assertEqual(self._stock(self.destino), 1)
