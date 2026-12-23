from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('app', '0035_temporal_confirmado'),
    ]

    operations = [
        migrations.AddField(
            model_name='inspeccionaleatoriadiaria',
            name='columnas_origen',
            field=models.JSONField(blank=True, default=None, null=True),
        ),
    ]
