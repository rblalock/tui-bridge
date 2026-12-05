import { existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseToml } from "@tui-bridge/sdk";
import { mixColor, PALETTES, type SurfacePalette } from "./surface.ts";

function omarchyRoots(): string[] {
  const home = homedir();
  const stateHome = process.env["XDG_STATE_HOME"] || join(home, ".local", "state");
  const cfgHome = process.env["XDG_CONFIG_HOME"] || join(home, ".config");
  return [
    join(stateHome, "omarchy", "current"),
    join(cfgHome, "omarchy", "current"),
  ];
}

export function findOmarchyCurrentDir(): string | null {
  for (const root of omarchyRoots()) {
    if (existsSync(join(root, "theme", "colors.toml"))) {
      return root;
    }
  }
  return null;
}

export function isOmarchyPresent(): boolean {
  return findOmarchyCurrentDir() !== null;
}

function parseHexNum(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return parseInt(clean, 16);
}

function luma(color: number): number {
  const r = ((color >> 16) & 255) / 255;
  const g = ((color >> 8) & 255) / 255;
  const b = (color & 255) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function firstColor(map: Record<string, unknown>, keys: string[], fallback: number): number {
  for (const k of keys) {
    const c = parseHexNum(map[k]);
    if (c !== null) return c;
  }
  return fallback;
}

/**
 * Converts an Omarchy `colors.toml` document (v4 named tokens or legacy color0..color15)
 * into a high-contrast `SurfacePalette` for both dark and light themes.
 */
export function paletteFromOmarchyToml(tomlRaw: string, themeName = ""): SurfacePalette {
  const raw = parseToml(tomlRaw) as Record<string, unknown>;
  const bgBase = firstColor(raw, ["darker_background", "background", "primary_background"], PALETTES.obsidian.bg);
  const modeStr = typeof raw["mode"] === "string" ? raw["mode"].toLowerCase() : "";
  const isLight = modeStr === "light" || (!modeStr && luma(bgBase) > 0.55);
  const fallback = isLight ? PALETTES.daylight : PALETTES.obsidian;

  const fg = firstColor(raw, ["foreground", "primary_foreground", "color7"], fallback.text);
  const brightFg = firstColor(raw, ["bright_foreground", "light_foreground", "color15"], isLight ? 0x111318 : fg);

  const bg = firstColor(raw, ["darker_background", "dark_background", "background"], fallback.bg);
  const panel = firstColor(
    raw,
    isLight ? ["lighter_background", "background"] : ["background", "dark_background"],
    mixColor(bg, fg, isLight ? 0.03 : 0.06),
  );
  // Ensure panel separates clearly from canvas ground even when theme uses identical dark/bg values
  const distinctPanel = panel === bg ? mixColor(bg, isLight ? 0xffffff : fg, isLight ? 0.45 : 0.05) : panel;
  const panelFocus = mixColor(distinctPanel, fg, isLight ? 0.04 : 0.06);
  const raised = firstColor(
    raw,
    ["selection", "lighter_background", "selection_background"],
    mixColor(distinctPanel, fg, 0.11),
  );
  const grid = mixColor(distinctPanel, fg, 0.14);

  const muted = firstColor(raw, ["dark_foreground", "muted", "color8"], mixColor(distinctPanel, fg, 0.55));
  const faint = firstColor(raw, ["muted", "color8"], mixColor(distinctPanel, fg, 0.36));

  const blue = firstColor(raw, ["accent", "blue", "bright_blue", "color4", "color12"], fallback.blue);
  const teal = firstColor(raw, ["cyan", "bright_cyan", "color6", "color14"], fallback.teal);
  const green = firstColor(raw, ["green", "bright_green", "color2", "color10"], fallback.green);
  const amber = firstColor(raw, ["yellow", "orange", "bright_yellow", "color3", "color11"], fallback.amber);
  const red = firstColor(raw, ["red", "bright_red", "color1", "color9"], fallback.red);
  const violet = firstColor(raw, ["magenta", "bright_magenta", "color5", "color13"], fallback.violet);

  const label = themeName ? `Omarchy · ${themeName}` : "Omarchy";

  return {
    name: "omarchy",
    label,
    bg,
    panel: distinctPanel,
    panelFocus,
    raised,
    grid,
    white: brightFg,
    text: fg,
    muted,
    faint,
    blue,
    teal,
    green,
    amber,
    red,
    violet,
    heatLow: mixColor(distinctPanel, teal, 0.16),
    heatMid: teal,
    heatHigh: brightFg,
  };
}

export function loadOmarchyPalette(): SurfacePalette | null {
  const currentDir = findOmarchyCurrentDir();
  if (!currentDir) return null;
  try {
    const colorsPath = join(currentDir, "theme", "colors.toml");
    const toml = readFileSync(colorsPath, "utf8");
    let name = "";
    const namePath = join(currentDir, "theme.name");
    if (existsSync(namePath)) {
      name = readFileSync(namePath, "utf8").trim();
    }
    return paletteFromOmarchyToml(toml, name);
  } catch {
    return null;
  }
}

function omarchyStamp(currentDir: string): string {
  const parts: string[] = [];
  for (const rel of ["theme.generation", "theme.name", join("theme", "colors.toml")]) {
    const p = join(currentDir, rel);
    try {
      const st = statSync(p);
      parts.push(`${rel}:${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push(`${rel}:missing`);
    }
  }
  return parts.join("|");
}

/**
 * Watches the live Omarchy theme directory and fires `onChange` whenever the user
 * switches themes (handles both in-place edits and atomic directory/symlink swaps).
 */
export function watchOmarchyTheme(onChange: (palette: SurfacePalette) => void): () => void {
  const currentDir = findOmarchyCurrentDir();
  if (!currentDir) return () => {};

  let lastStamp = omarchyStamp(currentDir);
  const watchers: FSWatcher[] = [];

  const check = () => {
    const dir = findOmarchyCurrentDir();
    if (!dir) return;
    const nextStamp = omarchyStamp(dir);
    if (nextStamp === lastStamp) return;
    lastStamp = nextStamp;
    const pal = loadOmarchyPalette();
    if (pal) onChange(pal);
  };

  for (const dirToWatch of [currentDir, dirname(currentDir), join(currentDir, "theme")]) {
    if (!existsSync(dirToWatch)) continue;
    try {
      const w = watch(dirToWatch, { persistent: false }, () => {
        check();
      });
      w.on("error", () => {});
      watchers.push(w);
    } catch {
      // fallback polling still catches every change
    }
  }

  const timer = setInterval(check, 1500);
  timer.unref?.();

  return () => {
    clearInterval(timer);
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
  };
}
