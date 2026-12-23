from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ("inventario", "0011_borrador_ubicacion_por_ubicar"),
    ]

    operations = [
        migrations.AddField(
            model_name="division",
            name="contada_en",
            field=models.DateTimeField(blank=True, null=True),
        ),
    ]
