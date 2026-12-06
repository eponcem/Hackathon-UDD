"""
PLANTILLA PLUG-IN UNIVERSAL PARA EL ALGORITMO DEL EQUIPO (Eclipse SUMO + Python TraCI)

Ejecuta UNA sola simulación continua de 24 horas (00:00 -> 24:00) aplicando el algoritmo
del equipo en `mi_algoritmo_paso(...)` y genera automáticamente AMBOS apartados sincronizados:
  1. `diario_con_algoritmo`: el día completo de 24 horas con el algoritmo aplicado.
  2. `maximo_con_algoritmo`: escanea automáticamente esas 24 horas y extrae el momento
     con mayor tráfico y congestión de ESE mismo día con algoritmo.

Uso cuando tu equipo tenga listo su algoritmo:
    python sumo_sim/plantilla_algoritmo_equipo.py

Al terminar, recarguen http://127.0.0.1:8000/ con F5.
"""

from __future__ import annotations

import os
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

for candidate in (
    os.environ.get("SUMO_HOME", ""),
    r"C:\Program Files\SUMO",
    r"C:\Program Files (x86)\Eclipse\Sumo",
):
    tools_dir = os.path.join(candidate, "tools")
    if candidate and os.path.isdir(tools_dir) and tools_dir not in sys.path:
        sys.path.append(tools_dir)

import traci  # noqa: E402

BASE_DIR = Path(__file__).resolve().parent.parent
SUMO_DIR = BASE_DIR / "sumo_sim"
sys.path.insert(0, str(BASE_DIR))

from sim.config_loader import load_city_profile  # noqa: E402
from sumo_sim.export_for_web import convert_24h_and_extract_peak, find_sumo_binary  # noqa: E402


def discover_corridor_edges(profile: dict) -> tuple[list[str], list[str]]:
    """Descubre dinámicamente las aristas del corredor primario y secundario según config/city_profile.json."""
    net_path = BASE_DIR / profile["files"]["sumo_net"]
    kw1 = profile["monitoring_zones"]["primary"]["corridor_keyword"]
    kw2 = profile["monitoring_zones"]["secondary"]["corridor_keyword"]

    root = ET.parse(str(net_path)).getroot()
    primary_edges = []
    secondary_edges = []
    for e in root.findall("edge"):
        if e.attrib.get("function"):
            continue
        name = e.attrib.get("name", "")
        if kw1 and kw1 in name:
            primary_edges.append(e.attrib["id"])
        elif kw2 and kw2 in name:
            secondary_edges.append(e.attrib["id"])
    return primary_edges, secondary_edges


# ==============================================================================
# ZONA DEL EQUIPO: ESCRIBAN SU ALGORITMO AQUÍ
# ==============================================================================
def mi_algoritmo_inicializar(traci_mod, contexto: dict) -> None:
    """
    Se ejecuta UNA sola vez al iniciar el día simulado (00:00 hrs, t = 0 s).
    Disponible en `contexto`:
      - contexto["tls_ids"]          -> lista de todos los semáforos de la red
      - contexto["primary_edges"]    -> aristas del corredor principal (ej. Av. San Miguel)
      - contexto["secondary_edges"]  -> aristas del corredor paralelo (ej. Av. 8 Sur)
      - contexto["memoria"]          -> diccionario libre para guardar estado
    """
    contexto["memoria"]["intervenciones"] = 0


def mi_algoritmo_paso(traci_mod, tiempo_s: float, hora_del_dia: float, contexto: dict) -> None:
    """
    Se ejecuta en cada paso de la simulación de 24 horas (cada 0.5 s).
      - tiempo_s     -> segundos de simulación (0.0 .. 1440.0)
      - hora_del_dia -> hora real del día (0.0 .. 24.0, donde 7.5 = 07:30, 18.25 = 18:15)

    Ejemplos de lectura y control vía TraCI:
      - Colas en una pista:        traci_mod.lane.getLastStepHaltingNumber(lane_id)
      - Ocupación de una arista:   traci_mod.edge.getLastStepOccupancy(edge_id)
      - Cambiar fase de semáforo:  traci_mod.trafficlight.setPhase(tls_id, phase_idx)
      - Ajustar costo de una vía:  traci_mod.edge.adaptTraveltime(edge_id, segundos)
      - Re-rutear un vehículo:     traci_mod.vehicle.rerouteTraveltime(veh_id, currentTravelTimes=False)
    """
    # TODO: Implementar aquí la lógica del algoritmo de tu equipo.
    pass


# ==============================================================================
# MOTOR DE EJECUCIÓN 24H + DETECCIÓN AUTOMÁTICA DE PEAK (no hace falta modificar)
# ==============================================================================
def ejecutar_dia_24h_con_algoritmo() -> None:
    profile = load_city_profile()
    day_cfg = profile.get("day_simulation", {})
    duration_s = int(day_cfg.get("duration_s", 1440))
    sec_per_sim = int(day_cfg.get("day_seconds_per_sim_sec", 60))
    scale = float(day_cfg.get("scale", 1.0))

    sumo_bin = find_sumo_binary()
    cfg_path = BASE_DIR / profile["files"]["sumo_cfg"]
    tmp_dir = SUMO_DIR / "_tmp_runs"
    tmp_dir.mkdir(parents=True, exist_ok=True)

    fcd_path = tmp_dir / "dia24h_con_algoritmo_fcd.xml"
    trip_path = tmp_dir / "dia24h_con_algoritmo_tripinfo.xml"
    summ_path = tmp_dir / "dia24h_con_algoritmo_summary.xml"
    queue_path = tmp_dir / "dia24h_con_algoritmo_queue.xml"

    primary_edges, secondary_edges = discover_corridor_edges(profile)

    cmd = [
        sumo_bin,
        "-c",
        str(cfg_path),
        "--begin",
        "0",
        "--end",
        str(duration_s),
        "--step-length",
        "0.5",
        "--scale",
        str(scale),
        "--fcd-output",
        str(fcd_path),
        "--fcd-output.geo",
        "true",
        "--device.fcd.period",
        "1",
        "--tripinfo-output",
        str(trip_path),
        "--summary-output",
        str(summ_path),
        "--queue-output",
        str(queue_path),
        "--queue-output.period",
        "15",
        "--no-step-log",
        "true",
        "--no-warnings",
        "true",
    ]

    print(f"[dia24h_con_algoritmo] Iniciando simulación 24h con el algoritmo del equipo ({duration_s}s)...")
    t0 = time.perf_counter()
    traci.start(cmd)
    contexto = {
        "tls_ids": list(traci.trafficlight.getIDList()),
        "primary_edges": primary_edges,
        "secondary_edges": secondary_edges,
        "memoria": {},
    }

    try:
        mi_algoritmo_inicializar(traci, contexto)
        sim_t = 0.0
        while sim_t < duration_s:
            traci.simulationStep()
            sim_t = traci.simulation.getTime()
            hora_del_dia = (sim_t * sec_per_sim) / 3600.0
            mi_algoritmo_paso(traci, sim_t, hora_del_dia, contexto)
    finally:
        traci.close()

    print(f"[dia24h_con_algoritmo] Simulación 24h terminada en {time.perf_counter() - t0:.1f}s.")
    convert_24h_and_extract_peak(
        diario_id="diario_con_algoritmo",
        maximo_id="maximo_con_algoritmo",
        fcd_path=fcd_path,
        tripinfo_path=trip_path,
        summary_path=summ_path,
        queue_path=queue_path,
    )
    if fcd_path.exists():
        fcd_path.unlink()


if __name__ == "__main__":
    ejecutar_dia_24h_con_algoritmo()
