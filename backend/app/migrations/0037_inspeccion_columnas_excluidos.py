from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('app', '0036_inspeccion_columnas_origen'),
    ]

    operations = [
        migrations.AddField(
            model_name='inspeccionaleatoriadiaria',
            name='columnas_excluidos',
            field=models.JSONField(blank=True, default=None, null=True),
        ),
    ]
