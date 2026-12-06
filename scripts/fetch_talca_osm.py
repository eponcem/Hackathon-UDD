"""
Descarga el mapa real de OpenStreetMap del sector Cruce Varoli, Subida Av. San Miguel,
Calle 8 Sur, Ruta 5 Sur y entorno (Las Rastras / Circunvalación Oriente) en Talca, Chile.

Genera dos archivos listos para trabajar 100% offline:
  1. sumo_sim/talca_varoli.osm       -> XML oficial OSM para compilar en Eclipse SUMO (netconvert)
  2. data/osm_talca_varoli.json      -> Vías simplificadas en GPS para el visor web
"""

import json
import math
import os
import urllib.request
import xml.etree.ElementTree as ET

# Polígono real de Talca:
# - Cruce Varoli (Av. San Miguel x Ruta 5 Sur): -35.4320, -71.6370
# - Enlace / Atravieso 8 Sur x Ruta 5 Sur:      -35.4408, -71.6378
# - Subida Av. San Miguel hacia Oriente (UCM / Mall Plaza Maule / Las Rastras): hasta -71.6160
# - Acceso Poniente hacia Centro Talca (2 Norte / 1 Norte / 2 Sur / 8 Sur / 11 Oriente): hasta -71.6520
BBOX = {
    "south": -35.4465,
    "west": -71.6525,
    "north": -35.4205,
    "east": -71.6160,
}

HIGHWAY_SET = {
    "motorway",
    "motorway_link",
    "trunk",
    "trunk_link",
    "primary",
    "primary_link",
    "secondary",
    "secondary_link",
    "tertiary",
    "tertiary_link",
    "residential",
    "unclassified",
}


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def main():
    url = (
        f"https://api.openstreetmap.org/api/0.6/map?"
        f"bbox={BBOX['west']},{BBOX['south']},{BBOX['east']},{BBOX['north']}"
    )
    print(f"Descargando Talca (Varoli / Av. San Miguel / 8 Sur) desde OSM API: {url}")
    req = urllib.request.Request(url, headers={"User-Agent": "HackathonUDD26-TalcaTwin/1.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        xml_bytes = resp.read()

    os.makedirs("sumo_sim", exist_ok=True)
    os.makedirs("data", exist_ok=True)

    osm_path = os.path.join("sumo_sim", "talca_varoli.osm")
    with open(osm_path, "wb") as f:
        f.write(xml_bytes)
    print(f"Guardado XML OSM para SUMO: {osm_path} ({len(xml_bytes) / 1024:.1f} KB)")

    root = ET.fromstring(xml_bytes)
    nodes = {}
    ways = []
    for child in root:
        if child.tag == "node":
            nodes[int(child.attrib["id"])] = (float(child.attrib["lat"]), float(child.attrib["lon"]))
        elif child.tag == "way":
            tags = {t.attrib["k"]: t.attrib["v"] for t in child.findall("tag")}
            hw = tags.get("highway")
            if hw in HIGHWAY_SET:
                nds = [int(nd.attrib["ref"]) for nd in child.findall("nd")]
                if len(nds) >= 2:
                    ways.append((int(child.attrib["id"]), nds, tags))

    features = []
    named_counts = {}
    for wid, nds, tags in ways:
        hw = tags.get("highway", "unclassified")
        name = tags.get("name", tags.get("ref", ""))
        coords = []
        total_len = 0.0
        prev = None
        for nid in nds:
            if nid in nodes:
                lat, lon = nodes[nid]
                coords.append([round(lon, 6), round(lat, 6)])
                if prev is not None:
                    total_len += haversine_m(prev[0], prev[1], lat, lon)
                prev = (lat, lon)
        if len(coords) < 2 or total_len < 6.0:
            continue
        if name:
            named_counts[name] = named_counts.get(name, 0) + 1
        features.append(
            {
                "id": wid,
                "name": name,
                "highway": hw,
                "length_m": round(total_len, 1),
                "coords": coords,
            }
        )

    json_path = os.path.join("data", "osm_talca_varoli.json")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "city": "Talca, Maule, Chile",
                "zone": "Cruce Varoli · Subida Av. San Miguel · 8 Sur · Ruta 5 Sur",
                "bbox": BBOX,
                "way_count": len(features),
                "ways": features,
            },
            f,
            ensure_ascii=False,
        )
    print(f"Guardado JSON OSM: {json_path} ({len(features)} vías)")
    print("Principales arterias detectadas en Talca:")
    for name, cnt in sorted(named_counts.items(), key=lambda x: -x[1])[:30]:
        print(f"  - {name}: {cnt} tramos")


if __name__ == "__main__":
    main()
