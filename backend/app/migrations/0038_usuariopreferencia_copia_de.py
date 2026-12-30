from django.conf import settings
from django.db import migrations, models
import django.db.models.deletion


class Migration(migrations.Migration):

    dependencies = [
        ('app', '0037_inspeccion_columnas_excluidos'),
    ]

    operations = [
        migrations.AddField(
            model_name='usuariopreferencia',
            name='copia_de',
            field=models.ForeignKey(
                blank=True, null=True,
                on_delete=django.db.models.deletion.SET_NULL,
                related_name='copias',
                to=settings.AUTH_USER_MODEL,
            ),
        ),
    ]
