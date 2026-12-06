"""
Cliente oficial de Croma API (https://api.croma.run) enfocado en el proyecto Talca
(Cruce Varoli · Subida Av. San Miguel · Avenida 8 Sur · Ruta 5 Sur / Survías).

Fuentes de cobertura nacional aplicables a Talca:
  1. Ley Chile - BCN (/cl/leychile/norms-search/v1):
     Normativa vigente sobre concesiones viales (Ley 21.750, Ley 21.547) y Tránsito (Ley 18.290 / 21.549).
  2. SII Mapas (/cl/sii-mapas/property/v1):
     Avalúo fiscal y uso de suelo real en la comuna de Talca (para estimar costos de expropiación).
  3. Contraloría General de la República (/cl/contraloria-cl/):
     Jurisprudencia administrativa MOP / Municipalidades.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from typing import Any

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE_PATH = os.path.join(BASE_DIR, "data", "croma_talca_cache.json")
ENV_PATH = os.path.join(BASE_DIR, ".env")
CROMA_BASE_URL = "https://api.croma.run"


def load_api_key() -> str:
    key = os.environ.get("CROMA_API_KEY", "").strip()
    if key:
        return key
    if os.path.exists(ENV_PATH):
        with open(ENV_PATH, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line.startswith("CROMA_API_KEY="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def croma_post(endpoint: str, payload: dict[str, Any], timeout: int = 20) -> dict[str, Any]:
    api_key = load_api_key()
    if not api_key:
        raise RuntimeError("Falta CROMA_API_KEY en .env o variables de entorno.")

    url = f"{CROMA_BASE_URL}/{endpoint.lstrip('/')}"
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "User-Agent": "HackathonUDD26-TalcaTwin/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Croma HTTP {e.code} en {endpoint}: {detail}") from e


def fetch_talca_croma_bundle(force_refresh: bool = False) -> dict[str, Any]:
    """Lee el caché local de normativa chilena vigente para Talca (0 créditos por recarga)."""
    if not force_refresh and os.path.exists(CACHE_PATH):
        with open(CACHE_PATH, "r", encoding="utf-8") as f:
            return json.load(f)

    bundle: dict[str, Any] = {
        "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "source": "Croma API (https://api.croma.run) — Normativa nacional vigente aplicable a Talca / Ruta 5 Sur",
        "region": "Talca, Región del Maule, Chile",
        "concessionaire": "Survías Maule-Ñuble S.A. (Ruta 5 Tramo Talca-Chillán)",
        "ley_chile": {"concesiones": [], "transito": []},
    }

    for key, query in (
        ("concesiones", "concesiones de obras publicas peaje tarifa"),
        ("transito", "ley de transito"),
    ):
        try:
            ley = croma_post("/cl/leychile/norms-search/v1", {"query": query, "per_page": 4})
            items = ley.get("data", {})
            if isinstance(items, dict):
                items = items.get("items") or items.get("results") or items.get("norms") or []
            bundle["ley_chile"][key] = [
                {
                    "id": it.get("norm_id") or it.get("id") or it.get("id_norma"),
                    "title": it.get("title") or it.get("titulo") or it.get("name"),
                    "type": it.get("type") or it.get("tipo"),
                    "number": it.get("number") or it.get("numero"),
                    "status": it.get("status") or it.get("estado") or "Vigente",
                }
                for it in items[:4]
                if isinstance(it, dict)
            ]
        except Exception as exc:
            bundle.setdefault("errors", []).append(f"leychile {key}: {exc}")

    os.makedirs(os.path.dirname(CACHE_PATH), exist_ok=True)
    with open(CACHE_PATH, "w", encoding="utf-8") as f:
        json.dump(bundle, f, ensure_ascii=False, indent=2)
    return bundle


def query_sii_property_talca(manzana: str, predio: str) -> dict[str, Any]:
    """Consulta avalúo fiscal y destino de una propiedad real en la comuna de Talca (1 crédito Croma)."""
    return croma_post(
        "/cl/sii-mapas/property/v1",
        {"comuna": "TALCA", "manzana": str(manzana), "predio": str(predio)},
    )
