"""Revisar los errores del administrador.

python manage.py ver_errores                 # pendientes, los mas nuevos primero
python manage.py ver_errores --id 12         # todo lo guardado de uno
python manage.py ver_errores --resolver 12 13 --nota "corregido en ..."
"""
import json

from django.core.management.base import BaseCommand
from django.utils import timezone

from auditoria.models import RegistroError


class Command(BaseCommand):
    help = "Lista, muestra y marca como resueltos los errores registrados."

    def add_arguments(self, parser):
        parser.add_argument("--id", type=int)
        parser.add_argument("--todos", action="store_true", help="Incluye los resueltos.")
        parser.add_argument("--limite", type=int, default=30)
        parser.add_argument("--resolver", type=int, nargs="+")
        parser.add_argument("--nota", default="")

    def handle(self, *args, **options):
        # La consola de Windows no siempre puede escribir todos los caracteres.
        stream = getattr(self.stdout, "_out", None)
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")

        if options["resolver"]:
            total = RegistroError.objects.filter(pk__in=options["resolver"]).update(
                resuelto=True, nota=options["nota"]
            )
            self.stdout.write(f"{total} marcados como resueltos.")
            return

        if options["id"]:
            error = RegistroError.objects.select_related("usuario").get(pk=options["id"])
            self.stdout.write(self._linea(error))
            self.stdout.write(f"URL: {error.url}\nVersion: {error.version}\nNota: {error.nota}")
            self.stdout.write(json.dumps(error.detalle, ensure_ascii=False, indent=2))
            return

        errores = RegistroError.objects.select_related("usuario")
        if not options["todos"]:
            errores = errores.filter(resuelto=False)
        self.stdout.write(f"{errores.count()} errores")
        for error in errores[: options["limite"]]:
            self.stdout.write(self._linea(error))

    def _linea(self, error):
        fecha = timezone.localtime(error.ocurrido or error.creado).strftime("%Y-%m-%d %H:%M:%S")
        mensaje = " ".join(error.mensaje.split())[:200]
        usuario = getattr(error.usuario, "email", "") or "-"
        return f"#{error.pk} {fecha} [{error.origen}] {error.pantalla or error.url} ({usuario}): {mensaje}"
