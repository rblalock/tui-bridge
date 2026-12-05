import type { CustomThemeConfig } from "@tui-bridge/sdk";
import { defaultTheme, type StyleInput, type Theme } from "tui";
import {
  type BridgeThemeName,
  hexOf,
  PALETTES,
  resolvePalette,
  type SurfacePalette,
} from "./surface.ts";

export function tuiThemeFor(
  nameOrPal: BridgeThemeName | SurfacePalette,
  customThemes?: Record<string, CustomThemeConfig>,
): Theme {
  const p = typeof nameOrPal === "string" ? resolvePalette(nameOrPal, customThemes) : nameOrPal;
  return {
    ...defaultTheme,
    primary: { fg: hexOf(p.blue), bold: true },
    success: { fg: hexOf(p.green), bold: true },
    destructive: { fg: hexOf(p.red), bold: true },
    muted: { fg: hexOf(p.muted) },
    highlight: { fg: hexOf(p.white), bg: hexOf(p.raised), bold: true },
    selected: { fg: hexOf(p.blue), bg: hexOf(p.panel), bold: true },
    code: { fg: hexOf(p.amber) },
    link: { fg: hexOf(p.blue), underline: true },
    heading: { fg: hexOf(p.white), bold: true },
    border: { fg: hexOf(p.grid) },
    match: { fg: hexOf(p.bg), bg: hexOf(p.amber), bold: true },
  };
}

export const bridgeTheme: Theme = tuiThemeFor("obsidian");

export const palette = {
  cyan: { fg: hexOf(PALETTES.obsidian.teal), bold: true } satisfies StyleInput,
  cyanDim: { fg: hexOf(PALETTES.obsidian.teal) } satisfies StyleInput,
  blue: { fg: hexOf(PALETTES.obsidian.blue), bold: true } satisfies StyleInput,
  blueDim: { fg: hexOf(PALETTES.obsidian.blue) } satisfies StyleInput,
  green: { fg: hexOf(PALETTES.obsidian.green), bold: true } satisfies StyleInput,
  greenDim: { fg: hexOf(PALETTES.obsidian.green) } satisfies StyleInput,
  amber: { fg: hexOf(PALETTES.obsidian.amber), bold: true } satisfies StyleInput,
  amberDim: { fg: hexOf(PALETTES.obsidian.amber) } satisfies StyleInput,
  red: { fg: hexOf(PALETTES.obsidian.red), bold: true } satisfies StyleInput,
  redDim: { fg: hexOf(PALETTES.obsidian.red) } satisfies StyleInput,
  violet: { fg: hexOf(PALETTES.obsidian.violet), bold: true } satisfies StyleInput,
  text: { fg: hexOf(PALETTES.obsidian.text) } satisfies StyleInput,
  textBold: { fg: hexOf(PALETTES.obsidian.white), bold: true } satisfies StyleInput,
  muted: { fg: hexOf(PALETTES.obsidian.muted) } satisfies StyleInput,
  faint: { fg: hexOf(PALETTES.obsidian.faint) } satisfies StyleInput,
  barBg: { bg: hexOf(PALETTES.obsidian.bg), fg: hexOf(PALETTES.obsidian.text) } satisfies StyleInput,
};

export function toneColorNum(tone?: string, pal: SurfacePalette = PALETTES.obsidian): number {
  switch (tone) {
    case "danger":
      return pal.red;
    case "warn":
      return pal.amber;
    case "success":
      return pal.green;
    case "accent":
      return pal.blue;
    case "muted":
      return pal.muted;
    default:
      return pal.text;
  }
}

export function statusColorNum(status: string, pal: SurfacePalette = PALETTES.obsidian): number {
  switch (status) {
    case "blocked":
      return pal.red;
    case "review":
      return pal.amber;
    case "working":
      return pal.blue;
    case "idle":
      return pal.green;
    default:
      return pal.muted;
  }
}
