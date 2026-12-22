"""Genera ecuapass_historico.json a partir de la carpeta ECUAPASS.

Uso:  python build_ecuapass_historico.py <carpeta_ECUAPASS>

Por cada declaracion de importacion (sin las rechazadas) toma:
  - inicio  = fecha de la factura (la mas antigua; es lo mas cercano a la fecha
              del pedido que trae ECUAPASS)
  - declaracion = fecha de declaracion (nacionalizacion)
  - llegada a bodega = declaracion + 6 dias (mediana real de las importaciones
              de Kava que tienen las dos fechas: 4 a 7 dias)
  - dias = llegada a bodega - inicio
Se descartan las que tienen fechas imposibles (factura despues del embarque o
de la declaracion) o sin fecha de declaracion.
"""
import csv
import datetime
import glob
import json
import os
import re
import sys

MESES = {"Ene": 1, "Feb": 2, "Mar": 3, "Abr": 4, "May": 5, "Jun": 6, "Jul": 7, "Ago": 8, "Sep": 9, "Oct": 10, "Nov": 11, "Dic": 12}
DIAS_DECLARACION_A_BODEGA = 6

# Nombre en la factura -> casa comercial de Kava (la primera que coincida).
CASAS = [
    ("S.A.S.I.C", "SASIC"), ("SASIC", "SASIC"), ("VALEO", "VALEO"), ("LPR", "LPR"),
    ("MOTORSERVICE", "MOTOR SERVICE"), ("KSPG", "MOTOR SERVICE"),
    ("AUTO FRANCE PARTS", "AUTO FRANCE PARTS"), ("PCEX", "PCEX"),
    ("FEDERAL", "FEDERAL MOGUL / FERODO"), ("AUTOMOTOR", "AUTOMOTOR FRANCE"),
    ("MARELLI", "MAGNETI MARELLI"), ("SMARTLION", "SMARTLION"), ("AMERIGO", "AMERIGO"),
    ("FACET", "FACET"), ("LOMA", "LOMA HERMOSA PLAST"), ("AVP", "AVP"), ("LECAS", "LECAS"),
    ("KONEKS", "KONEKS"), ("PISTON", "KONEKS"), ("ATHENA", "ATHENA"), ("QUINTON", "QUINTON"),
    ("AJS", "AJS"), ("FREMEC", "FREMEC"), ("OMCAR", "OMCAR"), ("FAE", "FAE"),
    ("FRANCISCO ALBERO", "FAE"), ("MEYLE", "MEYLE"), ("AJUSA", "AJUSA"), ("WAT", "WAT"),
    ("YEFEI", "YIFEI"), ("YIFEI", "YIFEI"), ("QYT", "QYT"), ("CORAM", "CORAM"),
    ("ZHONGQI", "ZHONGQI POWER"),
]


def fecha(texto):
    texto = str(texto or "").strip()
    m = re.match(r"(\d+)/(\w{3})/(\d{4})", texto)
    if m:
        return datetime.date(int(m[3]), MESES[m[2]], int(m[1]))
    m = re.match(r"(\d+)/(\d+)/(\d{4})", texto)
    if m:
        return datetime.date(int(m[3]), int(m[2]), int(m[1]))
    return None


def casa_de(nombre):
    nombre = (nombre or "").upper()
    for clave, casa in CASAS:
        if clave in nombre:
            return casa
    return None


def main(carpeta):
    estados = {
        r["Número de declaración"]: r
        for r in csv.DictReader(open(os.path.join(carpeta, "Ecuapass_estado_declaraciones.csv"), encoding="utf-8-sig"), delimiter=";")
    }
    registros = []
    for archivo in sorted(glob.glob(os.path.join(carpeta, "*", "declaracion_completa.json"))):
        d = json.load(open(archivo, encoding="utf8"))
        numero = d["numero_declaracion"]
        fila = estados.get(numero, {})
        if fila.get("Estado de trámite") == "RECHAZO":
            continue
        declaracion = fecha(fila.get("Fecha de declaración"))
        facturas = d.get("valor_facturas", [])
        fechas = [fecha(x.get("fecha_factura")) for x in facturas if fecha(x.get("fecha_factura"))]
        embarques = [
            fecha(x["fecha_emision"]) for x in d.get("documentos", [])
            if re.search("CONOC|GUIA", x["tipo_documento"].upper()) and fecha(x["fecha_emision"])
        ]
        proveedor = (facturas[0].get("proveedor") or {}).get("nombre") if facturas else None
        if not declaracion or not fechas:
            continue
        inicio = min(fechas)
        embarque = min(embarques) if embarques else None
        if inicio > declaracion or (embarque and inicio > embarque):
            continue  # fecha de factura imposible (error de digitacion)
        llegada = declaracion + datetime.timedelta(days=DIAS_DECLARACION_A_BODEGA)
        dias = (llegada - inicio).days
        if dias < 14 or dias > 300:  # una importacion no llega en menos de 2 semanas: fecha mal digitada
            continue
        registros.append({
            "declaracion": numero,
            "proveedor": proveedor,
            "casa": casa_de(proveedor),
            "factura": inicio.isoformat(),
            "embarque": embarque.isoformat() if embarque else None,
            "fecha_declaracion": declaracion.isoformat(),
            "llegada_bodega": llegada.isoformat(),
            "dias": dias,
        })
    salida = {
        "dias_declaracion_a_bodega": DIAS_DECLARACION_A_BODEGA,
        "hasta": max(r["llegada_bodega"] for r in registros),
        "registros": registros,
    }
    destino = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ecuapass_historico.json")
    json.dump(salida, open(destino, "w", encoding="utf8"), ensure_ascii=False, indent=1)
    print(len(registros), "registros ->", destino, "| con casa:", sum(1 for r in registros if r["casa"]))


if __name__ == "__main__":
    main(sys.argv[1])
