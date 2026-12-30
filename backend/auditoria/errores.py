"""Registro de errores que ve el administrador.

El frontend junta cada error (toast rojo, mensaje en pantalla, peticion que
falla, fallo de JavaScript) con los pasos previos y lo manda aqui; las
excepciones del servidor las guarda ErroresServidorMiddleware.
"""
import json
import re
import traceback

from django.utils.dateparse import parse_datetime
from rest_framework import status
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from usuarios.utils import is_app_admin

from .models import RegistroError

MAX_POR_ENVIO = 20
MAX_DETALLE = 300_000
MAX_CUERPO = 20_000
CLAVES_SECRETAS = re.compile(r'("(?:password|contrasena|contraseña|token|clave)\w*"\s*:\s*)"[^"]*"', re.I)


def _texto(valor, limite):
    # PostgreSQL no admite el caracter nulo en texto ni en JSON.
    return str(valor or "").replace("\x00", "")[:limite]


class RegistrarErroresAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        errores = request.data.get("errores") if isinstance(request.data, dict) else None
        if not isinstance(errores, list):
            return Response({"detail": "Formato no válido."}, status=status.HTTP_400_BAD_REQUEST)
        if not is_app_admin(request.user):
            return Response({"guardados": 0})

        registros = []
        for error in errores[:MAX_POR_ENVIO]:
            if not isinstance(error, dict):
                continue
            detalle = error.get("detalle") if isinstance(error.get("detalle"), dict) else {}
            crudo = json.dumps(detalle, ensure_ascii=False).replace("\\u0000", "")
            detalle = json.loads(crudo) if len(crudo) <= MAX_DETALLE else {"recortado": crudo[:MAX_DETALLE]}
            try:
                ocurrido = parse_datetime(str(error.get("ocurrido") or ""))
            except ValueError:
                ocurrido = None
            registros.append(
                RegistroError(
                    usuario=request.user,
                    ocurrido=ocurrido,
                    origen=_texto(error.get("origen"), 20),
                    mensaje=_texto(error.get("mensaje"), 4000),
                    pantalla=_texto(error.get("pantalla"), 200),
                    url=_texto(error.get("url"), 500),
                    version=_texto(error.get("version"), 60),
                    detalle=detalle,
                )
            )
        RegistroError.objects.bulk_create(registros)
        return Response({"guardados": len(registros)}, status=status.HTTP_201_CREATED)


class ErroresServidorMiddleware:
    """Guarda el traceback de los fallos 500 que sufre un administrador."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        # El cuerpo se lee antes de la vista: despues ya no se puede.
        try:
            if (
                request.method in ("POST", "PUT", "PATCH", "DELETE")
                and request.content_type == "application/json"
                and int(request.META.get("CONTENT_LENGTH") or 0) <= MAX_CUERPO * 10
            ):
                request._cuerpo_error = request.body
        except Exception:
            pass
        return self.get_response(request)

    def process_exception(self, request, exception):
        try:
            user = getattr(request, "user", None)
            if not is_app_admin(user):
                return None
            cuerpo = getattr(request, "_cuerpo_error", b"").decode("utf-8", "replace")
            RegistroError.objects.create(
                usuario=user,
                origen="servidor",
                mensaje=_texto(f"{type(exception).__name__}: {exception}", 4000),
                url=_texto(request.get_full_path(), 500),
                detalle={
                    "metodo": request.method,
                    "cuerpo": _texto(CLAVES_SECRETAS.sub(r'\1"***"', cuerpo), MAX_CUERPO),
                    "traceback": _texto("".join(traceback.format_exception(exception)), 60_000),
                },
            )
        except Exception:
            # Registrar el error nunca debe tapar el error original.
            pass
        return None
