"""Si no encuentran un repuesto, se sugiere donde esta el mismo en otra casa comercial."""

from decimal import Decimal

from django.test import TestCase

from inventario.models import Bodega, Division, Inventario, SubDivision, Sucursal
from productos.models import OEM, OEMProducto, Producto
from tipos.models import TipoDivision

from .views import _codigo_base_key, _inspection_equivalents


class InspeccionEquivalentesTests(TestCase):
    def setUp(self):
        self.sucursal = Sucursal.objects.create(nombre="Sur", direccion="Dir")
        tipo, _ = TipoDivision.objects.get_or_create(nombre="General")
        bodega = Bodega.objects.create(sucursal=self.sucursal, nombre="Almacen Sur")
        self.percha = Division.objects.create(bodega=bodega, tipo_division=tipo, nombre="P1")
        self.nivel = SubDivision.objects.create(division=self.percha, nombre="F1")
        sin = Division.objects.create(bodega=bodega, tipo_division=tipo, nombre="SIN UBICACION")
        self.sin_ubicacion = SubDivision.objects.create(division=sin, nombre="SIN UBICACION")
        self.buscado = self._producto("P0359RX-P")

    def _producto(self, codigo):
        return Producto.objects.create(codigo=codigo, nombre=codigo, precio=Decimal("1"))

    def _stock(self, producto, subdivision, cantidad):
        Inventario.objects.create(subdivision=subdivision, producto=producto, cantidad=cantidad)

    def _equivalentes(self):
        return _inspection_equivalents({(self.sucursal.id, self.buscado.id)}).get(
            (self.sucursal.id, self.buscado.id), []
        )

    def test_codigo_base(self):
        self.assertEqual(_codigo_base_key("P0359RX-P"), ("P0359", "-P"))
        self.assertEqual(_codigo_base_key("P0359CLO-G"), ("P0359", "-G"))
        self.assertIsNone(_codigo_base_key("PRUEBA-MULTI-01"))

    def test_por_codigo_base_mismo_tamano(self):
        ms_p = self._producto("P0359MS-P")
        ms_g = self._producto("P0359MS-G")
        self._stock(ms_p, self.nivel, 3)
        self._stock(ms_g, self.nivel, 2)
        equivalentes = self._equivalentes()
        self.assertEqual([e["codigo"] for e in equivalentes], ["P0359MS-P"])
        self.assertEqual(equivalentes[0]["criterio"], "codigo")

    def test_oem_tiene_prioridad_sobre_codigo(self):
        con_oem = self._producto("ZZ999-X")
        por_codigo = self._producto("P0359MS-P")
        oem = OEM.objects.create(codigo="1525H8")
        OEMProducto.objects.create(producto=self.buscado, oem=oem)
        OEMProducto.objects.create(producto=con_oem, oem=oem)
        self._stock(con_oem, self.nivel, 1)
        self._stock(por_codigo, self.nivel, 3)
        equivalentes = self._equivalentes()
        self.assertEqual([(e["codigo"], e["criterio"]) for e in equivalentes], [("ZZ999-X", "oem")])

    def test_sin_stock_inactivos_y_sin_ubicacion_no_cuentan(self):
        sin_stock = self._producto("P0359MS-P")
        inactivo = self._producto("P0359V-P")
        inactivo.activo = False
        inactivo.save(update_fields=["activo"])
        en_sin_ubicacion = self._producto("P0359MG-P")
        self._stock(sin_stock, self.nivel, 0)
        self._stock(inactivo, self.nivel, 5)
        self._stock(en_sin_ubicacion, self.sin_ubicacion, 4)
        self.assertEqual(self._equivalentes(), [])
