from django.db.models.signals import post_delete, post_save
from django.dispatch import receiver

from .models import Inventario
from .por_ubicar import purge_empty_special_rows_on_commit


@receiver(post_save, sender=Inventario)
def borrar_ubicacion_temporal_vacia(sender, instance, raw=False, **kwargs):
    """Cuando una fila de POR UBICAR o TEMPORAL queda en 0 se elimina sola."""
    if raw or instance.cantidad is None or int(instance.cantidad) > 0:
        return
    purge_empty_special_rows_on_commit([instance.pk])


@receiver(post_delete, sender=Inventario)
def quitar_ubicacion_de_revisiones(sender, instance, **kwargs):
    """Si se quita una ubicacion del producto, tambien sale de las revisiones de
    inventario abiertas o por verificar (ver app.ubicaciones_revision)."""
    try:
        sucursal_id = instance.subdivision.division.bodega.sucursal_id
    except Exception:
        return
    from app.ubicaciones_revision import prune_removed_locations_on_commit

    prune_removed_locations_on_commit(sucursal_id, instance.producto_id)
