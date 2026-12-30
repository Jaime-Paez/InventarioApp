from django.conf import settings
from django.db import models


class ReminderState(models.Model):
    """
    Global storage for reminder payloads.

    The frontend keeps a full reminder list shape and syncs it here so that
    reminders survive browser restarts and new sessions in deployed environments.
    """

    GLOBAL_KEY = "global"

    key = models.CharField(max_length=50, unique=True, default=GLOBAL_KEY)
    payload = models.JSONField(default=list, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = "Reminder state"
        verbose_name_plural = "Reminder states"

    def __str__(self) -> str:
        return f"ReminderState<{self.key}>"

    @classmethod
    def get_global(cls, *, for_update=False):
        queryset = cls.objects
        if for_update:
            queryset = queryset.select_for_update()
        instance, _ = queryset.get_or_create(
            key=cls.GLOBAL_KEY,
            defaults={"payload": []},
        )
        return instance


class UsuarioPreferencia(models.Model):
    """Preferencias operativas de un usuario del sistema."""

    usuario = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="preferencia_operativa",
    )
    es_administrador = models.BooleanField(default=False)
    # Usuario "copia" de otro (para que el admin vea lo mismo que ve esa
    # persona): no recibe revisiones propias; todo lo que se le asigna al
    # original lo cuenta tambien la copia (revision compartida).
    copia_de = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="copias",
    )
    inspeccion_aleatoria = models.BooleanField(default=False)
    inspeccion_aleatoria_sucursales = models.JSONField(
        default=list,
        blank=True,
        help_text="Sucursales asignadas para revision diaria de inventario.",
    )
    table_layouts = models.JSONField(
        default=dict,
        blank=True,
        help_text="Layouts de tablas guardados por usuario para restaurar en cualquier equipo.",
    )
    # Tema de la interfaz ("light" / "dark"; vacio = el del sistema). Antes se
    # guardaba en localStorage del navegador.
    tema = models.CharField(max_length=10, blank=True, default="", db_default="")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = "Preferencia de usuario"
        verbose_name_plural = "Preferencias de usuarios"

    def __str__(self) -> str:
        return f"Preferencias<{self.usuario_id}>"


class InspeccionAleatoriaConfiguracion(models.Model):
    """Configuracion global del modulo de inspeccion aleatoria diaria (singleton)."""

    GLOBAL_KEY = "global"

    key = models.CharField(max_length=50, unique=True, default=GLOBAL_KEY)
    hora_recordatorio = models.TimeField(
        null=True,
        blank=True,
        help_text="Hora del dia en que se envia el recordatorio de inspeccion aleatoria.",
    )
    # Inspeccion automatica diaria (una al dia a cada revisor sin que nadie la
    # envie). Apagada: solo existen las que el admin envia.
    inspeccion_automatica = models.BooleanField(default=False)
    # Al enviar un conteo, si un producto se aleja esta cantidad de unidades
    # (o mas) del sistema, se le pide a quien cuenta que busque bien antes de
    # enviar. 0 = sin aviso.
    # Minimo de unidades de diferencia para avisar (0 = sin aviso).
    umbral_aviso_diferencia = models.PositiveIntegerField(default=3, db_default=3)
    # Ademas, la diferencia debe ser al menos este % de lo que habia (0 = solo
    # unidades). Asi 1 vs 2 no avisa y 105 vs 100 tampoco; 8 vs 5 si.
    umbral_aviso_porcentaje = models.PositiveIntegerField(default=30, db_default=30)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = "Configuracion de inspeccion aleatoria"
        verbose_name_plural = "Configuraciones de inspeccion aleatoria"

    def __str__(self) -> str:
        return f"InspeccionAleatoriaConfiguracion<{self.key}>"

    @classmethod
    def get_global(cls, *, for_update=False):
        queryset = cls.objects
        if for_update:
            queryset = queryset.select_for_update()
        instance, _ = queryset.get_or_create(key=cls.GLOBAL_KEY)
        return instance


class InspeccionAleatoriaDiaria(models.Model):
    """Inspeccion diaria de inventario asignada automaticamente por usuario."""

    class Estados(models.TextChoices):
        PENDIENTE = "pendiente", "Pendiente"
        COMPLETADA = "completada", "Completada"

    usuario = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="inspecciones_aleatorias",
    )
    # Revision compartida: la misma division/fila o lista enviada a varias
    # personas es UNA revision que cuentan juntas (en tiempo real), no una
    # por persona (se contaba dos veces lo mismo).
    colaboradores = models.ManyToManyField(
        settings.AUTH_USER_MODEL,
        blank=True,
        related_name="inspecciones_aleatorias_compartidas",
    )
    sucursal = models.ForeignKey(
        "inventario.Sucursal",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="inspecciones_aleatorias_diarias",
    )
    # Inspecciones "por division" (enviar-division) son registros aparte de la
    # inspeccion de la sucursal: si se agregaban a la de la sucursal y esa ya
    # estaba completada, los productos nuevos quedaban imposibles de responder.
    # `es_por_division` (y no solo `division`) define la unicidad para que
    # borrar la division (SET_NULL) no choque con la inspeccion de la sucursal.
    es_por_division = models.BooleanField(default=False, db_default=False)
    # Lista de productos elegida a mano por el admin (enviar-lista). No es
    # unica por dia: se pueden mandar varias listas al mismo revisor.
    es_por_lista = models.BooleanField(default=False, db_default=False)
    # Lista mandada desde el mapa escogiendo columnas (divisiones): ids de las
    # divisiones de origen. Mientras la revision siga pendiente, la lista sigue
    # al inventario de esas columnas (entra lo que ubican, sale lo que quitan).
    # Null/vacio = lista a mano, que no se mueve sola.
    columnas_origen = models.JSONField(null=True, blank=True, default=None)
    # Productos que YA estaban en esas columnas al mandar la lista y no se
    # mandaron (p. ej. solo los pendientes): nunca entran solos. Lo que ubiquen
    # en la columna despues (no esta aqui) si entra. Null = lista anterior a
    # este campo: no suma nada solo.
    columnas_excluidos = models.JSONField(null=True, blank=True, default=None)
    division = models.ForeignKey(
        "inventario.Division",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="inspecciones_aleatorias_diarias",
    )
    # Opcional dentro de "por division": limita la revision a una sola
    # subdivision de esa division. `es_por_subdivision` (y no solo
    # `subdivision`) define la unicidad, igual que es_por_division.
    es_por_subdivision = models.BooleanField(default=False, db_default=False)
    # Revision por division que cuenta cada producto en TODAS sus ubicaciones
    # de la sucursal (tambien las de fuera de la division), obligatorio en
    # cada una. Las anteriores a este cambio quedan en False: solo la division.
    cuenta_toda_la_sucursal = models.BooleanField(default=False, db_default=False)
    subdivision = models.ForeignKey(
        "inventario.SubDivision",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="inspecciones_aleatorias_diarias",
    )
    fecha_programada = models.DateField(db_index=True)
    # Ya no se usa (las revisiones se identifican por `codigo`); la columna se
    # deja para no romper el despliegue mientras corre la version anterior.
    nombre = models.CharField(max_length=120, blank=True, default="", db_default="")
    # REV-{sucursal}-{tipo}{n}: tipo A (aleatoria), D (division/fila) o
    # L (lista); n correlativo por sucursal y tipo. Se asigna al crearla.
    codigo = models.CharField(max_length=40, blank=True, default="", db_default="", db_index=True)
    estado = models.CharField(
        max_length=20,
        choices=Estados.choices,
        default=Estados.PENDIENTE,
    )
    total_items = models.PositiveSmallIntegerField(default=0)
    cobertura_porcentaje = models.DecimalField(max_digits=5, decimal_places=2, default=0)
    completada_en = models.DateTimeField(null=True, blank=True)
    borrador_paso_actual = models.PositiveSmallIntegerField(default=0)
    # db_default: la version anterior del codigo (que sigue atendiendo mientras
    # Render aplica la migracion) no conoce estas columnas y no las manda.
    # Borrador compartido entre dispositivos: todo el progreso vive en el
    # servidor (no en el navegador) y `borrador_version` sube con cada cambio
    # para que un dispositivo con datos viejos no pueda pisar ni enviar
    # lo que se conto en otro.
    borrador_version = models.PositiveIntegerField(default=0, db_default=0)
    borrador_fase = models.CharField(max_length=20, blank=True, default="", db_default="")
    borrador_indice_correccion = models.PositiveSmallIntegerField(default=0, db_default=0)
    borrador_tiene_novedad = models.BooleanField(default=False, db_default=False)
    borrador_nota_general = models.TextField(blank=True, default="", db_default="")
    conteo_revelado = models.BooleanField(
        default=False,
        db_default=False,
        help_text=(
            "True desde que el revisor termino el conteo a ciegas y se le mostro "
            "el inventario esperado (queda fijado el primer conteo)."
        ),
    )
    disculpada = models.BooleanField(
        default=False,
        help_text="True si el admin disculpó al usuario por no haber completado el conteo.",
    )
    nota_general = models.TextField(
        blank=True,
        default="",
        help_text="Nota del revisor cuando algo no salió como lo esperado durante el conteo.",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = "Inspeccion aleatoria diaria"
        verbose_name_plural = "Inspecciones aleatorias diarias"
        ordering = ["-fecha_programada", "-id"]
        constraints = [
            models.UniqueConstraint(
                fields=["usuario", "fecha_programada"],
                condition=models.Q(sucursal__isnull=True),
                name="unique_insp_aleatoria_usuario_fecha",
            ),
            models.UniqueConstraint(
                fields=["usuario", "sucursal", "fecha_programada"],
                condition=models.Q(sucursal__isnull=False, es_por_division=False, es_por_lista=False),
                name="unique_insp_aleatoria_usuario_sucursal_fecha",
            ),
            models.UniqueConstraint(
                fields=["usuario", "division", "fecha_programada"],
                condition=models.Q(
                    es_por_division=True, division__isnull=False, es_por_subdivision=False
                ),
                name="unique_insp_aleatoria_usuario_division_fecha",
            ),
            models.UniqueConstraint(
                fields=["usuario", "subdivision", "fecha_programada"],
                condition=models.Q(es_por_subdivision=True, subdivision__isnull=False),
                name="unique_insp_aleatoria_usuario_subdivision_fecha",
            ),
            models.UniqueConstraint(
                fields=["codigo"],
                condition=~models.Q(codigo=""),
                name="unique_insp_aleatoria_codigo",
            ),
        ]

    def __str__(self) -> str:
        return f"Inspeccion<{self.usuario_id}:{self.fecha_programada}>"

    TIPO_CODIGO = {"aleatoria": "A", "division": "D", "lista": "L"}

    def codigo_prefijo(self):
        """REV-{sucursal}-{tipo}: la sucursal sale de la revision o de su
        division; las automaticas viejas de varias sucursales van como GEN."""
        from inventario.models import Sucursal

        sucursal_id = self.sucursal_id
        if not sucursal_id and self.division_id:
            sucursal_id = getattr(getattr(self.division, "bodega", None), "sucursal_id", None)
        sucursal_code = ""
        if sucursal_id:
            sucursal_code = (
                Sucursal.objects.filter(pk=sucursal_id).values_list("codigo", flat=True).first() or ""
            ).strip().upper()
            sucursal_code = sucursal_code or f"S{int(sucursal_id)}"
        tipo = "division" if self.es_por_division else "lista" if self.es_por_lista else "aleatoria"
        return f"REV-{sucursal_code or 'GEN'}-{self.TIPO_CODIGO[tipo]}"

    def save(self, *args, **kwargs):
        if self.codigo:
            return super().save(*args, **kwargs)
        import re

        from django.db import transaction

        from core.concurrency import acquire_sequence_lock

        with transaction.atomic():
            prefix = self.codigo_prefijo()
            # Dos envios a la vez no pueden sacar el mismo numero.
            acquire_sequence_lock(InspeccionAleatoriaDiaria._meta.label, prefix)
            pattern = re.compile(r"^" + re.escape(prefix) + r"(\d+)$")
            last = max(
                (
                    int(match.group(1))
                    for code in InspeccionAleatoriaDiaria.objects.filter(codigo__startswith=prefix)
                    .values_list("codigo", flat=True)
                    if (match := pattern.match(str(code or "")))
                ),
                default=0,
            )
            self.codigo = f"{prefix}{last + 1}"
            if kwargs.get("update_fields") is not None:
                kwargs["update_fields"] = list({*kwargs["update_fields"], "codigo"})
            return super().save(*args, **kwargs)


class InspeccionAleatoriaItem(models.Model):
    """Producto puntual revisado dentro de una inspeccion diaria."""

    class EstadosRevision(models.TextChoices):
        PENDIENTE = "pendiente", "Pendiente"
        COINCIDE = "coincide", "Coincide"
        NO_COINCIDE = "no_coincide", "No coincide"

    class EstadosVerificacion(models.TextChoices):
        SIN_NOVEDAD = "sin_novedad", "Sin novedad"
        PENDIENTE = "pendiente", "Pendiente"
        APROBADA = "aprobada", "Aprobada"
        RECHAZADA = "rechazada", "Rechazada"
        # Administracion lo mando a contar de nuevo (ver `reconteos`).
        RECONTEO = "reconteo", "Enviado a reconteo"

    inspeccion = models.ForeignKey(
        InspeccionAleatoriaDiaria,
        on_delete=models.CASCADE,
        related_name="items",
    )
    sucursal = models.ForeignKey(
        "inventario.Sucursal",
        on_delete=models.PROTECT,
        related_name="inspecciones_aleatorias_items",
    )
    producto = models.ForeignKey(
        "productos.Producto",
        on_delete=models.PROTECT,
        related_name="inspecciones_aleatorias_items",
    )
    # Mientras la inspeccion esta pendiente es la foto al generarla; al
    # responder se reemplaza por el stock del sistema EN ESE MOMENTO, que es
    # contra lo que se compara el conteo y la base del ajuste al aprobar.
    cantidad_esperada = models.PositiveIntegerField(default=0)
    cantidad_esperada_inicial = models.PositiveIntegerField(
        null=True,
        blank=True,
        help_text="Stock del sistema cuando se genero la inspeccion (solo referencia).",
    )
    cantidad_primer_conteo = models.PositiveIntegerField(
        null=True,
        blank=True,
        help_text="Primer conteo a ciegas, antes de ver el inventario esperado.",
    )
    conteo_ubicaciones = models.JSONField(
        default=list,
        db_default=models.Value([], output_field=models.JSONField()),
        blank=True,
        help_text=(
            "Conteo por ubicacion: [{key, subdivision_id, cantidad_contada, "
            "cantidad_sistema}]. cantidad_sistema se fija al responder."
        ),
    )
    estado_revision = models.CharField(
        max_length=20,
        choices=EstadosRevision.choices,
        default=EstadosRevision.PENDIENTE,
    )
    cantidad_reportada = models.PositiveIntegerField(null=True, blank=True)
    # El revisor marco "No lo encontre" (cuenta como 0). Administracion lo ve
    # aparte y puede reubicarlo (`reubicado_a`) en vez de ajustar el stock.
    no_encontrado = models.BooleanField(default=False, db_default=False)
    # El total coincide pero el revisor lo encontro repartido distinto entre
    # ubicaciones: no se corrige solo, queda para que administracion apruebe.
    cambio_ubicacion = models.BooleanField(default=False, db_default=False)
    reubicado_a = models.ForeignKey(
        "inventario.SubDivision",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    # Producto que no estaba en la lista y el revisor encontro en la fila
    # `encontrado_en`. Administracion puede aceptar que ahora esta ahi
    # ("mover aqui": lo trae desde sus otras ubicaciones).
    agregado_por_revisor = models.BooleanField(default=False, db_default=False)
    # Producto que SI estaba en la lista y el revisor paso todo a otra fila de
    # la revision (`encontrado_en`): ahi se cuenta y sus ubicaciones de antes
    # quedan en 0 ("Movido"). Al aprobar, cada ubicacion queda como se conto.
    movido_por_revisor = models.BooleanField(default=False, db_default=False)
    # Ubicaciones (subdivision ids) de donde el revisor lo paso: solo esas
    # quedan "Movido". Las demas (bodega, otra division) se siguen contando y
    # al aprobar no se tocan. Vacio en los movidos de antes = todas.
    movido_desde = models.JSONField(default=list, blank=True, db_default=[])
    # Administracion decide primero el cambio de fila ("aprobado" mueve el
    # stock a la fila nueva, "rechazado" no mueve nada) y solo despues, si la
    # cantidad no cuadra, ajusta o manda a recontar.
    movimiento_decision = models.CharField(max_length=10, blank=True, default="", db_default="")
    # "No lo encontre" en una ubicacion que tenia 0: administracion decide si
    # la ubicacion se mantiene ("mantener") o se quita del producto ("quitar").
    ubicacion_cero_decision = models.CharField(max_length=10, blank=True, default="", db_default="")
    encontrado_en = models.ForeignKey(
        "inventario.SubDivision",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    # Reconteo: administracion puede mandar a contar de nuevo una diferencia
    # (hasta MAX_RECONTEOS veces). `reconteo_de` es el item que se reconto y
    # `reconteos` cuantos reconteos lleva este producto (0 = conteo original).
    reconteo_de = models.ForeignKey(
        "self",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="reconteos_enviados",
    )
    reconteos = models.PositiveSmallIntegerField(default=0, db_default=0)
    observacion = models.TextField(blank=True, default="")
    revisado_en = models.DateTimeField(null=True, blank=True)
    verificacion_estado = models.CharField(
        max_length=20,
        choices=EstadosVerificacion.choices,
        default=EstadosVerificacion.SIN_NOVEDAD,
    )
    cantidad_confirmada = models.PositiveIntegerField(null=True, blank=True)
    # Faltante aprobado (stock al contar - confirmado): queda abierto como
    # inconveniente hasta que las unidades aparezcan. Lo que aparece despues
    # (en otra revision o con "Aparecio") suma en `faltante_recuperado` y cada
    # vez queda en `faltante_recuperaciones`; pendiente = faltante - recuperado.
    cantidad_faltante = models.PositiveIntegerField(default=0, db_default=0)
    faltante_recuperado = models.PositiveIntegerField(default=0, db_default=0)
    faltante_recuperaciones = models.JSONField(
        default=list,
        db_default=models.Value([], output_field=models.JSONField()),
        blank=True,
        help_text=(
            "[{cantidad, origen: inspeccion|manual, item_id, inspeccion_id, "
            "subdivision_id, ubicacion, usuario, fecha}]"
        ),
    )
    # En la revision donde aparecieron unidades de mas: que faltantes
    # abiertos cerro. [{item_id, inspeccion_id, cantidad}]
    recupera_faltantes = models.JSONField(
        default=list,
        db_default=models.Value([], output_field=models.JSONField()),
        blank=True,
    )
    nota_verificacion = models.TextField(blank=True, default="")
    verificado_por = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="inspecciones_aleatorias_verificadas",
    )
    verificado_en = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = "Item de inspeccion aleatoria"
        verbose_name_plural = "Items de inspeccion aleatoria"
        ordering = ["id"]
        unique_together = ("inspeccion", "sucursal", "producto")
        indexes = [
            models.Index(fields=["verificacion_estado", "estado_revision"]),
        ]

    def __str__(self) -> str:
        return (
            f"ItemInspeccion<{self.inspeccion_id}:{self.sucursal_id}:{self.producto_id}>"
        )


class TemporalConfirmado(models.Model):
    """Producto que el administrador confirmo que SI va en TEMPORAL de una
    sucursal. Mientras no este confirmado, lo que hay en TEMPORAL se considera
    "por encontrar" (en Revision de inventario)."""

    sucursal = models.ForeignKey(
        "inventario.Sucursal",
        on_delete=models.CASCADE,
        related_name="temporales_confirmados",
    )
    producto = models.ForeignKey(
        "productos.Producto",
        on_delete=models.CASCADE,
        related_name="temporales_confirmados",
    )
    confirmado_por = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="temporales_confirmados",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        verbose_name = "Temporal confirmado"
        verbose_name_plural = "Temporales confirmados"
        constraints = [
            models.UniqueConstraint(
                fields=["sucursal", "producto"], name="unique_temporal_confirmado_sucursal_producto"
            ),
        ]

    def __str__(self) -> str:
        return f"TemporalConfirmado<{self.sucursal_id}:{self.producto_id}>"


class ReposicionConfiguracion(models.Model):
    """Parametros del modelo de reposicion (singleton).

    Basado en "Setting Analytical Inventory Targets for a Single Location"
    (Willems): revision continua (R, Q) para productos A/B y revision
    periodica con stock base (B) para productos C.
    """

    GLOBAL_KEY = "global"

    key = models.CharField(max_length=50, unique=True, default=GLOBAL_KEY)
    # Historia de demanda usada para mu y sigma (dias).
    ventana_dias = models.PositiveSmallIntegerField(default=180, db_default=180)
    # Nivel de servicio (fill rate %) por clase ABC -> z.
    nivel_servicio_a = models.DecimalField(max_digits=5, decimal_places=2, default=97.7, db_default=97.7)
    nivel_servicio_b = models.DecimalField(max_digits=5, decimal_places=2, default=95, db_default=95)
    nivel_servicio_c = models.DecimalField(max_digits=5, decimal_places=2, default=90, db_default=90)
    # Corte ABC por valor anual acumulado (%).
    corte_a = models.DecimalField(max_digits=5, decimal_places=2, default=80, db_default=80)
    corte_b = models.DecimalField(max_digits=5, decimal_places=2, default=95, db_default=95)
    # Revision periodica (clase C): cada cuantos dias se revisa (r).
    revision_dias = models.PositiveSmallIntegerField(default=7, db_default=7)
    # Tiempo de entrega (L) de las sucursales que se abastecen de la central.
    traslado_dias = models.PositiveSmallIntegerField(default=2, db_default=2)
    # L por defecto de proveedores sin historia de importaciones.
    proveedor_local_dias = models.PositiveSmallIntegerField(default=3, db_default=3)
    proveedor_importacion_dias = models.PositiveSmallIntegerField(default=60, db_default=60)
    # Costos para la cantidad economica de pedido (EOQ).
    costo_pedido = models.DecimalField(max_digits=10, decimal_places=2, default=10, db_default=10)
    costo_mantener_pct = models.DecimalField(max_digits=5, decimal_places=2, default=25, db_default=25)
    # Sin ventas en estos dias y con stock = obsoleto.
    dias_obsoleto = models.PositiveSmallIntegerField(default=365, db_default=365)
    # Menos dias con venta que esto en la ventana = demanda esporadica: el
    # modelo normal no aplica (se maneja bajo pedido, sin reponer solo).
    min_dias_venta = models.PositiveSmallIntegerField(default=4, db_default=4)
    # Tope de la cantidad de pedido (Q): a lo mas estos dias de venta.
    max_dias_pedido = models.PositiveSmallIntegerField(default=90, db_default=90)
    # Sucursal que compra a proveedores y abastece a las demas.
    sucursal_central = models.ForeignKey(
        "inventario.Sucursal",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
    )
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = "Configuracion de reposicion"
        verbose_name_plural = "Configuraciones de reposicion"

    def __str__(self) -> str:
        return f"ReposicionConfiguracion<{self.key}>"

    @classmethod
    def get_global(cls):
        instance, _ = cls.objects.get_or_create(key=cls.GLOBAL_KEY)
        return instance

