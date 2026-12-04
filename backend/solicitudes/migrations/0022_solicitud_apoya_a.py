import django.db.models.deletion
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('solicitudes', '0021_solicitud_es_apoyo'),
    ]

    operations = [
        migrations.AddField(
            model_name='solicitud',
            name='apoya_a',
            field=models.ForeignKey(blank=True, null=True, on_delete=django.db.models.deletion.SET_NULL, related_name='apoyos', to='solicitudes.solicitud'),
        ),
    ]
