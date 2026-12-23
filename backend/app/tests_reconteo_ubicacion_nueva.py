from app import views as app_views
from app.models import InspeccionAleatoriaItem

from .tests_inspeccion_aleatoria import InspeccionAleatoriaBaseTestCase


class ReconteoUbicacionNuevaTests(InspeccionAleatoriaBaseTestCase):
    """Si el primer conteo encontro el producto en una ubicacion donde el
    sistema no lo tenia y se manda a reconteo, el reconteo tambien pide contar
    esa ubicacion (antes se perdia y al aprobar quedaba la cantidad vieja)."""

    def test_reconteo_incluye_la_ubicacion_nueva_encontrada(self):
        inspeccion = self._crear_inspeccion()
        item = inspeccion.items.get()
        # Conteo: 0 donde decia el sistema (sub_a) y 4 en una ubicacion nueva (sub_b).
        item.conteo_ubicaciones = [
            {"subdivision_id": self.sub_a.id, "cantidad_contada": 0, "cantidad_sistema": 10},
            {"subdivision_id": self.sub_b.id, "cantidad_contada": 4, "cantidad_sistema": 0},
        ]
        item.cantidad_reportada = 4
        item.estado_revision = InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE
        item.save()

        recount, error = app_views._send_item_to_recount(item, self.admin)
        self.assertIsNone(error)
        nuevo = recount.items.get()
        app_views._attach_random_inspection_locations([nuevo])
        ubicaciones = nuevo._inspection_location_payload["ubicaciones_bodega"]
        ids = [u["subdivision_id"] for u in ubicaciones]
        self.assertIn(self.sub_a.id, ids)
        self.assertIn(self.sub_b.id, ids)
        nueva = next(u for u in ubicaciones if u["subdivision_id"] == self.sub_b.id)
        self.assertTrue(nueva["encontrado_en_conteo_anterior"])
        self.assertEqual(nueva["cantidad"], 0)

    def test_reconteo_de_reconteo_sigue_incluyendola(self):
        inspeccion = self._crear_inspeccion()
        item = inspeccion.items.get()
        item.conteo_ubicaciones = [
            {"subdivision_id": self.sub_b.id, "cantidad_contada": 4, "cantidad_sistema": 0},
        ]
        item.save()
        recount, _ = app_views._send_item_to_recount(item, self.admin)
        segundo = recount.items.get()
        # El reconteo se conto sin la ubicacion nueva (como pasaba antes).
        segundo.conteo_ubicaciones = [
            {"subdivision_id": self.sub_a.id, "cantidad_contada": 0, "cantidad_sistema": 10},
        ]
        segundo.save()
        recount2, error = app_views._send_item_to_recount(segundo, self.admin)
        self.assertIsNone(error)
        tercero = recount2.items.exclude(pk=segundo.pk).get(producto=self.producto)
        app_views._attach_random_inspection_locations([tercero])
        ids = [u["subdivision_id"] for u in tercero._inspection_location_payload["ubicaciones_bodega"]]
        self.assertIn(self.sub_b.id, ids)

    def test_reconteo_no_pide_la_fila_donde_el_sistema_ya_lo_tenia_y_se_movio(self):
        """El sistema lo tenia en sub_b (cantidad_sistema 2) y se contó ahi; luego
        el producto cambio de fila (ya no hay stock en sub_b). El reconteo no
        debe mandar a buscarlo otra vez en sub_b."""
        inspeccion = self._crear_inspeccion()
        item = inspeccion.items.get()
        item.conteo_ubicaciones = [
            {"subdivision_id": self.sub_b.id, "cantidad_contada": 2, "cantidad_sistema": 2},
        ]
        item.save()
        recount, error = app_views._send_item_to_recount(item, self.admin)
        self.assertIsNone(error)
        nuevo = recount.items.get()
        app_views._attach_random_inspection_locations([nuevo])
        ids = [u["subdivision_id"] for u in nuevo._inspection_location_payload["ubicaciones_bodega"]]
        self.assertNotIn(self.sub_b.id, ids)

    def test_lo_que_esta_en_cero_nunca_se_manda_a_reconteo(self):
        from inventario.models import Inventario

        inspeccion = self._crear_inspeccion()
        item = inspeccion.items.get()
        item.conteo_ubicaciones = [
            {"subdivision_id": self.sub_b.id, "cantidad_contada": 4, "cantidad_sistema": 0},
        ]
        item.save()
        Inventario.objects.filter(producto=self.producto).update(cantidad=0)
        recount, error = app_views._send_item_to_recount(item, self.admin)
        self.assertIsNone(recount)
        self.assertIsNotNone(error)
        self.assertEqual(error.status_code, 400)

    def test_reconteo_solo_pide_la_ubicacion_del_inventario_si_ya_esta_acomodado(self):
        """Sin stock pero con ubicacion en el inventario (un admin ya lo
        acomodo): el reconteo no pide donde se encontro antes."""
        from inventario.models import Inventario

        inspeccion = self._crear_inspeccion()
        item = inspeccion.items.get()
        item.conteo_ubicaciones = [
            {"subdivision_id": self.sub_b.id, "cantidad_contada": 2, "cantidad_sistema": 0},
        ]
        item.save()
        Inventario.objects.filter(producto=self.producto, subdivision=self.sub_a).update(cantidad=0)
        nuevo = InspeccionAleatoriaItem.objects.get(pk=item.pk)
        nuevo.reconteo_de_id = item.pk
        app_views._attach_random_inspection_locations([nuevo])
        ids = [u["subdivision_id"] for u in nuevo._inspection_location_payload["ubicaciones_bodega"]]
        self.assertEqual(ids, [self.sub_a.id])

    def test_el_borrador_pendiente_descarta_ubicaciones_que_ya_no_son_del_producto(self):
        inspeccion = self._crear_inspeccion()
        item = inspeccion.items.get()
        item.conteo_ubicaciones = [
            {"subdivision_id": self.sub_a.id, "cantidad_contada": None},
            {"subdivision_id": self.sub_b.id, "cantidad_contada": 2},
        ]
        item.save()
        item = InspeccionAleatoriaItem.objects.get(pk=item.pk)
        item._inspection_location_payload = {
            "ubicaciones_bodega": [{"subdivision_id": self.sub_a.id, "label": "A", "cantidad": 10}],
        }
        data = app_views._serialize_random_inspection_item(item)
        ids = [entry["subdivision_id"] for entry in data["conteo_ubicaciones"]]
        self.assertEqual(ids, [self.sub_a.id])

    def test_una_ubicacion_en_cero_se_puede_cambiar_de_lugar(self):
        from inventario.models import Inventario

        Inventario.objects.filter(producto=self.producto, subdivision=self.sub_a).update(cantidad=0)
        respuesta = self.admin_client.post(
            "/inventario/inventario/mover/",
            {"producto_id": self.producto.id, "origen_subdivision_id": self.sub_a.id,
             "destino_subdivision_id": self.sub_b.id, "cantidad": 0},
            format="json",
        )
        self.assertEqual(respuesta.status_code, 200, respuesta.data)
        self.assertFalse(Inventario.objects.filter(producto=self.producto, subdivision=self.sub_a).exists())
        self.assertEqual(Inventario.objects.get(producto=self.producto, subdivision=self.sub_b).cantidad, 0)
        # Con unidades, "0" agrega la ubicacion nueva en 0 y el origen conserva todo.
        Inventario.objects.filter(producto=self.producto, subdivision=self.sub_b).update(cantidad=3)
        respuesta = self.admin_client.post(
            "/inventario/inventario/mover/",
            {"producto_id": self.producto.id, "origen_subdivision_id": self.sub_b.id,
             "destino_subdivision_id": self.sub_a.id, "cantidad": 0},
            format="json",
        )
        self.assertEqual(respuesta.status_code, 200, respuesta.data)
        self.assertEqual(Inventario.objects.get(producto=self.producto, subdivision=self.sub_b).cantidad, 3)
        self.assertEqual(Inventario.objects.get(producto=self.producto, subdivision=self.sub_a).cantidad, 0)

    def test_agregar_ubicacion_en_cero_sin_origen(self):
        from inventario.models import Inventario

        Inventario.objects.filter(producto=self.producto).delete()
        respuesta = self.admin_client.post(
            "/inventario/inventario/mover/",
            {"producto_id": self.producto.id, "destino_subdivision_id": self.sub_b.id, "cantidad": 0},
            format="json",
        )
        self.assertEqual(respuesta.status_code, 200, respuesta.data)
        self.assertEqual(Inventario.objects.get(producto=self.producto, subdivision=self.sub_b).cantidad, 0)
