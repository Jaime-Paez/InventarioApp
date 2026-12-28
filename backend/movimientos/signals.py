from django.db import transaction
from django.db.models.signals import post_delete
from django.dispatch import receiver

from .models import SolicitudTraslado


@receiver(post_delete, sender=SolicitudTraslado)
def quitar_recordatorios_de_solicitud_eliminada(sender, instance, **kwargs):
    """Una solicitud de traslado eliminada no deja recordatorios huerfanos:
    si no, la alerta "Tienes una solicitud de traslado pendiente" sigue
    sonando y al abrirla sale "No se encontro la solicitud de traslado"."""
    from app.models import ReminderState

    solicitud_id = str(instance.pk)
    with transaction.atomic():
        store = ReminderState.get_global(for_update=True)
        payload = store.payload if isinstance(store.payload, list) else []

        def es_de_la_solicitud(entry):
            context = entry.get("context") if isinstance(entry, dict) else None
            return (
                isinstance(context, dict)
                and context.get("type") == "solicitud_traslado"
                and str(context.get("id")) == solicitud_id
            )

        restantes = [entry for entry in payload if not es_de_la_solicitud(entry)]
        if len(restantes) != len(payload):
            store.payload = restantes
            store.save(update_fields=["payload", "updated_at"])
