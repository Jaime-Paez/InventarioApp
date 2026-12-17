from django.db.models.signals import post_delete, post_save, pre_save
from django.dispatch import receiver

from .models import Inventario
from .por_ubicar import purge_empty_special_rows_on_commit


@receiver(post_save, sender=Inventario)
def borrar_ubicacion_temporal_vacia(sender, instance, raw=False, **kwargs):
    """Cuando una fila de POR UBICAR o TEMPORAL queda en 0 se elimina sola."""
    if raw or instance.cantidad is None or int(instance.cantidad) > 0:
        return
    purge_empty_special_rows_on_commit([instance.pk])


def _avisar_revisiones_abiertas(instance):
    try:
        sucursal_id = instance.subdivision.division.bodega.sucursal_id
    except Exception:
        return
    from app.ubicaciones_revision import notify_open_reviews_on_commit

    notify_open_reviews_on_commit(sucursal_id, instance.producto_id, instance.subdivision_id)


@receiver(post_save, sender=Inventario)
def avisar_revisiones_cambio_inventario(sender, instance, raw=False, **kwargs):
    """Una ubicacion o cantidad nueva en Inventario sale en las revisiones
    abiertas en tiempo real (ver app.ubicaciones_revision)."""
    if not raw:
        _avisar_revisiones_abiertas(instance)
        # Ubicacion nueva (o stock que paso de 0 a mas) en una percha: ese
        # producto entra a las listas abiertas que ya recorren la percha.
        was = getattr(instance, "_cantidad_antes", None)
        now = int(instance.cantidad or 0)
        if now > 0 and (was is None or was <= 0):
            try:
                sucursal_id = instance.subdivision.division.bodega.sucursal_id
            except Exception:
                return
            from app.ubicaciones_revision import add_product_to_open_lists_on_commit

            add_product_to_open_lists_on_commit(sucursal_id, instance.producto_id, instance.subdivision_id)


@receiver(pre_save, sender=Inventario)
def recordar_cantidad_antes(sender, instance, raw=False, **kwargs):
    """Guarda la cantidad que tenia la fila antes de este guardado (None si es nueva)."""
    if raw or instance.pk is None:
        instance._cantidad_antes = None
        return
    instance._cantidad_antes = (
        Inventario.objects.filter(pk=instance.pk).values_list("cantidad", flat=True).first()
    )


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
    _avisar_revisiones_abiertas(instance)
