"""
Exportador universal (agnóstico a la ciudad y al algoritmo) de Eclipse SUMO -> Visor Web.

Simula un día completo continuo de 24 horas (00:00 -> 24:00, 1440 s con 60 s = 1 hora)
y a partir de ESA MISMA simulación:
  1. Exporta el día completo de 24 horas (`diario_sin_algoritmo` o `diario_con_algoritmo`).
  2. Escanea automáticamente las 24 horas para encontrar el momento/ventana exacta
     con mayor congestión y tráfico del día, y extrae ese tramo sincronizado como
     `maximo_sin_algoritmo` (o `maximo_con_algoritmo`).

Uso:
  - Exportar el día base de 24h sin algoritmo + su máximo detectado automáticamente:
      python sumo_sim/export_for_web.py --export-baselines
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
SUMO_DIR = BASE_DIR / "sumo_sim"
EXPORT_DIR = SUMO_DIR / "exports"
sys.path.insert(0, str(BASE_DIR))

from sim.config_loader import get_scenario_slot, load_city_profile  # noqa: E402

TYPE_CODES = {
    "auto": 0,
    "passenger": 0,
    "bus_talca": 1,
    "bus": 1,
    "camion": 2,
    "truck": 2,
}


def find_sumo_binary() -> str:
    found = shutil.which("sumo")
    if found:
        return found
    candidates = [
        r"C:\Program Files\SUMO\bin\sumo.exe",
        r"C:\Program Files (x86)\Eclipse\Sumo\bin\sumo.exe",
    ]
    env_home = os.environ.get("SUMO_HOME")
    if env_home:
        candidates.insert(0, os.path.join(env_home, "bin", "sumo.exe"))
    for c in candidates:
        if os.path.isfile(c):
            return c
    raise FileNotFoundError("No se encontró el binario 'sumo.exe'. Verifica tu instalación de Eclipse SUMO.")


def _in_box(lon: float, lat: float, box: dict) -> bool:
    return box["west"] <= lon <= box["east"] and box["south"] <= lat <= box["north"]


def _fmt_hhmm(sim_t: float, sec_per_sim: int = 60) -> str:
    total = int(round(sim_t * sec_per_sim)) % 86400
    hh = total // 3600
    mm = (total % 3600) // 60
    return f"{hh:02d}:{mm:02d}"


def parse_tripinfo(tripinfo_path: Path, t_min: float | None = None, t_max: float | None = None) -> dict:
    if not tripinfo_path.exists() or tripinfo_path.stat().st_size == 0:
        return {}
    total_completed = 0
    total_time_loss = 0.0
    total_duration = 0.0
    total_waiting = 0.0

    bus_completed = 0
    bus_time_loss = 0.0
    truck_completed = 0
    truck_time_loss = 0.0

    for _, elem in ET.iterparse(str(tripinfo_path), events=("end",)):
        if elem.tag == "tripinfo":
            dep = float(elem.attrib.get("depart", 0.0))
            arr = float(elem.attrib.get("arrival", 0.0))
            if t_min is not None and t_max is not None:
                # Incluir viajes que circularon o completaron dentro de la ventana peak
                if arr < t_min or dep > t_max:
                    elem.clear()
                    continue

            total_completed += 1
            tl = float(elem.attrib.get("timeLoss", 0.0))
            dur = float(elem.attrib.get("duration", 0.0))
            wt = float(elem.attrib.get("waitingTime", 0.0))
            vtype = elem.attrib.get("vType", "auto")

            total_time_loss += tl
            total_duration += dur
            total_waiting += wt

            if TYPE_CODES.get(vtype, 0) == 1:
                bus_completed += 1
                bus_time_loss += tl
            elif TYPE_CODES.get(vtype, 0) == 2:
                truck_completed += 1
                truck_time_loss += tl
            elem.clear()

    return {
        "completed": total_completed,
        "avg_delay_min": round((total_time_loss / max(1, total_completed)) / 60.0, 2),
        "avg_duration_min": round((total_duration / max(1, total_completed)) / 60.0, 2),
        "avg_waiting_min": round((total_waiting / max(1, total_completed)) / 60.0, 2),
        "bus_completed": bus_completed,
        "avg_bus_delay_min": round((bus_time_loss / max(1, bus_completed)) / 60.0, 2),
        "truck_completed": truck_completed,
        "avg_truck_delay_min": round((truck_time_loss / max(1, truck_completed)) / 60.0, 2),
    }


def parse_summary(summary_path: Path, t_min: float | None = None, t_max: float | None = None) -> dict:
    if not summary_path.exists() or summary_path.stat().st_size == 0:
        return {}
    first_step = None
    last_step = {}
    max_running = 0
    max_waiting = 0
    max_halting = 0
    speed_sum = 0.0
    speed_count = 0
    series = []

    for _, elem in ET.iterparse(str(summary_path), events=("end",)):
        if elem.tag == "step":
            t = float(elem.attrib.get("time", 0.0))
            if t_min is not None and t < t_min:
                elem.clear()
                continue
            if t_max is not None and t > t_max:
                elem.clear()
                continue

            running = int(float(elem.attrib.get("running", 0)))
            waiting = int(float(elem.attrib.get("waiting", 0)))
            ended = int(float(elem.attrib.get("ended", 0)))
            inserted = int(float(elem.attrib.get("inserted", 0)))
            halting = int(float(elem.attrib.get("halting", 0)))
            mean_spd_kmh = float(elem.attrib.get("meanSpeed", 0.0)) * 3.6

            step_obj = {
                "time": t,
                "inserted": inserted,
                "running": running,
                "waiting": waiting,
                "ended": ended,
                "halting": halting,
                "mean_speed_kmh": round(mean_spd_kmh, 1),
            }
            if first_step is None:
                first_step = step_obj
            last_step = step_obj

            max_running = max(max_running, running)
            max_waiting = max(max_waiting, waiting)
            max_halting = max(max_halting, halting)
            if mean_spd_kmh > 0:
                speed_sum += mean_spd_kmh
                speed_count += 1

            step_mod = 15 if (t_min is None) else 5
            if abs(t - round(t)) < 1e-6 and int(round(t)) % step_mod == 0:
                series.append(
                    {
                        "t": int(round(t)),
                        "running": running,
                        "waiting": waiting,
                        "ended": ended,
                        "halting": halting,
                        "spd": round(mean_spd_kmh, 1),
                    }
                )
            elem.clear()

    return {
        "first": first_step or {},
        "last": last_step,
        "max_running": max_running,
        "max_waiting": max_waiting,
        "max_halting": max_halting,
        "avg_network_speed_kmh": round(speed_sum / max(1, speed_count), 1),
        "series": series,
    }


def parse_queue_max(queue_path: Path, t_min: float | None = None, t_max: float | None = None) -> dict:
    if not queue_path.exists() or queue_path.stat().st_size == 0:
        return {"max_queue_m": 0.0, "worst_lane": ""}
    max_q = 0.0
    worst_lane = ""
    for _, elem in ET.iterparse(str(queue_path), events=("end",)):
        if elem.tag == "data":
            ts = float(elem.attrib.get("timestep", 0.0))
            in_range = (t_min is None or ts >= t_min) and (t_max is None or ts <= t_max)
            if in_range:
                for lane in elem.iter("lane"):
                    ql = float(lane.attrib.get("queueing_length", 0.0))
                    if ql > max_q:
                        max_q = ql
                        worst_lane = lane.attrib.get("id", "")
            elem.clear()
    return {"max_queue_m": round(max_q, 1), "worst_lane": worst_lane}


def parse_fcd_full(fcd_path: Path, profile: dict, max_frames: int = 3600) -> list[dict]:
    """Lee todos los frames FCD 1s con métricas de zona por frame para poder detectar el peak real del día."""
    zones = profile.get("monitoring_zones", {})
    primary_box = zones["primary"]["bbox"]
    secondary_box = zones["secondary"]["bbox"]

    veh_id_map: dict[str, int] = {}
    next_id = 1
    frames: list[dict] = []

    for _, elem in ET.iterparse(str(fcd_path), events=("end",)):
        if elem.tag == "timestep":
            t = int(round(float(elem.attrib.get("time", 0.0))))
            vehs = []
            p_veh = 0
            p_halt = 0
            p_spd_sum = 0.0
            s_veh = 0
            s_spd_sum = 0.0
            total_halt = 0

            for v in elem.findall("vehicle"):
                raw_id = v.attrib["id"]
                vid = veh_id_map.get(raw_id)
                if vid is None:
                    vid = next_id
                    veh_id_map[raw_id] = vid
                    next_id += 1

                lon = round(float(v.attrib["x"]), 6)
                lat = round(float(v.attrib["y"]), 6)
                angle = round(float(v.attrib.get("angle", 0.0)), 1)
                spd_kmh = round(float(v.attrib.get("speed", 0.0)) * 3.6, 1)
                vtype = v.attrib.get("type", "auto")
                tcode = TYPE_CODES.get(vtype, 0)

                vehs.append([vid, lon, lat, angle, spd_kmh, tcode])
                if spd_kmh < 5.0:
                    total_halt += 1

                if _in_box(lon, lat, primary_box):
                    p_veh += 1
                    p_spd_sum += spd_kmh
                    if spd_kmh < 5.0:
                        p_halt += 1
                elif _in_box(lon, lat, secondary_box):
                    s_veh += 1
                    s_spd_sum += spd_kmh

            if len(frames) < max_frames:
                frames.append(
                    {
                        "t": t,
                        "p_veh": p_veh,
                        "p_halt": p_halt,
                        "v": vehs,
                        "_meta": {
                            "total_veh": len(vehs),
                            "total_halt": total_halt,
                            "p_spd_sum": p_spd_sum,
                            "s_veh": s_veh,
                            "s_spd_sum": s_spd_sum,
                        },
                    }
                )
            elem.clear()
    return frames


def compute_zone_metrics(frames: list[dict]) -> dict:
    p_max_veh = 0
    p_max_halted = 0
    p_spd_sum = 0.0
    p_spd_cnt = 0
    s_spd_sum = 0.0
    s_spd_cnt = 0

    for f in frames:
        m = f["_meta"]
        p_max_veh = max(p_max_veh, f["p_veh"])
        p_max_halted = max(p_max_halted, f["p_halt"])
        p_spd_sum += m["p_spd_sum"]
        p_spd_cnt += f["p_veh"]
        s_spd_sum += m["s_spd_sum"]
        s_spd_cnt += m["s_veh"]

    return {
        "primary_zone_peak_vehicles": p_max_veh,
        "primary_zone_peak_halted": p_max_halted,
        "primary_zone_avg_speed_kmh": round(p_spd_sum / max(1, p_spd_cnt), 1),
        "secondary_zone_avg_speed_kmh": round(s_spd_sum / max(1, s_spd_cnt), 1),
    }


def detect_peak_window(frames: list[dict], window_s: int, sec_per_sim: int) -> dict:
    """Escanea todas las 24 horas y detecta la ventana exacta con mayor tránsito y congestión."""
    n = len(frames)
    if n == 0:
        return {
            "start_idx": 0,
            "end_idx": 0,
            "start_t": 0,
            "end_t": 0,
            "peak_t": 0,
            "start_clock": "00:00",
            "end_clock": "00:00",
            "peak_clock": "00:00",
            "peak_vehicles": 0,
            "peak_halted": 0,
            "primary_zone_peak_halted": 0,
        }

    # Calcular puntaje de congestión real por segundo
    scores = []
    for f in frames:
        m = f["_meta"]
        scores.append(2.0 * m["total_halt"] + 1.0 * m["total_veh"] + 1.5 * f["p_halt"])

    win_len = min(n, max(10, window_s))
    cur_sum = sum(scores[:win_len])
    best_sum = cur_sum
    best_start = 0

    for i in range(1, n - win_len + 1):
        cur_sum += scores[i + win_len - 1] - scores[i - 1]
        if cur_sum > best_sum:
            best_sum = cur_sum
            best_start = i

    best_end = best_start + win_len - 1

    # Instante exacto de máximo tránsito dentro de la ventana peak
    peak_idx = best_start
    for i in range(best_start, best_end + 1):
        if scores[i] > scores[peak_idx]:
            peak_idx = i

    f_start = frames[best_start]
    f_end = frames[best_end]
    f_peak = frames[peak_idx]

    return {
        "start_idx": best_start,
        "end_idx": best_end,
        "start_t": f_start["t"],
        "end_t": f_end["t"],
        "peak_t": f_peak["t"],
        "start_clock": _fmt_hhmm(f_start["t"], sec_per_sim),
        "end_clock": _fmt_hhmm(f_end["t"], sec_per_sim),
        "peak_clock": _fmt_hhmm(f_peak["t"], sec_per_sim),
        "peak_vehicles": f_peak["_meta"]["total_veh"],
        "peak_halted": f_peak["_meta"]["total_halt"],
        "primary_zone_peak_halted": max(f["p_halt"] for f in frames[best_start : best_end + 1]),
    }


def _strip_meta(frames: list[dict], rebase_from_t: int | None = None) -> list[dict]:
    out = []
    for f in frames:
        item = {
            "t": (f["t"] - rebase_from_t) if rebase_from_t is not None else f["t"],
            "day_t": f["t"],
            "p_veh": f["p_veh"],
            "p_halt": f["p_halt"],
            "v": f["v"],
        }
        out.append(item)
    return out


def update_manifest(entry: dict, profile: dict) -> None:
    EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    manifest_path = EXPORT_DIR / "manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    else:
        manifest = {"scenarios": []}

    scenarios = [s for s in manifest.get("scenarios", []) if s["id"] != entry["id"]]
    scenarios.append(entry)

    slot_order = {sl["id"]: idx for idx, sl in enumerate(profile.get("scenario_slots", []))}
    scenarios.sort(key=lambda s: (slot_order.get(s["id"], 99), s["label"]))
    manifest["scenarios"] = scenarios
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")


def _build_kpis(trip: dict, summ: dict, qinfo: dict, zone: dict, is_slice: bool = False) -> dict:
    last = summ.get("last", {})
    first = summ.get("first", {})
    if is_slice:
        completed = max(0, last.get("ended", 0) - first.get("ended", 0))
        if completed == 0:
            completed = trip.get("completed", 0)
        inserted = max(0, last.get("inserted", 0) - first.get("inserted", 0))
        pending = last.get("running", 0) + last.get("waiting", 0)
        total_demand = completed + pending
    else:
        inserted = last.get("inserted", trip.get("completed", 0))
        completed = last.get("ended", trip.get("completed", 0))
        pending = last.get("running", 0) + last.get("waiting", 0)
        total_demand = completed + pending

    return {
        "trips_total": total_demand,
        "trips_inserted": inserted,
        "trips_completed": completed,
        "trips_pending": pending,
        "completion_rate_pct": round((completed / max(1, total_demand)) * 100.0, 1),
        "avg_delay_min": trip.get("avg_delay_min", 0.0),
        "avg_duration_min": trip.get("avg_duration_min", 0.0),
        "avg_bus_delay_min": trip.get("avg_bus_delay_min", 0.0),
        "avg_truck_delay_min": trip.get("avg_truck_delay_min", 0.0),
        "avg_network_speed_kmh": summ.get("avg_network_speed_kmh", 0.0),
        "primary_zone_avg_speed_kmh": zone["primary_zone_avg_speed_kmh"],
        "secondary_zone_avg_speed_kmh": zone["secondary_zone_avg_speed_kmh"],
        "primary_zone_peak_vehicles": zone["primary_zone_peak_vehicles"],
        "primary_zone_peak_halted": zone["primary_zone_peak_halted"],
        "max_halting_network": summ.get("max_halting", 0),
        "max_running_network": summ.get("max_running", 0),
        "max_queue_m": qinfo["max_queue_m"],
        "worst_queue_lane": qinfo["worst_lane"],
    }


def convert_24h_and_extract_peak(
    diario_id: str,
    maximo_id: str,
    fcd_path: Path,
    tripinfo_path: Path,
    summary_path: Path,
    queue_path: Path,
) -> tuple[Path, Path]:
    """
    A partir de UNA sola corrida SUMO de 24 horas:
      1) Exporta `diario_id.json` (día completo 00:00 -> 24:00).
      2) Detecta automáticamente el tramo de mayor tránsito de ese mismo día y exporta `maximo_id.json`.
    """
    profile = load_city_profile()
    day_cfg = profile.get("day_simulation", {})
    sec_per_sim = int(day_cfg.get("day_seconds_per_sim_sec", 60))
    full_step = int(day_cfg.get("full_day_frame_step", 2))
    peak_win_s = int(day_cfg.get("peak_window_s", 180))
    scale = float(day_cfg.get("scale", 1.0))

    slot_diario = get_scenario_slot(profile, diario_id) or {"id": diario_id, "label": diario_id}
    slot_maximo = get_scenario_slot(profile, maximo_id) or {"id": maximo_id, "label": maximo_id}

    t0 = time.perf_counter()
    print(f"[{diario_id}] Leyendo trayectorias 24h y buscando el momento de máximo tráfico del día...")
    all_frames = parse_fcd_full(fcd_path, profile=profile, max_frames=3600)

    # 1) Detectar automáticamente la ventana de máximo tráfico DENTRO de estas 24 horas
    peak_info = detect_peak_window(all_frames, window_s=peak_win_s, sec_per_sim=sec_per_sim)
    p_start_t = peak_info["start_t"]
    p_end_t = peak_info["end_t"]
    p_peak_t = peak_info["peak_t"]

    print(
        f"[{maximo_id}] Peak real detectado automáticamente en las 24h: "
        f"{peak_info['start_clock']} - {peak_info['end_clock']} hrs "
        f"(máximo a las {peak_info['peak_clock']} hrs: {peak_info['peak_vehicles']} veh activos, "
        f"{peak_info['peak_halted']} detenidos)"
    )

    # 2) Métricas y exportación del DÍA COMPLETO (24 horas)
    trip_full = parse_tripinfo(tripinfo_path)
    summ_full = parse_summary(summary_path)
    q_full = parse_queue_max(queue_path)
    zone_full = compute_zone_metrics(all_frames)
    kpis_full = _build_kpis(trip_full, summ_full, q_full, zone_full, is_slice=False)

    subsampled_full = _strip_meta(all_frames[:: max(1, full_step)], rebase_from_t=None)
    actual_full_dur = subsampled_full[-1]["t"] if subsampled_full else int(day_cfg.get("duration_s", 1440))

    detected_peak_public = {
        "start_t": p_start_t,
        "end_t": p_end_t,
        "peak_t": p_peak_t,
        "start_clock": peak_info["start_clock"],
        "end_clock": peak_info["end_clock"],
        "peak_clock": peak_info["peak_clock"],
        "peak_vehicles": peak_info["peak_vehicles"],
        "peak_halted": peak_info["peak_halted"],
        "primary_zone_peak_halted": peak_info["primary_zone_peak_halted"],
    }

    payload_full = {
        "id": diario_id,
        "label": slot_diario.get("label", diario_id),
        "description": slot_diario.get("description", ""),
        "day_mode": "full_24h",
        "schedule_label": slot_diario.get("schedule_label", "Día completo · 00:00 - 24:00 hrs"),
        "start_clock_sec": 0,
        "day_seconds_per_sim_sec": sec_per_sim,
        "scale": scale,
        "captured_date": profile.get("captured_date", ""),
        "duration_s": actual_full_dur,
        "frame_step": full_step,
        "frame_count": len(subsampled_full),
        "detected_peak": detected_peak_public,
        "kpis": kpis_full,
        "summary_series": summ_full.get("series", []),
        "frames": subsampled_full,
    }

    EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    out_diario = EXPORT_DIR / f"{diario_id}.json"
    out_diario.write_text(json.dumps(payload_full, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    update_manifest(
        {
            "id": diario_id,
            "label": payload_full["label"],
            "description": payload_full["description"],
            "day_mode": "full_24h",
            "schedule_label": payload_full["schedule_label"],
            "start_clock_sec": 0,
            "day_seconds_per_sim_sec": sec_per_sim,
            "scale": scale,
            "captured_date": payload_full["captured_date"],
            "file": out_diario.name,
            "duration_s": actual_full_dur,
            "frame_step": full_step,
            "detected_peak": detected_peak_public,
            "kpis": kpis_full,
        },
        profile=profile,
    )

    # 3) Métricas y exportación del MÁXIMO TRÁFICO DETECTADO DE ESE MISMO DÍA
    peak_raw_frames = all_frames[peak_info["start_idx"] : peak_info["end_idx"] + 1]
    peak_frames = _strip_meta(peak_raw_frames, rebase_from_t=p_start_t)
    trip_peak = parse_tripinfo(tripinfo_path, t_min=p_start_t, t_max=p_end_t)
    summ_peak = parse_summary(summary_path, t_min=p_start_t, t_max=p_end_t)
    q_peak = parse_queue_max(queue_path, t_min=p_start_t, t_max=p_end_t)
    zone_peak = compute_zone_metrics(peak_raw_frames)
    kpis_peak = _build_kpis(trip_peak, summ_peak, q_peak, zone_peak, is_slice=True)

    peak_dur = peak_frames[-1]["t"] if peak_frames else peak_win_s
    peak_sched = (
        f"Peak detectado del mismo día · {peak_info['start_clock']} - {peak_info['end_clock']} hrs "
        f"(máx. a las {peak_info['peak_clock']} hrs)"
    )

    payload_peak = {
        "id": maximo_id,
        "label": slot_maximo.get("label", maximo_id),
        "description": slot_maximo.get("description", ""),
        "day_mode": "peak_slice",
        "derived_from": diario_id,
        "schedule_label": peak_sched,
        "start_clock_sec": p_start_t * sec_per_sim,
        "day_seconds_per_sim_sec": sec_per_sim,
        "peak_window_start_t": p_start_t,
        "peak_window_end_t": p_end_t,
        "peak_instant_t": p_peak_t,
        "peak_relative_t": max(0, p_peak_t - p_start_t),
        "detected_peak": detected_peak_public,
        "scale": scale,
        "captured_date": profile.get("captured_date", ""),
        "duration_s": peak_dur,
        "frame_step": 1,
        "frame_count": len(peak_frames),
        "kpis": kpis_peak,
        "summary_series": summ_peak.get("series", []),
        "frames": peak_frames,
    }

    out_maximo = EXPORT_DIR / f"{maximo_id}.json"
    out_maximo.write_text(json.dumps(payload_peak, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    update_manifest(
        {
            "id": maximo_id,
            "label": payload_peak["label"],
            "description": payload_peak["description"],
            "day_mode": "peak_slice",
            "derived_from": diario_id,
            "schedule_label": peak_sched,
            "start_clock_sec": p_start_t * sec_per_sim,
            "day_seconds_per_sim_sec": sec_per_sim,
            "peak_window_start_t": p_start_t,
            "peak_window_end_t": p_end_t,
            "peak_instant_t": p_peak_t,
            "peak_relative_t": max(0, p_peak_t - p_start_t),
            "detected_peak": detected_peak_public,
            "scale": scale,
            "captured_date": payload_peak["captured_date"],
            "file": out_maximo.name,
            "duration_s": peak_dur,
            "frame_step": 1,
            "kpis": kpis_peak,
        },
        profile=profile,
    )

    mb_full = out_diario.stat().st_size / (1024 * 1024)
    mb_peak = out_maximo.stat().st_size / (1024 * 1024)
    print(f"Procesado completo en {time.perf_counter() - t0:.1f}s:")
    print(f"  -> {out_diario.name} ({mb_full:.2f} MB, {len(subsampled_full)} frames 24h) | completados={kpis_full['trips_completed']}/{kpis_full['trips_total']} ({kpis_full['completion_rate_pct']}%) | demora={kpis_full['avg_delay_min']} min")
    print(f"  -> {out_maximo.name} ({mb_peak:.2f} MB, {len(peak_frames)} frames peak 1s) | ventana={peak_info['start_clock']}-{peak_info['end_clock']} | pico det. zona primaria={kpis_peak['primary_zone_peak_halted']} veh | demora={kpis_peak['avg_delay_min']} min")
    return out_diario, out_maximo


def export_baseline_24h(reset_manifest: bool = True) -> None:
    """Ejecuta UNA corrida SUMO de 24 horas sin algoritmo y genera Diario + Máximo detectado del mismo día."""
    profile = load_city_profile()
    cfg_path = BASE_DIR / profile["files"]["sumo_cfg"]
    day_cfg = profile.get("day_simulation", {})
    duration_s = int(day_cfg.get("duration_s", 1440))
    scale = float(day_cfg.get("scale", 1.0))

    EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    valid_slot_ids = {sl["id"] for sl in profile.get("scenario_slots", [])}
    for old in EXPORT_DIR.glob("*.json"):
        if old.name == "manifest.json":
            continue
        if old.stem not in valid_slot_ids:
            old.unlink()

    if reset_manifest:
        mpath = EXPORT_DIR / "manifest.json"
        if mpath.exists():
            try:
                old_manifest = json.loads(mpath.read_text(encoding="utf-8"))
                kept = [
                    s
                    for s in old_manifest.get("scenarios", [])
                    if s.get("id") in ("diario_con_algoritmo", "maximo_con_algoritmo")
                    and (EXPORT_DIR / f"{s.get('id')}.json").exists()
                ]
                mpath.write_text(json.dumps({"scenarios": kept}, ensure_ascii=False, indent=2), encoding="utf-8")
            except Exception:
                mpath.unlink()

    sumo_bin = find_sumo_binary()
    tmp_dir = SUMO_DIR / "_tmp_runs"
    tmp_dir.mkdir(parents=True, exist_ok=True)

    fcd_path = tmp_dir / "dia24h_sin_algoritmo_fcd.xml"
    trip_path = tmp_dir / "dia24h_sin_algoritmo_tripinfo.xml"
    summ_path = tmp_dir / "dia24h_sin_algoritmo_summary.xml"
    queue_path = tmp_dir / "dia24h_sin_algoritmo_queue.xml"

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

    print(f"[dia24h_sin_algoritmo] Ejecutando Eclipse SUMO (24 horas = {duration_s}s, scale={scale})...")
    t0 = time.perf_counter()
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        print(res.stdout)
        print(res.stderr)
        raise RuntimeError(f"SUMO terminó con código {res.returncode}")
    print(f"[dia24h_sin_algoritmo] Simulación 24h terminada en {time.perf_counter() - t0:.1f}s.")

    convert_24h_and_extract_peak(
        diario_id="diario_sin_algoritmo",
        maximo_id="maximo_sin_algoritmo",
        fcd_path=fcd_path,
        tripinfo_path=trip_path,
        summary_path=summ_path,
        queue_path=queue_path,
    )

    if fcd_path.exists():
        fcd_path.unlink()


def main():
    parser = argparse.ArgumentParser(description="Exportar simulación continua de 24h SUMO + detección automática del máximo del día.")
    parser.add_argument(
        "--export-baselines",
        action="store_true",
        help="Simula el día de 24h sin algoritmo y extrae automáticamente su tramo de máximo tráfico.",
    )
    args = parser.parse_args()
    if args.export_baselines:
        export_baseline_24h(reset_manifest=True)
    else:
        parser.error("Usa --export-baselines para exportar el día 24h sin algoritmo y su máximo detectado.")


if __name__ == "__main__":
    main()
