from django.contrib.auth import get_user_model
from django.test import RequestFactory
from rest_framework.test import APITestCase

from app.models import UsuarioPreferencia

from .errores import ErroresServidorMiddleware
from .models import RegistroError


class RegistroErroresTests(APITestCase):
    def setUp(self):
        User = get_user_model()
        self.admin = User.objects.create_user(username="admin_errores", password="x")
        UsuarioPreferencia.objects.create(usuario=self.admin, es_administrador=True)
        self.otro = User.objects.create_user(username="otro_errores", password="x")

    def _enviar(self, user):
        self.client.force_authenticate(user)
        return self.client.post(
            "/errores/registrar/",
            {"errores": [{"origen": "toast", "mensaje": "Fallo\u0000 X", "ocurrido": "2026-12-30T10:00:00Z",
                          "detalle": {"pasos": [{"tipo": "clic", "texto": "Guardar\u0000"}]}}]},
            format="json",
        )

    def test_guarda_solo_los_del_administrador(self):
        self.assertEqual(self._enviar(self.otro).data["guardados"], 0)
        self.assertEqual(self._enviar(self.admin).data["guardados"], 1)
        error = RegistroError.objects.get()
        self.assertEqual(error.mensaje, "Fallo X")
        self.assertEqual(error.detalle["pasos"][0]["texto"], "Guardar")

    def test_excepcion_del_servidor_guarda_traceback_sin_claves(self):
        middleware = ErroresServidorMiddleware(lambda request: None)
        request = RequestFactory().post(
            "/algo/", '{"password": "secreta", "cantidad": 2}', content_type="application/json"
        )
        request.user = self.admin
        middleware(request)
        try:
            raise ValueError("boom")
        except ValueError as exc:
            middleware.process_exception(request, exc)
        error = RegistroError.objects.get()
        self.assertEqual(error.origen, "servidor")
        self.assertIn("ValueError: boom", error.detalle["traceback"])
        self.assertNotIn("secreta", error.detalle["cuerpo"])
