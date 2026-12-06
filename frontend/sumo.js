/**
 * Plataforma Web Universal para el Gemelo Digital de Movilidad Urbana (Eclipse SUMO + MapLibre GL).
 * - 100% agnóstica a la ciudad y al algoritmo: lee perfiles territoriales, cámaras, zonas de monitoreo,
 *   etiquetas de vehículos y los 4 apartados de simulación dinámicamente desde GET /api/config.
 * - Ciclo continuo de 24 horas (00:00 -> 24:00 hrs) sincronizado con la detección automática del
 *   momento de máximo tráfico de ese mismo día (tanto sin algoritmo como con algoritmo del equipo).
 * - 4 secciones ordenadas: Inicio, Mapa, Estadísticas (Excel/CSV/PDF) y Soporte.
 */

const SVG_PAUSE =
  '<rect x="2.5" y="2" width="3" height="10" rx="0.6"></rect><rect x="8.5" y="2" width="3" height="10" rx="0.6"></rect>';
const SVG_PLAY = '<polygon points="3,2 12,7 3,12"></polygon>';

const OPENFREEMAP_POSITRON_URL = "https://tiles.openfreemap.org/styles/positron";

const SERIES_COLORS = {
  diario_sin_algoritmo: "#0284c7",
  diario_con_algoritmo: "#15803d",
  maximo_sin_algoritmo: "#dc2626",
  maximo_con_algoritmo: "#7c3aed",
};

const PITCH_3D_DEG = 44;
const BEARING_3D_DEG = -14;

const APP = {
  config: null,
  health: null,
  croma: null,
  tlsLights: [], // Semáforos reales de SUMO (lon, lat, mx, my, offset, cycle, phases)
  slots: [],
  manifest: [],
  cache: {}, // scenario_id -> payload con _maps, _merc y _peakMoment
  cameras: {}, // cam_id -> { id, label, center, zoom }
  primaryPoly: [],
  secondaryPoly: [],
  primaryPolyMerc: [],
  secondaryPolyMerc: [],
  activeView: "inicio",
  activeCompareMode: "sin_algoritmo", // 'sin_algoritmo' | 'con_algoritmo' | 'diario_vs' | 'maximo_vs'
  showHotspot: true,
  showTls: true,
  showAtmosphere: true,
  is3D: false,
  tourActive: false,
  tourTimer: null,
  tourIndex: 0,
  draggingTimeline: false,
  chartMetric: "halting", // 'halting' | 'spd' | 'running'
  leftId: null,
  rightId: null,
  mapsInitialized: false,
  mapLeft: null,
  mapRight: null,
  syncingCam: false,
  syncCamToken: 0,
  syncCamTimer: null,
  pendingInitialCamera: null,
  timelineWidth: 0,
  playing: true,
  speedMult: 2,
  simSec: 460, // Arranca a las ~07:40 hrs para ver tráfico activo de inmediato
  maxSec: 1440,
  colorMode: "speed", // 'speed' | 'type'
  viewMode: "split", // 'split' | 'single'
  lastRenderedVehs: { left: [], right: [] },
  canvasState: {
    left: { el: null, ctx: null, width: 0, height: 0, dpr: 1 },
    right: { el: null, ctx: null, width: 0, height: 0, dpr: 1 },
  },
  sideCache: {
    left: { camKey: "", proj: null, pScale: null, lastDrawTs: -1, dirty: true },
    right: { camKey: "", proj: null, pScale: null, lastDrawTs: -1, dirty: true },
  },
  renderPools: {
    left: { vehs: [], rendered: [], sorted: [] },
    right: { vehs: [], rendered: [], sorted: [] },
  },
  lastUiSec: -1,
  forceUiRefresh: true,
};

function lockCamSync(durationMs) {
  APP.syncCamToken += 1;
  const token = APP.syncCamToken;
  APP.syncingCam = true;
  if (APP.syncCamTimer) {
    clearTimeout(APP.syncCamTimer);
    APP.syncCamTimer = null;
  }
  APP.syncCamTimer = setTimeout(() => {
    if (APP.syncCamToken === token) {
      APP.syncingCam = false;
      APP.syncCamTimer = null;
    }
  }, durationMs);
}

function markSidesDirty() {
  APP.sideCache.left.dirty = true;
  APP.sideCache.right.dirty = true;
}

// ---------------- Utilidades ----------------

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function slugify(str) {
  return String(str || "ciudad")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function bboxToPoly(bbox) {
  if (!bbox) return [];
  return [
    [bbox.west, bbox.north],
    [bbox.east, bbox.north],
    [bbox.east, bbox.south],
    [bbox.west, bbox.south],
    [bbox.west, bbox.north],
  ];
}

function formatDaySecHHMM(totalDaySec) {
  const s = Math.max(0, Math.floor(totalDaySec));
  if (s >= 86400) return "24:00";
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatDayClock(slotId, relSimSec) {
  const data = APP.cache[slotId];
  const slot = getSlot(slotId);
  const src = data || slot || {};
  const secPerSim = Number(src.day_seconds_per_sim_sec || 60);
  const startClockSec = Number(src.start_clock_sec || 0);
  return formatDaySecHHMM(startClockSec + Math.max(0, relSimSec) * secPerSim);
}

function formatDateCL(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate || "—";
  const [y, m, d] = isoDate.split("-");
  return `${d}/${m}/${y}`;
}

function interpAngleDeg(a0, a1, alpha) {
  const diff = ((a1 - a0 + 540) % 360) - 180;
  return a0 + diff * alpha;
}

function findFrameBracket(frames, simSec) {
  const n = frames.length;
  if (n <= 1 || simSec <= frames[0].t) return { i0: 0, i1: 0, alpha: 0 };
  if (simSec >= frames[n - 1].t) return { i0: n - 1, i1: n - 1, alpha: 0 };
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].t <= simSec) lo = mid;
    else hi = mid;
  }
  const t0 = frames[lo].t;
  const t1 = frames[hi].t;
  const alpha = t1 > t0 ? Math.max(0, Math.min(1, (simSec - t0) / (t1 - t0))) : 0;
  return { i0: lo, i1: hi, alpha };
}

function getSlot(slotId) {
  return APP.slots.find((s) => s.id === slotId) || null;
}

function isExported(slotId) {
  return APP.manifest.some((m) => m.id === slotId);
}

function getManifestEntry(slotId) {
  return APP.manifest.find((m) => m.id === slotId) || null;
}

function getZoneNames() {
  const zones = (APP.config && APP.config.monitoring_zones) || {};
  return {
    primary: (zones.primary && zones.primary.name) || "Zona primaria",
    secondary: (zones.secondary && zones.secondary.name) || "Zona secundaria",
    primaryStroke: (zones.primary && zones.primary.stroke) || "rgba(17, 24, 39, 0.24)",
    primaryFill: (zones.primary && zones.primary.fill) || "rgba(17, 24, 39, 0.02)",
    secondaryStroke: (zones.secondary && zones.secondary.stroke) || "rgba(2, 132, 199, 0.26)",
    secondaryFill: (zones.secondary && zones.secondary.fill) || "rgba(2, 132, 199, 0.02)",
  };
}

function getVehicleMeta() {
  const vl = (APP.config && APP.config.vehicle_labels) || {};
  return {
    car: vl.car || "Auto particular",
    bus: vl.bus || "Bus urbano",
    truck: vl.truck || "Camión carga",
    carLen: Number(vl.car_len_m || 4.5),
    busLen: Number(vl.bus_len_m || 10.8),
    truckLen: Number(vl.truck_len_m || 13.5),
  };
}

function typeLabel(typeCode) {
  const vm = getVehicleMeta();
  if (typeCode === 1) return `${vm.bus} (${vm.busLen.toFixed(1).replace(".", ",")} m)`;
  if (typeCode === 2) return `${vm.truck} (${vm.truckLen.toFixed(1).replace(".", ",")} m)`;
  return vm.car;
}

// Paleta indexada (0..4) para evitar búsquedas en objetos dentro del bucle 60 FPS
const VEHICLE_PALETTES = [
  { flat: "#16a34a", top: "#22c55e", sideA: "#15803d", sideB: "#166534" }, // 0: Fluido
  { flat: "#d97706", top: "#f59e0b", sideA: "#b45309", sideB: "#92400e" }, // 1: Lento
  { flat: "#dc2626", top: "#ef4444", sideA: "#b91c1c", sideB: "#991b1b" }, // 2: En cola / Bus
  { flat: "#1e293b", top: "#334155", sideA: "#1e293b", sideB: "#0f172a" }, // 3: Auto (por tipo)
  { flat: "#b45309", top: "#d97706", sideA: "#92400e", sideB: "#78350f" }, // 4: Camión (por tipo)
];

function vehicleColorIdx(spdKmh, typeCode) {
  if (APP.colorMode === "speed") {
    if (spdKmh < 12) return 2;
    if (spdKmh < 36) return 1;
    return 0;
  }
  if (typeCode === 1) return 2;
  if (typeCode === 2) return 4;
  return 3;
}

function lonToMercX(lon) {
  return (lon + 180) / 360;
}

function latToMercY(lat) {
  const sin = Math.sin((lat * Math.PI) / 180);
  const clamped = Math.max(-0.9999, Math.min(0.9999, sin));
  return 0.5 - (0.25 * Math.log((1 + clamped) / (1 - clamped))) / Math.PI;
}

function buildFastProjector(map) {
  // Usa la matriz proyectiva exacta de MapLibre (verificada cada cuadro contra map.project)
  // para proyectar miles de vehículos sin crear objetos LngLat/Point ni calcular log/tan.
  const tr = map && map.transform;
  if (tr && tr.pixelMatrix && tr.worldSize) {
    const pm = tr.pixelMatrix;
    const ws = tr.worldSize;
    const m0 = pm[0] * ws;
    const m4 = pm[4] * ws;
    const m12 = pm[12];
    const m1 = pm[1] * ws;
    const m5 = pm[5] * ws;
    const m13 = pm[13];
    const m3 = pm[3] * ws;
    const m7 = pm[7] * ws;
    const m15 = pm[15];

    const c = map.getCenter();
    const cmx = lonToMercX(c.lng);
    const cmy = latToMercY(c.lat);
    const cw = m3 * cmx + m7 * cmy + m15;
    if (cw > 1e-6) {
      const ref = map.project(c);
      const sx = (m0 * cmx + m4 * cmy + m12) / cw;
      const sy = (m1 * cmx + m5 * cmy + m13) / cw;
      if (Math.abs(sx - ref.x) < 0.25 && Math.abs(sy - ref.y) < 0.25) {
        return { fast: true, m0, m4, m12, m1, m5, m13, m3, m7, m15 };
      }
    }
  }
  return { fast: false };
}

function getPerspectiveScaleParams(map, width, height) {
  // Mide la escala real píxeles/metro en 3 alturas de pantalla para interpolación lineal ultrarrápida
  const cx = width * 0.5;
  const latRef = Number((APP.config && APP.config.map && APP.config.map.latitude_ref) || -35.0);
  const cosLat = Math.cos((latRef * Math.PI) / 180);
  const bRad = (map.getBearing() * Math.PI) / 180;
  const dLon = (10 * Math.cos(bRad)) / (111320 * cosLat);
  const dLat = (-10 * Math.sin(bRad)) / 111320;

  const sampleAtY = (y) => {
    const ll = map.unproject([cx, y]);
    const p0 = map.project([ll.lng, ll.lat]);
    const p1 = map.project([ll.lng + dLon, ll.lat + dLat]);
    return Math.max(0.05, Math.hypot(p1.x - p0.x, p1.y - p0.y) / 10.0);
  };

  const yTop = height * 0.15;
  const yMid = height * 0.5;
  const yBot = height * 0.85;
  return {
    yTop,
    yMid,
    invTop: 1 / Math.max(1, yMid - yTop),
    invBot: 1 / Math.max(1, yBot - yMid),
    sTop: sampleAtY(yTop),
    sMid: sampleAtY(yMid),
    sBot: sampleAtY(yBot),
  };
}

const SKIA_QUAD_CHUNK = 64;

function drawBatchedGroundEffects(ctx, items, count, zoom, atmo, is3D) {
  // 1) Estelas de velocidad con lineCap='butt' (evita teselación de semicírculos en cientos de segmentos)
  if (zoom >= 15.0) {
    ctx.lineCap = "butt";
    const trailAlpha = zoom >= 15.4 ? 0.16 : 0.22;
    for (let ci = 0; ci < VEHICLE_PALETTES.length; ci++) {
      let avgWid = 0;
      let nWid = 0;
      for (let i = 0; i < count; i++) {
        const v = items[i];
        if (v.colIdx === ci && v.spd > 32) {
          avgWid += v.drawWid;
          nWid++;
        }
      }
      if (nWid === 0) continue;

      ctx.strokeStyle = VEHICLE_PALETTES[ci].top;
      ctx.lineWidth = Math.max(1.6, (avgWid / nWid) * 0.58);
      ctx.globalAlpha = trailAlpha;

      let inBatch = 0;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const v = items[i];
        if (v.colIdx !== ci || v.spd <= 32) continue;
        const tf = Math.min(2.2, Math.max(0.5, (v.spd - 28) * 0.036));
        const tx0 = v.x - v.fx;
        const ty0 = v.y - v.fy;
        ctx.moveTo(tx0, ty0);
        ctx.lineTo(v.x - v.fx * (1 + tf), v.y - v.fy * (1 + tf));
        inBatch++;
        if (inBatch >= SKIA_QUAD_CHUNK) {
          ctx.stroke();
          ctx.beginPath();
          inBatch = 0;
        }
      }
      if (inBatch > 0) ctx.stroke();

      if (zoom >= 15.5) {
        ctx.globalAlpha = 0.22;
        inBatch = 0;
        ctx.beginPath();
        for (let i = 0; i < count; i++) {
          const v = items[i];
          if (v.colIdx !== ci || v.spd <= 32) continue;
          const tf = Math.min(1.1, Math.max(0.28, (v.spd - 28) * 0.018));
          const tx0 = v.x - v.fx;
          const ty0 = v.y - v.fy;
          ctx.moveTo(tx0, ty0);
          ctx.lineTo(v.x - v.fx * (1 + tf), v.y - v.fy * (1 + tf));
          inBatch++;
          if (inBatch >= SKIA_QUAD_CHUNK) {
            ctx.stroke();
            ctx.beginPath();
            inBatch = 0;
          }
        }
        if (inBatch > 0) ctx.stroke();
      }
    }
    ctx.globalAlpha = 1.0;
  }

  // 2) Haces de faros delanteros en noche o atardecer cercano (evita sobredibujo invisible en vista general de día/atardecer)
  if (atmo.night > 0.20 || (atmo.sunset > 0.55 && zoom >= 15.3)) {
    const beamAlpha = Math.max(atmo.night * 0.26, atmo.sunset * 0.10);
    const dualBeam = zoom >= 15.3;
    ctx.fillStyle = `rgba(254, 249, 195, ${(beamAlpha * (dualBeam ? 0.50 : 0.72)).toFixed(3)})`;
    for (let s = 0; s < count; s += SKIA_QUAD_CHUNK) {
      const e = Math.min(count, s + SKIA_QUAD_CHUNK);
      ctx.beginPath();
      for (let i = s; i < e; i++) {
        const v = items[i];
        const bx0 = v.x + v.fx;
        const by0 = v.y + v.fy;
        const bx1 = v.x + v.fx * 2.45;
        const by1 = v.y + v.fy * 2.45;
        ctx.moveTo(bx0 - v.rx * 0.72, by0 - v.ry * 0.72);
        ctx.lineTo(bx1 - v.rx * 1.85, by1 - v.ry * 1.85);
        ctx.lineTo(bx1 + v.rx * 1.85, by1 + v.ry * 1.85);
        ctx.lineTo(bx0 + v.rx * 0.72, by0 + v.ry * 0.72);
        ctx.closePath();
      }
      ctx.fill();
    }

    if (dualBeam) {
      ctx.fillStyle = `rgba(254, 249, 195, ${(beamAlpha * 0.76).toFixed(3)})`;
      for (let s = 0; s < count; s += SKIA_QUAD_CHUNK) {
        const e = Math.min(count, s + SKIA_QUAD_CHUNK);
        ctx.beginPath();
        for (let i = s; i < e; i++) {
          const v = items[i];
          const bx0 = v.x + v.fx;
          const by0 = v.y + v.fy;
          const bx1 = v.x + v.fx * 1.68;
          const by1 = v.y + v.fy * 1.68;
          ctx.moveTo(bx0 - v.rx * 0.68, by0 - v.ry * 0.68);
          ctx.lineTo(bx1 - v.rx * 1.22, by1 - v.ry * 1.22);
          ctx.lineTo(bx1 + v.rx * 1.22, by1 + v.ry * 1.22);
          ctx.lineTo(bx0 + v.rx * 0.68, by0 + v.ry * 0.68);
          ctx.closePath();
        }
        ctx.fill();
      }
    }
  }

  // 3) Sombras en el pavimento en 3D (visibles desde zoom medio >= 15.2; en vista general los muros 3D ya dan profundidad sin doble relleno)
  if (is3D && zoom >= 15.2) {
    ctx.fillStyle = atmo.night > 0.3 ? "rgba(0, 0, 0, 0.34)" : "rgba(15, 23, 42, 0.19)";
    for (let s = 0; s < count; s += SKIA_QUAD_CHUNK) {
      const e = Math.min(count, s + SKIA_QUAD_CHUNK);
      ctx.beginPath();
      for (let i = s; i < e; i++) {
        const v = items[i];
        const shX = v.drawH > 4.2 ? v.drawH * 0.28 : 1.2;
        const shY = v.drawH > 5.7 ? v.drawH * 0.14 : 0.8;
        const sx = v.x + shX;
        const sy = v.y + shY;
        ctx.moveTo(sx - v.fx - v.rx, sy - v.fy - v.ry);
        ctx.lineTo(sx + v.fx - v.rx, sy + v.fy - v.ry);
        ctx.lineTo(sx + v.fx + v.rx, sy + v.fy + v.ry);
        ctx.lineTo(sx - v.fx + v.rx, sy - v.fy + v.ry);
        ctx.closePath();
      }
      ctx.fill();
    }
  }
}

function draw3DSliceChunked(ctx, items, startIdx, endIdx, showRoofStroke, showWindshield, showBrakes, roofStrokeCol, roofStrokeW) {
  // Lotes por color acotados a SKIA_QUAD_CHUNK quads por ctx.fill():
  // evita tanto el cuello de botella O(N^2) de Skia (path gigante) como la saturación del buffer GPU (miles de fill individuales).
  if (showRoofStroke) {
    ctx.strokeStyle = roofStrokeCol;
    ctx.lineWidth = roofStrokeW;
  }

  // 1) Caras laterales longitudinales (sideA)
  for (let ci = 0; ci < VEHICLE_PALETTES.length; ci++) {
    ctx.fillStyle = VEHICLE_PALETTES[ci].sideA;
    let inBatch = 0;
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const v = items[i];
      if (v.colIdx !== ci) continue;
      const x = v.x, y = v.y, fx = v.fx, fy = v.fy, rx = v.rx, ry = v.ry, h = v.drawH;
      const lAx = ry >= 0 ? x + fx + rx : x - fx - rx;
      const lAy = ry >= 0 ? y + fy + ry : y - fy - ry;
      const lBx = ry >= 0 ? x - fx + rx : x + fx - rx;
      const lBy = ry >= 0 ? y - fy + ry : y + fy - ry;
      if (Math.abs(lBx - lAx) < 0.2) continue;
      ctx.moveTo(lAx, lAy);
      ctx.lineTo(lBx, lBy);
      ctx.lineTo(lBx, lBy - h);
      ctx.lineTo(lAx, lAy - h);
      ctx.closePath();
      inBatch++;
      if (inBatch >= SKIA_QUAD_CHUNK) {
        ctx.fill();
        ctx.beginPath();
        inBatch = 0;
      }
    }
    if (inBatch > 0) ctx.fill();
  }

  // 2) Caras transversales (sideB)
  for (let ci = 0; ci < VEHICLE_PALETTES.length; ci++) {
    ctx.fillStyle = VEHICLE_PALETTES[ci].sideB;
    let inBatch = 0;
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const v = items[i];
      if (v.colIdx !== ci) continue;
      const x = v.x, y = v.y, fx = v.fx, fy = v.fy, rx = v.rx, ry = v.ry, h = v.drawH;
      const isRear = fy < 0;
      const tAx = isRear ? x - fx + rx : x + fx - rx;
      const tAy = isRear ? y - fy + ry : y + fy - ry;
      const tBx = isRear ? x - fx - rx : x + fx + rx;
      const tBy = isRear ? y - fy - ry : y + fy + ry;
      if (Math.abs(tBx - tAx) < 0.2) continue;
      ctx.moveTo(tAx, tAy);
      ctx.lineTo(tBx, tBy);
      ctx.lineTo(tBx, tBy - h);
      ctx.lineTo(tAx, tAy - h);
      ctx.closePath();
      inBatch++;
      if (inBatch >= SKIA_QUAD_CHUNK) {
        ctx.fill();
        ctx.beginPath();
        inBatch = 0;
      }
    }
    if (inBatch > 0) ctx.fill();
  }

  // 3) Luces de freno traseras agrupadas
  if (showBrakes) {
    ctx.fillStyle = "#ff3b3b";
    for (let i = startIdx; i < endIdx; i++) {
      const v = items[i];
      if (v.fy >= 0 || v.spd >= 10.0) continue;
      const tAx = v.x - v.fx + v.rx;
      const tAy = v.y - v.fy + v.ry;
      const tBx = v.x - v.fx - v.rx;
      const tBy = v.y - v.fy - v.ry;
      if (Math.abs(tBx - tAx) < 0.2) continue;
      const bs = Math.max(2.0, v.drawWid * 0.30);
      const hbs = bs * 0.5;
      const hOff = v.drawH * 0.44 + hbs;
      ctx.fillRect(tAx + (tBx - tAx) * 0.22 - hbs, tAy + (tBy - tAy) * 0.22 - hOff, bs, bs);
      ctx.fillRect(tAx + (tBx - tAx) * 0.78 - hbs, tAy + (tBy - tAy) * 0.78 - hOff, bs, bs);
    }
  }

  // 4) Techos iluminados (top)
  for (let ci = 0; ci < VEHICLE_PALETTES.length; ci++) {
    ctx.fillStyle = VEHICLE_PALETTES[ci].top;
    let inBatch = 0;
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const v = items[i];
      if (v.colIdx !== ci) continue;
      const x = v.x, y = v.y, fx = v.fx, fy = v.fy, rx = v.rx, ry = v.ry, h = v.drawH;
      ctx.moveTo(x - fx - rx, y - fy - ry - h);
      ctx.lineTo(x + fx - rx, y + fy - ry - h);
      ctx.lineTo(x + fx + rx, y + fy + ry - h);
      ctx.lineTo(x - fx + rx, y - fy + ry - h);
      ctx.closePath();
      inBatch++;
      if (inBatch >= SKIA_QUAD_CHUNK) {
        ctx.fill();
        if (showRoofStroke) ctx.stroke();
        ctx.beginPath();
        inBatch = 0;
      }
    }
    if (inBatch > 0) {
      ctx.fill();
      if (showRoofStroke) ctx.stroke();
    }
  }

  // 5) Parabrisas delantero (b0->b1 va de atrás hacia adelante)
  if (showWindshield) {
    ctx.fillStyle = "rgba(255, 255, 255, 0.46)";
    let inBatch = 0;
    ctx.beginPath();
    for (let i = startIdx; i < endIdx; i++) {
      const v = items[i];
      if (v.drawLen < 9.5) continue;
      const x = v.x, y = v.y, fx = v.fx, fy = v.fy, rx = v.rx, ry = v.ry, h = v.drawH;
      const b0x = x - fx - rx, b1x = x + fx - rx, b2x = x + fx + rx, b3x = x - fx + rx;
      const r0y = y - fy - ry - h, r1y = y + fy - ry - h, r2y = y + fy + ry - h, r3y = y - fy + ry - h;
      const fStart = v.tcode === 1 ? 0.76 : v.tcode === 2 ? 0.70 : 0.56;
      const fEnd = v.tcode === 1 ? 0.94 : v.tcode === 2 ? 0.93 : 0.82;
      const rxIn = rx * 0.16;
      const ryIn = ry * 0.16;
      ctx.moveTo(b0x + (b1x - b0x) * fStart + rxIn, r0y + (r1y - r0y) * fStart + ryIn);
      ctx.lineTo(b0x + (b1x - b0x) * fEnd + rxIn, r0y + (r1y - r0y) * fEnd + ryIn);
      ctx.lineTo(b3x + (b2x - b3x) * fEnd - rxIn, r3y + (r2y - r3y) * fEnd - ryIn);
      ctx.lineTo(b3x + (b2x - b3x) * fStart - rxIn, r3y + (r2y - r3y) * fStart - ryIn);
      ctx.closePath();
      inBatch++;
      if (inBatch >= SKIA_QUAD_CHUNK) {
        ctx.fill();
        ctx.beginPath();
        inBatch = 0;
      }
    }
    if (inBatch > 0) ctx.fill();
  }
}

function drawVehicles3DPainter(ctx, sortedItems, count, height, zoom, atmo, showBrakes) {
  const showRoofStroke = zoom >= 15.8;
  const showWindshield = zoom >= 16.0;
  const roofStrokeCol = atmo.night > 0.3 ? "rgba(255, 255, 255, 0.42)" : "rgba(255, 255, 255, 0.72)";
  const roofStrokeW = zoom >= 16.6 ? 0.9 : 0.65;

  // En zoom muy cercano (>= 17.0) con pocos vehículos visibles (<= 130), usar orden pintor exacto por vehículo
  if (zoom >= 17.0 && count <= 130) {
    if (showRoofStroke) {
      ctx.strokeStyle = roofStrokeCol;
      ctx.lineWidth = roofStrokeW;
    }
    let lastFill = "";
    const setFill = (col) => {
      if (col !== lastFill) {
        ctx.fillStyle = col;
        lastFill = col;
      }
    };
    for (let i = 0; i < count; i++) {
      const v = sortedItems[i];
      const pal = VEHICLE_PALETTES[v.colIdx];
      const x = v.x, y = v.y, fx = v.fx, fy = v.fy, rx = v.rx, ry = v.ry, h = v.drawH;
      const lAx = ry >= 0 ? x + fx + rx : x - fx - rx;
      const lAy = ry >= 0 ? y + fy + ry : y - fy - ry;
      const lBx = ry >= 0 ? x - fx + rx : x + fx - rx;
      const lBy = ry >= 0 ? y - fy + ry : y + fy - ry;
      if (Math.abs(lBx - lAx) >= 0.2) {
        setFill(pal.sideA);
        ctx.beginPath();
        ctx.moveTo(lAx, lAy); ctx.lineTo(lBx, lBy); ctx.lineTo(lBx, lBy - h); ctx.lineTo(lAx, lAy - h);
        ctx.fill();
      }
      const isRear = fy < 0;
      const tAx = isRear ? x - fx + rx : x + fx - rx;
      const tAy = isRear ? y - fy + ry : y + fy - ry;
      const tBx = isRear ? x - fx - rx : x + fx + rx;
      const tBy = isRear ? y - fy - ry : y + fy + ry;
      if (Math.abs(tBx - tAx) >= 0.2) {
        setFill(pal.sideB);
        ctx.beginPath();
        ctx.moveTo(tAx, tAy); ctx.lineTo(tBx, tBy); ctx.lineTo(tBx, tBy - h); ctx.lineTo(tAx, tAy - h);
        ctx.fill();
        if (showBrakes && isRear && v.spd < 10.0) {
          const bs = Math.max(2.0, v.drawWid * 0.30);
          const hbs = bs * 0.5;
          const hOff = h * 0.44 + hbs;
          setFill("#ff3b3b");
          ctx.fillRect(tAx + (tBx - tAx) * 0.22 - hbs, tAy + (tBy - tAy) * 0.22 - hOff, bs, bs);
          ctx.fillRect(tAx + (tBx - tAx) * 0.78 - hbs, tAy + (tBy - tAy) * 0.78 - hOff, bs, bs);
        }
      }
      const b0x = x - fx - rx, b1x = x + fx - rx, b2x = x + fx + rx, b3x = x - fx + rx;
      const r0y = y - fy - ry - h, r1y = y + fy - ry - h, r2y = y + fy + ry - h, r3y = y - fy + ry - h;
      setFill(pal.top);
      ctx.beginPath();
      ctx.moveTo(b0x, r0y); ctx.lineTo(b1x, r1y); ctx.lineTo(b2x, r2y); ctx.lineTo(b3x, r3y);
      ctx.closePath();
      ctx.fill();
      if (showRoofStroke) ctx.stroke();
      if (showWindshield && v.drawLen >= 9.5) {
        const fStart = v.tcode === 1 ? 0.76 : v.tcode === 2 ? 0.70 : 0.56;
        const fEnd = v.tcode === 1 ? 0.94 : v.tcode === 2 ? 0.93 : 0.82;
        const rxIn = rx * 0.16;
        const ryIn = ry * 0.16;
        setFill("rgba(255, 255, 255, 0.46)");
        ctx.beginPath();
        ctx.moveTo(b0x + (b1x - b0x) * fStart + rxIn, r0y + (r1y - r0y) * fStart + ryIn);
        ctx.lineTo(b0x + (b1x - b0x) * fEnd + rxIn, r0y + (r1y - r0y) * fEnd + ryIn);
        ctx.lineTo(b3x + (b2x - b3x) * fEnd - rxIn, r3y + (r2y - r3y) * fEnd - ryIn);
        ctx.lineTo(b3x + (b2x - b3x) * fStart - rxIn, r3y + (r2y - r3y) * fStart - ryIn);
        ctx.fill();
      }
    }
    return;
  }

  // En vista general (< 15.6) usar 1 sola pasada acotada (~10-15 draw calls totales: óptimo para CPU Skia y GPU).
  // En zoom medio (15.6..17.0) dividir en franjas estrechas de profundidad para mantener oclusión 3D limpia.
  if (zoom < 15.6 || count <= 24) {
    draw3DSliceChunked(ctx, sortedItems, 0, count, showRoofStroke, showWindshield, showBrakes, roofStrokeCol, roofStrokeW);
    return;
  }

  const bandStep = Math.max(28, height / 14);
  let start = 0;
  while (start < count) {
    const limitY = sortedItems[start].y + bandStep;
    let end = start + 1;
    while (end < count && sortedItems[end].y < limitY) {
      end++;
    }
    draw3DSliceChunked(ctx, sortedItems, start, end, showRoofStroke, showWindshield, showBrakes, roofStrokeCol, roofStrokeW);
    start = end;
  }
}

function drawVehicles2DBatched(ctx, items, count, zoom, atmo, highDetail, showBrakes) {
  // Agrupar cuerpos 2D por color en lotes pequeños (SKIA_QUAD_CHUNK) para evitar sobrecosto de teselación
  const strokeCol = atmo.night > 0.3 ? "rgba(255, 255, 255, 0.55)" : "rgba(255, 255, 255, 0.90)";
  const strokeW = zoom >= 16.5 ? 1.05 : 0.7;
  if (highDetail) {
    ctx.strokeStyle = strokeCol;
    ctx.lineWidth = strokeW;
  }

  for (let ci = 0; ci < VEHICLE_PALETTES.length; ci++) {
    ctx.fillStyle = VEHICLE_PALETTES[ci].flat;
    let inBatch = 0;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const v = items[i];
      if (v.colIdx !== ci) continue;
      const x = v.x, y = v.y, fx = v.fx, fy = v.fy, rx = v.rx, ry = v.ry;
      ctx.moveTo(x - fx - rx, y - fy - ry);
      ctx.lineTo(x + fx - rx, y + fy - ry);
      ctx.lineTo(x + fx + rx, y + fy + ry);
      ctx.lineTo(x - fx + rx, y - fy + ry);
      ctx.closePath();
      inBatch++;
      if (inBatch >= SKIA_QUAD_CHUNK) {
        ctx.fill();
        if (highDetail) ctx.stroke();
        ctx.beginPath();
        inBatch = 0;
      }
    }
    if (inBatch > 0) {
      ctx.fill();
      if (highDetail) ctx.stroke();
    }
  }

  // Parabrisas en zoom muy cercano (en lotes de 16)
  if (zoom >= 16.5) {
    ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
    let inBatch = 0;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const v = items[i];
      if (v.drawLen < 10) continue;
      const x = v.x, y = v.y, fx = v.fx, fy = v.fy, rx = v.rx * 0.68, ry = v.ry * 0.68;
      const a0x = x + fx * 0.24, a0y = y + fy * 0.24;
      const a1x = x + fx * 0.72, a1y = y + fy * 0.72;
      ctx.moveTo(a0x - rx, a0y - ry);
      ctx.lineTo(a1x - rx, a1y - ry);
      ctx.lineTo(a1x + rx, a1y + ry);
      ctx.lineTo(a0x + rx, a0y + ry);
      ctx.closePath();
      inBatch++;
      if (inBatch >= SKIA_QUAD_CHUNK) {
        ctx.fill();
        ctx.beginPath();
        inBatch = 0;
      }
    }
    if (inBatch > 0) ctx.fill();
  }

  // Luces de freno traseras agrupadas (fillRect rápido sin arc)
  if (showBrakes) {
    ctx.fillStyle = "rgba(255, 45, 45, 0.92)";
    for (let i = 0; i < count; i++) {
      const v = items[i];
      if (v.spd >= 10.0) continue;
      const bs = Math.max(1.8, v.drawWid * 0.42);
      const hbs = bs * 0.5;
      const bx = v.x - v.fx * 1.04;
      const by = v.y - v.fy * 1.04;
      ctx.fillRect(bx - v.rx * 0.56 - hbs, by - v.ry * 0.56 - hbs, bs, bs);
      ctx.fillRect(bx + v.rx * 0.56 - hbs, by + v.ry * 0.56 - hbs, bs, bs);
    }
  }
}

function getKpiVal(kpis, key) {
  if (!kpis) return 0;
  return kpis[key] !== undefined && kpis[key] !== null ? kpis[key] : 0;
}

function getScheduleLabel(slotId) {
  const cached = APP.cache[slotId];
  if (cached && cached.schedule_label) return cached.schedule_label;
  const man = getManifestEntry(slotId);
  if (man && man.schedule_label) return man.schedule_label;
  const slot = getSlot(slotId);
  if (slot && slot.schedule_label) return slot.schedule_label;
  return "Día completo 24 horas";
}

function getSideSimSec(side) {
  const id = side === "left" ? APP.leftId : APP.rightId;
  const otherId = side === "left" ? APP.rightId : APP.leftId;
  const d = APP.cache[id];
  const dOther = APP.cache[otherId];
  if (!d) return 0;

  if (d.day_mode === "full_24h") {
    return Math.min(APP.simSec, d.duration_s || 1440);
  }

  // Si es una ventana peak extraída del día 24h:
  const dur = Math.max(1, d.duration_s || 180);
  if (APP.viewMode === "split" && dOther && dOther.day_mode === "full_24h") {
    const startT = Number(d.peak_window_start_t || 0);
    const endT = Number(d.peak_window_end_t || startT + dur);
    // Si el mapa 24h está cruzando la ventana peak, ambos van 100% cuadro a cuadro sincronizados
    if (APP.simSec >= startT && APP.simSec <= endT) {
      return Math.max(0, Math.min(dur, APP.simSec - startT));
    }
    // Si el mapa 24h está en otra hora del día, el panel Máximo reproduce su ventana peak de forma continua
    return APP.simSec % dur;
  }
  return Math.min(APP.simSec, dur);
}

// ---------------- Estilo de respaldo MapLibre ----------------

function makeFallbackLightStyle() {
  return {
    version: 8,
    sources: {
      esriBase: {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        attribution: "&copy; Esri, OpenStreetMap",
      },
      esriLabels: {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
      },
    },
    layers: [
      { id: "esri-base", type: "raster", source: "esriBase", minzoom: 0, maxzoom: 19 },
      { id: "esri-labels", type: "raster", source: "esriLabels", minzoom: 0, maxzoom: 19 },
    ],
  };
}

// ---------------- Navegación entre las 4 Secciones ----------------

function showView(viewName, updateHash = true) {
  const valid = ["inicio", "mapa", "estadisticas", "soporte"];
  const target = valid.includes(viewName) ? viewName : "inicio";
  APP.activeView = target;

  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === target);
  });
  document.querySelectorAll(".view-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `view-${target}`);
  });

  if (updateHash && window.location.hash !== `#${target}`) {
    history.replaceState(null, "", `#${target}`);
  }

  if (target !== "mapa" && APP.tourActive) {
    stopAutoTour();
  }

  if (target === "mapa") {
    if (!APP.mapsInitialized) {
      initMaps();
    }
    setTimeout(() => {
      if (APP.mapLeft) APP.mapLeft.resize();
      if (APP.mapRight && APP.viewMode === "split") APP.mapRight.resize();
      refreshCanvasMetrics();
      APP.forceUiRefresh = true;
      drawTimeline24h();
    }, 45);
  } else if (target === "estadisticas") {
    renderStatsView();
  } else if (target === "soporte") {
    renderSupportDiagnostics();
  } else if (target === "inicio") {
    renderInicio();
  }
}

// ---------------- Hidratación Dinámica desde /api/config ----------------

function hydrateConfigUI() {
  const cfg = APP.config || {};
  const projectName = cfg.project_name || "Gemelo Digital de Movilidad Urbana";
  const zoneTitle = cfg.zone_title || cfg.city_name || projectName;
  const city = cfg.city_name || "la ciudad";
  const capturedLabel = cfg.captured_day_label || formatDateCL(cfg.captured_date);

  document.title = `${zoneTitle} — ${projectName}`;
  document.getElementById("atlas-city").textContent = city;
  const primary = cfg.monitoring_zones?.primary?.name?.split(" / ")[0];
  const secondary = cfg.monitoring_zones?.secondary?.corridor_keyword;
  const question = primary && secondary ? `¿Se puede despejar ${primary} sin llevar el taco a ${secondary}?` : zoneTitle;
  document.getElementById("atlas-question").textContent = cfg.cover?.question || question;
  document.getElementById("atlas-map-title").textContent = zoneTitle;

  document.getElementById("home-captured-date").textContent = capturedLabel;

  const ways = APP.health && APP.health.osm_ways ? APP.health.osm_ways.toLocaleString("es-CL") : "—";
  const tlsCount = (APP.health && APP.health.sumo_tls_count) || APP.tlsLights.length || 0;
  const lawsCount = (APP.health && APP.health.croma_laws_cached) || 0;
  document.getElementById("home-infra").textContent = `${ways} vías OSM · ${tlsCount} semáforos reales`;
  document.getElementById("home-institutions").textContent =
    `${cfg.concessionaire || "Red vial concesionada"}${cfg.institutions ? ` · ${cfg.institutions}` : ""}`;

  const elLaws = document.getElementById("home-stat-laws");
  if (elLaws) elLaws.textContent = lawsCount ? `${lawsCount} leyes vigentes` : "—";

  const mDiario = getManifestEntry("diario_sin_algoritmo");
  const pk = mDiario && mDiario.detected_peak;
  const peakText = pk
    ? `Peak detectado automáticamente sin algoritmo: <strong>${escapeHtml(pk.start_clock)} – ${escapeHtml(pk.end_clock)} hrs</strong> (máximo a las <strong>${escapeHtml(pk.peak_clock)} hrs</strong> con ${pk.peak_vehicles} veh activos y ${pk.peak_halted} detenidos).`
    : "El sistema escanea automáticamente las 24 horas para detectar el tramo de mayor tránsito.";

  document.getElementById("home-methodology-note").innerHTML = `
    <strong>Metodología 24h sincronizada:</strong>
    ${escapeHtml(cfg.demand_basis_note || "")}
    ${peakText}
  `;

  document.getElementById("faq-dates-answer").innerHTML = `
    La geometría vial real (calles, pistas, sentidos y semáforos de ${escapeHtml(city)}) fue descargada desde OpenStreetMap el
    <strong>${escapeHtml(capturedLabel)}</strong>. La normativa legal vigente se consulta vía Croma (Ley Chile).
    La demanda modela un <strong>día laboral completo de 24 horas (00:00 a 24:00 hrs)</strong> en Eclipse SUMO.
    A partir de esa misma corrida de 24 horas, el sistema escanea automáticamente toda la jornada y extrae el tramo exacto con mayor tráfico para
    <strong>Máximo tráfico del día</strong> (y hará exactamente lo mismo cuando el equipo corra su algoritmo sobre el mismo día de 24 horas).
  `;

  document.getElementById("stats-title").textContent = `Estadísticas de movilidad 24h — ${city}`;
  document.getElementById("stats-subtitle").textContent =
    `${zoneTitle} · Red vial capturada el ${formatDateCL(cfg.captured_date)} · Ciclo completo 00:00–24:00 y peak detectado · Exportable a Excel, CSV y PDF.`;

  const sumoCfg = (cfg.files && cfg.files.sumo_cfg) || "sumo_sim/red.sumocfg";
  document.getElementById("support-gui-cmd").textContent = `sumo-gui -c ${sumoCfg}`;

  // Botones dinámicos de encuadre de cámara + botón Recorrido automático
  const camBar = document.getElementById("camera-presets-bar");
  const cams = (cfg.map && cfg.map.cameras) || [];
  APP.cameras = {};
  camBar.innerHTML = '<span style="font-size:12px;color:var(--ink-muted);margin-right:2px;">Enfocar:</span>';
  cams.forEach((c) => {
    APP.cameras[c.id] = c;
    const btn = document.createElement("button");
    btn.className = "btn-preset";
    btn.dataset.cam = c.id;
    btn.textContent = c.label;
    btn.addEventListener("click", () => {
      stopAutoTour();
      flyBoth(c.id);
    });
    camBar.appendChild(btn);
  });

  const tourBtn = document.createElement("button");
  tourBtn.className = "btn-preset btn-tour";
  tourBtn.id = "btn-auto-tour";
  tourBtn.textContent = "Recorrido automático";
  tourBtn.title = "Vuelo cinematográfico automático por los puntos clave para presentación";
  tourBtn.addEventListener("click", toggleAutoTour);
  camBar.appendChild(tourBtn);

  const zones = cfg.monitoring_zones || {};
  APP.primaryPoly = bboxToPoly(zones.primary && zones.primary.bbox);
  APP.secondaryPoly = bboxToPoly(zones.secondary && zones.secondary.bbox);
  APP.primaryPolyMerc = APP.primaryPoly.map((p) => [lonToMercX(p[0]), latToMercY(p[1])]);
  APP.secondaryPolyMerc = APP.secondaryPoly.map((p) => [lonToMercX(p[0]), latToMercY(p[1])]);
}

// ---------------- Sección 1: Inicio (Portal Ejecutivo Institucional) ----------------

function setDimButtonsUI(enabled) {
  APP.is3D = Boolean(enabled);
  const b2 = document.getElementById("btn-dim-2d");
  const b3 = document.getElementById("btn-dim-3d");
  if (b2) b2.classList.toggle("active", !APP.is3D);
  if (b3) b3.classList.toggle("active", APP.is3D);
}

function getPeakTargetInfo() {
  const dL = APP.cache[APP.leftId];
  const dR = APP.cache[APP.rightId];
  const full24 = [dL, dR].find((d) => d && d.day_mode === "full_24h" && d.detected_peak);
  const peakSlice = [dR, dL].find((d) => d && d.day_mode === "peak_slice");
  let targetSec = null;
  if (full24 && full24.detected_peak) {
    targetSec = Math.min(full24.detected_peak.peak_t, APP.maxSec);
  } else if (peakSlice) {
    targetSec = Math.min(Number(peakSlice.peak_relative_t || 90), APP.maxSec);
  }
  const hotspotSrc = (peakSlice && peakSlice._peakMoment) || (full24 && full24._peakMoment) || null;
  return { targetSec, hotspotSrc };
}

async function openMapAtPeak2D(cmpMode = "sin_algoritmo") {
  await setCompareMode(cmpMode);
  const { targetSec, hotspotSrc } = getPeakTargetInfo();
  if (targetSec !== null) {
    APP.simSec = targetSec;
  }
  APP.showHotspot = true;
  const btnHot = document.getElementById("btn-toggle-hotspot");
  if (btnHot) btnHot.classList.add("active");
  APP.forceUiRefresh = true;

  if (!APP.mapsInitialized) {
    const ov = getOverviewCamera();
    APP.pendingInitialCamera = {
      center: hotspotSrc ? [hotspotSrc.hotLon, hotspotSrc.hotLat] : ov.center,
      zoom: hotspotSrc ? 16.0 : ov.zoom,
      pitch: APP.is3D ? PITCH_3D_DEG : 0,
      bearing: APP.is3D ? BEARING_3D_DEG : 0,
    };
    showView("mapa");
    return;
  }

  showView("mapa");
  requestAnimationFrame(() => {
    jumpToPeakTrafficPoint();
  });
}

function openMapAtCamera(camId) {
  const cam = APP.cameras[camId];
  if (!APP.mapsInitialized && cam) {
    APP.pendingInitialCamera = {
      center: cam.center,
      zoom: cam.zoom,
      pitch: APP.is3D ? PITCH_3D_DEG : 0,
      bearing: APP.is3D ? BEARING_3D_DEG : 0,
    };
    showView("mapa");
    return;
  }
  showView("mapa");
  requestAnimationFrame(() => {
    stopAutoTour();
    flyBoth(camId);
  });
}

function renderHomeLegalPreview() {
  const listEl = document.getElementById("home-legal-list");
  if (!listEl) return;
  const lc = (APP.croma && APP.croma.ley_chile) || {};
  const laws = [...(lc.concesiones || []), ...(lc.transito || [])].slice(0, 4);
  if (laws.length === 0) {
    listEl.innerHTML = "";
    return;
  }
  listEl.innerHTML =
    '<strong style="color:var(--ink);">Normas aplicables:</strong> ' +
    laws
      .map((l) => `<span class="home-legal-pill" title="${escapeHtml(l.title || "")}">${escapeHtml(`${l.type || "Norma"} N° ${l.number || l.id}`)}</span>`)
      .join("");
}

function renderInicio() {
  renderAtlasTime();
  renderHomeLegalPreview();

  const grid = document.getElementById("home-slots-grid");
  if (!grid) return;
  const zNames = getZoneNames();
  const readyCount = APP.slots.filter((s) => isExported(s.id)).length;
  document.getElementById("home-slots-summary").textContent =
    `${readyCount} de ${APP.slots.length} disponibles`;

  grid.innerHTML = APP.slots
    .map((slot) => {
      const mEntry = getManifestEntry(slot.id);
      const ready = Boolean(mEntry);
      const k = mEntry ? mEntry.kpis : null;
      const schedLabel = (mEntry && mEntry.schedule_label) || slot.schedule_label || "";

      const cardCls = ready
        ? slot.mode === "peak_slice"
          ? "slot-card slot-peak-ready"
          : "slot-card slot-ready"
        : "slot-card slot-reserved";

      const badge = ready
        ? '<span class="badge badge-ok">Disponible · SUMO 24h</span>'
        : '<span class="badge badge-pending">Módulo reservado · Algoritmo</span>';

      const kpiBlock = ready && k
        ? `
          <div class="slot-mini-kpis">
            <div><span>Completados</span><strong>${k.trips_completed.toLocaleString("es-CL")} (${k.completion_rate_pct}%)</strong></div>
            <div><span>Demora prom.</span><strong>${k.avg_delay_min} min</strong></div>
            <div><span>Vel. ${escapeHtml(zNames.primary)}</span><strong>${getKpiVal(k, "primary_zone_avg_speed_kmh")} km/h</strong></div>
          </div>
        `
        : `
          <div style="font-size:12px;color:var(--ink-secondary);padding-top:8px;border-top:1px solid var(--border);">
            Apartado preparado para evaluar la propuesta de gestión semafórica sobre el mismo día base de 24 horas y detectar automáticamente su nuevo peak:
            <div class="cmd-block" style="margin-top:6px;">python sumo_sim/plantilla_algoritmo_equipo.py</div>
          </div>
        `;

      const targetCmp = slot.has_algorithm ? "con_algoritmo" : "sin_algoritmo";
      const isPeakSlot = slot.mode === "peak_slice";
      const actionBtns = ready
        ? `
          <div class="slot-foot-actions">
            <button class="btn-clean btn-open-slot" data-cmp="${targetCmp}" data-peak="${isPeakSlot ? "1" : "0"}">Abrir en Mapa</button>
          </div>
        `
        : `<button class="btn-clean btn-open-slot" data-cmp="${targetCmp}" data-peak="0">Ver espacio en Mapa</button>`;

      const pk = mEntry && mEntry.detected_peak;
      const cached = APP.cache[slot.id];
      let footNote = '<span style="font-size:11.5px;color:var(--ink-muted);">Sincronizado al día de 24 horas</span>';
      if (ready && pk) {
        const foco = cached && cached._peakMoment ? ` · ${cached._peakMoment.nearestLabel}` : "";
        footNote = `<span style="font-size:11.5px;color:var(--red);font-weight:600;">Peak: ${escapeHtml(pk.peak_clock)} hrs (${pk.peak_halted} det.)${escapeHtml(foco)}</span>`;
      }

      return `
        <article class="${cardCls}">
          <div class="slot-card-head">
            <h3>${escapeHtml(slot.label)}</h3>
            ${badge}
          </div>
          <div class="slot-schedule">${escapeHtml(schedLabel)}</div>
          <p class="slot-desc">${escapeHtml(slot.description || "")}</p>
          ${kpiBlock}
          <div class="slot-card-foot">
            ${footNote}
            ${actionBtns}
          </div>
        </article>
      `;
    })
    .join("");

  grid.querySelectorAll(".btn-open-slot").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cmp = btn.dataset.cmp || "sin_algoritmo";
      if (btn.dataset.peak === "1") {
        openMapAtPeak2D(cmp);
      } else {
        setCompareMode(cmp);
        showView("mapa");
      }
    });
  });


}

// ---------------- Detección Espacial del Foco Más Congestionado + Carga ----------------

function findNearestCameraLabel(lon, lat) {
  const cams = ((APP.config && APP.config.map && APP.config.map.cameras) || []).slice(1);
  if (cams.length === 0) return getZoneNames().primary;
  let best = cams[0];
  let bestD = Infinity;
  for (const c of cams) {
    const d = Math.hypot(lon - c.center[0], lat - c.center[1]);
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best.label;
}

function computeHotspotsForScenario(data) {
  const CELL = 0.0012; // ~110-130 m
  let bestGlobal = null;

  for (const f of data.frames || []) {
    const cells = new Map();
    let totalHalted = 0;

    for (const v of f.v) {
      const spd = v[4];
      if (spd < 12.0) {
        totalHalted++;
        const gx = Math.floor(v[1] / CELL);
        const gy = Math.floor(v[2] / CELL);
        const key = `${gx},${gy}`;
        let bucket = cells.get(key);
        if (!bucket) {
          bucket = { sumLon: 0, sumLat: 0, sumSpd: 0, count: 0 };
          cells.set(key, bucket);
        }
        bucket.sumLon += v[1];
        bucket.sumLat += v[2];
        bucket.sumSpd += spd;
        bucket.count += 1;
      }
    }

    let hottest = null;
    for (const b of cells.values()) {
      if (!hottest || b.count > hottest.count) {
        hottest = b;
      }
    }

    if (hottest && hottest.count >= 4) {
      const lon = hottest.sumLon / hottest.count;
      const lat = hottest.sumLat / hottest.count;
      f._hot = {
        lon,
        lat,
        mx: lonToMercX(lon),
        my: latToMercY(lat),
        count: hottest.count,
        avgSpd: hottest.sumSpd / hottest.count,
        nearestLabel: findNearestCameraLabel(lon, lat),
      };
      if (
        !bestGlobal ||
        hottest.count > bestGlobal.hotCount ||
        (hottest.count === bestGlobal.hotCount && totalHalted > bestGlobal.totalHalted)
      ) {
        bestGlobal = {
          t: f.t,
          dayT: f.day_t !== undefined ? f.day_t : f.t,
          totalHalted,
          hotLon: lon,
          hotLat: lat,
          hotCount: hottest.count,
          nearestLabel: f._hot.nearestLabel,
        };
      }
    } else {
      f._hot = null;
    }
  }

  data._peakMoment = bestGlobal;
}

async function loadScenarioData(id) {
  if (!id || !isExported(id)) return null;
  if (APP.cache[id]) return APP.cache[id];

  const resp = await fetch(`/api/sumo/scenario?id=${encodeURIComponent(id)}`);
  if (!resp.ok) throw new Error(`Error cargando escenario ${id}`);
  const data = await resp.json();

  data._maps = (data.frames || []).map((f) => {
    const m = new Map();
    const vs = f.v || [];
    const merc = new Float64Array(vs.length * 2);
    for (let i = 0; i < vs.length; i++) {
      const v = vs[i];
      m.set(v[0], i);
      merc[i * 2] = lonToMercX(v[1]);
      merc[i * 2 + 1] = latToMercY(v[2]);
    }
    f._merc = merc;
    return m;
  });
  computeHotspotsForScenario(data);

  APP.cache[id] = data;
  return data;
}

function populateScenarioDropdowns() {
  const selL = document.getElementById("sel-left");
  const selR = document.getElementById("sel-right");

  const slotIds = new Set(APP.slots.map((s) => s.id));
  const extraManifest = APP.manifest.filter((m) => !slotIds.has(m.id));

  const options = [
    ...APP.slots.map((slot) => {
      const ready = isExported(slot.id);
      const suffix = ready ? "" : " (Pendiente algoritmo)";
      return `<option value="${escapeHtml(slot.id)}">${escapeHtml(slot.label + suffix)}</option>`;
    }),
    ...extraManifest.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`),
  ].join("");

  selL.innerHTML = options || '<option value="">Sin escenarios configurados</option>';
  selR.innerHTML = options || '<option value="">Sin escenarios configurados</option>';
}

function updateSchedulePill() {
  const pill = document.getElementById("map-schedule-pill");
  if (!pill) return;
  const captured = formatDateCL(APP.config && APP.config.captured_date);
  const dL = APP.cache[APP.leftId] || getManifestEntry(APP.leftId);
  const dR = APP.cache[APP.rightId] || getManifestEntry(APP.rightId);

  if (APP.viewMode === "split" && dL && dR && dL.day_mode === "full_24h" && dR.day_mode === "peak_slice" && dR.detected_peak) {
    const pk = dR.detected_peak;
    pill.innerHTML = `Mismo día (<strong>${escapeHtml(captured)}</strong>) · Izq: <strong>00:00–24:00</strong> | Der: Peak detectado <strong>${escapeHtml(pk.start_clock)}–${escapeHtml(pk.end_clock)}</strong> (máx. <strong>${escapeHtml(pk.peak_clock)}</strong>)`;
  } else if (APP.viewMode === "split" && dL && dR && dL.day_mode === "peak_slice" && dR.day_mode === "peak_slice") {
    const pkL = dL.detected_peak;
    const pkR = dR.detected_peak;
    pill.innerHTML = `Peaks del día (<strong>${escapeHtml(captured)}</strong>) · Izq: <strong>${pkL ? `${pkL.start_clock}–${pkL.end_clock}` : "—"}</strong> | Der: <strong>${pkR ? `${pkR.start_clock}–${pkR.end_clock}` : "—"}</strong>`;
  } else {
    const schedL = getScheduleLabel(APP.leftId);
    pill.innerHTML = `Red vial: <strong>${escapeHtml(captured)}</strong> · <strong>${escapeHtml(schedL)}</strong>`;
  }
}

function syncCompareButtonsHighlight() {
  const pairs = {
    sin_algoritmo: ["diario_sin_algoritmo", "maximo_sin_algoritmo"],
    con_algoritmo: ["diario_con_algoritmo", "maximo_con_algoritmo"],
    diario_vs: ["diario_sin_algoritmo", "diario_con_algoritmo"],
    maximo_vs: ["maximo_sin_algoritmo", "maximo_con_algoritmo"],
  };
  document.querySelectorAll("[data-cmp]").forEach((btn) => {
    const pair = pairs[btn.dataset.cmp];
    const match = Boolean(pair && APP.leftId === pair[0] && APP.rightId === pair[1]);
    btn.classList.toggle("active", match);
  });
}

async function setCompareMode(mode) {
  const pairs = {
    sin_algoritmo: ["diario_sin_algoritmo", "maximo_sin_algoritmo"],
    con_algoritmo: ["diario_con_algoritmo", "maximo_con_algoritmo"],
    diario_vs: ["diario_sin_algoritmo", "diario_con_algoritmo"],
    maximo_vs: ["maximo_sin_algoritmo", "maximo_con_algoritmo"],
  };
  const chosen = pairs[mode] ? mode : "sin_algoritmo";
  APP.activeCompareMode = chosen;
  const [leftSlotId, rightSlotId] = pairs[chosen];

  const selL = document.getElementById("sel-left");
  const selR = document.getElementById("sel-right");
  selL.value = leftSlotId;
  selR.value = rightSlotId;

  await Promise.all([selectScenario("left", leftSlotId), selectScenario("right", rightSlotId)]);
  syncCompareButtonsHighlight();
  updateSchedulePill();
  drawTimeline24h();
}

function recomputeMaxSec() {
  const dL = APP.cache[APP.leftId];
  const dR = APP.viewMode === "split" ? APP.cache[APP.rightId] : null;
  const active = [dL, dR].filter((d) => d && d.frames && d.frames.length > 0);
  if (active.length === 0) return;

  // Si al menos un panel activo es el día completo 24h, la barra cubre las 24 horas (0..1440)
  const full24 = active.find((d) => d.day_mode === "full_24h");
  if (full24) {
    APP.maxSec = full24.frames[full24.frames.length - 1].t;
  } else {
    APP.maxSec = Math.min(...active.map((d) => d.frames[d.frames.length - 1].t));
  }

  const slider = document.getElementById("time-slider");
  slider.max = String(APP.maxSec);
  if (APP.simSec > APP.maxSec) {
    APP.simSec = full24 ? Math.min(460, APP.maxSec) : Math.floor(APP.maxSec / 2);
  }
  APP.forceUiRefresh = true;
}

function jumpToPeakTrafficPoint() {
  const dL = APP.cache[APP.leftId];
  const dR = APP.cache[APP.rightId];
  const full24 = [dL, dR].find((d) => d && d.day_mode === "full_24h" && d.detected_peak);
  const peakSlice = [dR, dL].find((d) => d && d.day_mode === "peak_slice");

  if (full24 && full24.detected_peak) {
    // Salta exactamente al minuto de máximo tráfico del día 24h (sincroniza ambos mapas en el peak!)
    APP.simSec = Math.min(full24.detected_peak.peak_t, APP.maxSec);
  } else if (peakSlice) {
    APP.simSec = Math.min(Number(peakSlice.peak_relative_t || 90), APP.maxSec);
  } else {
    return;
  }

  APP.showHotspot = true;
  const btnHot = document.getElementById("btn-toggle-hotspot");
  if (btnHot) btnHot.classList.add("active");
  APP.forceUiRefresh = true;

  // Enfocar cámara en el foco más congestionado detectado (preservando 2D/3D)
  const hotspotSrc = (peakSlice && peakSlice._peakMoment) || (full24 && full24._peakMoment);
  if (hotspotSrc && APP.mapLeft) {
    const flyOpts = {
      center: [hotspotSrc.hotLon, hotspotSrc.hotLat],
      zoom: 16.2,
      pitch: APP.is3D ? PITCH_3D_DEG : 0,
      bearing: APP.is3D ? BEARING_3D_DEG : 0,
      duration: 680,
    };
    lockCamSync(740);
    APP.mapLeft.flyTo(flyOpts);
    if (APP.viewMode === "split" && APP.mapRight) {
      APP.mapRight.flyTo(flyOpts);
    }
  }
  markSidesDirty();
  drawTimeline24h();
}

async function selectScenario(side, id) {
  const liveEl = document.getElementById(side === "left" ? "live-left" : "live-right");
  if (side === "left") APP.leftId = id;
  else APP.rightId = id;

  syncCompareButtonsHighlight();
  updateSchedulePill();

  if (!id || !isExported(id)) {
    APP.lastRenderedVehs[side] = [];
    liveEl.textContent = "Pendiente algoritmo del equipo";
    renderFootPending(side);
    recomputeMaxSec();
    renderComparisonTable();
    APP.forceUiRefresh = true;
    markSidesDirty();
    drawTimeline24h();
    return;
  }

  liveEl.textContent = "Cargando trayectorias...";
  try {
    const data = await loadScenarioData(id);
    recomputeMaxSec();
    APP.forceUiRefresh = true;
    markSidesDirty();
    renderFootStatic(side, data);
    renderComparisonTable();
    drawTimeline24h();
  } catch (err) {
    console.error(err);
    liveEl.textContent = "Error cargando datos";
  }
}

function renderFootPending(side) {
  const el = document.getElementById(side === "left" ? "foot-left" : "foot-right");
  const zNames = getZoneNames();
  const vm = getVehicleMeta();
  el.innerHTML = `
    <div class="foot-item"><span>Completados</span><strong>—</strong></div>
    <div class="foot-item"><span>Demora prom.</span><strong>—</strong></div>
    <div class="foot-item"><span>${escapeHtml(vm.bus)}</span><strong>—</strong></div>
    <div class="foot-item"><span>Detenidos ${escapeHtml(zNames.primary)}</span><strong>—</strong></div>
  `;
}

function renderFootStatic(side, data) {
  if (!data) return;
  const k = data.kpis;
  const zNames = getZoneNames();
  const vm = getVehicleMeta();
  const el = document.getElementById(side === "left" ? "foot-left" : "foot-right");
  const peakHalted = getKpiVal(k, "primary_zone_peak_halted");
  const delayCls = k.avg_delay_min > 1.2 ? "c-bad" : k.avg_delay_min > 0.65 ? "c-warn" : "c-good";
  const haltCls = peakHalted > 240 ? "c-bad" : peakHalted > 140 ? "c-warn" : "c-good";

  el.innerHTML = `
    <div class="foot-item"><span>Completados</span><strong>${k.trips_completed.toLocaleString("es-CL")} (${k.completion_rate_pct}%)</strong></div>
    <div class="foot-item"><span>Demora prom.</span><strong class="${delayCls}">${k.avg_delay_min} min</strong></div>
    <div class="foot-item"><span>${escapeHtml(vm.bus)}</span><strong>${k.avg_bus_delay_min} min</strong></div>
    <div class="foot-item"><span>Pico det. ${escapeHtml(zNames.primary)}</span><strong class="${haltCls}">${peakHalted} veh</strong></div>
  `;
}

function fmtDelta(vL, vR, higherIsBetter, unit = "") {
  if (typeof vL !== "number" || typeof vR !== "number") return "—";
  const diff = vR - vL;
  if (Math.abs(diff) < 0.005) return '<span style="color:var(--ink-muted);">Sin cambio</span>';
  const improved = higherIsBetter ? diff > 0 : diff < 0;
  const cls = improved ? "c-good" : "c-bad";
  const sign = diff > 0 ? "+" : "";
  const pct = vL !== 0 ? ` (${sign}${((diff / Math.abs(vL)) * 100).toFixed(1)}%)` : "";
  const valStr = Number.isInteger(vL) && Number.isInteger(vR) ? `${sign}${Math.round(diff)}` : `${sign}${diff.toFixed(2)}`;
  return `<strong class="${cls}">${valStr}${unit}${pct}</strong>`;
}

function renderComparisonTable() {
  const table = document.getElementById("sumo-kpi-table");
  if (!table) return;
  const dL = APP.cache[APP.leftId];
  const dR = APP.cache[APP.rightId];
  const zNames = getZoneNames();
  const vm = getVehicleMeta();

  if (!dL && !dR) {
    table.innerHTML = '<tbody><tr><td style="color:var(--ink-muted);">Selecciona al menos un escenario simulado para ver métricas.</td></tr></tbody>';
    return;
  }

  const slotL = getSlot(APP.leftId);
  const slotR = getSlot(APP.rightId);
  const labelL = dL ? dL.label : (slotL ? `${slotL.label} (Pendiente)` : "Panel izquierdo");
  const labelR = dR ? dR.label : (slotR ? `${slotR.label} (Pendiente)` : "Panel derecho");

  const hasL = Boolean(dL);
  const hasR = Boolean(dR);
  const kL = hasL ? dL.kpis : null;
  const kR = hasR ? dR.kpis : null;

  const cell = (has, fn) => (has ? fn() : "—");
  const delta = (vL, vR, hib, u) => (hasL && hasR ? fmtDelta(vL, vR, hib, u) : '<span style="color:var(--ink-muted);">Pendiente algoritmo</span>');

  const pSpdL = hasL ? getKpiVal(kL, "primary_zone_avg_speed_kmh") : 0;
  const pSpdR = hasR ? getKpiVal(kR, "primary_zone_avg_speed_kmh") : 0;
  const sSpdL = hasL ? getKpiVal(kL, "secondary_zone_avg_speed_kmh") : 0;
  const sSpdR = hasR ? getKpiVal(kR, "secondary_zone_avg_speed_kmh") : 0;
  const pHaltL = hasL ? getKpiVal(kL, "primary_zone_peak_halted") : 0;
  const pHaltR = hasR ? getKpiVal(kR, "primary_zone_peak_halted") : 0;
  const pPeakL = hasL ? getKpiVal(kL, "primary_zone_peak_vehicles") : 0;
  const pPeakR = hasR ? getKpiVal(kR, "primary_zone_peak_vehicles") : 0;

  const schedL = hasL ? (dL.schedule_label || "—") : "—";
  const schedR = hasR ? (dR.schedule_label || "—") : "—";

  const rows = [
    ["Ventana temporal analizada", escapeHtml(schedL), escapeHtml(schedR), '<span style="color:var(--ink-muted);">Mismo día 24h</span>'],
    ["Viajes en la ventana", cell(hasL, () => `${kL.trips_total.toLocaleString("es-CL")} veh`), cell(hasR, () => `${kR.trips_total.toLocaleString("es-CL")} veh`), hasL && hasR && dL.day_mode === dR.day_mode && kL.trips_total === kR.trips_total ? '<span class="c-good">Misma demanda ✓</span>' : delta(hasL ? kL.trips_total : 0, hasR ? kR.trips_total : 0, false, " veh")],
    ["Viajes completados", cell(hasL, () => `${kL.trips_completed.toLocaleString("es-CL")} (${kL.completion_rate_pct}%)`), cell(hasR, () => `${kR.trips_completed.toLocaleString("es-CL")} (${kR.completion_rate_pct}%)`), delta(hasL ? kL.trips_completed : 0, hasR ? kR.trips_completed : 0, true, " veh")],
    ["Demora promedio (timeLoss SUMO)", cell(hasL, () => `${kL.avg_delay_min} min`), cell(hasR, () => `${kR.avg_delay_min} min`), delta(hasL ? kL.avg_delay_min : 0, hasR ? kR.avg_delay_min : 0, false, " min")],
    [`Demora promedio ${vm.bus}`, cell(hasL, () => `${kL.avg_bus_delay_min} min`), cell(hasR, () => `${kR.avg_bus_delay_min} min`), delta(hasL ? kL.avg_bus_delay_min : 0, hasR ? kR.avg_bus_delay_min : 0, false, " min")],
    [`Demora promedio ${vm.truck}`, cell(hasL, () => `${kL.avg_truck_delay_min} min`), cell(hasR, () => `${kR.avg_truck_delay_min} min`), delta(hasL ? kL.avg_truck_delay_min : 0, hasR ? kR.avg_truck_delay_min : 0, false, " min")],
    ["Velocidad promedio de la red", cell(hasL, () => `${kL.avg_network_speed_kmh} km/h`), cell(hasR, () => `${kR.avg_network_speed_kmh} km/h`), delta(hasL ? kL.avg_network_speed_kmh : 0, hasR ? kR.avg_network_speed_kmh : 0, true, " km/h")],
    [`Velocidad promedio ${zNames.primary}`, cell(hasL, () => `${pSpdL} km/h`), cell(hasR, () => `${pSpdR} km/h`), delta(pSpdL, pSpdR, true, " km/h")],
    [`Velocidad promedio ${zNames.secondary}`, cell(hasL, () => `${sSpdL} km/h`), cell(hasR, () => `${sSpdR} km/h`), delta(sSpdL, sSpdR, true, " km/h")],
    [`Pico detenidos en ${zNames.primary}`, cell(hasL, () => `${pHaltL} det. (de ${pPeakL})`), cell(hasR, () => `${pHaltR} det. (de ${pPeakR})`), delta(pHaltL, pHaltR, false, " veh")],
    ["Largo máximo de cola detectado", cell(hasL, () => `${kL.max_queue_m} m`), cell(hasR, () => `${kR.max_queue_m} m`), delta(hasL ? kL.max_queue_m : 0, hasR ? kR.max_queue_m : 0, false, " m")],
  ];

  table.innerHTML = `
    <thead>
      <tr>
        <th>Indicador real SUMO</th>
        <th class="num">${escapeHtml(labelL)}</th>
        <th class="num">${escapeHtml(labelR)}</th>
        <th class="num">Comparación</th>
      </tr>
    </thead>
    <tbody>
      ${rows.map((r) => `<tr><td>${escapeHtml(r[0])}</td><td class="num">${r[1]}</td><td class="num">${r[2]}</td><td class="num">${r[3]}</td></tr>`).join("")}
    </tbody>
  `;
}

// ---------------- Mini Línea de Tiempo Interactiva 24h (con banda de peak detectado) ----------------

function getActive24hReference() {
  const dL = APP.cache[APP.leftId];
  const dR = APP.cache[APP.rightId];
  if (dL && dL.day_mode === "full_24h") return dL;
  if (dR && dR.day_mode === "full_24h") return dR;
  if (dL && dL.derived_from && APP.cache[dL.derived_from]) return APP.cache[dL.derived_from];
  if (dR && dR.derived_from && APP.cache[dR.derived_from]) return APP.cache[dR.derived_from];
  return APP.cache["diario_sin_algoritmo"] || APP.cache["diario_con_algoritmo"] || null;
}

function drawTimeline24h() {
  const canvas = document.getElementById("timeline-24h-canvas");
  const caption = document.getElementById("timeline-24h-caption");
  if (!canvas || !caption) return;

  const ref = getActive24hReference();
  let width = APP.timelineWidth;
  if (width < 40) {
    const rect = canvas.getBoundingClientRect();
    width = rect.width;
    if (width >= 40) APP.timelineWidth = width;
  }
  if (width < 40) return;
  const height = 46;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }

  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  if (!ref || !ref.summary_series || ref.summary_series.length === 0) {
    ctx.fillStyle = "#6b7280";
    ctx.font = "11.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    ctx.fillText("Cargando perfil de 24 horas...", 12, 26);
    ctx.restore();
    return;
  }

  const maxT = Math.max(1440, ref.duration_s || 1440);
  const series = ref.summary_series;
  let maxHalt = 10;
  for (const pt of series) {
    if (pt.halting > maxHalt) maxHalt = pt.halting;
  }

  const padL = 8;
  const padR = 8;
  const padT = 5;
  const padB = 15;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const xOf = (t) => padL + (Math.max(0, Math.min(maxT, t)) / maxT) * plotW;

  // Banda roja del tramo de máximo tráfico detectado automáticamente
  const pk = ref.detected_peak;
  if (pk) {
    const x1 = xOf(pk.start_t);
    const x2 = xOf(pk.end_t);
    ctx.fillStyle = "rgba(220, 38, 38, 0.14)";
    ctx.fillRect(x1, 0, Math.max(4, x2 - x1), height - padB);
    ctx.strokeStyle = "rgba(220, 38, 38, 0.45)";
    ctx.lineWidth = 1;
    ctx.strokeRect(x1, 0.5, Math.max(4, x2 - x1), height - padB - 0.5);
  }

  // Ticks cada 3 horas (00h, 03h, ..., 24h)
  ctx.font = "10px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillStyle = "#6b7280";
  ctx.textAlign = "center";
  for (let h = 0; h <= 24; h += 3) {
    const x = xOf(h * 60);
    ctx.strokeStyle = "rgba(17, 24, 39, 0.08)";
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height - padB);
    ctx.stroke();
    const label = `${String(h).padStart(2, "0")}h`;
    ctx.fillText(label, Math.max(14, Math.min(width - 14, x)), height - 3);
  }

  // Curva suave de vehículos detenidos en las 24h
  ctx.beginPath();
  series.forEach((pt, idx) => {
    const x = xOf(pt.t);
    const y = padT + plotH - (pt.halting / maxHalt) * plotH;
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = "#0284c7";
  ctx.lineWidth = 1.6;
  ctx.stroke();

  // Relleno bajo la curva
  ctx.lineTo(xOf(series[series.length - 1].t), padT + plotH);
  ctx.lineTo(xOf(series[0].t), padT + plotH);
  ctx.closePath();
  ctx.fillStyle = "rgba(2, 132, 199, 0.10)";
  ctx.fill();

  // Indicador de posición actual del mapa izquierdo y derecho
  const dL = APP.cache[APP.leftId];
  const dR = APP.viewMode === "split" ? APP.cache[APP.rightId] : null;
  if (dL) {
    const tL = dL.day_mode === "peak_slice" ? Number(dL.peak_window_start_t || 0) + getSideSimSec("left") : getSideSimSec("left");
    const xL = xOf(tL);
    ctx.strokeStyle = "#111827";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(xL, 0);
    ctx.lineTo(xL, height - padB);
    ctx.stroke();
  }
  if (dR) {
    const tR = dR.day_mode === "peak_slice" ? Number(dR.peak_window_start_t || 0) + getSideSimSec("right") : getSideSimSec("right");
    const xR = xOf(tR);
    ctx.strokeStyle = "#dc2626";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(xR, 0);
    ctx.lineTo(xR, height - padB);
    ctx.stroke();
  }

  ctx.restore();

  if (pk) {
    caption.innerHTML = `
      <span>Curva real de congestión 24h (<strong>00:00 – 24:00</strong>) · Línea negra = Mapa Izq. · Línea roja = Mapa Der.</span>
      <span style="color:var(--red);font-weight:600;">Franja roja: Máximo tráfico detectado (${escapeHtml(pk.start_clock)}–${escapeHtml(pk.end_clock)} hrs · pico a las ${escapeHtml(pk.peak_clock)} hrs)</span>
    `;
  }
}

// ---------------- Sección 2: MapLibre GL + Renderizado 60 FPS ----------------

function updateLegend() {
  const el = document.getElementById("legend-items");
  if (!el) return;
  const vm = getVehicleMeta();
  if (APP.colorMode === "speed") {
    el.innerHTML = `
      <span class="legend-chip"><i class="rect-sw" style="width:12px;height:6px;background:#16a34a;"></i>Fluido (&gt;36 km/h)</span>
      <span class="legend-chip"><i class="rect-sw" style="width:12px;height:6px;background:#d97706;"></i>Lento (12–36 km/h)</span>
      <span class="legend-chip"><i class="rect-sw" style="width:12px;height:6px;background:#dc2626;"></i>En cola (&lt;12 km/h)</span>
      <span class="legend-chip" style="color:var(--ink-muted);">Escala real: ${escapeHtml(vm.car)} ${vm.carLen} m · ${escapeHtml(vm.bus)} ${vm.busLen} m · ${escapeHtml(vm.truck)} ${vm.truckLen} m</span>
    `;
  } else {
    el.innerHTML = `
      <span class="legend-chip"><i class="rect-sw" style="width:9px;height:5px;background:#1e293b;"></i>${escapeHtml(vm.car)}</span>
      <span class="legend-chip"><i class="rect-sw" style="width:14px;height:6px;background:#dc2626;"></i>${escapeHtml(vm.bus)}</span>
      <span class="legend-chip"><i class="rect-sw" style="width:16px;height:6px;background:#b45309;"></i>${escapeHtml(vm.truck)} (${vm.truckLen} m)</span>
    `;
  }
}

function getOverviewCamera() {
  const cams = (APP.config && APP.config.map && APP.config.map.cameras) || [];
  return cams[0] || { center: [0, 0], zoom: 14 };
}

function getTargetMapPixelRatio() {
  const raw = window.devicePixelRatio || 1;
  // En modo 3D dividido (2 mapas WebGL simultáneos), limitar pixelRatio a 1.25 ahorra hasta 61% de carga GPU en pantallas HiDPI
  return Math.min(raw, APP.is3D && APP.viewMode === "split" ? 1.25 : 2);
}

function syncMapPixelRatios() {
  const pr = getTargetMapPixelRatio();
  [APP.mapLeft, APP.mapRight].forEach((m) => {
    if (!m || typeof m.setPixelRatio !== "function") return;
    if (typeof m.getPixelRatio === "function" && Math.abs(m.getPixelRatio() - pr) < 0.01) return;
    m.setPixelRatio(pr);
  });
}

function createMap(containerId) {
  let fellBack = false;
  const ov = getOverviewCamera();
  const initCam = APP.pendingInitialCamera;
  const mapCfg = (APP.config && APP.config.map) || {};
  const map = new maplibregl.Map({
    container: containerId,
    style: OPENFREEMAP_POSITRON_URL,
    center: initCam ? initCam.center : ov.center,
    zoom: initCam ? initCam.zoom : ov.zoom,
    pitch: initCam ? initCam.pitch : APP.is3D ? PITCH_3D_DEG : 0,
    bearing: initCam ? initCam.bearing : APP.is3D ? BEARING_3D_DEG : 0,
    minZoom: Number(mapCfg.min_zoom || 13.0),
    maxZoom: Number(mapCfg.max_zoom || 18.6),
    maxPitch: 54,
    fadeDuration: 0,
    maxTileCacheSize: 50,
    pixelRatio: getTargetMapPixelRatio(),
    attributionControl: true,
  });
  map.on("error", () => {
    if (!fellBack) {
      fellBack = true;
      map.setStyle(makeFallbackLightStyle());
    }
  });
  map.on("style.load", () => {
    ensureMonitoringZonesLayer(map);
    ensure3DBuildingsLayer(map);
    markSidesDirty();
  });
  map.on("dragstart", () => {
    if (APP.tourActive) stopAutoTour();
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
  return map;
}

function ensureMonitoringZonesLayer(map) {
  // Renderizar los polígonos estáticos de monitoreo en WebGL (drapeados sobre el mapa debajo de edificios y autos):
  // evita ensuciar todo el Canvas 2D con rellenos transparentes y líneas punteadas en cada cuadro 60 FPS.
  if (!map || typeof map.getStyle !== "function") return;
  const style = map.getStyle();
  if (!style || !style.sources) return;
  const features = [];
  const zNames = getZoneNames();
  if (APP.primaryPoly && APP.primaryPoly.length >= 4) {
    features.push({
      type: "Feature",
      properties: { kind: "primary", stroke: zNames.primaryStroke, fill: zNames.primaryFill },
      geometry: { type: "Polygon", coordinates: [APP.primaryPoly] },
    });
  }
  if (APP.secondaryPoly && APP.secondaryPoly.length >= 4) {
    features.push({
      type: "Feature",
      properties: { kind: "secondary", stroke: zNames.secondaryStroke, fill: zNames.secondaryFill },
      geometry: { type: "Polygon", coordinates: [APP.secondaryPoly] },
    });
  }
  if (features.length === 0) return;

  const srcId = "twin-monitoring-zones";
  const geo = { type: "FeatureCollection", features };
  try {
    if (map.getSource(srcId)) {
      map.getSource(srcId).setData(geo);
      return;
    }
    map.addSource(srcId, { type: "geojson", data: geo });
    const beforeId = map.getLayer("twin-3d-buildings")
      ? "twin-3d-buildings"
      : (style.layers || []).find((l) => l.type === "symbol" && l.layout && l.layout["text-field"])?.id;
    map.addLayer(
      {
        id: "twin-zones-fill",
        type: "fill",
        source: srcId,
        paint: {
          "fill-color": ["get", "fill"],
        },
      },
      beforeId
    );
    map.addLayer(
      {
        id: "twin-zones-line",
        type: "line",
        source: srcId,
        paint: {
          "line-color": ["get", "stroke"],
          "line-width": 1.2,
          "line-dasharray": [4, 4],
        },
      },
      beforeId
    );
  } catch (_) {
    // Respaldo silencioso si el estilo aún está inicializando
  }
}

function toggleFlat2DBuildings(map, hideFlat) {
  if (!map || typeof map.getStyle !== "function") return;
  const style = map.getStyle();
  if (!style || !style.layers) return;
  if (!map._flatBuildingIds || map._flatBuildingIds.length === 0) {
    map._flatBuildingIds = style.layers
      .filter((l) => l.id !== "twin-3d-buildings" && l["source-layer"] === "building" && l.type === "fill")
      .map((l) => l.id);
  }
  for (const id of map._flatBuildingIds) {
    if (map.getLayer(id)) {
      map.setLayoutProperty(id, "visibility", hideFlat ? "none" : "visible");
    }
  }
}

function ensure3DBuildingsLayer(map) {
  if (!map || typeof map.getStyle !== "function") return;
  const style = map.getStyle();
  if (!style || !style.sources || !style.layers) return;
  const layerId = "twin-3d-buildings";
  if (map.getLayer(layerId)) {
    map.setLayoutProperty(layerId, "visibility", APP.is3D ? "visible" : "none");
    toggleFlat2DBuildings(map, APP.is3D);
    return;
  }
  // Detectar automáticamente la fuente vectorial OpenFreeMap / OpenMapTiles
  const vecSource = Object.keys(style.sources).find((k) => style.sources[k].type === "vector");
  if (!vecSource) return;

  // Insertar edificios 3D debajo de las etiquetas de calles para no tapar nombres
  const labelLayer = (style.layers || []).find((l) => l.type === "symbol" && l.layout && l.layout["text-field"]);
  try {
    map.addLayer(
      {
        id: layerId,
        source: vecSource,
        "source-layer": "building",
        type: "fill-extrusion",
        minzoom: 14.5,
        layout: {
          visibility: APP.is3D ? "visible" : "none",
        },
        paint: {
          "fill-extrusion-color": [
            "interpolate",
            ["linear"],
            ["coalesce", ["get", "render_height"], 8],
            0, "#edf1f6",
            15, "#dfe6ef",
            40, "#cbd5e1",
          ],
          "fill-extrusion-height": ["coalesce", ["get", "render_height"], 9],
          "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
          // Opacidad 1.0 evita el framebuffer offscreen de doble pasada en MapLibre WebGL (gran mejora de FPS)
          "fill-extrusion-opacity": 1,
          "fill-extrusion-vertical-gradient": true,
        },
      },
      labelLayer ? labelLayer.id : undefined
    );
    toggleFlat2DBuildings(map, APP.is3D);
  } catch (_) {
    // Respaldo silencioso si la fuente raster está activa
  }
}

function setMap3D(enabled, skipEase = false) {
  setDimButtonsUI(enabled);

  syncMapPixelRatios();
  refreshCanvasMetrics();
  markSidesDirty();

  const pitch = APP.is3D ? PITCH_3D_DEG : 0;
  const bearing = APP.is3D ? BEARING_3D_DEG : 0;
  if (!skipEase) {
    lockCamSync(560);
  }
  if (APP.mapLeft) {
    ensure3DBuildingsLayer(APP.mapLeft);
    if (!skipEase) {
      APP.mapLeft.easeTo({ pitch, bearing, duration: 520 });
    }
  }
  if (APP.mapRight) {
    ensure3DBuildingsLayer(APP.mapRight);
    if (APP.viewMode === "split") {
      if (!skipEase) {
        APP.mapRight.easeTo({ pitch, bearing, duration: 520 });
      }
    } else if (!skipEase) {
      APP.mapRight.jumpTo({ pitch, bearing });
    }
  }
}

function stopAutoTour() {
  if (APP.tourTimer) {
    clearInterval(APP.tourTimer);
    APP.tourTimer = null;
  }
  APP.tourActive = false;
  const btn = document.getElementById("btn-auto-tour");
  if (btn) {
    btn.classList.remove("active");
    btn.textContent = "Recorrido automático";
  }
}

function toggleAutoTour() {
  if (APP.tourActive) {
    stopAutoTour();
    return;
  }
  const cams = (APP.config && APP.config.map && APP.config.map.cameras) || [];
  if (cams.length === 0 || !APP.mapLeft) return;

  APP.tourActive = true;
  APP.tourIndex = 0;
  const btn = document.getElementById("btn-auto-tour");
  if (btn) {
    btn.classList.add("active");
    btn.textContent = "Detener recorrido";
  }

  const flyStep = () => {
    if (!APP.tourActive || APP.activeView !== "mapa") {
      stopAutoTour();
      return;
    }
    const cam = cams[APP.tourIndex % cams.length];
    const targetBearing = APP.is3D ? -18 + (APP.tourIndex % cams.length) * 8 : 0;
    const targetPitch = APP.is3D ? PITCH_3D_DEG : 0;
    lockCamSync(1560);
    APP.mapLeft.flyTo({
      center: cam.center,
      zoom: cam.zoom,
      pitch: targetPitch,
      bearing: targetBearing,
      duration: 1500,
      essential: true,
    });
    if (APP.viewMode === "split" && APP.mapRight) {
      APP.mapRight.flyTo({
        center: cam.center,
        zoom: cam.zoom,
        pitch: targetPitch,
        bearing: targetBearing,
        duration: 1500,
        essential: true,
      });
    }
    APP.tourIndex++;
  };

  flyStep();
  APP.tourTimer = setInterval(flyStep, 5400);
}

function getAtmosphereForDaySec(totalDaySec) {
  const h = ((totalDaySec % 86400) + 86400) % 86400 / 3600;
  let night = 0;
  let sunset = 0;
  let label = "Día";

  if (h >= 21.3 || h < 5.0) {
    night = 1;
    label = "Noche";
  } else if (h >= 19.8 && h < 21.3) {
    night = (h - 19.8) / 1.5;
    label = "Anochecer";
  } else if (h >= 5.0 && h < 6.5) {
    night = (6.5 - h) / 1.5;
    label = "Amanecer";
  }

  if (h >= 17.5 && h <= 20.5) {
    sunset = Math.sin(((h - 17.5) / 3.0) * Math.PI);
    if (night < 0.35) label = "Atardecer";
  }

  return { night, sunset, label };
}

function evalTlsState(tl, simT) {
  if (!tl || !tl.phases || tl.phases.length === 0) return ["r", "r"];
  const cyc = tl.cycle || 90;
  let rem = ((simT + (tl.offset || 0)) % cyc + cyc) % cyc;
  for (const ph of tl.phases) {
    if (rem < ph[0]) return [ph[1], ph[2]];
    rem -= ph[0];
  }
  const last = tl.phases[tl.phases.length - 1];
  return [last[1], last[2]];
}

function drawTrafficLights(ctx, map, proj, width, height, simT, nightFactor) {
  if (!APP.showTls || !APP.tlsLights || APP.tlsLights.length === 0) return;
  const zoom = map.getZoom();
  if (zoom < 13.8) return;

  const pitchRad = (map.getPitch() * Math.PI) / 180;
  const poleH = pitchRad > 0.08 ? Math.min(20, (zoom >= 16 ? 16 : 11) * Math.sin(pitchRad)) : 0;

  const rDot = zoom >= 16.0 ? 3.2 : zoom >= 15.0 ? 2.6 : 2.1;
  const rHalo = rDot * (2.1 + nightFactor * 0.7);
  const gap = rDot * 1.15;
  const capW = (gap + rDot + 1.5) * 2;
  const capH = (rDot + 1.5) * 2;
  const capHalfW = gap + rDot + 1.5;
  const capHalfH = rDot + 1.5;

  const haloAlpha = (0.24 + nightFactor * 0.22).toFixed(3);
  const haloYAlpha = (0.26 + nightFactor * 0.22).toFixed(3);
  const haloG = `rgba(34, 197, 94, ${haloAlpha})`;
  const haloY = `rgba(245, 158, 11, ${haloYAlpha})`;
  const haloR = `rgba(239, 68, 68, ${haloAlpha})`;

  // Proyectar todos los semáforos visibles una vez
  const vis = [];
  const fast = proj && proj.fast;
  for (let i = 0; i < APP.tlsLights.length; i++) {
    const tl = APP.tlsLights[i];
    let px, py;
    if (fast && tl.mx !== undefined) {
      const w = proj.m3 * tl.mx + proj.m7 * tl.my + proj.m15;
      if (w <= 1e-6) continue;
      px = (proj.m0 * tl.mx + proj.m4 * tl.my + proj.m12) / w;
      py = (proj.m1 * tl.mx + proj.m5 * tl.my + proj.m13) / w;
    } else {
      const pt = map.project([tl.lon, tl.lat]);
      px = pt.x;
      py = pt.y;
    }
    if (px < -16 || px > width + 16 || py < -16 || py > height + 16) continue;
    const [stA, stB] = evalTlsState(tl, simT);
    vis.push({ x: px, y: py, headY: py - poleH, stA, stB });
  }
  if (vis.length === 0) return;

  // Postes 3D agrupados en 1 solo stroke()
  if (poleH > 1.5) {
    ctx.strokeStyle = nightFactor > 0.25 ? "rgba(148, 163, 184, 0.65)" : "rgba(71, 85, 105, 0.55)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    for (let i = 0; i < vis.length; i++) {
      ctx.moveTo(vis[i].x, vis[i].y);
      ctx.lineTo(vis[i].x, vis[i].headY);
    }
    ctx.stroke();

    ctx.fillStyle = "rgba(15, 23, 42, 0.25)";
    ctx.beginPath();
    for (let i = 0; i < vis.length; i++) {
      ctx.moveTo(vis[i].x + 2.0, vis[i].y);
      ctx.arc(vis[i].x, vis[i].y, 2.0, 0, Math.PI * 2);
    }
    ctx.fill();
  }

  // Cápsulas discretas agrupadas en 1 solo fill()
  ctx.fillStyle = nightFactor > 0.25 ? "rgba(15, 23, 42, 0.86)" : "rgba(17, 24, 39, 0.72)";
  ctx.beginPath();
  for (let i = 0; i < vis.length; i++) {
    ctx.rect(vis[i].x - capHalfW, vis[i].headY - capHalfH, capW, capH);
  }
  ctx.fill();

  // Halos y núcleos agrupados por estado (G, y, r) -> máx. 6 fill() en total
  const states = [
    { code: "G", core: "#22c55e", halo: haloG },
    { code: "y", core: "#f59e0b", halo: haloY },
    { code: "r", core: "#ef4444", halo: haloR },
  ];
  for (let s = 0; s < states.length; s++) {
    const st = states[s];
    let any = false;
    ctx.beginPath();
    for (let i = 0; i < vis.length; i++) {
      const t = vis[i];
      if (t.stA === st.code) {
        const lx = t.x - gap;
        ctx.moveTo(lx + rHalo, t.headY);
        ctx.arc(lx, t.headY, rHalo, 0, Math.PI * 2);
        any = true;
      }
      if (t.stB === st.code) {
        const lx = t.x + gap;
        ctx.moveTo(lx + rHalo, t.headY);
        ctx.arc(lx, t.headY, rHalo, 0, Math.PI * 2);
        any = true;
      }
    }
    if (!any) continue;
    ctx.fillStyle = st.halo;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < vis.length; i++) {
      const t = vis[i];
      if (t.stA === st.code) {
        const lx = t.x - gap;
        ctx.moveTo(lx + rDot, t.headY);
        ctx.arc(lx, t.headY, rDot, 0, Math.PI * 2);
      }
      if (t.stB === st.code) {
        const lx = t.x + gap;
        ctx.moveTo(lx + rDot, t.headY);
        ctx.arc(lx, t.headY, rDot, 0, Math.PI * 2);
      }
    }
    ctx.fillStyle = st.core;
    ctx.fill();
  }
}

function getTargetCanvasDpr() {
  const raw = window.devicePixelRatio || 1;
  // En modo 3D dividido (2 mapas WebGL + 2 canvas activos), alinear DPR a 1.25 con WebGL ahorra hasta 61% de relleno GPU en pantallas HiDPI
  return Math.min(raw, APP.is3D && APP.viewMode === "split" ? 1.25 : 2);
}

function refreshCanvasMetrics() {
  const dpr = getTargetCanvasDpr();
  ["left", "right"].forEach((side) => {
    const st = APP.canvasState[side];
    if (!st.el) st.el = document.getElementById(side === "left" ? "canvas-left" : "canvas-right");
    if (!st.el) return;
    if (!st.ctx) st.ctx = st.el.getContext("2d");
    const rect = st.el.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    st.width = rect.width;
    st.height = rect.height;
    st.dpr = dpr;
    const tw = Math.round(rect.width * dpr);
    const th = Math.round(rect.height * dpr);
    if (st.el.width !== tw || st.el.height !== th) {
      st.el.width = tw;
      st.el.height = th;
    }
    APP.sideCache[side].dirty = true;
  });
  const tlCanvas = document.getElementById("timeline-24h-canvas");
  if (tlCanvas) {
    const r = tlCanvas.getBoundingClientRect();
    if (r.width >= 40) APP.timelineWidth = r.width;
  }
}

function initMaps() {
  if (APP.mapsInitialized) return;
  if (typeof maplibregl === "undefined") {
    document.getElementById("live-left").textContent = "Error: MapLibre no cargó";
    return;
  }

  APP.mapLeft = createMap("map-left");
  APP.mapRight = createMap("map-right");
  APP.pendingInitialCamera = null;
  APP.mapsInitialized = true;

  refreshCanvasMetrics();
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => refreshCanvasMetrics());
    const cL = document.getElementById("canvas-left");
    const cR = document.getElementById("canvas-right");
    const tl = document.getElementById("timeline-24h-canvas");
    if (cL) ro.observe(cL);
    if (cR) ro.observe(cR);
    if (tl) ro.observe(tl);
  }

  const syncFrom = (src, dst) => {
    src.on("move", () => {
      if (APP.syncingCam || APP.viewMode !== "split") return;
      const c1 = src.getCenter();
      const c2 = dst.getCenter();
      const z1 = src.getZoom();
      const b1 = src.getBearing();
      const p1 = src.getPitch();
      if (
        Math.abs(c1.lng - c2.lng) < 1e-7 &&
        Math.abs(c1.lat - c2.lat) < 1e-7 &&
        Math.abs(z1 - dst.getZoom()) < 1e-4 &&
        Math.abs(b1 - dst.getBearing()) < 1e-3 &&
        Math.abs(p1 - dst.getPitch()) < 1e-3
      ) {
        return;
      }
      APP.syncingCam = true;
      dst.jumpTo({ center: c1, zoom: z1, bearing: b1, pitch: p1 });
      APP.syncingCam = false;
    });
  };
  syncFrom(APP.mapLeft, APP.mapRight);
  syncFrom(APP.mapRight, APP.mapLeft);

  // Marcar cámara sucia al mover el mapa para redibujar inmediatamente aunque la reproducción esté pausada,
  // manteniendo 1 solo paso de Canvas 2D por vsync dentro de loop() (sin interrumpir el pass WebGL de MapLibre).
  const bindCanvasSync = (map, side) => {
    map.on("move", () => {
      APP.sideCache[side].dirty = true;
    });
  };
  bindCanvasSync(APP.mapLeft, "left");
  bindCanvasSync(APP.mapRight, "right");

  attachVehicleHover("map-left", "tip-left", "left");
  attachVehicleHover("map-right", "tip-right", "right");
}

function flyBoth(presetKey) {
  const cam = APP.cameras[presetKey];
  if (!cam || !APP.mapLeft) return;
  const opts = {
    center: cam.center,
    zoom: cam.zoom,
    pitch: APP.is3D ? PITCH_3D_DEG : 0,
    bearing: APP.is3D ? BEARING_3D_DEG : 0,
    duration: 620,
  };
  lockCamSync(680);
  APP.mapLeft.flyTo(opts);
  if (APP.viewMode === "split" && APP.mapRight) {
    APP.mapRight.flyTo(opts);
  }
}

function drawVehiclesOnSide(side, frameTs = performance.now()) {
  const map = side === "left" ? APP.mapLeft : APP.mapRight;
  const scenarioId = side === "left" ? APP.leftId : APP.rightId;
  const data = APP.cache[scenarioId];
  const st = APP.canvasState[side];
  const sc = APP.sideCache[side];
  const liveEl = document.getElementById(side === "left" ? "live-left" : "live-right");

  if (!map) return;
  if (!st.el || st.width < 10 || st.height < 10) {
    refreshCanvasMetrics();
    if (!st.el || !st.ctx || st.width < 10 || st.height < 10) return;
  }

  const width = st.width;
  const height = st.height;
  const dpr = st.dpr;
  const ctx = st.ctx;

  sc.lastDrawTs = frameTs;
  sc.lastSimSec = APP.simSec;
  sc.dirty = false;

  const center = map.getCenter();
  const zoom = map.getZoom();
  const bearing = map.getBearing();
  const pitchDeg = map.getPitch();
  const render3D = pitchDeg >= 6;
  const pm12Tag = map.transform && map.transform.pixelMatrix ? map.transform.pixelMatrix[12].toFixed(1) : "0";
  const camKey = `${center.lng.toFixed(7)}|${center.lat.toFixed(7)}|${zoom.toFixed(4)}|${pitchDeg.toFixed(2)}|${bearing.toFixed(2)}|${width}|${height}|${pm12Tag}`;

  let proj = sc.proj;
  let pScale = sc.pScale;
  if (sc.camKey !== camKey || !proj || (render3D && !pScale)) {
    proj = buildFastProjector(map);
    pScale = render3D ? getPerspectiveScaleParams(map, width, height) : null;
    sc.camKey = camKey;
    sc.proj = proj;
    sc.pScale = pScale;
  }

  const pm0 = proj.m0, pm4 = proj.m4, pm12 = proj.m12;
  const pm1 = proj.m1, pm5 = proj.m5, pm13 = proj.m13;
  const pm3 = proj.m3, pm7 = proj.m7, pm15 = proj.m15;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const zNames = getZoneNames();

  // Estado vacío limpio para apartados con algoritmo aún sin implementar
  if (!data || !data.frames || data.frames.length === 0) {
    if (sc.lastAtmoBg !== "transparent") {
      st.el.style.backgroundColor = "transparent";
      sc.lastAtmoBg = "transparent";
    }
    APP.lastRenderedVehs[side].length = 0;
    const slot = getSlot(scenarioId);
    const title = slot ? `Espacio reservado · ${slot.label}` : "Espacio reservado para el algoritmo del equipo";
    const sub =
      slot && slot.mode === "peak_slice"
        ? "Se generará automáticamente al buscar el peak del día 24h con algoritmo:"
        : "Sin algoritmo cargado todavía. Para simular las 24h + peak ejecuta:";
    const cmd = "python sumo_sim/plantilla_algoritmo_equipo.py";

    const bw = Math.min(430, width - 32);
    const bh = 88;
    const bx = (width - bw) / 2;
    const by = (height - bh) / 2;
    ctx.fillStyle = "rgba(255, 255, 255, 0.95)";
    ctx.strokeStyle = "#d1d5db";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 10);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#111827";
    ctx.font = "600 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(title, width / 2, by + 27);

    ctx.fillStyle = "#6b7280";
    ctx.font = "11.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    ctx.fillText(sub, width / 2, by + 48);

    ctx.fillStyle = "#111827";
    ctx.font = "600 11.5px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(cmd, width / 2, by + 69);
    ctx.restore();
    return;
  }

  const sideT = getSideSimSec(side);
  const { i0, i1, alpha } = findFrameBracket(data.frames, sideT);
  const frame0 = data.frames[i0];
  const frame1 = data.frames[i1];
  const map1 = data._maps[i1];
  const merc0 = frame0._merc;
  const merc1 = frame1._merc;

  // Atmósfera sutil vía compositor CSS (0.000 ms en Skia: evita pintar el 100% de los píxeles del canvas cada cuadro)
  const secPerSim = Number(data.day_seconds_per_sim_sec || 60);
  const startClockSec = Number(data.start_clock_sec || 0);
  const panelDaySec = startClockSec + sideT * secPerSim;
  const atmo = APP.showAtmosphere ? getAtmosphereForDaySec(panelDaySec) : { night: 0, sunset: 0, label: "Día" };

  let atmoBg = "transparent";
  if (atmo.night > 0.01 && atmo.sunset > 0.01) {
    // Mezcla ponderada atardecer->anochecer en un solo tinte CSS
    const na = 0.24 * atmo.night;
    const sa = 0.065 * atmo.sunset;
    const tot = na + sa;
    const r = Math.round((15 * na + 234 * sa) / tot);
    const g = Math.round((23 * na + 88 * sa) / tot);
    const b = Math.round((42 * na + 12 * sa) / tot);
    atmoBg = `rgba(${r}, ${g}, ${b}, ${tot.toFixed(2)})`;
  } else if (atmo.night > 0.01) {
    atmoBg = `rgba(15, 23, 42, ${(0.24 * atmo.night).toFixed(2)})`;
  } else if (atmo.sunset > 0.01) {
    atmoBg = `rgba(234, 88, 12, ${(0.065 * atmo.sunset).toFixed(2)})`;
  }
  if (sc.lastAtmoBg !== atmoBg) {
    st.el.style.backgroundColor = atmoBg;
    sc.lastAtmoBg = atmoBg;
  }

  // Usar el proyector matricial en caché por cámara (0.000 ms si la cámara está quieta)
  const useFastProj = Boolean(proj.fast && merc0 && merc1);
  const absDayT = frame0.day_t !== undefined ? frame0.day_t + alpha * (data.frame_step || 1) : sideT;

  const latRef = Number((APP.config && APP.config.map && APP.config.map.latitude_ref) || -35.0);
  const pitchRad = (pitchDeg * Math.PI) / 180;
  const cosP = Math.cos(pitchRad);
  const sinP = Math.sin(pitchRad);

  const metersPerPixel = (156543.03392 * Math.cos((latRef * Math.PI) / 180)) / Math.pow(2, zoom);
  const pxPerMeter2D = 1 / metersPerPixel;
  const highDetail = zoom >= 15.6;
  const showBrakes = zoom >= (render3D ? 15.2 : 15.0);
  const vm = getVehicleMeta();

  const pool = APP.renderPools[side];
  const vehPool = pool.vehs;
  const renPool = pool.rendered;
  const sortedBuf = pool.sorted;
  const renderedOut = APP.lastRenderedVehs[side];

  const vArr = frame0.v;
  const vArr1 = frame1.v;
  const vLen = vArr.length;
  const degToRad = Math.PI / 180;
  const bearingPlus90 = bearing + 90;

  let activeCount = 0;
  let haltedCount = 0;
  let visCount = 0;

  for (let i = 0; i < vLen; i++) {
    const v0 = vArr[i];
    const vid = v0[0];
    let angle = v0[3];
    let spd = v0[4];
    const tcode = v0[5];

    const idx1 = map1.get(vid);
    let sx, sy;

    if (useFastProj) {
      let mx = merc0[i * 2];
      let my = merc0[i * 2 + 1];
      if (idx1 !== undefined) {
        const v1 = vArr1[idx1];
        mx += (merc1[idx1 * 2] - mx) * alpha;
        my += (merc1[idx1 * 2 + 1] - my) * alpha;
        angle = interpAngleDeg(angle, v1[3], alpha);
        spd += (v1[4] - spd) * alpha;
      }
      activeCount++;
      if (spd < 5.0) haltedCount++;

      const w = pm3 * mx + pm7 * my + pm15;
      if (w <= 1e-6) continue;
      sx = (pm0 * mx + pm4 * my + pm12) / w;
      sy = (pm1 * mx + pm5 * my + pm13) / w;
    } else {
      let lon = v0[1];
      let lat = v0[2];
      if (idx1 !== undefined) {
        const v1 = vArr1[idx1];
        lon += (v1[1] - lon) * alpha;
        lat += (v1[2] - lat) * alpha;
        angle = interpAngleDeg(angle, v1[3], alpha);
        spd += (v1[4] - spd) * alpha;
      }
      activeCount++;
      if (spd < 5.0) haltedCount++;

      const pt = map.project([lon, lat]);
      sx = pt.x;
      sy = pt.y;
    }

    if (sx < -30 || sx > width + 30 || sy < -30 || sy > height + 30) continue;

    const lenM = tcode === 1 ? vm.busLen : tcode === 2 ? vm.truckLen : vm.carLen;
    const widM = tcode === 1 ? 2.5 : tcode === 2 ? 2.6 : 2.0;

    let pxPerMeter = pxPerMeter2D;
    if (render3D) {
      if (sy <= pScale.yMid) {
        const f = Math.max(0, Math.min(1, (sy - pScale.yTop) * pScale.invTop));
        pxPerMeter = pScale.sTop + (pScale.sMid - pScale.sTop) * f;
      } else {
        const f = Math.max(0, Math.min(1, (sy - pScale.yMid) * pScale.invBot));
        pxPerMeter = pScale.sMid + (pScale.sBot - pScale.sMid) * f;
      }
    }

    const drawLen = Math.max(tcode === 0 ? 5.2 : 9.0, lenM * pxPerMeter);
    const drawWid = Math.max(tcode === 0 ? 2.7 : 3.6, widM * pxPerMeter);
    const rad = (angle - bearingPlus90) * degToRad;
    const cosR = Math.cos(rad);
    const sinR = Math.sin(rad);
    const halfL = drawLen * 0.5;
    const halfW = drawWid * 0.5;
    const yScale = render3D ? cosP : 1;
    const fx = cosR * halfL;
    const fy = sinR * halfL * yScale;
    const rx = -sinR * halfW;
    const ry = cosR * halfW * yScale;
    const colIdx = vehicleColorIdx(spd, tcode);

    let drawH = 0;
    if (render3D) {
      const heightM = tcode === 1 ? 3.2 : tcode === 2 ? 3.7 : 1.65;
      drawH = Math.max(tcode === 0 ? 2.6 : 4.8, heightM * pxPerMeter * sinP * 1.35);
    }

    let rec = vehPool[visCount];
    if (!rec) {
      rec = { x: 0, y: 0, fx: 0, fy: 0, rx: 0, ry: 0, drawLen: 0, drawWid: 0, drawH: 0, colIdx: 0, spd: 0, tcode: 0 };
      vehPool[visCount] = rec;
    }
    rec.x = sx;
    rec.y = sy;
    rec.fx = fx;
    rec.fy = fy;
    rec.rx = rx;
    rec.ry = ry;
    rec.drawLen = drawLen;
    rec.drawWid = drawWid;
    rec.drawH = drawH;
    rec.colIdx = colIdx;
    rec.spd = spd;
    rec.tcode = tcode;

    let hit = renPool[visCount];
    if (!hit) {
      hit = { x: 0, y: 0, spd: 0, tcode: 0, vid: 0 };
      renPool[visCount] = hit;
    }
    hit.x = sx;
    hit.y = render3D ? sy - drawH * 0.5 : sy;
    hit.spd = spd;
    hit.tcode = tcode;
    hit.vid = vid;
    renderedOut[visCount] = hit;

    visCount++;
  }
  renderedOut.length = visCount;

  if (visCount > 0) {
    // Pasada 1: efectos en el pavimento en lotes Skia-óptimos (estelas, faros y sombras 3D)
    drawBatchedGroundEffects(ctx, vehPool, visCount, zoom, atmo, render3D);

    // Pasada 2: cuerpos vehiculares (3D en orden pintor exacto atrás->adelante o 2D en lotes)
    if (render3D) {
      sortedBuf.length = visCount;
      for (let i = 0; i < visCount; i++) sortedBuf[i] = vehPool[i];
      sortedBuf.sort((a, b) => a.y - b.y);
      drawVehicles3DPainter(ctx, sortedBuf, visCount, height, zoom, atmo, showBrakes);
    } else {
      drawVehicles2DBatched(ctx, vehPool, visCount, zoom, atmo, highDetail, showBrakes);
    }
  }

  // Semáforos reales vivos de Eclipse SUMO dibujados SOBRE los vehículos para que postes y cabezales 3D no queden tapados
  drawTrafficLights(ctx, map, proj, width, height, absDayT, atmo.night);

  // Ondas radar expansivas suaves proporcionales a la cola en el foco con más tráfico
  if (APP.showHotspot && frame0._hot) {
    const hot = frame0._hot;
    let hpx, hpy;
    if (proj.fast && hot.mx !== undefined) {
      const hw = pm3 * hot.mx + pm7 * hot.my + pm15;
      if (hw > 1e-6) {
        hpx = (pm0 * hot.mx + pm4 * hot.my + pm12) / hw;
        hpy = (pm1 * hot.mx + pm5 * hot.my + pm13) / hw;
      } else {
        hpx = -999;
        hpy = -999;
      }
    } else {
      const hp = map.project([hot.lon, hot.lat]);
      hpx = hp.x;
      hpy = hp.y;
    }
    if (hpx > -60 && hpx < width + 60 && hpy > -60 && hpy < height + 60) {
      const now = frameTs;
      const maxR = Math.max(24, Math.min(58, 22 + hot.count * 0.75));
      ctx.save();

      // Dos ondas radar desfasadas
      for (let w = 0; w < 2; w++) {
        const p = ((now / 1900) + w * 0.5) % 1;
        const radW = 8 + p * maxR;
        const alphaW = (1 - p) * 0.55;
        ctx.beginPath();
        ctx.arc(hpx, hpy, radW, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(220, 38, 38, ${alphaW.toFixed(3)})`;
        ctx.lineWidth = 2.0 - p * 0.9;
        ctx.stroke();
      }

      // Núcleo suave del cuello de botella
      ctx.beginPath();
      ctx.arc(hpx, hpy, 11, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(220, 38, 38, 0.18)";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(hpx, hpy, 3.6, 0, Math.PI * 2);
      ctx.fillStyle = "#dc2626";
      ctx.fill();

      const tag = `Máx. tráfico · ${hot.nearestLabel} (${hot.count} det.)`;
      ctx.font = "600 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
      const tw = ctx.measureText(tag).width + 14;
      const th = 21;
      const tx = Math.max(8, Math.min(width - tw - 8, hpx - tw / 2));
      const ty = Math.max(8, hpy - Math.min(34, maxR * 0.7) - th - 4);
      ctx.fillStyle = "rgba(255, 255, 255, 0.96)";
      ctx.strokeStyle = "#fca5a5";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(tx, ty, tw, th, 5);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = "#b91c1c";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(tag, tx + 7, ty + th / 2 + 0.5);
      ctx.restore();
    }
  }

  if (APP.forceUiRefresh || APP.lastUiSec !== Math.floor(APP.simSec)) {
    const pVeh = frame0.p_veh !== undefined ? frame0.p_veh : 0;
    const clkStr = formatDayClock(scenarioId, sideT);
    const hotTxt = frame0._hot ? ` · Foco: ${frame0._hot.nearestLabel}` : "";
    const atmoTag = APP.showAtmosphere && atmo.label !== "Día" ? ` · ${atmo.label}` : "";
    liveEl.textContent = `[${clkStr} hrs${atmoTag}] · ${activeCount} veh (${haltedCount} det.) · ${zNames.primary}: ${pVeh}${hotTxt}`;
  }
  ctx.restore();
}

function attachVehicleHover(mapContainerId, tipId, side) {
  const el = document.getElementById(mapContainerId);
  const tip = document.getElementById(tipId);

  el.addEventListener("mousemove", (e) => {
    const rect = el.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const list = APP.lastRenderedVehs[side] || [];
    let best = null;
    let bestD = 12;

    for (const v of list) {
      const d = Math.hypot(mx - v.x, my - v.y);
      if (d < bestD) {
        bestD = d;
        best = v;
      }
    }

    if (best) {
      const estado = best.spd < 10 ? "En cola" : best.spd < 35 ? "Tránsito lento" : "Fluido";
      tip.style.display = "block";
      tip.style.left = `${Math.min(rect.width - 195, mx + 12)}px`;
      tip.style.top = `${Math.max(8, my - 10)}px`;
      tip.innerHTML = `<strong>${escapeHtml(typeLabel(best.tcode))}</strong><br/>Velocidad: ${best.spd.toFixed(1)} km/h · ${estado}`;
    } else {
      tip.style.display = "none";
    }
  });

  el.addEventListener("mouseleave", () => {
    tip.style.display = "none";
  });
}

// ---------------- Bucle Principal 60 FPS ----------------

let lastTs = 0;
function advanceSimulation(ts) {
  if (!lastTs) {
    lastTs = ts;
    return;
  }
  const deltaMs = ts - lastTs;
  if (deltaMs < 6) return;
  const dt = Math.min(0.1, deltaMs / 1000);
  lastTs = ts;
  if (APP.playing && APP.maxSec > 0) {
    APP.simSec += dt * APP.speedMult;
    if (APP.simSec >= APP.maxSec) APP.simSec = 0;
  }
}

function loop(ts) {
  if (APP.activeView === "mapa" && APP.mapsInitialized) {
    advanceSimulation(ts);

    const secInt = Math.floor(APP.simSec);
    const uiChanged = secInt !== APP.lastUiSec || APP.forceUiRefresh;
    const needsAnim = APP.playing || APP.showHotspot || uiChanged;

    const shouldDrawSide = (side) => {
      const sc = APP.sideCache[side];
      return needsAnim || sc.dirty;
    };

    if (shouldDrawSide("left")) {
      drawVehiclesOnSide("left", ts);
    }
    if (APP.viewMode === "split" && shouldDrawSide("right")) {
      drawVehiclesOnSide("right", ts);
    }

    if (uiChanged) {
      APP.lastUiSec = secInt;
      APP.forceUiRefresh = false;

      const dL = APP.cache[APP.leftId];
      const dR = APP.viewMode === "split" ? APP.cache[APP.rightId] : null;
      const clkL = dL ? formatDayClock(APP.leftId, getSideSimSec("left")) : "--:--";
      const clkR = dR ? formatDayClock(APP.rightId, getSideSimSec("right")) : null;

      if (dL && dR && clkL !== clkR) {
        document.getElementById("clock-wall").textContent = `Izq ${clkL} · Der ${clkR} hrs`;
      } else {
        document.getElementById("clock-wall").textContent = `${clkL} hrs`;
      }

      const endLabel = dL && dL.day_mode === "full_24h" ? "Ciclo 24h" : "Ventana peak";
      document.getElementById("clock-elapsed").textContent = `(${endLabel})`;
      document.getElementById("time-slider").value = String(secInt);
      drawTimeline24h();
    }
  } else {
    lastTs = ts;
  }

  requestAnimationFrame(loop);
}

// ---------------- Sección 3: Estadísticas, Gráfico 24h y Exportación Excel / PDF ----------------

function renderStatsView() {
  renderStatsCards();
  renderStatsAllTable();
  renderStatsChart();
  renderCromaLegal();
}

function renderStatsCards() {
  const el = document.getElementById("stats-kpi-cards");
  if (!el) return;
  const zNames = getZoneNames();

  const dDiario = getManifestEntry("diario_sin_algoritmo");
  const dMaximo = getManifestEntry("maximo_sin_algoritmo");
  const dDiarioAlg = getManifestEntry("diario_con_algoritmo");
  const dMaximoAlg = getManifestEntry("maximo_con_algoritmo");

  const kD = dDiario ? dDiario.kpis : null;
  const kM = dMaximo ? dMaximo.kpis : null;
  const pk = dDiario && dDiario.detected_peak;

  let gapVal = "—";
  let gapSub = "Requiere día 24h simulado";
  if (kD && kM && kD.avg_network_speed_kmh > 0) {
    const spdDrop = (((kM.avg_network_speed_kmh - kD.avg_network_speed_kmh) / kD.avg_network_speed_kmh) * 100).toFixed(0);
    gapVal = `${spdDrop}% velocidad`;
    gapSub = `Peak ${kM.avg_network_speed_kmh} km/h vs prom. 24h ${kD.avg_network_speed_kmh} km/h`;
  }

  let optVal = "Pendiente";
  let optSub = "A la espera del algoritmo del equipo";
  if (dMaximoAlg && kM && kM.avg_delay_min > 0) {
    const diffPct = (((dMaximoAlg.kpis.avg_delay_min - kM.avg_delay_min) / kM.avg_delay_min) * 100).toFixed(1);
    const algPk = dMaximoAlg.detected_peak;
    optVal = `${Number(diffPct) > 0 ? "+" : ""}${diffPct}% demora`;
    optSub = `Peak con algoritmo (${algPk ? algPk.peak_clock : "—"} hrs · ${dMaximoAlg.kpis.avg_delay_min} min)`;
  } else if (dDiarioAlg && kD && kD.avg_delay_min > 0) {
    const diffPct = (((dDiarioAlg.kpis.avg_delay_min - kD.avg_delay_min) / kD.avg_delay_min) * 100).toFixed(1);
    optVal = `${Number(diffPct) > 0 ? "+" : ""}${diffPct}% demora`;
    optSub = `Día 24h con algoritmo (${dDiarioAlg.kpis.avg_delay_min} min)`;
  }

  el.innerHTML = `
    <div class="kpi-card">
      <span class="kpi-card-label">Día completo 24h sin algoritmo (00:00–24:00)</span>
      <span class="kpi-card-val" data-count-target="${kD ? kD.trips_completed : ""}" data-count-suffix=" viajes">${kD ? `${kD.trips_completed.toLocaleString("es-CL")} viajes` : "—"}</span>
      <span class="kpi-card-sub">${kD ? `Demora prom. ${kD.avg_delay_min} min · Red ${kD.avg_network_speed_kmh} km/h` : "Sin simular"}</span>
    </div>
    <div class="kpi-card">
      <span class="kpi-card-label">Momento máximo detectado (sin algoritmo)</span>
      <span class="kpi-card-val">${pk ? `${pk.peak_clock} hrs` : "—"}</span>
      <span class="kpi-card-sub">${pk && kM ? `Ventana ${pk.start_clock}–${pk.end_clock} · ${pk.peak_halted} det. · ${zNames.primary}: ${getKpiVal(kM, "primary_zone_peak_halted")} det.` : "Sin simular"}</span>
    </div>
    <div class="kpi-card">
      <span class="kpi-card-label">Caída de velocidad en el peak del día</span>
      <span class="kpi-card-val">${escapeHtml(gapVal)}</span>
      <span class="kpi-card-sub">${escapeHtml(gapSub)}</span>
    </div>
    <div class="kpi-card">
      <span class="kpi-card-label">Impacto del algoritmo del equipo</span>
      <span class="kpi-card-val">${escapeHtml(optVal)}</span>
      <span class="kpi-card-sub">${escapeHtml(optSub)}</span>
    </div>
  `;

  // Micro-animación suave para contadores numéricos de Estadísticas
  el.querySelectorAll("[data-count-target]").forEach((node) => {
    const target = Number(node.dataset.countTarget);
    if (!Number.isFinite(target) || target <= 0) return;
    const suffix = node.dataset.countSuffix || "";
    const start = performance.now();
    const dur = 420;
    const tick = (now) => {
      const p = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - p, 3);
      node.textContent = `${Math.round(target * eased).toLocaleString("es-CL")}${suffix}`;
      if (p < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function renderStatsAllTable() {
  const table = document.getElementById("stats-all-table");
  if (!table) return;
  const zNames = getZoneNames();
  const vm = getVehicleMeta();

  const rowsHtml = APP.slots
    .map((slot) => {
      const m = getManifestEntry(slot.id);
      const k = m ? m.kpis : null;
      const sched = (m && m.schedule_label) || slot.schedule_label || "";
      if (!k) {
        return `
          <tr>
            <td><strong>${escapeHtml(slot.label)}</strong><br/><span style="font-size:11.5px;color:var(--ink-muted);">${escapeHtml(sched)}</span></td>
            <td><span class="badge badge-pending">Pendiente</span></td>
            <td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td>
            <td class="num">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td>
          </tr>
        `;
      }
      const pSpd = getKpiVal(k, "primary_zone_avg_speed_kmh");
      const sSpd = getKpiVal(k, "secondary_zone_avg_speed_kmh");
      const pHalt = getKpiVal(k, "primary_zone_peak_halted");
      return `
        <tr>
          <td><strong>${escapeHtml(slot.label)}</strong><br/><span style="font-size:11.5px;color:var(--ink-muted);">${escapeHtml(sched)}</span></td>
          <td><span class="badge badge-ok">Disponible</span></td>
          <td class="num">${k.trips_total.toLocaleString("es-CL")}</td>
          <td class="num">${k.trips_completed.toLocaleString("es-CL")} (${k.completion_rate_pct}%)</td>
          <td class="num">${k.avg_delay_min} min</td>
          <td class="num">${k.avg_bus_delay_min} min</td>
          <td class="num">${k.avg_network_speed_kmh} km/h</td>
          <td class="num">${pSpd} km/h</td>
          <td class="num">${sSpd} km/h</td>
          <td class="num">${pHalt} veh / ${k.max_queue_m} m</td>
        </tr>
      `;
    })
    .join("");

  table.innerHTML = `
    <thead>
      <tr>
        <th>Apartado / Ventana detectada</th>
        <th>Estado</th>
        <th class="num">Demanda</th>
        <th class="num">Completados</th>
        <th class="num">Demora prom.</th>
        <th class="num">${escapeHtml(vm.bus)}</th>
        <th class="num">Vel. red</th>
        <th class="num">Vel. ${escapeHtml(zNames.primary)}</th>
        <th class="num">Vel. ${escapeHtml(zNames.secondary)}</th>
        <th class="num">Pico det. / Cola máx.</th>
      </tr>
    </thead>
    <tbody>${rowsHtml}</tbody>
  `;
}

function renderStatsChart() {
  const canvas = document.getElementById("stats-chart");
  const legendEl = document.getElementById("stats-chart-legend");
  if (!canvas || !legendEl) return;

  const rect = canvas.getBoundingClientRect();
  const width = Math.max(520, rect.width || 800);
  const height = 290;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);

  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  const metric = APP.chartMetric;
  const metricLabels = {
    halting: { title: "Vehículos detenidos en la red (24 horas)", unit: "veh" },
    spd: { title: "Velocidad promedio de la red (24 horas)", unit: "km/h" },
    running: { title: "Vehículos circulando simultáneamente (24 horas)", unit: "veh" },
  };
  const mInfo = metricLabels[metric] || metricLabels.halting;

  // Graficar las series de 24 horas (sin algoritmo y, cuando esté listo, con algoritmo)
  const datasets = APP.slots
    .filter((s) => s.mode === "full_24h")
    .map((slot) => {
      const data = APP.cache[slot.id];
      if (!data || !data.summary_series || data.summary_series.length === 0) return null;
      return {
        id: slot.id,
        label: slot.label,
        color: SERIES_COLORS[slot.id] || "#111827",
        points: data.summary_series,
        detected_peak: data.detected_peak || null,
      };
    })
    .filter(Boolean);

  if (datasets.length === 0) {
    ctx.fillStyle = "#6b7280";
    ctx.font = "13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("Cargando curva de 24 horas de Eclipse SUMO...", width / 2, height / 2);
    legendEl.innerHTML = "";
    ctx.restore();
    return;
  }

  let maxT = 1440;
  let maxY = 10;
  for (const ds of datasets) {
    for (const pt of ds.points) {
      if (pt.t > maxT) maxT = pt.t;
      const val = Number(pt[metric] || 0);
      if (val > maxY) maxY = val;
    }
  }
  maxY = Math.ceil((maxY * 1.12) / 5) * 5;
  if (maxY < 10) maxY = 10;

  const pad = { top: 24, right: 20, bottom: 36, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  // Sombrear las bandas de máximo tráfico detectadas automáticamente dentro de las 24h
  for (const ds of datasets) {
    if (!ds.detected_peak) continue;
    const pk = ds.detected_peak;
    const x1 = pad.left + (pk.start_t / maxT) * plotW;
    const x2 = pad.left + (pk.end_t / maxT) * plotW;
    ctx.fillStyle = ds.id === "diario_sin_algoritmo" ? "rgba(220, 38, 38, 0.10)" : "rgba(21, 128, 61, 0.10)";
    ctx.fillRect(x1, pad.top, Math.max(4, x2 - x1), plotH);
    ctx.strokeStyle = ds.id === "diario_sin_algoritmo" ? "rgba(220, 38, 38, 0.35)" : "rgba(21, 128, 61, 0.35)";
    ctx.lineWidth = 1;
    ctx.strokeRect(x1, pad.top, Math.max(4, x2 - x1), plotH);
  }

  // Grid horizontal + eje Y
  ctx.strokeStyle = "#e5e7eb";
  ctx.lineWidth = 1;
  ctx.fillStyle = "#6b7280";
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";

  const yTicks = 5;
  for (let i = 0; i <= yTicks; i++) {
    const val = (maxY / yTicks) * i;
    const y = pad.top + plotH - (val / maxY) * plotH;
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(width - pad.right, y);
    ctx.stroke();
    ctx.fillText(`${Math.round(val)}`, pad.left - 8, y);
  }

  // Eje X: horas del día (00:00, 03:00, ..., 24:00)
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (let h = 0; h <= 24; h += 3) {
    const t = h * 60;
    const x = pad.left + (t / maxT) * plotW;
    ctx.beginPath();
    ctx.strokeStyle = "#f3f4f6";
    ctx.moveTo(x, pad.top);
    ctx.lineTo(x, pad.top + plotH);
    ctx.stroke();
    ctx.fillStyle = "#6b7280";
    ctx.fillText(`${String(h).padStart(2, "0")}:00`, x, pad.top + plotH + 9);
  }

  // Etiqueta unidad Y
  ctx.fillStyle = "#4b5563";
  ctx.font = "600 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  ctx.textAlign = "left";
  ctx.fillText(`${mInfo.title} (${mInfo.unit})`, pad.left, 8);

  // Líneas por escenario 24h
  for (const ds of datasets) {
    ctx.save();
    ctx.strokeStyle = ds.color;
    ctx.lineWidth = 2.2;
    ctx.lineJoin = "round";
    ctx.beginPath();
    ds.points.forEach((pt, idx) => {
      const x = pad.left + (pt.t / maxT) * plotW;
      const y = pad.top + plotH - (Number(pt[metric] || 0) / maxY) * plotH;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  }

  ctx.restore();

  legendEl.innerHTML = datasets
    .map((ds) => {
      const pkNote = ds.detected_peak ? ` · Peak detectado: ${ds.detected_peak.start_clock}–${ds.detected_peak.end_clock} (máx. ${ds.detected_peak.peak_clock})` : "";
      return `<span><i class="chart-swatch" style="background:${ds.color};"></i>${escapeHtml(ds.label + pkNote)}</span>`;
    })
    .join("");

  const printImg = document.getElementById("stats-chart-print-img");
  if (printImg) {
    try {
      printImg.src = canvas.toDataURL("image/png");
    } catch (_) {
      // ignorar si el canvas no está listo
    }
  }
}

function renderCromaLegal() {
  const el = document.getElementById("croma-legal-list");
  if (!el) return;
  const data = APP.croma;
  const cfg = APP.config || {};
  if (!data) {
    el.textContent = "Sin conexión al módulo normativo Croma.";
    return;
  }
  const lc = data.ley_chile || {};
  const laws = [...(lc.concesiones || []), ...(lc.transito || [])].slice(0, 6);
  el.innerHTML = `
    <p style="margin-bottom:10px;">
      <strong>Concesión vial:</strong> ${escapeHtml(data.concessionaire || cfg.concessionaire || "—")} ·
      <strong>Instituciones:</strong> ${escapeHtml(cfg.institutions || "DGC-MOP · UOCT · Municipalidad")}
    </p>
    <ul style="padding-left:18px;display:flex;flex-direction:column;gap:6px;">
      ${laws.map((l) => `<li><strong>${escapeHtml(l.type || "Norma")} N° ${escapeHtml(l.number || l.id)} (${escapeHtml(l.status || "Vigente")}):</strong> ${escapeHtml(l.title || "")}</li>`).join("")}
    </ul>
  `;
}

// ---------------- Exportación a Excel (.xls), CSV y PDF ----------------

function downloadBlob(content, mimeType, filename) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 200);
}

function exportToCsv() {
  const cfg = APP.config || {};
  const zNames = getZoneNames();
  const vm = getVehicleMeta();
  const sep = ";";
  const headers = [
    "Apartado",
    "Ventana / Peak detectado",
    "Estado",
    "Demanda Total (veh)",
    "Viajes Completados",
    "Tasa Completado (%)",
    "Pendientes al cierre",
    "Demora Promedio (min)",
    `Demora ${vm.bus} (min)`,
    `Demora ${vm.truck} (min)`,
    "Velocidad Red (km/h)",
    `Velocidad ${zNames.primary} (km/h)`,
    `Velocidad ${zNames.secondary} (km/h)`,
    `Pico Vehiculos ${zNames.primary}`,
    `Pico Detenidos ${zNames.primary}`,
    "Cola Maxima (m)",
  ];

  const csvCell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [headers.map(csvCell).join(sep)];

  for (const slot of APP.slots) {
    const m = getManifestEntry(slot.id);
    const k = m ? m.kpis : null;
    const sched = (m && m.schedule_label) || slot.schedule_label || "";
    const row = k
      ? [
          slot.label,
          sched,
          "Disponible",
          k.trips_total,
          k.trips_completed,
          k.completion_rate_pct,
          k.trips_pending,
          k.avg_delay_min,
          k.avg_bus_delay_min,
          k.avg_truck_delay_min,
          k.avg_network_speed_kmh,
          getKpiVal(k, "primary_zone_avg_speed_kmh"),
          getKpiVal(k, "secondary_zone_avg_speed_kmh"),
          getKpiVal(k, "primary_zone_peak_vehicles"),
          getKpiVal(k, "primary_zone_peak_halted"),
          k.max_queue_m,
        ]
      : [slot.label, sched, "Pendiente algoritmo", "", "", "", "", "", "", "", "", "", "", "", "", ""];
    lines.push(row.map(csvCell).join(sep));
  }

  const fname = `estadisticas_24h_${slugify(cfg.city_name)}_${cfg.captured_date || "reporte"}.csv`;
  downloadBlob("\uFEFF" + lines.join("\r\n"), "text/csv;charset=utf-8", fname);
}

function exportToExcel() {
  const cfg = APP.config || {};
  const zNames = getZoneNames();
  const vm = getVehicleMeta();
  const nowStr = new Date().toLocaleString("es-CL");

  const kpiRows = APP.slots
    .map((slot) => {
      const m = getManifestEntry(slot.id);
      const k = m ? m.kpis : null;
      const sched = (m && m.schedule_label) || slot.schedule_label || "";
      if (!k) {
        return `<tr><td>${escapeHtml(slot.label)}</td><td>${escapeHtml(sched)}</td><td>Pendiente algoritmo</td><td colspan="13">Sin ejecutar aún</td></tr>`;
      }
      return `
        <tr>
          <td>${escapeHtml(slot.label)}</td>
          <td>${escapeHtml(sched)}</td>
          <td>Disponible</td>
          <td>${k.trips_total}</td>
          <td>${k.trips_completed}</td>
          <td>${k.completion_rate_pct}</td>
          <td>${k.trips_pending}</td>
          <td>${k.avg_delay_min}</td>
          <td>${k.avg_bus_delay_min}</td>
          <td>${k.avg_truck_delay_min}</td>
          <td>${k.avg_network_speed_kmh}</td>
          <td>${getKpiVal(k, "primary_zone_avg_speed_kmh")}</td>
          <td>${getKpiVal(k, "secondary_zone_avg_speed_kmh")}</td>
          <td>${getKpiVal(k, "primary_zone_peak_vehicles")}</td>
          <td>${getKpiVal(k, "primary_zone_peak_halted")}</td>
          <td>${k.max_queue_m}</td>
        </tr>
      `;
    })
    .join("");

  // Serie temporal de 24 horas (cada 15 minutos del día)
  const seriesRows = [];
  for (const slot of APP.slots.filter((s) => s.mode === "full_24h")) {
    const data = APP.cache[slot.id];
    if (!data || !data.summary_series) continue;
    const secPerSim = Number(data.day_seconds_per_sim_sec || 60);
    for (const pt of data.summary_series) {
      seriesRows.push(`
        <tr>
          <td>${escapeHtml(slot.label)}</td>
          <td>${formatDaySecHHMM(pt.t * secPerSim)}</td>
          <td>${pt.running}</td>
          <td>${pt.halting}</td>
          <td>${pt.ended}</td>
          <td>${pt.spd}</td>
        </tr>
      `);
    }
  }

  const lc = (APP.croma && APP.croma.ley_chile) || {};
  const laws = [...(lc.concesiones || []), ...(lc.transito || [])].slice(0, 6);
  const legalRows = laws
    .map(
      (l) => `
      <tr>
        <td>${escapeHtml(l.type || "Norma")} N° ${escapeHtml(l.number || l.id)}</td>
        <td>${escapeHtml(l.status || "Vigente")}</td>
        <td colspan="4">${escapeHtml(l.title || "")}</td>
      </tr>
    `
    )
    .join("");

  const html = `
    <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
    <head>
      <meta charset="UTF-8" />
      <style>
        body { font-family: Calibri, Arial, sans-serif; font-size: 11pt; }
        h2 { color: #111827; margin: 14px 0 6px; }
        table { border-collapse: collapse; margin-bottom: 18px; }
        th, td { border: 1px solid #d1d5db; padding: 5px 8px; text-align: left; }
        th { background-color: #f3f4f6; font-weight: bold; }
      </style>
    </head>
    <body>
      <h2>${escapeHtml(cfg.project_name || "Gemelo Digital de Movilidad Urbana")} — ${escapeHtml(cfg.zone_title || "")}</h2>
      <table>
        <tr><th>Ciudad / Región</th><td>${escapeHtml(cfg.city_name || "")} · ${escapeHtml(cfg.region || "")}</td><th>Fecha captura red vial</th><td>${escapeHtml(cfg.captured_day_label || formatDateCL(cfg.captured_date))}</td></tr>
        <tr><th>Concesionaria</th><td>${escapeHtml(cfg.concessionaire || "")}</td><th>Fecha generación Excel</th><td>${escapeHtml(nowStr)}</td></tr>
        <tr><th>Metodología 24h</th><td colspan="3">${escapeHtml(cfg.demand_basis_note || "")}</td></tr>
      </table>

      <h2>1. Resumen Consolidado de los 4 Apartados (Día 24h + Peak Detectado)</h2>
      <table>
        <thead>
          <tr>
            <th>Apartado</th><th>Ventana horaria / Peak detectado</th><th>Estado</th>
            <th>Demanda Total</th><th>Completados</th><th>Completado (%)</th><th>Pendientes</th>
            <th>Demora prom. (min)</th><th>Demora ${escapeHtml(vm.bus)} (min)</th><th>Demora ${escapeHtml(vm.truck)} (min)</th>
            <th>Vel. red (km/h)</th><th>Vel. ${escapeHtml(zNames.primary)} (km/h)</th><th>Vel. ${escapeHtml(zNames.secondary)} (km/h)</th>
            <th>Pico veh. ${escapeHtml(zNames.primary)}</th><th>Pico det. ${escapeHtml(zNames.primary)}</th><th>Cola máx. (m)</th>
          </tr>
        </thead>
        <tbody>${kpiRows}</tbody>
      </table>

      <h2>2. Serie Horaria Completa de 24 Horas (cada 15 minutos del día)</h2>
      <table>
        <thead>
          <tr>
            <th>Escenario 24h</th><th>Hora del día</th>
            <th>Circulando</th><th>Detenidos</th><th>Completados acum.</th><th>Velocidad red (km/h)</th>
          </tr>
        </thead>
        <tbody>${seriesRows.join("") || '<tr><td colspan="6">Sin series temporales cargadas</td></tr>'}</tbody>
      </table>

      <h2>3. Marco Normativo Vigente (Croma · Ley Chile)</h2>
      <table>
        <thead>
          <tr><th>Norma</th><th>Estado</th><th colspan="4">Título</th></tr>
        </thead>
        <tbody>${legalRows || '<tr><td colspan="6">Sin registros normativos</td></tr>'}</tbody>
      </table>
    </body>
    </html>
  `;

  const fname = `reporte_24h_${slugify(cfg.city_name)}_${cfg.captured_date || "datos"}.xls`;
  downloadBlob("\uFEFF" + html, "application/vnd.ms-excel;charset=utf-8", fname);
}

function exportToPdf() {
  const cfg = APP.config || {};
  document.getElementById("print-report-title").textContent =
    `Reporte Estadístico 24h de Movilidad — ${cfg.zone_title || cfg.city_name || ""}`;
  document.getElementById("print-report-meta").textContent =
    `Red vial capturada: ${cfg.captured_day_label || formatDateCL(cfg.captured_date)} · Concesión: ${cfg.concessionaire || "—"} · Emitido: ${new Date().toLocaleString("es-CL")}`;

  renderStatsChart();
  setTimeout(() => {
    window.print();
  }, 120);
}

// ---------------- Sección 4: Soporte ----------------

function renderSupportDiagnostics() {
  const el = document.getElementById("support-diagnostics");
  if (!el) return;
  const h = APP.health || {};
  const ready = APP.slots.filter((s) => isExported(s.id)).length;
  const total = APP.slots.length || 4;
  const dMan = getManifestEntry("diario_sin_algoritmo");
  const pk = dMan && dMan.detected_peak;

  el.innerHTML = `
    <div class="diag-row"><span>Estado del servidor HTTP</span><strong class="c-good">${h.status === "ok" ? "En línea ✓" : "Verificando"}</strong></div>
    <div class="diag-row"><span>Territorio activo</span><strong>${escapeHtml(h.zone || (APP.config && APP.config.zone_title) || "—")}</strong></div>
    <div class="diag-row"><span>Captura de red OpenStreetMap</span><strong>${escapeHtml(h.captured_day_label || formatDateCL(h.captured_date))}</strong></div>
    <div class="diag-row"><span>Vías reales cargadas</span><strong>${(h.osm_ways || 0).toLocaleString("es-CL")} vías · ${h.sumo_tls_count || APP.tlsLights.length} semáforos vivos</strong></div>
    <div class="diag-row"><span>Peak detectado del día 24h</span><strong>${pk ? `${pk.start_clock}–${pk.end_clock} hrs (máx. ${pk.peak_clock})` : "Pendiente"}</strong></div>
    <div class="diag-row"><span>Apartados SUMO disponibles</span><strong>${ready} / ${total} escenarios</strong></div>
    <div class="diag-row"><span>Leyes en caché Croma (0 créditos)</span><strong>${h.croma_laws_cached || 0} normas vigentes</strong></div>
    <div class="diag-row"><span>Perfil territorial universal</span><strong><code>config/city_profile.json</code></strong></div>
  `;
}

// ---------------- Eventos UI ----------------

function setSingleMapView() {
  const grid = document.getElementById("maps-grid");
  const btnSingle = document.getElementById("btn-mode-single");
  const btnSplit = document.getElementById("btn-mode-split");
  APP.viewMode = "single";
  grid.classList.add("single-mode");
  btnSingle.classList.add("active");
  btnSplit.classList.remove("active");
  recomputeMaxSec();
  updateSchedulePill();
  setTimeout(() => {
    syncMapPixelRatios();
    if (APP.mapLeft) APP.mapLeft.resize();
    refreshCanvasMetrics();
    markSidesDirty();
    drawTimeline24h();
  }, 30);
}

function setPlayback(playing) {
  APP.playing = playing;
  document.getElementById("svg-play").innerHTML = playing ? SVG_PAUSE : SVG_PLAY;
  document.getElementById("lbl-play").textContent = playing ? "Pausar" : "Reproducir";
}

function bindEvents() {
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => showView(btn.dataset.view));
  });

  document.getElementById("btn-go-mapa").addEventListener("click", exploreAtlasTime);
  document.querySelectorAll("[data-atlas-minute]").forEach((button) => {
    button.addEventListener("click", () => {
      atlas.minute = Number(button.dataset.atlasMinute);
      renderAtlasTime();
    });
  });
  const btnHomeLegalAll = document.getElementById("btn-home-legal-all");
  if (btnHomeLegalAll) btnHomeLegalAll.addEventListener("click", () => showView("estadisticas"));

  // Controles rápidos de los 4 apartados en Mapa
  document.querySelectorAll("[data-cmp]").forEach((btn) => {
    btn.addEventListener("click", () => setCompareMode(btn.dataset.cmp));
  });

  // Dimensión 2D / 3D, Semáforos vivos, Atmósfera 24h y Foco radar
  document.getElementById("btn-dim-2d").addEventListener("click", () => setMap3D(false));
  document.getElementById("btn-dim-3d").addEventListener("click", () => setMap3D(true));

  const btnTls = document.getElementById("btn-toggle-tls");
  btnTls.addEventListener("click", () => {
    APP.showTls = !APP.showTls;
    btnTls.classList.toggle("active", APP.showTls);
    markSidesDirty();
  });

  const btnAtmo = document.getElementById("btn-toggle-atmo");
  btnAtmo.addEventListener("click", () => {
    APP.showAtmosphere = !APP.showAtmosphere;
    btnAtmo.classList.toggle("active", APP.showAtmosphere);
    APP.forceUiRefresh = true;
    markSidesDirty();
  });

  const btnHot = document.getElementById("btn-toggle-hotspot");
  btnHot.addEventListener("click", () => {
    APP.showHotspot = !APP.showHotspot;
    btnHot.classList.toggle("active", APP.showHotspot);
    markSidesDirty();
  });
  document.getElementById("btn-jump-peak").addEventListener("click", () => {
    stopAutoTour();
    jumpToPeakTrafficPoint();
  });

  // Arrastre suave + tooltip interactivo en la curva de 24 horas
  const tlCanvas = document.getElementById("timeline-24h-canvas");
  const tlTip = document.getElementById("timeline-24h-tip");

  const seekFromTimelineEvent = (e) => {
    const rect = tlCanvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left - 8) / Math.max(1, rect.width - 16)));
    const ref = getActive24hReference();
    const maxDayT = (ref && ref.duration_s) || 1440;
    const clickedDayT = frac * maxDayT;

    const dL = APP.cache[APP.leftId];
    const dR = APP.viewMode === "split" ? APP.cache[APP.rightId] : null;
    if ((dL && dL.day_mode === "full_24h") || (dR && dR.day_mode === "full_24h")) {
      APP.simSec = Math.min(APP.maxSec, clickedDayT);
      APP.forceUiRefresh = true;
      markSidesDirty();
    } else if (dL && dL.day_mode === "peak_slice") {
      const startT = Number(dL.peak_window_start_t || 0);
      APP.simSec = Math.max(0, Math.min(APP.maxSec, clickedDayT - startT));
      APP.forceUiRefresh = true;
      markSidesDirty();
    }
  };

  tlCanvas.addEventListener("mousedown", (e) => {
    APP.draggingTimeline = true;
    seekFromTimelineEvent(e);
  });
  window.addEventListener("mouseup", () => {
    APP.draggingTimeline = false;
  });
  tlCanvas.addEventListener("mousemove", (e) => {
    const rect = tlCanvas.getBoundingClientRect();
    const localX = Math.max(8, Math.min(rect.width - 8, e.clientX - rect.left));
    const frac = (localX - 8) / Math.max(1, rect.width - 16);
    const ref = getActive24hReference();
    const maxDayT = (ref && ref.duration_s) || 1440;
    const hoverT = frac * maxDayT;
    const secPerSim = Number((ref && ref.day_seconds_per_sim_sec) || 60);
    const hhmm = formatDaySecHHMM(hoverT * secPerSim);

    let info = `${hhmm} hrs`;
    if (ref && ref.summary_series && ref.summary_series.length > 0) {
      let closest = ref.summary_series[0];
      let bestD = Infinity;
      for (const pt of ref.summary_series) {
        const d = Math.abs(pt.t - hoverT);
        if (d < bestD) {
          bestD = d;
          closest = pt;
        }
      }
      info = `${hhmm} hrs · ${closest.running} veh · ${closest.halting} det. · ${closest.spd} km/h`;
    }
    tlTip.textContent = info;
    tlTip.style.left = `${Math.max(95, Math.min(rect.width - 95, localX))}px`;
    tlTip.style.display = "block";

    if (APP.draggingTimeline) {
      seekFromTimelineEvent(e);
    }
  });
  tlCanvas.addEventListener("mouseleave", () => {
    tlTip.style.display = "none";
  });

  // Reproducción
  const btnPlay = document.getElementById("btn-play");
  btnPlay.addEventListener("click", () => {
    setPlayback(!APP.playing);
  });

  const speeds = [0.5, 1, 2, 4, 8];
  let sIdx = 2;
  const btnSpeed = document.getElementById("btn-speed");
  btnSpeed.addEventListener("click", () => {
    sIdx = (sIdx + 1) % speeds.length;
    APP.speedMult = speeds[sIdx];
    btnSpeed.textContent = `${APP.speedMult}x`;
  });

  document.getElementById("time-slider").addEventListener("input", (e) => {
    APP.simSec = parseFloat(e.target.value);
    APP.forceUiRefresh = true;
    markSidesDirty();
  });

  document.getElementById("sel-left").addEventListener("change", (e) => selectScenario("left", e.target.value));
  document.getElementById("sel-right").addEventListener("change", (e) => selectScenario("right", e.target.value));

  // Modo vista: Dos mapas vs Mapa único
  const grid = document.getElementById("maps-grid");
  const btnSplit = document.getElementById("btn-mode-split");
  const btnSingle = document.getElementById("btn-mode-single");

  btnSplit.addEventListener("click", () => {
    APP.viewMode = "split";
    grid.classList.remove("single-mode");
    btnSplit.classList.add("active");
    btnSingle.classList.remove("active");
    recomputeMaxSec();
    updateSchedulePill();
    setTimeout(() => {
      syncMapPixelRatios();
      if (APP.mapLeft) APP.mapLeft.resize();
      if (APP.mapRight) {
        APP.mapRight.resize();
        ensure3DBuildingsLayer(APP.mapRight);
        if (APP.mapLeft) {
          APP.syncingCam = true;
          APP.mapRight.jumpTo({
            center: APP.mapLeft.getCenter(),
            zoom: APP.mapLeft.getZoom(),
            bearing: APP.mapLeft.getBearing(),
            pitch: APP.mapLeft.getPitch(),
          });
          APP.syncingCam = false;
        }
      }
      refreshCanvasMetrics();
      markSidesDirty();
      drawTimeline24h();
    }, 30);
  });

  btnSingle.addEventListener("click", setSingleMapView);

  // Modo color
  const btnColSpd = document.getElementById("btn-color-speed");
  const btnColTyp = document.getElementById("btn-color-type");
  btnColSpd.addEventListener("click", () => {
    APP.colorMode = "speed";
    btnColSpd.classList.add("active");
    btnColTyp.classList.remove("active");
    updateLegend();
    markSidesDirty();
  });
  btnColTyp.addEventListener("click", () => {
    APP.colorMode = "type";
    btnColTyp.classList.add("active");
    btnColSpd.classList.remove("active");
    updateLegend();
    markSidesDirty();
  });

  // Métrica del gráfico 24h en Estadísticas
  document.querySelectorAll("[data-metric]").forEach((btn) => {
    btn.addEventListener("click", () => {
      APP.chartMetric = btn.dataset.metric;
      document.querySelectorAll("[data-metric]").forEach((b) => b.classList.toggle("active", b === btn));
      renderStatsChart();
    });
  });

  document.getElementById("btn-export-csv").addEventListener("click", exportToCsv);
  document.getElementById("btn-export-excel").addEventListener("click", exportToExcel);
  document.getElementById("btn-export-pdf").addEventListener("click", exportToPdf);

  document.getElementById("btn-refresh-system").addEventListener("click", async () => {
    APP.cache = {};
    await bootstrapData();
    renderSupportDiagnostics();
  });

  window.addEventListener("resize", () => {
    if (APP.activeView === "estadisticas") renderStatsChart();
    if (APP.activeView === "mapa") {
      APP.timelineWidth = 0;
      syncMapPixelRatios();
      refreshCanvasMetrics();
      drawTimeline24h();
    }
  });
}

// ---------------- Arranque General ----------------

async function bootstrapData() {
  atlas.loading = true;
  const [cfgRes, healthRes, manRes, cromaRes, tlsRes, osm] = await Promise.all([
    fetch("/api/config"),
    fetch("/api/health"),
    fetch("/api/sumo/manifest"),
    fetch("/api/croma").catch(() => null),
    fetch("/api/sumo/tls").catch(() => null),
    fetch("/api/osm").then((response) => response.ok ? response.json() : null).catch(() => null),
  ]);

  APP.config = await cfgRes.json();
  APP.health = await healthRes.json();
  const manJson = await manRes.json();
  APP.manifest = manJson.scenarios || [];
  APP.slots = APP.config.scenario_slots || [];
  if (cromaRes && cromaRes.ok) {
    APP.croma = await cromaRes.json();
  }
  if (tlsRes && tlsRes.ok) {
    const tlsJson = await tlsRes.json();
    APP.tlsLights = (tlsJson.lights || []).map((tl) => ({
      ...tl,
      mx: lonToMercX(tl.lon),
      my: latToMercY(tl.lat),
    }));
  }

  hydrateConfigUI();
  drawAtlasRoads(osm);
  updateLegend();
  populateScenarioDropdowns();
  renderInicio();
  renderSupportDiagnostics();

  await Promise.all(
    APP.manifest.map((m) =>
      loadScenarioData(m.id).catch((err) => {
        console.warn("No se pudo precargar escenario", m.id, err);
      })
    )
  );

  atlas.loading = false;
  renderInicio();
  await setCompareMode(APP.activeCompareMode);
  if (APP.activeView === "estadisticas") {
    renderStatsView();
  }
}

async function main() {
  bindEvents();
  await bootstrapData();
  const initialHash = (window.location.hash || "").replace(/^#/, "");
  showView(["inicio", "mapa", "estadisticas", "soporte"].includes(initialHash) ? initialHash : "inicio", false);
  requestAnimationFrame(loop);
}

main();
