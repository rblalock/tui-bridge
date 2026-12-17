import { existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseToml, type WebOmarchyTheme } from "@tui-bridge/sdk";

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

function parseHexRgb(raw: unknown): [number, number, number] | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHex([r, g, b]: [number, number, number]): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

function rgbToRgba([r, g, b]: [number, number, number], alpha: number): string {
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${alpha})`;
}

function mixRgb(
  a: [number, number, number],
  b: [number, number, number],
  weight: number,
): [number, number, number] {
  const w = Math.max(0, Math.min(1, weight));
  return [
    a[0] + (b[0] - a[0]) * w,
    a[1] + (b[1] - a[1]) * w,
    a[2] + (b[2] - a[2]) * w,
  ];
}

function relLuma([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const la = relLuma(a);
  const lb = relLuma(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function firstRgb(
  map: Record<string, unknown>,
  keys: string[],
  fallback: [number, number, number],
): [number, number, number] {
  for (const k of keys) {
    const c = parseHexRgb(map[k]);
    if (c) return c;
  }
  return fallback;
}

/**
 * Converts an Omarchy `colors.toml` document (v4 named tokens or legacy color0..color15)
 * into CSS custom properties matching the TUI Bridge Web App's surface and semantic tokens.
 */
export function webThemeFromOmarchyToml(
  tomlRaw: string,
  themeName = "omarchy",
  generation?: string,
): WebOmarchyTheme {
  const raw = parseToml(tomlRaw) as Record<string, unknown>;
  const bgPrimary = firstRgb(raw, ["background", "primary_background", "color0"], [17, 17, 19]);
  const modeStr = typeof raw["mode"] === "string" ? raw["mode"].trim().toLowerCase() : "";
  const isLight = modeStr === "light" || (!modeStr && relLuma(bgPrimary) > 0.42);

  const fgFallback: [number, number, number] = isLight ? [23, 23, 26] : [232, 232, 234];
  const fg = firstRgb(raw, ["foreground", "primary_foreground", "color7"], fgFallback);
  const fgMutedRaw = firstRgb(
    raw,
    ["dark_foreground", "muted", "color8"],
    mixRgb(bgPrimary, fg, isLight ? 0.62 : 0.64),
  );
  // Ensure muted & subtle text always clear comfortable readability on the surface
  const fgMuted =
    contrastRatio(bgPrimary, fgMutedRaw) >= 4.2 ? fgMutedRaw : mixRgb(bgPrimary, fg, 0.7);
  const fgSubtleRaw = firstRgb(raw, ["muted", "color8"], mixRgb(bgPrimary, fg, 0.48));
  const fgSubtle =
    contrastRatio(bgPrimary, fgSubtleRaw) >= 3.0 ? fgSubtleRaw : mixRgb(bgPrimary, fg, 0.52);

  // Surface elevation ladder matching Omarchy's shell & t3code.css (4% / 6% / 8% / 12% / 22%)
  const shellRgb = isLight
    ? firstRgb(raw, ["dark_background", "darker_background"], mixRgb(bgPrimary, fg, 0.04))
    : firstRgb(raw, ["darker_background", "dark_background"], mixRgb(bgPrimary, [0, 0, 0], 0.35));
  const bgRgb = isLight
    ? firstRgb(raw, ["background", "darker_background"], bgPrimary)
    : firstRgb(raw, ["dark_background", "darker_background"], mixRgb(bgPrimary, [0, 0, 0], 0.18));
  const surfaceRgb = isLight
    ? firstRgb(raw, ["lighter_background"], mixRgb(bgPrimary, [255, 255, 255], 0.55))
    : bgPrimary;
  const distinctSurface =
    rgbToHex(surfaceRgb) === rgbToHex(shellRgb)
      ? mixRgb(shellRgb, isLight ? [255, 255, 255] : fg, isLight ? 0.5 : 0.04)
      : surfaceRgb;

  const surface2Rgb = mixRgb(distinctSurface, fg, isLight ? 0.03 : 0.045);
  const surfaceHoverRgb = mixRgb(distinctSurface, fg, isLight ? 0.065 : 0.085);
  const cardElevatedRgb = mixRgb(distinctSurface, fg, isLight ? 0.02 : 0.065);
  const borderRgb = mixRgb(distinctSurface, fg, isLight ? 0.12 : 0.13);
  const borderStrongRgb = mixRgb(distinctSurface, fg, isLight ? 0.22 : 0.24);
  const codeBgRgb = isLight
    ? mixRgb(distinctSurface, fg, 0.045)
    : firstRgb(raw, ["darker_background", "dark_background"], mixRgb(distinctSurface, [0, 0, 0], 0.25));

  const accent = firstRgb(raw, ["accent", "blue", "bright_blue", "color4", "color12"], [59, 130, 246]);
  const ok = firstRgb(raw, ["green", "bright_green", "color2", "color10"], [34, 197, 94]);
  const warn = firstRgb(raw, ["yellow", "orange", "bright_yellow", "color3", "color11"], [245, 158, 11]);
  const calloutAccent = firstRgb(raw, ["orange", "yellow", "red", "color3"], warn);
  const danger = firstRgb(raw, ["red", "bright_red", "color1", "color9"], [239, 68, 68]);

  const calloutBg = mixRgb(distinctSurface, calloutAccent, isLight ? 0.09 : 0.09);
  const calloutBorder = mixRgb(distinctSurface, calloutAccent, isLight ? 0.34 : 0.30);

  return {
    name: themeName || "omarchy",
    mode: isLight ? "light" : "dark",
    ...(generation ? { generation } : {}),
    tokens: {
      "--shell": rgbToHex(shellRgb),
      "--bg": rgbToHex(bgRgb),
      "--surface": rgbToHex(distinctSurface),
      "--surface-2": rgbToHex(surface2Rgb),
      "--surface-hover": rgbToHex(surfaceHoverRgb),
      "--btn-bg": rgbToHex(surface2Rgb),
      "--btn-hover": rgbToHex(surfaceHoverRgb),
      "--card-elevated": rgbToHex(cardElevatedRgb),
      "--border": rgbToHex(borderRgb),
      "--border-strong": rgbToHex(borderStrongRgb),
      "--fg": rgbToHex(fg),
      "--fg-muted": rgbToHex(fgMuted),
      "--fg-subtle": rgbToHex(fgSubtle),
      "--accent": rgbToHex(accent),
      "--accent-soft": rgbToRgba(accent, isLight ? 0.14 : 0.17),
      "--ok": rgbToHex(ok),
      "--ok-soft": rgbToRgba(ok, isLight ? 0.14 : 0.15),
      "--warn": rgbToHex(warn),
      "--warn-soft": rgbToRgba(warn, isLight ? 0.14 : 0.14),
      "--warn-border": rgbToRgba(warn, isLight ? 0.34 : 0.32),
      "--callout-bg": rgbToHex(calloutBg),
      "--callout-border": rgbToHex(calloutBorder),
      "--callout-fg": rgbToHex(calloutAccent),
      "--danger": rgbToHex(danger),
      "--danger-soft": rgbToRgba(danger, isLight ? 0.14 : 0.15),
      "--code-bg": rgbToHex(codeBgRgb),
      "--dot-grid": rgbToRgba(fg, isLight ? 0.13 : 0.11),
    },
  };
}

export function loadOmarchyWebTheme(): WebOmarchyTheme | undefined {
  const currentDir = findOmarchyCurrentDir();
  if (!currentDir) return undefined;
  try {
    const colorsPath = join(currentDir, "theme", "colors.toml");
    const toml = readFileSync(colorsPath, "utf8");
    const namePath = join(currentDir, "theme.name");
    const genPath = join(currentDir, "theme.generation");
    const name = existsSync(namePath) ? readFileSync(namePath, "utf8").trim() : "omarchy";
    const generation = existsSync(genPath) ? readFileSync(genPath, "utf8").trim() : undefined;
    return webThemeFromOmarchyToml(toml, name, generation);
  } catch {
    return undefined;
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

export function watchOmarchyWebTheme(onChange: (theme: WebOmarchyTheme | undefined) => void): () => void {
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
    onChange(loadOmarchyWebTheme());
  };

  for (const dirToWatch of [currentDir, dirname(currentDir), join(currentDir, "theme")]) {
    if (!existsSync(dirToWatch)) continue;
    try {
      const w = watch(dirToWatch, { persistent: false }, () => check());
      w.on("error", () => {});
      watchers.push(w);
    } catch {
      // fallback polling still catches atomic swaps
    }
  }

  const timer = setInterval(check, 2000);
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
