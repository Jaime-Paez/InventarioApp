from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('solicitudes', '0020_referencia_y_creado_por'),
    ]

    operations = [
        migrations.AddField(
            model_name='solicitud',
            name='es_apoyo',
            field=models.BooleanField(default=False),
        ),
    ]
