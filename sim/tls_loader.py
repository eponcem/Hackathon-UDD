"""
Extractor universal (Python stdlib, sin dependencias externas) de semáforos reales
y sus programas de fases directamente desde la red Eclipse SUMO (.net.xml).

Convierte las coordenadas proyectadas de cada intersección semaforizada (UTM -> WGS84)
leyendo dinámicamente <location>, <edge>, <junction>, <tlLogic> y <connection> del
archivo configurado en config/city_profile.json.
"""

from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
from pathlib import Path


def _utm_to_lonlat(easting: float, northing: float, zone: int, southern_false_northing: bool = False) -> tuple[float, float]:
    """Conversión inversa exacta UTM WGS84 -> (lon, lat) en grados decimales."""
    a = 6378137.0
    e2 = 0.00669437999014
    e1 = (1.0 - math.sqrt(1.0 - e2)) / (1.0 + math.sqrt(1.0 - e2))
    ep2 = e2 / (1.0 - e2)
    k0 = 0.9996

    x = easting - 500000.0
    y = (northing - 10000000.0) if southern_false_northing else northing

    M = y / k0
    mu = M / (a * (1.0 - e2 / 4.0 - 3.0 * e2**2 / 64.0 - 5.0 * e2**3 / 256.0))

    phi1 = (
        mu
        + (3.0 * e1 / 2.0 - 27.0 * e1**3 / 32.0) * math.sin(2.0 * mu)
        + (21.0 * e1**2 / 16.0 - 55.0 * e1**4 / 32.0) * math.sin(4.0 * mu)
        + (151.0 * e1**3 / 96.0) * math.sin(6.0 * mu)
        + (1097.0 * e1**4 / 512.0) * math.sin(8.0 * mu)
    )

    sin_p = math.sin(phi1)
    cos_p = math.cos(phi1)
    tan_p = math.tan(phi1)

    N1 = a / math.sqrt(1.0 - e2 * sin_p**2)
    T1 = tan_p**2
    C1 = ep2 * cos_p**2
    R1 = a * (1.0 - e2) / ((1.0 - e2 * sin_p**2) ** 1.5)
    D = x / (N1 * k0)

    lat = phi1 - (N1 * tan_p / R1) * (
        D**2 / 2.0
        - (5.0 + 3.0 * T1 + 10.0 * C1 - 4.0 * C1**2 - 9.0 * ep2) * D**4 / 24.0
        + (61.0 + 90.0 * T1 + 298.0 * C1 + 45.0 * T1**2 - 252.0 * ep2 - 3.0 * C1**2) * D**6 / 720.0
    )

    lon0 = math.radians((zone - 1) * 6 - 180 + 3)
    lon = lon0 + (
        D
        - (1.0 + 2.0 * T1 + C1) * D**3 / 6.0
        + (5.0 - 2.0 * C1 + 28.0 * T1 - 3.0 * C1**2 + 8.0 * ep2 + 24.0 * T1**2) * D**5 / 120.0
    ) / cos_p

    return round(math.degrees(lon), 6), round(math.degrees(lat), 6)


def _summarize_phase_axes(state: str) -> tuple[str, str]:
    """
    Resume una fase de semáforo SUMO en dos ejes cruzados (A, B) con 'G'/'y'/'r'.
    En intersecciones de 4 ramas SUMO ordena N-E-S-W, por lo que compara cuartos (0 vs 1)
    cuando hay simetría de 4 ramas, y mitades en cruces de 2-3 ramas.
    """
    if not state:
        return ("r", "r")
    n = len(state)

    def dom(seg: str) -> str:
        s = seg.lower()
        if "g" in s:
            return "G"
        if "y" in s:
            return "y"
        return "r"

    if n >= 8:
        q = max(1, n // 4)
        a = dom(state[:q])
        b = dom(state[q : 2 * q])
        if a != b or a != "G":
            return (a, b)

    mid = max(1, n // 2)
    return (dom(state[:mid]), dom(state[mid:] or state))


def load_traffic_lights_from_net(net_path: Path) -> dict:
    """Extrae TODOS los semáforos reales (lon, lat, offset y fases) desde cualquier .net.xml de SUMO."""
    if not net_path.exists():
        return {"count": 0, "lights": []}

    loc: dict = {}
    edge_to_junc: dict[str, str] = {}
    junc_coords: dict[str, tuple[float, float]] = {}
    tl_programs: dict[str, dict] = {}
    tl_to_juncs: dict[str, set[str]] = {}

    for _, elem in ET.iterparse(str(net_path), events=("end",)):
        tag = elem.tag
        if tag == "location":
            loc = dict(elem.attrib)
            elem.clear()
        elif tag == "edge":
            if not elem.attrib.get("function"):
                eid = elem.attrib.get("id", "")
                to_j = elem.attrib.get("to", "")
                if eid and to_j:
                    edge_to_junc[eid] = to_j
            elem.clear()
        elif tag == "junction":
            jid = elem.attrib.get("id", "")
            if jid and not jid.startswith(":"):
                junc_coords[jid] = (
                    float(elem.attrib.get("x", 0.0)),
                    float(elem.attrib.get("y", 0.0)),
                )
            elem.clear()
        elif tag == "tlLogic":
            tl_id = elem.attrib.get("id", "")
            offset = float(elem.attrib.get("offset", 0.0))
            phases = []
            cycle = 0.0
            for ph in elem.findall("phase"):
                dur = float(ph.attrib.get("duration", 0.0))
                if dur <= 0:
                    continue
                st = ph.attrib.get("state", "")
                a, b = _summarize_phase_axes(st)
                phases.append([round(dur, 1), a, b])
                cycle += dur
            if tl_id and phases and cycle > 0:
                tl_programs[tl_id] = {
                    "offset": round(offset, 1),
                    "cycle": round(cycle, 1),
                    "phases": phases,
                }
            elem.clear()
        elif tag == "connection":
            tl_id = elem.attrib.get("tl", "")
            if tl_id:
                frm = elem.attrib.get("from", "")
                j = edge_to_junc.get(frm)
                if j:
                    tl_to_juncs.setdefault(tl_id, set()).add(j)
            elem.clear()

    net_off = [float(v) for v in loc.get("netOffset", "0,0").split(",")]
    proj = loc.get("projParameter", "")
    m_zone = re.search(r"\+zone=(\d+)", proj)
    is_utm = "+proj=utm" in proj and m_zone is not None
    zone = int(m_zone.group(1)) if m_zone else 19
    has_south = "+south" in proj

    conv_b = [float(v) for v in loc.get("convBoundary", "0,0,1,1").split(",")]
    orig_b = [float(v) for v in loc.get("origBoundary", "0,0,1,1").split(",")]

    def to_lonlat(x: float, y: float) -> tuple[float, float]:
        if is_utm:
            return _utm_to_lonlat(x - net_off[0], y - net_off[1], zone=zone, southern_false_northing=has_south)
        dx = max(1e-6, conv_b[2] - conv_b[0])
        dy = max(1e-6, conv_b[3] - conv_b[1])
        lon = orig_b[0] + ((x - conv_b[0]) / dx) * (orig_b[2] - orig_b[0])
        lat = orig_b[1] + ((y - conv_b[1]) / dy) * (orig_b[3] - orig_b[1])
        return round(lon, 6), round(lat, 6)

    lights = []
    for tl_id, prog in tl_programs.items():
        jids = tl_to_juncs.get(tl_id)
        coords = []
        if jids:
            coords = [junc_coords[j] for j in jids if j in junc_coords]
        elif tl_id in junc_coords:
            coords = [junc_coords[tl_id]]
        if not coords:
            continue
        cx = sum(c[0] for c in coords) / len(coords)
        cy = sum(c[1] for c in coords) / len(coords)
        lon, lat = to_lonlat(cx, cy)
        lights.append(
            {
                "id": tl_id,
                "lon": lon,
                "lat": lat,
                "offset": prog["offset"],
                "cycle": prog["cycle"],
                "phases": prog["phases"],
            }
        )

    return {"count": len(lights), "lights": lights}
