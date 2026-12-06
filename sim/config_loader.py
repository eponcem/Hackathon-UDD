"""
Cargador universal del perfil de ciudad (config/city_profile.json).
Permite adaptar toda la plataforma (SUMO, TraCI, servidor y visor web) a cualquier
ciudad o zona urbana cambiando únicamente el archivo JSON de configuración y la red OSM.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
CONFIG_PATH = BASE_DIR / "config" / "city_profile.json"


def load_city_profile() -> dict[str, Any]:
    if not CONFIG_PATH.is_file():
        raise FileNotFoundError(f"No se encontró el archivo de configuración universal: {CONFIG_PATH}")
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def get_scenario_slot(profile: dict[str, Any], slot_id: str) -> dict[str, Any] | None:
    for slot in profile.get("scenario_slots", []):
        if slot.get("id") == slot_id:
            return slot
    return None
