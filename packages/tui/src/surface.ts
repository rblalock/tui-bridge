import type { CustomThemeConfig } from "@tui-bridge/sdk";
import { type Frame, type Rect, setCell, type StyleInput, text, truncate } from "tui";

export type BuiltinThemeName = "omarchy" | "obsidian" | "midnight" | "daylight";
export type BridgeThemeName = BuiltinThemeName | (string & {});

export interface SurfacePalette {
  name: BridgeThemeName;
  label: string;
  bg: number;
  panel: number;
  panelFocus: number;
  raised: number;
  grid: number;
  white: number;
  text: number;
  muted: number;
  faint: number;
  blue: number;
  teal: number;
  green: number;
  amber: number;
  red: number;
  violet: number;
  heatLow: number;
  heatMid: number;
  heatHigh: number;
}

export const PALETTES: Record<BuiltinThemeName, SurfacePalette> = {
  omarchy: {
    name: "omarchy",
    label: "Omarchy",
    bg: 0x000000,
    panel: 0x0c0e13,
    panelFocus: 0x11151d,
    raised: 0x171c26,
    grid: 0x1c212c,
    white: 0xffffff,
    text: 0xededed,
    muted: 0x8f98a8,
    faint: 0x525b6b,
    blue: 0x52a8ff,
    teal: 0x0ac7b4,
    green: 0x62c073,
    amber: 0xffb224,
    red: 0xff6166,
    violet: 0xa78bfa,
    heatLow: 0x10202e,
    heatMid: 0x0ac7b4,
    heatHigh: 0xdcfcf7,
  },
  obsidian: {
    name: "obsidian",
    label: "Obsidian",
    bg: 0x000000,
    panel: 0x0c0e13,
    panelFocus: 0x11151d,
    raised: 0x171c26,
    grid: 0x1c212c,
    white: 0xffffff,
    text: 0xededed,
    muted: 0x8f98a8,
    faint: 0x525b6b,
    blue: 0x52a8ff,
    teal: 0x0ac7b4,
    green: 0x62c073,
    amber: 0xffb224,
    red: 0xff6166,
    violet: 0xa78bfa,
    heatLow: 0x10202e,
    heatMid: 0x0ac7b4,
    heatHigh: 0xdcfcf7,
  },
  midnight: {
    name: "midnight",
    label: "Midnight Ice",
    bg: 0x050b18,
    panel: 0x0b152a,
    panelFocus: 0x101e3b,
    raised: 0x162749,
    grid: 0x1d325c,
    white: 0xf4f9ff,
    text: 0xdbeafe,
    muted: 0x7da2c8,
    faint: 0x456285,
    blue: 0x5cc8ec,
    teal: 0x2fd9c8,
    green: 0x5ee08a,
    amber: 0xffc145,
    red: 0xff6b5a,
    violet: 0xb794f6,
    heatLow: 0x102442,
    heatMid: 0x2fb4e0,
    heatHigh: 0xeaf6ff,
  },
  daylight: {
    name: "daylight",
    label: "Daylight Paper",
    bg: 0xf4f2ed,
    panel: 0xffffff,
    panelFocus: 0xf9fafb,
    raised: 0xeae7df,
    grid: 0xdad6cc,
    white: 0x111318,
    text: 0x23262e,
    muted: 0x616773,
    faint: 0x9197a3,
    blue: 0x0068d6,
    teal: 0x0a8f82,
    green: 0x16803c,
    amber: 0xc97a00,
    red: 0xc62a2f,
    violet: 0x6d3fd4,
    heatLow: 0xe3e8ef,
    heatMid: 0x0068d6,
    heatHigh: 0x0a2540,
  },
};

export const COLORS = PALETTES.obsidian;

const UPPER = 0x2580;
const SMOOTH = 0x1000000;
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

const GLYPHS: Record<string, readonly number[]> = {
  "0": [7, 5, 5, 5, 7],
  "1": [2, 6, 2, 2, 7],
  "2": [7, 1, 7, 4, 7],
  "3": [7, 1, 7, 1, 7],
  "4": [5, 5, 7, 1, 1],
  "5": [7, 4, 7, 1, 7],
  "6": [7, 4, 7, 5, 7],
  "7": [7, 1, 1, 2, 2],
  "8": [7, 5, 7, 5, 7],
  "9": [7, 5, 7, 1, 7],
  B: [6, 5, 6, 5, 6],
  M: [5, 7, 7, 5, 5],
  K: [5, 5, 6, 5, 5],
  G: [7, 4, 5, 5, 7],
  $: [2, 7, 6, 3, 7],
  "%": [5, 1, 2, 4, 5],
};

export function parseHexColor(raw?: string): number | null {
  if (!raw) return null;
  const s = raw.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    const exp = `${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`;
    return Number.parseInt(exp, 16);
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    return Number.parseInt(s, 16);
  }
  return null;
}

export function buildCustomPalette(cfg: CustomThemeConfig): SurfacePalette {
  const baseKey: BuiltinThemeName =
    cfg.base && cfg.base in PALETTES ? cfg.base : "obsidian";
  const base = PALETTES[baseKey];

  const bg = parseHexColor(cfg.bg) ?? base.bg;
  const white = parseHexColor(cfg.white) ?? base.white;
  const text = parseHexColor(cfg.text) ?? base.text;
  const blue = parseHexColor(cfg.blue) ?? base.blue;
  const teal = parseHexColor(cfg.teal) ?? base.teal;
  const green = parseHexColor(cfg.green) ?? base.green;
  const amber = parseHexColor(cfg.amber) ?? base.amber;
  const red = parseHexColor(cfg.red) ?? base.red;
  const violet = parseHexColor(cfg.violet) ?? base.violet;

  // Smartly derive surface layers if the user customized bg/panel without specifying every intermediate tone
  const panel = parseHexColor(cfg.panel) ?? (cfg.bg ? mixColor(bg, text, 0.05) : base.panel);
  const panelFocus =
    parseHexColor(cfg.panelFocus) ?? (cfg.panel || cfg.bg ? mixColor(panel, blue, 0.08) : base.panelFocus);
  const raised =
    parseHexColor(cfg.raised) ?? (cfg.panel || cfg.bg ? mixColor(panel, text, 0.11) : base.raised);
  const grid =
    parseHexColor(cfg.grid) ?? (cfg.panel || cfg.bg ? mixColor(panel, text, 0.16) : base.grid);
  const muted = parseHexColor(cfg.muted) ?? (cfg.text ? mixColor(text, bg, 0.42) : base.muted);
  const faint = parseHexColor(cfg.faint) ?? (cfg.text ? mixColor(text, bg, 0.65) : base.faint);
  const heatLow = parseHexColor(cfg.heatLow) ?? (cfg.bg || cfg.teal ? mixColor(panel, teal, 0.18) : base.heatLow);
  const heatMid = parseHexColor(cfg.heatMid) ?? (cfg.teal ? teal : base.heatMid);
  const heatHigh = parseHexColor(cfg.heatHigh) ?? (cfg.white ? white : base.heatHigh);

  const label =
    cfg.label ||
    cfg.name
      .split("-")
      .map((p) => (p ? p[0]!.toUpperCase() + p.slice(1) : ""))
      .join(" ");

  return {
    name: cfg.name,
    label,
    bg,
    panel,
    panelFocus,
    raised,
    grid,
    white,
    text,
    muted,
    faint,
    blue,
    teal,
    green,
    amber,
    red,
    violet,
    heatLow,
    heatMid,
    heatHigh,
  };
}

export function resolvePalette(
  name: string,
  customThemes?: Record<string, CustomThemeConfig>,
): SurfacePalette {
  const key = name.trim().toLowerCase();
  if (customThemes && customThemes[key]) {
    return buildCustomPalette(customThemes[key]!);
  }
  if (key in PALETTES) {
    return PALETTES[key as BuiltinThemeName];
  }
  return PALETTES.obsidian;
}

export function hexOf(color: number): `#${string}` {
  return `#${(color & 0xffffff).toString(16).padStart(6, "0")}` as `#${string}`;
}

export function mixColor(from: number, to: number, share: number): number {
  const s = share <= 0 ? 0 : share >= 1 ? 1 : share;
  const fr = (from >> 16) & 255;
  const fg = (from >> 8) & 255;
  const fb = from & 255;
  const tr = (to >> 16) & 255;
  const tg = (to >> 8) & 255;
  const tb = to & 255;
  return (
    (Math.round(fr + (tr - fr) * s) << 16) |
    (Math.round(fg + (tg - fg) * s) << 8) |
    Math.round(fb + (tb - fb) * s)
  );
}

export function warmthColor(pal: SurfacePalette, norm: number): number {
  const v = Math.max(0, Math.min(1, norm));
  return v < 0.7
    ? mixColor(pal.heatLow, pal.heatMid, v / 0.7)
    : mixColor(pal.heatMid, pal.heatHigh, (v - 0.7) / 0.3);
}

export interface CurveHoverHit {
  col: number;
  pixelY: number;
  index: number;
  value: number;
  tipX: number;
  tipY: number;
}

export interface HeatmapHoverHit {
  index: number;
  value: number;
  label: string;
}

interface EdgeMark {
  x: number;
  y: number;
  color: number;
  above: number;
}

export class PixelSurface {
  width = 0;
  height = 0;
  palette: SurfacePalette = PALETTES.obsidian;
  private pixels = new Uint32Array(0);
  private edges: EdgeMark[] = [];

  begin(columns: number, rows: number, palette: SurfacePalette = PALETTES.obsidian): void {
    this.palette = palette;
    const w = Math.max(0, columns);
    const h = Math.max(0, rows * 2);
    if (w !== this.width || h !== this.height) {
      this.width = w;
      this.height = h;
      this.pixels = new Uint32Array(w * h);
    }
    this.pixels.fill(palette.bg);
    this.edges.length = 0;
  }

  dot(x: number, y: number, color: number, alpha = 1): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || alpha <= 0) return;
    const at = y * this.width + x;
    if (alpha >= 1) {
      this.pixels[at] = color;
    } else {
      const under = (this.pixels[at] ?? 0) & 0xffffff;
      this.pixels[at] = SMOOTH | mixColor(under, color, alpha);
    }
  }

  block(left: number, top: number, right: number, bottom: number, color: number): void {
    const x0 = Math.max(0, Math.floor(left));
    const y0 = Math.max(0, Math.floor(top));
    const x1 = Math.min(this.width, Math.floor(right));
    const y1 = Math.min(this.height, Math.floor(bottom));
    for (let y = y0; y < y1; y++) {
      const row = y * this.width;
      for (let x = x0; x < x1; x++) {
        this.pixels[row + x] = color;
      }
    }
  }

  panel(
    rect: Rect,
    options: { bg?: number; topAccent?: number; focused?: boolean } = {},
  ): void {
    if (rect.columns < 2 || rect.rows < 1) return;
    const pal = this.palette;
    const bg = options.bg ?? (options.focused ? pal.panelFocus : pal.panel);
    const left = rect.x;
    const top = rect.y * 2;
    const right = rect.x + rect.columns;
    const bottom = (rect.y + rect.rows) * 2;

    this.block(left, top, right, bottom, bg);

    // 1-pixel chamfered corners back to canvas background
    this.block(left, top, left + 1, top + 1, pal.bg);
    this.block(right - 1, top, right, top + 1, pal.bg);
    this.block(left, bottom - 1, left + 1, bottom, pal.bg);
    this.block(right - 1, bottom - 1, right, bottom, pal.bg);

    if (options.topAccent !== undefined && rect.columns > 4) {
      this.block(left + 1, top, right - 1, top + 1, options.topAccent);
    } else if (options.focused && rect.columns > 4) {
      this.block(left + 1, top, right - 1, top + 1, mixColor(bg, pal.blue, 0.55));
    }
  }

  pill(x: number, rowY: number, width: number, color?: number): void {
    if (width <= 0) return;
    this.block(x, rowY * 2, x + width, rowY * 2 + 2, color ?? this.palette.raised);
  }

  hairline(x: number, pixelY: number, width: number, color?: number): void {
    this.block(x, pixelY, x + width, pixelY + 1, color ?? this.palette.grid);
  }

  glow(x: number, pixelY: number, radius: number, color: number, strength = 0.65): void {
    for (let py = Math.floor(pixelY - radius); py <= Math.ceil(pixelY + radius); py++) {
      for (let px = Math.floor(x - radius); px <= Math.ceil(x + radius); px++) {
        const share = 1 - Math.hypot(px - x, py + 0.5 - pixelY) / radius;
        if (share > 0) {
          this.dot(px, py, color, strength * share * share);
        }
      }
    }
  }

  bar(
    left: number,
    pixelY: number,
    width: number,
    fraction: number,
    color: number,
    trackColor?: number,
  ): void {
    if (width <= 0) return;
    const pal = this.palette;
    this.block(left, pixelY, left + width, pixelY + 1, trackColor ?? pal.raised);
    const clamped = Math.max(0, Math.min(1, fraction));
    const filled = clamped * width;
    if (filled <= 0) return;
    const baseTone = mixColor(color, pal.panel, 0.55);
    for (let x = 0; x < filled; x++) {
      const t = (x + 1) / Math.max(1, filled);
      const tone = mixColor(baseTone, color, t);
      this.dot(left + x, pixelY, tone, Math.min(0.999, filled - x));
    }
  }

  areaCurve(
    left: number,
    topPixelY: number,
    width: number,
    heightPixels: number,
    values: readonly number[],
    color: number,
    options: {
      fillAlpha?: number;
      fadeLeft?: number;
      showGrid?: boolean;
      min?: number;
      max?: number;
      glowTip?: boolean;
      pointer?: { x: number; y: number };
      tipWidth?: number;
    } = {},
  ): CurveHoverHit | null {
    if (width < 4 || heightPixels < 4 || values.length === 0) return null;
    const pal = this.palette;
    const fillAlpha = options.fillAlpha ?? 0.44;
    const fadeLeft = options.fadeLeft ?? 0;
    const bottom = topPixelY + heightPixels;

    if (options.showGrid) {
      for (let i = 1; i <= 2; i++) {
        const gy = topPixelY + Math.round(((heightPixels * i) / 3) * 0.5) * 2;
        this.block(left, gy, left + width, gy + 1, pal.grid);
      }
    }

    let low = options.min ?? Infinity;
    let high = options.max ?? -Infinity;
    if (options.min === undefined || options.max === undefined) {
      for (const v of values) {
        if (options.min === undefined) low = Math.min(low, v);
        if (options.max === undefined) high = Math.max(high, v);
      }
    }
    if (!Number.isFinite(low)) low = 0;
    if (!Number.isFinite(high)) high = 1;
    const range = Math.max(0.0001, high - low);

    const bright = mixColor(color, pal.white, pal.name === "daylight" ? 0.15 : 0.35);
    let lastLine = bottom - 1;
    let hoverHit: CurveHoverHit | null = null;
    const ptr = options.pointer;
    const hoverCol =
      ptr &&
      ptr.x >= left &&
      ptr.x < left + width &&
      ptr.y * 2 >= topPixelY &&
      ptr.y * 2 < bottom
        ? ptr.x - left
        : -1;

    for (let x = 0; x < width; x++) {
      const pos = values.length === 1 ? 0 : (x / Math.max(1, width - 1)) * (values.length - 1);
      const i0 = Math.floor(pos);
      const i1 = Math.min(values.length - 1, i0 + 1);
      const frac = pos - i0;
      const v0 = values[i0] ?? 0;
      const v1 = values[i1] ?? v0;
      const val = v0 + (v1 - v0) * frac;

      const norm = Math.max(0, Math.min(1, (val - low) / range));
      const line = Math.max(topPixelY + 0.5, Math.min(bottom - 0.5, bottom - 1 - norm * (heightPixels - 2)));
      lastLine = line;
      const share = fadeLeft > 0 && x < fadeLeft ? x / fadeLeft : 1;

      const rowIdx = Math.floor(line);
      const above = (this.pixels[rowIdx * this.width + left + x] ?? pal.panel) & 0xffffff;

      for (let y = rowIdx; y < bottom; y++) {
        const under = y + 0.5 - line;
        if (under > 0) {
          const depth = under / Math.max(1, bottom - line);
          const alpha = fillAlpha * (1 - depth) ** 1.65 + 0.65 * Math.exp(-under / 1.3);
          this.dot(left + x, y, color, Math.min(0.95, alpha) * share);
        }
      }

      this.edges.push({
        x: left + x,
        y: line,
        color: mixColor(above, bright, share),
        above,
      });

      if (x === hoverCol) {
        const tipW = options.tipWidth ?? 18;
        const tipX = x + tipW + 2 < width ? left + x + 2 : Math.max(left, left + x - tipW - 1);
        const tipY = Math.max(Math.floor(topPixelY / 2), Math.floor(line / 2) - 1);
        hoverHit = {
          col: left + x,
          pixelY: line,
          index: Math.round(pos),
          value: val,
          tipX,
          tipY,
        };
      }
    }

    if (options.glowTip) {
      this.glow(left + width - 1, lastLine, 3.0, color, 0.55);
    }

    if (hoverHit) {
      // Soft halo on hovered curve point + raised tooltip backing
      this.glow(hoverHit.col, hoverHit.pixelY, 3.5, pal.white, 0.45);
      const tipW = options.tipWidth ?? 18;
      this.block(hoverHit.tipX, hoverHit.tipY * 2, hoverHit.tipX + tipW, (hoverHit.tipY + 2) * 2, pal.raised);
    }

    return hoverHit;
  }

  /**
   * Compact Vercel-style pixel activity heatmap (cells are 2x2 pixels with 1px gap).
   * Returns hovered cell info if pointer is over a tile.
   */
  heatmap(
    left: number,
    topPixelY: number,
    cols: number,
    rows: number,
    values: readonly number[],
    labels: readonly string[],
    pointer?: { x: number; y: number },
    timeMs = 0,
  ): HeatmapHoverHit | null {
    if (cols <= 0 || rows <= 0 || values.length === 0) return null;
    const pal = this.palette;
    const totalSlots = cols * rows;
    const sliceStart = Math.max(0, values.length - totalSlots);
    const slice = values.slice(sliceStart);
    const sliceLabels = labels.slice(sliceStart);
    let peak = 1;
    for (const v of slice) peak = Math.max(peak, v);

    let hit: HeatmapHoverHit | null = null;
    for (let i = 0; i < slice.length; i++) {
      const c = Math.floor(i / rows);
      const r = i % rows;
      const x = left + c * 3;
      const y = topPixelY + r * 3;
      const val = slice[i] ?? 0;
      const norm = val > 0 ? Math.max(0.12, Math.sqrt(val / peak)) : 0;
      let color = val > 0 ? warmthColor(pal, norm) : pal.grid;

      const isToday = i === slice.length - 1;
      if (isToday && timeMs > 0) {
        color = mixColor(color, pal.white, 0.2 + 0.25 * Math.sin(timeMs / 350));
      }

      if (pointer && pointer.x >= x && pointer.x < x + 2 && pointer.y * 2 >= y && pointer.y * 2 < y + 2) {
        color = mixColor(color, pal.white, 0.45);
        hit = { index: i, value: val, label: sliceLabels[i] ?? "" };
      }

      this.block(x, y, x + 2, y + 2, color);
    }
    return hit;
  }

  /**
   * Animated live pulse flow lane (exact `flowPixels` feel from vercel-labs/tui `dashboard.ts`):
   * streams glowing particles with fading comet tails representing active agents/bots.
   */
  flowLane(
    left: number,
    topPixelY: number,
    width: number,
    lanes: number,
    particles: readonly { color: number; speed: number; seed: number }[],
    timeMs: number,
  ): void {
    if (width < 8 || lanes < 1 || particles.length === 0) return;
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i]!;
      const lane = i % lanes;
      const progress = ((timeMs / 1000) * p.speed + p.seed) % 1;
      const head = left + Math.floor(progress * width);
      const y = topPixelY + lane;
      const tail = 3 + Math.floor(p.speed * 8);
      for (let back = 0; back <= tail; back++) {
        const px = head - back;
        if (px < left || px >= left + width) continue;
        const alpha = back === 0 ? 1 : 0.55 * (1 - back / (tail + 1)) ** 2;
        this.dot(px, y, p.color, alpha);
      }
    }
  }

  digits(left: number, topPixelY: number, value: string, color?: number): number {
    const col = color ?? this.palette.white;
    let x = left;
    const upper = value.toUpperCase();
    for (let i = 0; i < upper.length; i++) {
      const ch = upper[i]!;
      if (ch === "." || ch === ",") {
        this.block(x, topPixelY + 4, x + 1, topPixelY + (ch === "," ? 6 : 5), col);
        x += 2;
        continue;
      }
      if (ch === " ") {
        x += 2;
        continue;
      }
      const glyph = GLYPHS[ch];
      if (glyph) {
        for (let r = 0; r < 5; r++) {
          const bits = glyph[r] ?? 0;
          for (let c = 0; c < 3; c++) {
            if (bits & (4 >> c)) {
              this.block(x + c, topPixelY + r, x + c + 1, topPixelY + r + 1, col);
            }
          }
        }
        x += 4;
      }
    }
    return Math.max(0, x - left - 1);
  }

  flush(frame: Frame): void {
    const rows = Math.floor(this.height / 2);
    for (let row = 0; row < rows; row++) {
      const topRow = row * 2 * this.width;
      const botRow = topRow + this.width;
      for (let col = 0; col < this.width; col++) {
        const upper = this.pixels[topRow + col] ?? 0;
        const lower = this.pixels[botRow + col] ?? 0;
        const cell = ((row & 1) << 3) | (col & 3);
        const style = frame.styles.rgb(
          upper & 0xffffff,
          lower & 0xffffff,
          upper & SMOOTH ? ((BAYER[cell] ?? 0) + 0.5) / 16 : 0.5,
          lower & SMOOTH ? ((BAYER[cell + 4] ?? 0) + 0.5) / 16 : 0.5,
        );
        setCell(frame.cells, col, row, UPPER, style);
      }
    }

    for (const e of this.edges) {
      const yCell = e.y / 2;
      const cellRow = Math.floor(yCell);
      const filled = Math.round((1 - (yCell - cellRow)) * 8);
      const targetRow = filled > 0 ? cellRow : cellRow + 1;
      if (targetRow < 0 || targetRow >= rows || e.x < 0 || e.x >= this.width) continue;
      const style = frame.styles.rgb(e.color, e.above);
      setCell(frame.cells, e.x, targetRow, UPPER + (filled > 0 ? filled : 8), style);
    }
  }

  /** Draw a single glyph on top of the flushed pixel background at cell `(x, row)`. */
  mark(frame: Frame, x: number, row: number, glyph: number, fgColor: number): void {
    if (x < 0 || row < 0 || x >= this.width || row * 2 >= this.height) return;
    const under = (this.pixels[row * 2 * this.width + x] ?? this.palette.panel) & 0xffffff;
    setCell(frame.cells, x, row, glyph, frame.styles.rgb(fgColor, under));
  }
}

export function inkOn(
  fg: number,
  bg: number,
  options: { bold?: boolean; dim?: boolean; underline?: boolean; link?: string } = {},
): StyleInput {
  return {
    fg: hexOf(fg),
    bg: hexOf(bg),
    bold: options.bold,
    dim: options.dim,
    underline: options.underline,
    link: options.link,
  };
}

export function writeOnPanel(
  frame: Frame,
  x: number,
  y: number,
  maxWidth: number,
  content: string,
  fg: number = COLORS.text,
  bg: number = COLORS.panel,
  options: { bold?: boolean; link?: string } = {},
): void {
  if (maxWidth <= 0) return;
  text(frame, x, y, truncate(content, maxWidth), inkOn(fg, bg, options));
}

export function writeSplitOnPanel(
  frame: Frame,
  x: number,
  y: number,
  width: number,
  leftText: string,
  rightText: string,
  leftFg: number = COLORS.text,
  rightFg: number = COLORS.muted,
  bg: number = COLORS.panel,
  options: { leftBold?: boolean; rightBold?: boolean; link?: string } = {},
): void {
  if (width <= 0) return;
  const rightClip = truncate(rightText, Math.max(0, Math.floor(width * 0.45)));
  const gap = rightClip.length > 0 ? 1 : 0;
  const leftBudget = Math.max(0, width - rightClip.length - gap);
  if (leftBudget > 0) {
    text(
      frame,
      x,
      y,
      truncate(leftText, leftBudget),
      inkOn(leftFg, bg, { bold: options.leftBold, link: options.link }),
    );
  }
  if (rightClip.length > 0) {
    const rx = x + Math.max(0, width - rightClip.length);
    text(frame, rx, y, rightClip, inkOn(rightFg, bg, { bold: options.rightBold }));
  }
}
