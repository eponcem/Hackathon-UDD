/* Portada cartográfica. Las vías y los vehículos comparten la proyección del visor. */
const atlas = { minute: 19 * 60 + 30, project: null, loading: true };
const ATLAS_SCENARIO = "diario_sin_algoritmo";

function atlasLandmarks() {
  const ids = APP.config.cover?.landmarks || Object.keys(APP.cameras).filter((id) => id !== "overview").slice(0, 3);
  return ids.map((id) => APP.cameras[id]).filter(Boolean);
}

function drawAtlasRoads(osm) {
  const svg = document.getElementById("atlas-map");
  const { width, height } = svg.viewBox.baseVal;
  const status = document.getElementById("atlas-map-status");
  const labels = document.getElementById("atlas-labels");
  labels.replaceChildren();
  atlas.project = null;
  const paths = [...svg.querySelectorAll("[data-roads]")];
  paths.forEach((path) => path.removeAttribute("d"));
  const box = osm?.bbox;
  if (!osm?.ways?.length || !(box?.east > box?.west && box?.north > box?.south)) {
    status.hidden = false;
    status.textContent = "Cartografía no disponible";
    return;
  }

  const landmarks = atlasLandmarks();
  const center = landmarks.length ? [
    landmarks.reduce((sum, cam) => sum + cam.center[0], 0) / landmarks.length,
    landmarks.reduce((sum, cam) => sum + cam.center[1], 0) / landmarks.length,
  ] : [(box.west + box.east) / 2, (box.north + box.south) / 2];
  const cx = lonToMercX(center[0]);
  const cy = latToMercY(center[1]);
  const scale = width / ((lonToMercX(box.east) - lonToMercX(box.west)) * 0.92);
  atlas.project = (lon, lat) => [
    Math.round(width / 2 + (lonToMercX(lon) - cx) * scale),
    Math.round(height / 2 + (latToMercY(lat) - cy) * scale),
  ];

  const corridors = Object.values(APP.config.monitoring_zones || {})
    .map((zone) => zone.corridor_keyword?.toLowerCase()).filter(Boolean);
  const roads = { local: [], major: [], corridor: [] };
  for (const way of osm.ways) {
    if (!way.coords?.length) continue;
    const name = (way.name || "").toLowerCase();
    const isCorridor = corridors.some((keyword) => name.includes(keyword));
    const tier = isCorridor ? "corridor" : /^(motorway|trunk|primary)/.test(way.highway) ? "major" : "local";
    roads[tier].push("M" + way.coords.map(([lon, lat]) => atlas.project(lon, lat).join(",")).join("L"));
  }
  paths.forEach((path) => path.setAttribute("d", roads[path.dataset.roads].join("")));
  for (const cam of landmarks) {
    const [x, y] = atlas.project(...cam.center);
    const left = x < width / 2;
    const tx = left ? x - 22 : Math.min(width - 110, x + 12);
    const ty = y + (y < height / 2 ? -22 : 30);
    const line = document.createElementNS(svg.namespaceURI, "line");
    line.setAttribute("x1", x);
    line.setAttribute("y1", y);
    line.setAttribute("x2", tx);
    line.setAttribute("y2", ty);
    const label = document.createElementNS(svg.namespaceURI, "text");
    label.setAttribute("x", tx - (left ? 4 : 0));
    label.setAttribute("y", ty + (left ? 4 : -5));
    label.setAttribute("text-anchor", left ? "end" : "middle");
    label.textContent = cam.label;
    labels.append(line, label);
  }
  status.hidden = true;
}

function selectedAtlasFrame() {
  const data = APP.cache[ATLAS_SCENARIO];
  if (!data?.frames?.length) return null;
  const simTime = (atlas.minute * 60 - (data.start_clock_sec || 0)) / data.day_seconds_per_sim_sec;
  const frames = data.frames;
  if (simTime < frames[0].t || simTime > frames[frames.length - 1].t) return null;
  const { i0, i1, alpha } = findFrameBracket(frames, simTime);
  return frames[alpha <= 0.5 ? i0 : i1];
}

function renderAtlasTime() {
  const frame = selectedAtlasFrame();
  const time = frame ? formatDayClock(ATLAS_SCENARIO, frame.t) : formatDaySecHHMM(atlas.minute * 60);
  const readout = document.getElementById("atlas-measure");
  const dots = document.getElementById("atlas-slow");
  document.getElementById("atlas-clock").textContent = time + ".";
  document.querySelectorAll("[data-atlas-minute]").forEach((button) => {
    button.setAttribute("aria-pressed", String(Number(button.dataset.atlasMinute) === atlas.minute));
  });
  document.getElementById("btn-go-mapa").disabled = !frame;
  if (!frame) {
    dots.removeAttribute("d");
    readout.textContent = atlas.loading ? "Cargando la simulación…" : "Sin datos de la línea base para esta hora.";
    document.getElementById("atlas-map-desc").textContent = readout.textContent;
    return;
  }

  const slow = frame.v.filter((vehicle) => vehicle[4] < 5);
  const count = document.createElement("strong");
  count.textContent = slow.length + " de " + frame.v.length + " vehículos";
  readout.replaceChildren(count, " circulan a menos de 5 km/h en toda la red simulada.");
  const points = atlas.project ? slow.map((v) => "M" + atlas.project(v[1], v[2]).join(",") + "h0.1") : [];
  dots.setAttribute("d", points.join(""));
  document.getElementById("atlas-map-desc").textContent = "Vehículos lentos a las " + time + ". " + readout.textContent;
}

async function exploreAtlasTime() {
  const frame = selectedAtlasFrame();
  if (!frame) return;
  await setCompareMode("sin_algoritmo");
  setSingleMapView();
  setPlayback(false);
  APP.simSec = frame.t;
  document.getElementById("clock-wall").textContent = formatDayClock(ATLAS_SCENARIO, frame.t) + " hrs";
  document.getElementById("time-slider").value = String(frame.t);
  APP.forceUiRefresh = true;
  markSidesDirty();
  const cameraId = APP.config.cover?.focus_camera || atlasLandmarks()[0]?.id || "overview";
  openMapAtCamera(cameraId);
}
