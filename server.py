"""
Servidor HTTP + API REST universal (sin dependencias externas) para el
Gemelo Digital de Movilidad Urbana. Lee toda la configuración territorial
dinámicamente desde config/city_profile.json.

Uso:
    python server.py
Luego abrir en el navegador:
    http://127.0.0.1:8000
"""

from __future__ import annotations

import json
import mimetypes
import os
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from pathlib import Path

from sim.config_loader import load_city_profile
from sim.croma_client import fetch_talca_croma_bundle
from sim.tls_loader import load_traffic_lights_from_net

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
FRONTEND_DIR = os.path.join(BASE_DIR, "frontend")
SUMO_EXPORTS_DIR = os.path.join(BASE_DIR, "sumo_sim", "exports")

CITY_PROFILE = load_city_profile()


def _load_osm_summary(profile: dict) -> dict:
    rel = profile.get("files", {}).get("osm_json", "")
    path = os.path.join(BASE_DIR, rel) if rel else ""
    if path and os.path.isfile(path):
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    return {"city": profile.get("city_name", ""), "way_count": 0, "ways": []}


OSM_DATA = _load_osm_summary(CITY_PROFILE)
CROMA_DATA = fetch_talca_croma_bundle(force_refresh=False)
_SUMO_NET_REL = CITY_PROFILE.get("files", {}).get("sumo_net", "")
TLS_DATA = load_traffic_lights_from_net(Path(BASE_DIR) / _SUMO_NET_REL) if _SUMO_NET_REL else {"count": 0, "lights": []}


class UniversalTwinHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args) -> None:
        print(f"[TwinServer] {self.address_string()} - {format % args}")

    def _send_json(self, payload: dict, status: int = 200) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(raw)

    def _serve_static(self, rel_path: str) -> None:
        clean = rel_path.lstrip("/")
        if not clean or clean == "index.html":
            clean = "sumo.html"
        full_path = os.path.normpath(os.path.join(FRONTEND_DIR, clean))
        if os.path.commonpath([FRONTEND_DIR, full_path]) != FRONTEND_DIR or not os.path.isfile(full_path):
            self.send_error(404, "Archivo no encontrado")
            return
        ctype, _ = mimetypes.guess_type(full_path)
        if not ctype:
            ctype = "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        with open(full_path, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/config":
            self._send_json(CITY_PROFILE)
            return

        if path == "/api/health":
            manifest_path = os.path.join(SUMO_EXPORTS_DIR, "manifest.json")
            exported_ids = []
            if os.path.isfile(manifest_path):
                try:
                    with open(manifest_path, "r", encoding="utf-8") as mf:
                        exported_ids = [s.get("id") for s in json.load(mf).get("scenarios", [])]
                except Exception:
                    exported_ids = []
            lc = CROMA_DATA.get("ley_chile", {}) if isinstance(CROMA_DATA, dict) else {}
            croma_laws = len(lc.get("concesiones", [])) + len(lc.get("transito", []))
            self._send_json(
                {
                    "status": "ok",
                    "city": CITY_PROFILE.get("city_name", ""),
                    "region": CITY_PROFILE.get("region", ""),
                    "zone": CITY_PROFILE.get("zone_title", ""),
                    "captured_date": CITY_PROFILE.get("captured_date", ""),
                    "captured_day_label": CITY_PROFILE.get("captured_day_label", ""),
                    "osm_ways": OSM_DATA.get("way_count", 0),
                    "sumo_tls_count": TLS_DATA.get("count", 0),
                    "exported_scenarios": exported_ids,
                    "expected_slots": len(CITY_PROFILE.get("scenario_slots", [])),
                    "croma_laws_cached": croma_laws,
                }
            )
            return

        if path == "/api/osm":
            self._send_json(OSM_DATA)
            return

        if path == "/api/croma":
            self._send_json(CROMA_DATA)
            return

        if path == "/api/sumo/tls":
            self._send_json(TLS_DATA)
            return

        if path == "/api/sumo/manifest":
            manifest_path = os.path.join(SUMO_EXPORTS_DIR, "manifest.json")
            if not os.path.isfile(manifest_path):
                self._send_json({"scenarios": []})
                return
            with open(manifest_path, "r", encoding="utf-8") as f:
                self._send_json(json.load(f))
            return

        if path == "/api/sumo/scenario":
            qs = urllib.parse.parse_qs(parsed.query)
            sid = (qs.get("id", [""])[0] or "").strip()
            safe_id = "".join(ch for ch in sid if ch.isalnum() or ch in ("_", "-"))
            if not safe_id:
                self._send_json({"error": "Parámetro id inválido"}, status=400)
                return
            sc_path = os.path.join(SUMO_EXPORTS_DIR, f"{safe_id}.json")
            if not os.path.isfile(sc_path):
                self._send_json({"error": f"Escenario SUMO '{safe_id}' no encontrado"}, status=404)
                return
            with open(sc_path, "rb") as f:
                raw = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(raw)
            return

        self._serve_static(path)


def main(host: str = "127.0.0.1", port: int = 8000) -> None:
    print(f"Gemelo Digital [{CITY_PROFILE.get('city_name')}] — Vías OSM: {OSM_DATA.get('way_count', 0)}")
    print(f"Servidor listo en: http://{host}:{port}")

    server = ThreadingHTTPServer((host, port), UniversalTwinHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor detenido.")
    finally:
        server.server_close()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    main(port=port)
