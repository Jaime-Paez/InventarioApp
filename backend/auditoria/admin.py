from django.contrib import admin

from .models import RegistroAuditoria, RegistroError


@admin.register(RegistroAuditoria)
class RegistroAuditoriaAdmin(admin.ModelAdmin):
    list_display = (
        "registrado_en",
        "accion",
        "content_type",
        "object_id",
        "usuario",
    )
    list_filter = ("accion", "content_type")
    search_fields = (
        "object_id",
        "representacion_objeto",
        "usuario__nombres",
        "usuario__apellidos",
    )
    readonly_fields = (
        "usuario",
        "accion",
        "content_type",
        "object_id",
        "representacion_objeto",
        "valores_previos",
        "valores_nuevos",
        "detalles",
        "registrado_en",
    )


@admin.register(RegistroError)
class RegistroErrorAdmin(admin.ModelAdmin):
    list_display = ("creado", "origen", "pantalla", "mensaje", "usuario", "resuelto")
    list_filter = ("resuelto", "origen", "pantalla")
    search_fields = ("mensaje", "url", "nota")
