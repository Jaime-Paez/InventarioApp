from django.apps import AppConfig


class AppConfig(AppConfig):
    default_auto_field = 'django.db.models.BigAutoField'
    name = 'app'

    def ready(self):
        from django.db.models.signals import post_save

        from .models import ReminderState
        from .views import invalidate_reminders_cache

        # El sondeo de recordatorios reutiliza su respuesta unos segundos:
        # cualquier guardado del estado global en este proceso la invalida.
        post_save.connect(
            invalidate_reminders_cache,
            sender=ReminderState,
            dispatch_uid="app.invalidate_reminders_cache",
        )

        from .models import InspeccionAleatoriaDiaria
        from .views import share_inspection_with_copies

        post_save.connect(
            share_inspection_with_copies,
            sender=InspeccionAleatoriaDiaria,
            dispatch_uid="app.share_inspection_with_copies",
        )

        from django.db.models.signals import post_delete

        from .models import InspeccionAleatoriaItem
        from .views import release_orphaned_recount_source

        # Si se borra el reconteo de un producto (cualquier camino), el conteo
        # original no puede quedarse "Enviado a reconteo" sin reconteo: vuelve
        # a Pendientes para que administracion decida.
        post_delete.connect(
            release_orphaned_recount_source,
            sender=InspeccionAleatoriaItem,
            dispatch_uid="app.release_orphaned_recount_source",
        )
