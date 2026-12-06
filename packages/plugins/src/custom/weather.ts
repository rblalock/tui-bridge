import { inflateSync } from "node:zlib";
import {
  definePlugin,
  openExternalUrl,
  type CustomWidget,
  type HostRow,
  type PixelCanvas,
  type PluginCollectResult,
  type PluginContext,
} from "@tui-bridge/sdk";

interface ResolvedSpot {
  label: string;
  lat: number;
  lon: number;
  timezone: string;
}

interface NoaaStation {
  id: string;
  name: string;
  lat: number;
  lng: number;
  distanceKm: number;
}

interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const spotCache = new Map<string, ResolvedSpot>();
const noaaStationCache = new Map<string, NoaaStation | null>();
let cachedNoaaCatalog: Array<{ id: string; name: string; lat: number; lng: number }> | null = null;
let lastRadarSweepDeg = 32;

const WMO_LABELS: Record<number, string> = {
  0: "Clear Sky",
  1: "Mostly Clear",
  2: "Partly Cloudy",
  3: "Overcast",
  45: "Fog",
  48: "Rime Fog",
  51: "Light Drizzle",
  53: "Drizzle",
  55: "Heavy Drizzle",
  61: "Light Rain",
  63: "Rain",
  65: "Heavy Rain",
  71: "Light Snow",
  73: "Snow",
  75: "Heavy Snow",
  80: "Rain Showers",
  81: "Mod. Showers",
  82: "Heavy Showers",
  95: "Thunderstorm",
  96: "T-Storm + Hail",
  99: "Severe T-Storm",
};

const COMPASS_16 = [
  "N",
  "NNE",
  "NE",
  "ENE",
  "E",
  "ESE",
  "SE",
  "SSE",
  "S",
  "SSW",
  "SW",
  "WSW",
  "W",
  "WNW",
  "NW",
  "NNW",
] as const;

export function degreesToCompass(deg: number | null | undefined): string {
  if (typeof deg !== "number" || !Number.isFinite(deg)) return "—";
  const idx = Math.round((((deg % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS_16[idx] ?? "N";
}

const WMO_ICONS: Record<number, string> = {
  0: "☀",
  1: "☀",
  2: "◐",
  3: "☁",
  45: "≡",
  48: "≡",
  51: "☂",
  53: "☂",
  55: "☂",
  61: "☂",
  63: "☂",
  65: "☂",
  71: "❄",
  73: "❄",
  75: "❄",
  80: "☂",
  81: "☂",
  82: "⚡",
  95: "⚡",
  96: "⚡",
  99: "⚡",
};

function wmoIcon(code: number | null | undefined): string {
  if (typeof code !== "number") return "•";
  return WMO_ICONS[code] ?? "•";
}

function formatHourShort(hour24: number): string {
  const h = ((hour24 % 24) + 24) % 24;
  if (h === 0) return "12a";
  if (h < 12) return `${h}a`;
  if (h === 12) return "12p";
  return `${h - 12}p`;
}

function formatHourClock(hour24: number): string {
  const h = ((hour24 % 24) + 24) % 24;
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:00 ${ampm}`;
}

function wmoDescription(code: number | null | undefined): string {
  if (typeof code !== "number") return "Unknown";
  return WMO_LABELS[code] ?? `Code ${code}`;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function formatClockTime(rawIsoOrNoaa: string): string {
  // Accepts "2026-12-06T06:58" or "2026-12-06 06:28"
  const m = rawIsoOrNoaa.match(/(\d{2}):(\d{2})/);
  if (!m) return rawIsoOrNoaa;
  const h24 = Number(m[1]);
  const min = m[2]!;
  const ampm = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${min} ${ampm}`;
}

function formatCountdown(mins: number): string {
  if (mins <= 1) return "now";
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  if (h === 0) return `${m}m`;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function parseLocalMinutes(dateStr: string): number | null {
  // "YYYY-MM-DD HH:MM" or "YYYY-MM-DDTHH:MM"
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) / 60_000;
}

/**
 * NOAA Subordinate tide stations only return High/Low (`interval=hilo`) predictions.
 * Synthesize a smooth astronomical half-cosine 24-hour curve from consecutive Hi/Lo points
 * so every coastal station gets a live tide wave + interpolated current height.
 */
export function synthesizeHourlyTidesFromHilo(
  hilo: readonly { t: string; v: string; type: "H" | "L" }[],
  todayDateStr: string,
): number[] {
  const pts = hilo
    .map((p) => ({ m: parseLocalMinutes(p.t), v: Number(p.v) }))
    .filter((p): p is { m: number; v: number } => p.m !== null && Number.isFinite(p.v))
    .sort((a, b) => a.m - b.m);
  if (pts.length < 2) return [];

  const dayStart = parseLocalMinutes(`${todayDateStr} 00:00`);
  if (dayStart === null) return [];

  // Extrapolate one synthetic mirror point before first and after last if needed (semi-diurnal ~6h12m)
  const HALF_TIDE_MIN = 372;
  const extended = [...pts];
  const first = pts[0]!;
  const second = pts[1]!;
  if (first.m > dayStart) {
    extended.unshift({ m: first.m - Math.max(240, second.m - first.m || HALF_TIDE_MIN), v: second.v });
  }
  const last = pts[pts.length - 1]!;
  const prev = pts[pts.length - 2]!;
  if (last.m < dayStart + 23 * 60) {
    extended.push({ m: last.m + Math.max(240, last.m - prev.m || HALF_TIDE_MIN), v: prev.v });
  }

  const out: number[] = [];
  for (let h = 0; h < 24; h++) {
    const t = dayStart + h * 60;
    let left = extended[0]!;
    let right = extended[extended.length - 1]!;
    for (let i = 0; i < extended.length - 1; i++) {
      const a = extended[i]!;
      const b = extended[i + 1]!;
      if (t >= a.m && t <= b.m) {
        left = a;
        right = b;
        break;
      }
    }
    const span = Math.max(1, right.m - left.m);
    const u = Math.max(0, Math.min(1, (t - left.m) / span));
    const cosWave = (1 - Math.cos(Math.PI * u)) / 2;
    out.push(left.v + (right.v - left.v) * cosWave);
  }
  return out;
}

function nowInTimeZoneParts(timezone: string): { dateStr: string; minutesEpoch: number; hourIndex: number } {
  const now = new Date();
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
    const y = Number(parts["year"]);
    const mo = Number(parts["month"]);
    const d = Number(parts["day"]);
    const h = Number(parts["hour"]) % 24;
    const mi = Number(parts["minute"]);
    const dateStr = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    return {
      dateStr,
      minutesEpoch: Date.UTC(y, mo - 1, d, h, mi) / 60_000,
      hourIndex: h + mi / 60,
    };
  } catch {
    const iso = now.toISOString();
    return {
      dateStr: iso.slice(0, 10),
      minutesEpoch: Date.now() / 60_000,
      hourIndex: now.getUTCHours() + now.getUTCMinutes() / 60,
    };
  }
}

/**
 * Pure-Node zero-dependency PNG decoder supporting RGBA (6), RGB (2), Indexed+tRNS (3),
 * and Grayscale (0/4) — used to decode RainViewer precipitation radar tiles.
 */
export function decodePngRgba(buf: Buffer): DecodedPng | null {
  if (buf.length < 33) return null;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }

  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;
    const data = buf.subarray(dataStart, dataEnd);
    if (type === "IHDR" && len >= 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || idatChunks.length === 0) return null;

  const bpp =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 3 || colorType === 0 ? 1 : 0;
  if (bpp === 0) return null;

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const stride = width * bpp;
  if (inflated.length < height * (stride + 1)) return null;

  const recon = new Uint8Array(height * stride);
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const inRow = y * (stride + 1);
    const filter = inflated[inRow]!;
    const outRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const raw = inflated[inRow + 1 + x]!;
      const left = x >= bpp ? recon[outRow + x - bpp]! : 0;
      const up = y > 0 ? recon[outRow - stride + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? recon[outRow - stride + x - bpp]! : 0;
      let val = raw;
      if (filter === 1) val = (raw + left) & 0xff;
      else if (filter === 2) val = (raw + up) & 0xff;
      else if (filter === 3) val = (raw + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (raw + paeth(left, up, upLeft)) & 0xff;
      recon[outRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const dst = i * 4;
    if (colorType === 6) {
      rgba[dst] = recon[dst]!;
      rgba[dst + 1] = recon[dst + 1]!;
      rgba[dst + 2] = recon[dst + 2]!;
      rgba[dst + 3] = recon[dst + 3]!;
    } else if (colorType === 2) {
      const src = i * 3;
      rgba[dst] = recon[src]!;
      rgba[dst + 1] = recon[src + 1]!;
      rgba[dst + 2] = recon[src + 2]!;
      rgba[dst + 3] = 255;
    } else if (colorType === 3 && palette) {
      const idx = recon[i]!;
      const pOff = idx * 3;
      rgba[dst] = palette[pOff] ?? 0;
      rgba[dst + 1] = palette[pOff + 1] ?? 0;
      rgba[dst + 2] = palette[pOff + 2] ?? 0;
      rgba[dst + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    } else if (colorType === 4) {
      const src = i * 2;
      const g = recon[src]!;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = recon[src + 1]!;
    } else {
      const g = recon[i]!;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function latLonToTileFloat(lat: number, lon: number, zoom: number): { fx: number; fy: number } {
  const n = 2 ** zoom;
  const fx = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const fy = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { fx, fy };
}

async function resolveSpot(cfg: Record<string, unknown>): Promise<ResolvedSpot | null> {
  const latRaw = typeof cfg["lat"] === "number" ? cfg["lat"] : Number(cfg["lat"]);
  const lonRaw = typeof cfg["lon"] === "number" ? cfg["lon"] : Number(cfg["lon"]);
  const spotStr = String(cfg["spot"] ?? cfg["location"] ?? "").trim();

  if (Number.isFinite(latRaw) && Number.isFinite(lonRaw) && (latRaw !== 0 || lonRaw !== 0)) {
    return {
      label: spotStr || `${latRaw.toFixed(2)}, ${lonRaw.toFixed(2)}`,
      lat: latRaw,
      lon: lonRaw,
      timezone: String(cfg["timezone"] || "auto"),
    };
  }
  if (!spotStr) return null;

  const cached = spotCache.get(spotStr.toLowerCase());
  if (cached) return cached;

  // Support "Jupiter, FL" -> query "Jupiter" and score by state/admin1 match
  const [rawCity, rawQualifier] = spotStr.split(",").map((s) => s.trim());
  const queryName = rawCity || spotStr;
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(queryName)}&count=10&language=en&format=json`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
  if (!resp.ok) throw new Error(`Geocoding HTTP ${resp.status}`);
  const data = (await resp.json()) as {
    results?: Array<{
      name: string;
      admin1?: string;
      country_code?: string;
      latitude: number;
      longitude: number;
      timezone?: string;
    }>;
  };
  const results = data.results ?? [];
  if (results.length === 0) throw new Error(`Could not resolve weather spot "${spotStr}"`);

  const US_STATES: Record<string, string> = {
    AL: "alabama", AK: "alaska", AZ: "arizona", AR: "arkansas", CA: "california",
    CO: "colorado", CT: "connecticut", DE: "delaware", FL: "florida", GA: "georgia",
    HI: "hawaii", ID: "idaho", IL: "illinois", IN: "indiana", IA: "iowa",
    KS: "kansas", KY: "kentucky", LA: "louisiana", ME: "maine", MD: "maryland",
    MA: "massachusetts", MI: "michigan", MN: "minnesota", MS: "mississippi", MO: "missouri",
    MT: "montana", NE: "nebraska", NV: "nevada", NH: "new hampshire", NJ: "new jersey",
    NM: "new mexico", NY: "new york", NC: "north carolina", ND: "north dakota", OH: "ohio",
    OK: "oklahoma", OR: "oregon", PA: "pennsylvania", RI: "rhode island", SC: "south carolina",
    SD: "south dakota", TN: "tennessee", TX: "texas", UT: "utah", VT: "vermont",
    VA: "virginia", WA: "washington", WV: "west virginia", WI: "wisconsin", WY: "wyoming",
    DC: "district of columbia",
  };

  let picked = results[0]!;
  if (rawQualifier) {
    const qUp = rawQualifier.toUpperCase();
    const expanded = US_STATES[qUp] ?? rawQualifier.toLowerCase();
    const match = results.find(
      (r) =>
        (r.admin1 && r.admin1.toLowerCase().includes(expanded)) ||
        (r.country_code && r.country_code.toUpperCase() === qUp),
    );
    if (match) picked = match;
  }

  const resolved: ResolvedSpot = {
    label: rawQualifier ? `${picked.name}, ${rawQualifier}` : picked.admin1 ? `${picked.name}, ${picked.admin1}` : picked.name,
    lat: picked.latitude,
    lon: picked.longitude,
    timezone: String(cfg["timezone"] || picked.timezone || "auto"),
  };
  spotCache.set(spotStr.toLowerCase(), resolved);
  return resolved;
}

async function findNearestNoaaStation(lat: number, lon: number, explicitId?: string): Promise<NoaaStation | null> {
  const cacheKey = explicitId ? `id:${explicitId}` : `${lat.toFixed(2)},${lon.toFixed(2)}`;
  if (noaaStationCache.has(cacheKey)) return noaaStationCache.get(cacheKey) ?? null;

  try {
    if (!cachedNoaaCatalog) {
      const resp = await fetch(
        "https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions",
        { signal: AbortSignal.timeout(8000) },
      );
      if (!resp.ok) {
        return explicitId ? { id: explicitId, name: `NOAA #${explicitId}`, lat, lng: lon, distanceKm: 0 } : null;
      }
      const data = (await resp.json()) as {
        stations?: Array<{ id: string; name: string; lat: number; lng: number }>;
      };
      cachedNoaaCatalog = (data.stations ?? []).filter(
        (s) => typeof s.lat === "number" && typeof s.lng === "number",
      );
    }

    if (explicitId) {
      const exact = cachedNoaaCatalog.find((s) => s.id === explicitId);
      const result: NoaaStation = exact
        ? { id: exact.id, name: exact.name, lat: exact.lat, lng: exact.lng, distanceKm: haversineKm(lat, lon, exact.lat, exact.lng) }
        : { id: explicitId, name: `NOAA #${explicitId}`, lat, lng: lon, distanceKm: 0 };
      noaaStationCache.set(cacheKey, result);
      return result;
    }

    let best: NoaaStation | null = null;
    for (const s of cachedNoaaCatalog) {
      const d = haversineKm(lat, lon, s.lat, s.lng);
      if (!best || d < best.distanceKm) {
        best = { id: s.id, name: s.name, lat: s.lat, lng: s.lng, distanceKm: d };
      }
    }
    // Only auto-attach a NOAA tide station within 80 km (~50 miles) of the coast
    const result = best && best.distanceKm <= 80 ? best : null;
    noaaStationCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

async function fetchRadarCanvas(
  spot: ResolvedSpot,
  zoom: number,
  windDeg?: number,
  windMph?: number,
): Promise<{ canvas: PixelCanvas; frameTime: string; echoPct: number } | null> {
  try {
    const metaResp = await fetch("https://api.rainviewer.com/public/weather-maps.json", {
      signal: AbortSignal.timeout(5000),
    });
    if (!metaResp.ok) return null;
    const meta = (await metaResp.json()) as {
      host?: string;
      radar?: { past?: Array<{ time: number; path: string }> };
    };
    const past = meta.radar?.past ?? [];
    const latest = past[past.length - 1];
    if (!latest?.path) return null;

    const host = (meta.host || "https://tilecache.rainviewer.com").replace(/\/$/, "");
    const z = Math.max(4, Math.min(8, zoom));
    const { fx, fy } = latLonToTileFloat(spot.lat, spot.lon, z);
    const tileSize = 256;
    const centerPxX = fx * tileSize;
    const centerPxY = fy * tileSize;

    // Sample a 128x128 pixel window centered on the exact spot -> downsample into 64x64 RGBA canvas
    const outW = 64;
    const outH = 64;
    const sampleSpanPx = 128;
    const startPxX = Math.floor(centerPxX - sampleSpanPx / 2);
    const startPxY = Math.floor(centerPxY - sampleSpanPx / 2);
    const endPxX = startPxX + sampleSpanPx - 1;
    const endPxY = startPxY + sampleSpanPx - 1;

    const minTx = Math.floor(startPxX / tileSize);
    const maxTx = Math.floor(endPxX / tileSize);
    const minTy = Math.floor(startPxY / tileSize);
    const maxTy = Math.floor(endPxY / tileSize);
    const maxCoord = 2 ** z;

    const tileMap = new Map<string, DecodedPng>();
    const fetches: Promise<void>[] = [];
    for (let ty = minTy; ty <= maxTy; ty++) {
      if (ty < 0 || ty >= maxCoord) continue;
      for (let tx = minTx; tx <= maxTx; tx++) {
        const wrapTx = ((tx % maxCoord) + maxCoord) % maxCoord;
        const key = `${tx}:${ty}`;
        const tileUrl = `${host}${latest.path}/256/${z}/${wrapTx}/${ty}/2/1_1.png`;
        fetches.push(
          fetch(tileUrl, { signal: AbortSignal.timeout(5000) })
            .then(async (r) => {
              if (!r.ok) return;
              const decoded = decodePngRgba(Buffer.from(await r.arrayBuffer()));
              if (decoded) tileMap.set(key, decoded);
            })
            .catch(() => {}),
        );
      }
    }
    await Promise.allSettled(fetches);

    const outRgba = new Uint8Array(outW * outH * 4);
    let echoPixels = 0;
    for (let oy = 0; oy < outH; oy++) {
      const worldPy = Math.floor(startPxY + ((oy + 0.5) / outH) * sampleSpanPx);
      const ty = Math.floor(worldPy / tileSize);
      const localY = worldPy - ty * tileSize;
      for (let ox = 0; ox < outW; ox++) {
        const worldPx = Math.floor(startPxX + ((ox + 0.5) / outW) * sampleSpanPx);
        const tx = Math.floor(worldPx / tileSize);
        const localX = worldPx - tx * tileSize;
        const tile = tileMap.get(`${tx}:${ty}`);
        if (!tile) continue;
        const srcIdx = (localY * tile.width + localX) * 4;
        const a = tile.rgba[srcIdx + 3] ?? 0;
        if (a < 18) continue;
        const dstIdx = (oy * outW + ox) * 4;
        outRgba[dstIdx] = tile.rgba[srcIdx]!;
        outRgba[dstIdx + 1] = tile.rgba[srcIdx + 1]!;
        outRgba[dstIdx + 2] = tile.rgba[srcIdx + 2]!;
        outRgba[dstIdx + 3] = Math.min(240, a);
        echoPixels += 1;
      }
    }

    lastRadarSweepDeg = (lastRadarSweepDeg + 29) % 360;
    const echoPct = Math.round((echoPixels / (outW * outH)) * 100);
    const frameTime = new Date(latest.time * 1000).toLocaleTimeString("en-US", {
      timeZone: spot.timezone !== "auto" ? spot.timezone : undefined,
      hour: "numeric",
      minute: "2-digit",
    });

    const approxRadiusMi = Math.round((sampleSpanPx / 2 / tileSize) * (24901 / 2 ** z) * Math.cos((spot.lat * Math.PI) / 180));
    return {
      frameTime,
      echoPct,
      canvas: {
        width: outW,
        height: outH,
        rgbaBase64: Buffer.from(outRgba).toString("base64"),
        caption: echoPct > 0 ? `Precip echoes ${echoPct}% · ~${approxRadiusMi} mi radius` : `Clear radar · ~${approxRadiusMi} mi radius`,
        legend: typeof windDeg === "number" ? `Wind ${degreesToCompass(windDeg)} ${Math.round(windMph ?? 0)} mph` : frameTime,
        radarOverlay: {
          rings: 3,
          windDeg,
          windMph,
          label: spot.label,
          sweepAngleDeg: lastRadarSweepDeg,
        },
      },
    };
  } catch {
    return null;
  }
}

interface WeatherSummaryCache {
  spot: ResolvedSpot;
  updatedAt: number;
  current: Record<string, unknown>;
  tides?: Record<string, unknown>;
  marine?: Record<string, unknown>;
}

let lastWeatherSummary: WeatherSummaryCache | null = null;

function getWeatherConfig(ctx: PluginContext): Record<string, unknown> {
  return ctx.config ?? {};
}

export const weatherPlugin = definePlugin({
  id: "weather",
  name: "Weather, Tides & Radar",
  version: "0.1.0",
  kind: "custom-widget",
  scope: "account",
  description: "Free local weather, wind, NOAA tides, marine swell, and live pixel radar (zero API keys)",
  pollIntervalMs: 180_000,
  detect(ctx) {
    const cfg = getWeatherConfig(ctx);
    const hasSpot = Boolean(String(cfg["spot"] ?? cfg["location"] ?? "").trim());
    const hasCoords = typeof cfg["lat"] === "number" && typeof cfg["lon"] === "number";
    return hasSpot || hasCoords;
  },
  async collect(ctx): Promise<PluginCollectResult> {
    const cfg = getWeatherConfig(ctx);
    const units = String(cfg["units"] || "imperial").toLowerCase() === "metric" ? "metric" : "imperial";
    const tempUnit = units === "metric" ? "celsius" : "fahrenheit";
    const tempSym = units === "metric" ? "°C" : "°F";
    const windUnit = units === "metric" ? "kmh" : "mph";
    const windSym = units === "metric" ? "km/h" : "mph";
    const lenUnit = units === "metric" ? "metric" : "imperial";
    const heightSym = units === "metric" ? "m" : "ft";
    const radarZoom = typeof cfg["radar_zoom"] === "number" ? cfg["radar_zoom"] : 7;

    try {
      const spot = await resolveSpot(cfg);
      if (!spot) {
        return {
          customWidgets: [
            {
              id: "weather-conditions",
              pluginId: "weather",
              title: "WEATHER",
              priority: 10,
              error: 'Configure [weather] spot = "Jupiter, FL" in config.toml',
            },
          ],
        };
      }

      const explicitStation = typeof cfg["station"] === "string" && cfg["station"].trim() ? cfg["station"].trim() : undefined;
      const station = await findNearestNoaaStation(spot.lat, spot.lon, explicitStation);
      const tzParam = encodeURIComponent(spot.timezone || "auto");
      const forecastUrl =
        `https://api.open-meteo.com/v1/forecast?latitude=${spot.lat}&longitude=${spot.lon}` +
        `&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m,weather_code,uv_index,precipitation` +
        `&hourly=temperature_2m,precipitation_probability,wind_speed_10m` +
        `&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,uv_index_max` +
        `&temperature_unit=${tempUnit}&wind_speed_unit=${windUnit}&timezone=${tzParam}&forecast_days=5`;

      const marineLat = station ? station.lat : spot.lat;
      const marineLon = station ? station.lng : spot.lon;
      const marineUrl =
        `https://marine-api.open-meteo.com/v1/marine?latitude=${marineLat}&longitude=${marineLon}` +
        `&current=wave_height,wave_direction,wave_period,sea_surface_temperature` +
        `&length_unit=${lenUnit}&temperature_unit=${tempUnit}&timezone=${tzParam}`;

      const [forecastResp, marineResp] = await Promise.all([
        fetch(forecastUrl, { signal: AbortSignal.timeout(7000) }),
        fetch(marineUrl, { signal: AbortSignal.timeout(5000) }).catch(() => null),
      ]);

      if (!forecastResp.ok) throw new Error(`Open-Meteo HTTP ${forecastResp.status}`);
      const fc = (await forecastResp.json()) as {
        timezone?: string;
        current?: {
          time?: string;
          temperature_2m?: number;
          apparent_temperature?: number;
          relative_humidity_2m?: number;
          wind_speed_10m?: number;
          wind_direction_10m?: number;
          wind_gusts_10m?: number;
          weather_code?: number;
          uv_index?: number;
        };
        hourly?: {
          time?: string[];
          temperature_2m?: number[];
          precipitation_probability?: number[];
          wind_speed_10m?: number[];
        };
        daily?: {
          time?: string[];
          weather_code?: number[];
          temperature_2m_max?: number[];
          temperature_2m_min?: number[];
          precipitation_probability_max?: number[];
          sunrise?: string[];
          sunset?: string[];
          uv_index_max?: number[];
        };
      };

      const resolvedTz = fc.timezone || spot.timezone || "UTC";
      spot.timezone = resolvedTz;
      const cur = fc.current ?? {};
      const nowParts = nowInTimeZoneParts(resolvedTz);

      // Fetch NOAA tides (Hi/Lo + hourly 24h series) and live RainViewer radar in parallel
      const noaaUnits = units === "metric" ? "metric" : "english";
      const [hiloResp, hourlyTideResp, radarRes] = await Promise.all([
        station
          ? fetch(
              `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?date=today&range=36&station=${encodeURIComponent(station.id)}&product=predictions&datum=MLLW&time_zone=lst_ldt&interval=hilo&units=${noaaUnits}&format=json`,
              { signal: AbortSignal.timeout(6000) },
            ).catch(() => null)
          : Promise.resolve(null),
        station
          ? fetch(
              `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?date=today&station=${encodeURIComponent(station.id)}&product=predictions&datum=MLLW&time_zone=lst_ldt&interval=h&units=${noaaUnits}&format=json`,
              { signal: AbortSignal.timeout(6000) },
            ).catch(() => null)
          : Promise.resolve(null),
        fetchRadarCanvas(spot, radarZoom, cur.wind_direction_10m, cur.wind_speed_10m),
      ]);

      // Parse marine data
      interface MarineCurrent {
        wave_height?: number | null;
        wave_direction?: number | null;
        wave_period?: number | null;
        sea_surface_temperature?: number | null;
      }
      let marineCur: MarineCurrent | null = null;
      if (marineResp && marineResp.ok) {
        try {
          const mJson = (await marineResp.json()) as { current?: MarineCurrent };
          if (mJson.current && (mJson.current.wave_height !== null || mJson.current.sea_surface_temperature !== null)) {
            marineCur = mJson.current;
          }
        } catch {
          // inland spot or malformed response
        }
      }

      // ── CARD 1: CONDITIONS & WIND ──────────────────────────────────────────
      const tempVal = typeof cur.temperature_2m === "number" ? Math.round(cur.temperature_2m) : null;
      const feelsVal = typeof cur.apparent_temperature === "number" ? Math.round(cur.apparent_temperature) : null;
      const windSpeed = typeof cur.wind_speed_10m === "number" ? Math.round(cur.wind_speed_10m) : null;
      const windGusts = typeof cur.wind_gusts_10m === "number" ? Math.round(cur.wind_gusts_10m) : null;
      const windDir = degreesToCompass(cur.wind_direction_10m);
      const uv = typeof cur.uv_index === "number" ? cur.uv_index : null;
      const sunrise = fc.daily?.sunrise?.[0] ? formatClockTime(fc.daily.sunrise[0]!) : "—";
      const sunset = fc.daily?.sunset?.[0] ? formatClockTime(fc.daily.sunset[0]!) : "—";
      const todayHi = typeof fc.daily?.temperature_2m_max?.[0] === "number" ? Math.round(fc.daily.temperature_2m_max[0]!) : null;
      const todayLo = typeof fc.daily?.temperature_2m_min?.[0] === "number" ? Math.round(fc.daily.temperature_2m_min[0]!) : null;

      // 24h temperature curve for Today
      const todayTemps = (fc.hourly?.temperature_2m ?? []).slice(0, 24).filter((v): v is number => typeof v === "number");
      const tempMinCurve = todayTemps.length > 0 ? Math.min(...todayTemps) - 2 : 50;
      const tempMaxCurve = todayTemps.length > 0 ? Math.max(...todayTemps) + 2 : 95;
      const windCap = units === "metric" ? 50 : 30;
      const condMeters: NonNullable<CustomWidget["meters"]> = [];
      if (todayTemps.length >= 6) {
        condMeters.push({
          label: "TODAY'S TEMP",
          valueText:
            todayHi !== null && todayLo !== null
              ? `Hi ${todayHi}${tempSym} · Lo ${todayLo}${tempSym}`
              : `${tempVal ?? "—"}${tempSym}`,
          fraction: 0.5,
          tone: "warn",
          hideBar: true,
          history: todayTemps,
          historyMin: tempMinCurve,
          historyMax: tempMaxCurve,
          nowIndex: Math.min(todayTemps.length - 1, Math.round(nowParts.hourIndex)),
          curveRows: 4,
          axisLabels: ["12a", "4a", "8a", "12p", "4p", "8p", "11p"],
        });
      }
      if (windSpeed !== null) {
        condMeters.push({
          label: `WIND · ${windSpeed} ${windSym} ${windDir}`,
          valueText: windGusts !== null ? `gusts ${windGusts} ${windSym}` : windDir,
          fraction: Math.min(1, windSpeed / windCap),
          tone: windSpeed >= (units === "metric" ? 32 : 20) ? "warn" : "accent",
        });
      }

      const forecastRows: HostRow[] = [];
      const dayTimes = fc.daily?.time ?? [];
      for (let i = 0; i < Math.min(5, dayTimes.length); i++) {
        const dStr = dayTimes[i]!;
        const dayName =
          i === 0
            ? "Today"
            : new Date(`${dStr}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
        const hi = Math.round(fc.daily?.temperature_2m_max?.[i] ?? 0);
        const lo = Math.round(fc.daily?.temperature_2m_min?.[i] ?? 0);
        const rain = fc.daily?.precipitation_probability_max?.[i] ?? 0;
        const code = fc.daily?.weather_code?.[i];
        const cond = wmoDescription(code);
        forecastRows.push({
          id: `day-${dStr}`,
          primary: `${wmoIcon(code)} ${dayName.padEnd(5)} ${cond}`,
          right: `${rain >= 10 ? `${rain}% · ` : ""}${hi}° / ${lo}°`,
          tone: rain >= 60 ? "warn" : i === 0 ? "accent" : "normal",
        });
      }

      const defaultTab = typeof cfg["tab"] === "string" && cfg["tab"].trim() ? cfg["tab"].trim().toLowerCase() : "weather";
      const windyUrl = `https://www.windy.com/${spot.lat.toFixed(3)}/${spot.lon.toFixed(3)}?radar,${spot.lat.toFixed(3)},${spot.lon.toFixed(3)},9`;
      const conditionsWidget: CustomWidget = {
        id: "weather-conditions",
        pluginId: "weather",
        title: "CONDITIONS & WIND",
        subtitle: spot.label,
        defaultTab,
        priority: 10,
        meters: condMeters.length > 0 ? condMeters : undefined,
        keyValues: [
          {
            label: "",
            value: `${wmoIcon(cur.weather_code)} ${tempVal !== null ? `${tempVal}${tempSym}` : "—"} · ${wmoDescription(cur.weather_code)}`,
            layout: "hero",
          },
          {
            label: "",
            value: `Feels ${feelsVal !== null ? `${feelsVal}${tempSym}` : "—"}  ·  RH ${cur.relative_humidity_2m ?? "—"}%  ·  UV ${uv !== null ? uv.toFixed(1) : "—"}`,
            layout: "subline",
            tone: "muted",
          },
          { label: "Sun", value: `↑ ${sunrise}  ·  ↓ ${sunset}`, tone: "muted" },
          { label: "", value: "", layout: "divider" },
          { label: "5-DAY FORECAST", value: tempSym, layout: "heading", tone: "muted" },
        ],
        rows: forecastRows,
      };

      // ── CARD 2: TIDES & MARINE ─────────────────────────────────────────────
      const tideRows: HostRow[] = [];
      let tideMeter: CustomWidget["meters"] = undefined;
      let tideStateSummary: Record<string, unknown> | undefined;

      let hiloPreds: Array<{ t: string; v: string; type: "H" | "L" }> = [];
      if (hiloResp && hiloResp.ok) {
        const j = (await hiloResp.json()) as { predictions?: typeof hiloPreds };
        hiloPreds = j.predictions ?? [];
      }

      let hourlyPreds: Array<{ t: string; v: string }> = [];
      if (hourlyTideResp && hourlyTideResp.ok) {
        const j = (await hourlyTideResp.json()) as { predictions?: typeof hourlyPreds };
        hourlyPreds = j.predictions ?? [];
      }

      const hourlyVals =
        hourlyPreds.length >= 6
          ? hourlyPreds.map((p) => Number(p.v)).filter((n) => Number.isFinite(n))
          : synthesizeHourlyTidesFromHilo(hiloPreds, nowParts.dateStr);

      const stationUrl = station
        ? `https://tidesandcurrents.noaa.gov/noaatidepredictions.html?id=${encodeURIComponent(station.id)}`
        : windyUrl;

      if (hourlyVals.length >= 6) {
        const vals = hourlyVals;
        const minH = Math.min(...vals);
        const maxH = Math.max(...vals);
        const nowIdxFloat = Math.max(0, Math.min(vals.length - 1, nowParts.hourIndex));
        const i0 = Math.floor(nowIdxFloat);
        const i1 = Math.min(vals.length - 1, i0 + 1);
        const frac = nowIdxFloat - i0;
        const currentFt = (vals[i0] ?? 0) * (1 - frac) + (vals[i1] ?? vals[i0] ?? 0) * frac;
        const slope = (vals[Math.min(vals.length - 1, i0 + 1)] ?? currentFt) - (vals[Math.max(0, i0 - 1)] ?? currentFt);
        const rising = slope >= 0;

        // Next High/Low shown as exact clock time (e.g. "High at 6:28 PM")
        const nextEvent = hiloPreds.find((p) => {
          const pm = parseLocalMinutes(p.t);
          return pm !== null && pm >= nowParts.minutesEpoch;
        });
        const nextStr = nextEvent
          ? `${nextEvent.type === "H" ? "High" : "Low"} at ${formatClockTime(nextEvent.t)}`
          : "";

        tideMeter = [
          {
            label: rising ? "RISING ↗" : "FALLING ↘",
            valueText: `${currentFt.toFixed(2)} ${heightSym}${nextStr ? ` · ${nextStr}` : ""}`,
            fraction: maxH > minH ? (currentFt - minH) / (maxH - minH) : 0.5,
            tone: "accent",
            hideBar: true,
            history: vals,
            historyMin: minH - 0.15,
            historyMax: maxH + 0.15,
            nowIndex: Math.round(nowIdxFloat),
            curveRows: 5,
            axisLabels: ["12a", "4a", "8a", "12p", "4p", "8p", "11p"],
          },
        ];

        // Concise hourly tide lookahead (next 6 hours)
        const startH = Math.min(vals.length - 1, Math.floor(nowParts.hourIndex));
        for (let offset = 0; offset < 6 && startH + offset < vals.length; offset++) {
          const h = startH + offset;
          const v = vals[h]!;
          const prevV = vals[Math.max(0, h - 1)] ?? v;
          const nextV = vals[Math.min(vals.length - 1, h + 1)] ?? v;
          const arrow = nextV > prevV + 0.04 ? "↗" : nextV < prevV - 0.04 ? "↘" : "•";
          const timeLbl = (offset === 0 ? "Now" : formatHourClock(h)).padEnd(8);
          tideRows.push({
            id: `tide-hr-${h}`,
            primary: `${timeLbl}  ${arrow}`,
            right: `${v.toFixed(2)} ${heightSym}`,
            tone: offset === 0 ? "accent" : "normal",
            actions: [
              {
                id: "open_url",
                pluginId: "weather",
                label: "Open NOAA Tides",
                args: { url: stationUrl },
              },
            ],
          });
        }

        tideStateSummary = {
          station: station?.name,
          stationId: station?.id,
          currentHeight: Number(currentFt.toFixed(2)),
          unit: heightSym,
          trend: rising ? "rising" : "falling",
          nextEvent: nextEvent ? { type: nextEvent.type, time: nextEvent.t, height: Number(nextEvent.v) } : null,
        };
      }

      // Today's High/Low turning points + Ocean swell/water in clean, non-repeating KVs
      const tideKvs: NonNullable<CustomWidget["keyValues"]> = [];
      if (marineCur) {
        if (typeof marineCur.wave_height === "number") {
          const per = typeof marineCur.wave_period === "number" ? ` @ ${marineCur.wave_period.toFixed(1)}s` : "";
          const dir =
            typeof marineCur.wave_direction === "number" ? ` ${degreesToCompass(marineCur.wave_direction)}` : "";
          tideKvs.push({
            label: "Swell",
            value: `${marineCur.wave_height.toFixed(1)} ${heightSym}${per}${dir}`,
            tone: marineCur.wave_height >= 5 ? "warn" : "accent",
          });
        }
        if (typeof marineCur.sea_surface_temperature === "number") {
          tideKvs.push({
            label: "Water",
            value: `${marineCur.sea_surface_temperature.toFixed(1)}${tempSym}`,
            tone: "success",
          });
        }
      }

      // Show today's High/Low summary compactly (one line each, no redundant MLLW header)
      const todayHilo = hiloPreds.filter((p) => p.t.startsWith(nowParts.dateStr));
      if (todayHilo.length > 0) {
        if (tideKvs.length > 0) tideKvs.push({ label: "", value: "", layout: "divider" });
        for (const p of todayHilo) {
          const pm = parseLocalMinutes(p.t);
          const isUpcoming = pm !== null && pm >= nowParts.minutesEpoch;
          tideKvs.push({
            label: `${p.type === "H" ? "▲ High" : "▼ Low "}  ${formatClockTime(p.t)}`,
            value: `${Number(p.v).toFixed(2)} ${heightSym}`,
            tone: isUpcoming ? "accent" : "muted",
          });
        }
      } else if (!station) {
        tideKvs.push({
          label: "Tides",
          value: "No NOAA coastal station within 50 mi",
          tone: "muted",
        });
      }

      if (tideRows.length > 0) {
        tideKvs.push({ label: "", value: "", layout: "divider" });
        tideKvs.push({ label: "HOURLY TIDES", value: heightSym, layout: "heading", tone: "muted" });
      }

      const shortStation = station ? station.name.split(",")[0]!.trim() : spot.label;
      const tidesWidget: CustomWidget = {
        id: "weather-tides",
        pluginId: "weather",
        title: "TIDES & MARINE",
        subtitle: shortStation,
        defaultTab,
        priority: 20,
        meters: tideMeter,
        keyValues: tideKvs,
        rows: tideRows,
      };

      // ── CARD 3: LIVE RADAR ─────────────────────────────────────────────────
      // Next 5 hours precip probabilities with hour labels (e.g. "2p 1% · 3p 4%")
      const hourlyTimes = fc.hourly?.time ?? [];
      const hourlyRain = fc.hourly?.precipitation_probability ?? [];
      const startHourIdx = Math.max(0, Math.floor(nowParts.hourIndex));
      const nextRainParts: string[] = [];
      let peakRain6h = 0;
      for (let h = 0; h < 4 && startHourIdx + h < hourlyTimes.length; h++) {
        const rp = hourlyRain[startHourIdx + h] ?? 0;
        if (rp > peakRain6h) peakRain6h = rp;
        nextRainParts.push(`${formatHourShort(startHourIdx + h)} ${rp}%`);
      }

      const radarWidget: CustomWidget = {
        id: "weather-radar",
        pluginId: "weather",
        title: "LIVE RADAR",
        subtitle: radarRes ? `RainViewer · ${radarRes.frameTime}` : "RainViewer",
        defaultTab,
        priority: 30,
        canvas: radarRes?.canvas,
        keyValues: [
          {
            label: "Rain",
            value: nextRainParts.length > 0 ? nextRainParts.join(" · ") : "—",
            tone: peakRain6h >= 50 ? "warn" : "muted",
          },
        ],
        rows: [
          {
            id: "open-windy",
            primary: "↗ Windy Interactive Radar",
            right: spot.label,
            tone: "accent",
            actions: [
              {
                id: "open_url",
                pluginId: "weather",
                label: "Open Windy Radar",
                args: { url: windyUrl },
              },
            ],
          },
          ...(station
            ? [
                {
                  id: "open-noaa",
                  primary: `↗ NOAA Tide Chart (${shortStation})`,
                  right: `#${station.id}`,
                  tone: "normal" as const,
                  actions: [
                    {
                      id: "open_url",
                      pluginId: "weather",
                      label: "Open NOAA Tides",
                      args: { url: stationUrl },
                    },
                  ],
                },
              ]
            : []),
        ],
      };

      lastWeatherSummary = {
        spot,
        updatedAt: Date.now(),
        current: {
          temp: tempVal,
          feelsLike: feelsVal,
          unit: tempSym,
          condition: wmoDescription(cur.weather_code),
          humidityPct: cur.relative_humidity_2m,
          uvIndex: uv,
          windSpeed,
          windGusts,
          windDir,
          windUnit: windSym,
          sunrise,
          sunset,
        },
        tides: tideStateSummary,
        marine: marineCur
          ? {
              waveHeight: marineCur.wave_height,
              wavePeriodSec: marineCur.wave_period,
              waveDirection: degreesToCompass(marineCur.wave_direction),
              waterTemp: marineCur.sea_surface_temperature,
            }
          : undefined,
      };

      return {
        customWidgets: [conditionsWidget, tidesWidget, radarWidget],
      };
    } catch (err) {
      return {
        customWidgets: [
          {
            id: "weather-conditions",
            pluginId: "weather",
            title: "WEATHER",
            priority: 10,
            error: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  },
  actions: {
    open_url: {
      id: "open_url",
      description: "Open interactive weather radar or NOAA tide chart in browser",
      run: async (_ctx, args) => {
        if (typeof args["url"] === "string") return openExternalUrl(args["url"]);
        return { ok: false, message: "Missing URL" };
      },
    },
  },
  mcpTools: [
    {
      name: "summary",
      description: "Current weather, wind, NOAA tides, marine swell, and water temp for the configured spot",
      readOnly: true,
      inputSchema: { type: "object", properties: {} },
      run: async () => lastWeatherSummary ?? { error: "Weather not yet collected" },
    },
  ],
});
