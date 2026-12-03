from decimal import Decimal
from itertools import count

from django.test import TestCase

from inventario.models import Sucursal
from movimientos.models import DetalleMovimiento, MovimientoInventario
from tipos.models import EstadoMovimiento, EstadoProducto, SubTipoMovimiento, TipoMovimiento

from .models import Producto
from .serializers import build_producto_rating_summary


class CalificacionPorDevolucionesTests(TestCase):
    """La calificacion empieza en 5 y baja segun unidades devueltas / vendidas."""

    def setUp(self):
        self._docs = count(1)
        self.sucursal = Sucursal.objects.create(nombre="Matriz", direccion="Principal")
        tipo_entrada, _ = TipoMovimiento.objects.get_or_create(nombre="Entrada")
        tipo_salida, _ = TipoMovimiento.objects.get_or_create(nombre="Salida")
        self.subtipo_venta, _ = SubTipoMovimiento.objects.get_or_create(
            tipo_movimiento=tipo_salida, nombre="Venta"
        )
        self.subtipo_dev_entrada, _ = SubTipoMovimiento.objects.get_or_create(
            tipo_movimiento=tipo_entrada, nombre="Devolucion"
        )
        self.subtipo_dev_salida, _ = SubTipoMovimiento.objects.get_or_create(
            tipo_movimiento=tipo_salida, nombre="Devolucion"
        )
        self.tipo_entrada = tipo_entrada
        self.tipo_salida = tipo_salida
        self.estado_vendido, _ = EstadoMovimiento.objects.get_or_create(nombre="Vendido")
        self.estado_recibido, _ = EstadoMovimiento.objects.get_or_create(nombre="Recibido")
        self.estado_devuelto, _ = EstadoMovimiento.objects.get_or_create(nombre="Devuelto")
        self.estado_producto, _ = EstadoProducto.objects.get_or_create(nombre="Disponible")
        self.producto = Producto.objects.create(
            codigo="RAT-001", nombre="Repuesto calificado", precio=Decimal("10.00")
        )

    def _mov(self, tipo, subtipo, estado, cantidad):
        movimiento = MovimientoInventario.objects.create(
            sucursal=self.sucursal,
            tipo_movimiento=tipo,
            sub_tipo_movimiento=subtipo,
            estado_movimiento=estado,
            fecha="2026-11-20",
            no_documento=f"RAT-{next(self._docs)}",
            funcional=True,
            descripcion="Prueba calificacion",
        )
        DetalleMovimiento.objects.create(
            movimiento_inventario=movimiento,
            producto=self.producto,
            cantidad=cantidad,
            estado_producto=self.estado_producto,
            valor=Decimal("10.00"),
            valor_total=Decimal("10.00") * cantidad,
        )

    def _vender(self, cantidad):
        self._mov(self.tipo_salida, self.subtipo_venta, self.estado_vendido, cantidad)

    def _devolver(self, cantidad):
        self._mov(self.tipo_entrada, self.subtipo_dev_entrada, self.estado_recibido, cantidad)

    def _rating(self):
        return build_producto_rating_summary(self.producto)["rating"]

    def test_sin_movimientos_empieza_en_cinco(self):
        self.assertEqual(self._rating(), 5.0)

    def test_ventas_sin_devoluciones_se_queda_en_cinco(self):
        self._vender(9)
        self.assertEqual(self._rating(), 5.0)

    def test_uno_vendido_uno_devuelto_es_cero(self):
        self._vender(1)
        self._devolver(1)
        self.assertEqual(self._rating(), 0.0)

    def test_diez_vendidos_uno_devuelto_es_cuatro_y_medio(self):
        self._vender(6)
        self._vender(4)
        self._devolver(1)
        summary = build_producto_rating_summary(self.producto)
        self.assertEqual(summary["rating"], 4.5)
        self.assertEqual(summary["sold_quantity"], 10)
        self.assertEqual(summary["returned_quantity"], 1)
        self.assertEqual(summary["return_ratio"], 0.1)

    def test_devolucion_al_proveedor_no_baja_la_calificacion(self):
        self._vender(10)
        self._mov(self.tipo_salida, self.subtipo_dev_salida, self.estado_devuelto, 3)
        self.assertEqual(self._rating(), 5.0)

    def test_mas_devuelto_que_vendido_no_baja_de_cero(self):
        self._vender(1)
        self._devolver(3)
        self.assertEqual(self._rating(), 0.0)
