from django.conf import settings
from django.db import models
from django.utils import timezone


class Sucursal(models.Model):
    """Sucursal física donde se almacenan productos."""

    nombre = models.CharField(max_length=120)
    # Abreviatura fija (p. ej. "9OCT", "NOR") para los codigos de las
    # revisiones de inventario: REV-9OCT-D12. No cambia al renombrarla.
    codigo = models.CharField(max_length=10, blank=True, default="", db_default="")
    direccion = models.CharField(max_length=255)
    latitud = models.DecimalField(max_digits=9, decimal_places=6, default=0)
    longitud = models.DecimalField(max_digits=9, decimal_places=6, default=0)
    # Permiso de la sucursal (no del usuario): solo las sucursales con este
    # permiso pueden registrar entradas de compra local.
    puede_compra_local = models.BooleanField(default=False)

    class Meta:
        ordering = ["nombre"]
        verbose_name = "Sucursal"
        verbose_name_plural = "Sucursales"

    def __str__(self) -> str:  # pragma: no cover - representación legible
        return self.nombre


class Bodega(models.Model):
    """Bodega dentro de una sucursal."""

    sucursal = models.ForeignKey(
        Sucursal,
        on_delete=models.CASCADE,
        related_name="bodegas",
    )
    nombre = models.CharField(max_length=120)
    ancho_metros = models.DecimalField(max_digits=8, decimal_places=2, default=0)
    alto_metros = models.DecimalField(max_digits=8, decimal_places=2, default=0)
    ubicaciones = models.JSONField(default=list, blank=True)

    class Meta:
        ordering = ["sucursal__nombre", "nombre"]
        verbose_name = "Bodega"
        verbose_name_plural = "Bodegas"
        unique_together = ("sucursal", "nombre")

    def __str__(self) -> str:  # pragma: no cover - representación legible
        return f"{self.nombre} - {self.sucursal.nombre}"


class Division(models.Model):
    """División dentro de una bodega."""

    tipo_division = models.ForeignKey(
        "tipos.TipoDivision",
        on_delete=models.PROTECT,
        related_name="divisiones",
    )
    bodega = models.ForeignKey(
        Bodega,
        on_delete=models.CASCADE,
        related_name="divisiones",
    )
    nombre = models.CharField(max_length=120)
    # Mapa de conteo: desde cuando la percha se conto completa. Una vez
    # contada se queda al 100% (aunque entre stock nuevo, etc.) hasta que el
    # admin la vuelva a mandar a contar.
    contada_en = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["bodega__nombre", "nombre"]
        verbose_name = "División"
        verbose_name_plural = "Divisiones"
        unique_together = ("bodega", "nombre")

    def __str__(self) -> str:  # pragma: no cover - representación legible
        return f"{self.nombre} - {self.bodega.nombre}"


class SubDivision(models.Model):
    """Subdivisión dentro de una división."""

    division = models.ForeignKey(
        Division,
        on_delete=models.CASCADE,
        related_name="subdivisiones",
    )
    nombre = models.CharField(max_length=120)

    class Meta:
        ordering = ["division__nombre", "nombre"]
        verbose_name = "Subdivisión"
        verbose_name_plural = "Subdivisiones"
        unique_together = ("division", "nombre")

    def __str__(self) -> str:  # pragma: no cover - representación legible
        return f"{self.nombre} ({self.division.nombre})"


class Inventario(models.Model):
    """Inventario disponible dentro de una subdivisión."""

    producto = models.ForeignKey(
        "productos.Producto",
        on_delete=models.PROTECT,
        related_name="inventarios",
    )
    subdivision = models.ForeignKey(
        SubDivision,
        on_delete=models.CASCADE,
        related_name="inventarios",
    )
    cantidad = models.PositiveIntegerField(default=0)
    referencia = models.CharField(max_length=120, blank=True)

    class Meta:
        ordering = ["subdivision__division__bodega__nombre", "producto__nombre"]
        verbose_name = "Inventario"
        verbose_name_plural = "Inventarios"
        unique_together = ("subdivision", "producto", "referencia")
        indexes = [
            models.Index(fields=["cantidad"], name="inventario_cantidad_idx"),
        ]

    def __str__(self) -> str:  # pragma: no cover - representación legible
        return f"{self.producto.codigo} - {self.subdivision.nombre} ({self.cantidad} uds)"


class ProductoUbicacionOrden(models.Model):
    """Orden de las ubicaciones de un producto que eligio el usuario
    (arrastrando en la pestana Ubicaciones). En cada sucursal, la primera es
    la ubicacion principal: la que se muestra en la tabla y la que pone el ojo
    en rojo cuando le queda poco stock.

    Va aparte del Inventario porque esas filas se borran al quedar en 0 al
    mover stock, y el orden elegido no se debe perder.
    """

    producto = models.ForeignKey(
        "productos.Producto",
        on_delete=models.CASCADE,
        related_name="orden_ubicaciones",
    )
    subdivision = models.ForeignKey(
        SubDivision,
        on_delete=models.CASCADE,
        related_name="orden_productos",
    )
    orden = models.PositiveIntegerField(default=0)

    class Meta:
        verbose_name = "Orden de ubicacion de producto"
        verbose_name_plural = "Orden de ubicaciones de productos"
        constraints = [
            models.UniqueConstraint(
                fields=["producto", "subdivision"], name="producto_ubicacion_orden_unico"
            ),
        ]
        indexes = [
            models.Index(fields=["producto", "orden"], name="prod_ubic_orden_idx"),
        ]

    def __str__(self) -> str:  # pragma: no cover - representacion legible
        return f"{self.producto_id} - {self.subdivision_id}: {self.orden}"


class AjusteInventario(models.Model):
    """Cambio manual de la cantidad de un producto en una sucursal (editar las
    cantidades de sus ubicaciones) que no es una entrada ni una salida. Guarda
    cuanto subio o bajo el total de la sucursal y el motivo; sale en el Kardex
    del producto como "Ajuste". Mover stock entre ubicaciones de la misma
    sucursal no cambia el total y no es un ajuste."""

    producto = models.ForeignKey(
        "productos.Producto",
        on_delete=models.CASCADE,
        related_name="ajustes_inventario",
    )
    sucursal = models.ForeignKey(
        Sucursal,
        on_delete=models.CASCADE,
        related_name="ajustes_inventario",
    )
    cantidad_anterior = models.IntegerField()
    cantidad_nueva = models.IntegerField()
    diferencia = models.IntegerField(help_text="cantidad_nueva - cantidad_anterior (negativa si bajo).")
    motivo = models.CharField(max_length=200)
    usuario = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="ajustes_inventario",
    )
    fecha = models.DateField(default=timezone.localdate)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at"]
        verbose_name = "Ajuste de inventario"
        verbose_name_plural = "Ajustes de inventario"
        indexes = [
            models.Index(fields=["producto", "sucursal", "fecha"], name="ajuste_inv_prod_suc_idx"),
        ]

    def __str__(self) -> str:  # pragma: no cover - representacion legible
        return f"{self.producto_id} @ {self.sucursal_id}: {self.diferencia:+d} ({self.motivo})"


class SaldoInicialInventario(models.Model):
    """Stock con el que arranco cada producto en cada sucursal al migrar del
    sistema anterior (Firebase). El sistema anterior no llevaba kardex (no
    guardaba los traslados enviados ni los cambios de stock), asi que el
    Kardex parte de este saldo y suma solo los movimientos del sistema nuevo.
    Se carga con `manage.py cargar_saldo_inicial <export.json>`."""

    producto = models.ForeignKey(
        "productos.Producto",
        on_delete=models.CASCADE,
        related_name="saldos_iniciales",
    )
    sucursal = models.ForeignKey(
        Sucursal,
        on_delete=models.CASCADE,
        related_name="saldos_iniciales",
    )
    cantidad = models.IntegerField()
    origen = models.CharField(max_length=200, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        verbose_name = "Saldo inicial de inventario"
        verbose_name_plural = "Saldos iniciales de inventario"
        constraints = [
            models.UniqueConstraint(fields=["producto", "sucursal"], name="saldo_inicial_producto_sucursal_unico"),
        ]

    def __str__(self) -> str:  # pragma: no cover - representacion legible
        return f"{self.producto_id} @ {self.sucursal_id}: {self.cantidad}"


class BorradorUbicacionPorUbicar(models.Model):
    """"Por ubicar": las ubicaciones (y cuanto en cada una) que se escogieron
    para un producto antes de marcar el check. Se guardan en cada cambio para
    no perderlas y para el Excel de ubicaciones; al marcar el check (guardar de
    verdad) se borran. envio_id = envio de importacion/compra local; vacio =
    lo demas que esta en POR UBICAR de la sucursal."""

    envio_id = models.PositiveIntegerField(null=True, blank=True, db_index=True)
    sucursal = models.ForeignKey(Sucursal, on_delete=models.CASCADE, related_name="borradores_por_ubicar")
    producto = models.ForeignKey("productos.Producto", on_delete=models.CASCADE, related_name="borradores_por_ubicar")
    # [{"subdivision_id": int, "cantidad": int|None}]
    ubicaciones = models.JSONField(default=list, blank=True)
    actualizado_por = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = "Borrador de ubicacion (Por ubicar)"
        verbose_name_plural = "Borradores de ubicacion (Por ubicar)"
        indexes = [models.Index(fields=["sucursal", "producto"], name="inventario__sucursa_bpu_idx")]

    def __str__(self) -> str:  # pragma: no cover
        return f"{self.envio_id or '-'} {self.producto_id} @ {self.sucursal_id}"
