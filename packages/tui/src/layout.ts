import {
  drawBox,
  type Frame,
  type Rect,
  split,
  type StyleInput,
  text,
  truncate,
} from "tui";
import { bridgeTheme, palette } from "./theme.ts";

export function split2(
  rect: Rect,
  direction: "rows" | "columns",
  sizes: [number, number],
  gap = 0,
): [Rect, Rect] {
  const parts = split(rect, direction, sizes, gap);
  return [parts[0]!, parts[1]!];
}

export function split3(
  rect: Rect,
  direction: "rows" | "columns",
  sizes: [number, number, number],
  gap = 0,
): [Rect, Rect, Rect] {
  const parts = split(rect, direction, sizes, gap);
  return [parts[0]!, parts[1]!, parts[2]!];
}

export type LayoutTier = "compact" | "standard" | "wide" | "ultrawide";

export function layoutTierOf(rect: Rect): LayoutTier {
  if (rect.columns < 80 || rect.rows < 20) return "compact";
  if (rect.columns < 140) return "standard";
  if (rect.columns < 220) return "wide";
  return "ultrawide";
}

export function drawPanel(
  frame: Frame,
  rect: Rect,
  options: {
    title?: string;
    subtitle?: string;
    borderStyle?: StyleInput;
    titleStyle?: StyleInput;
    focused?: boolean;
  } = {},
): Rect {
  if (rect.columns < 4 || rect.rows < 3) return rect;
  const borderStyle = options.focused
    ? palette.cyan
    : options.borderStyle ?? bridgeTheme.border;
  const titleStyle = options.focused
    ? palette.cyan
    : options.titleStyle ?? palette.textBold;
  const label = options.subtitle
    ? `${options.title || ""} · ${options.subtitle}`.trim()
    : options.title;
  const clippedTitle = label ? truncate(label, Math.max(4, rect.columns - 4)) : undefined;

  return drawBox(frame.cells, rect, {
    border: "rounded",
    style: frame.styles.style(borderStyle),
    title: clippedTitle,
    titleStyle: frame.styles.style(titleStyle),
  });
}

export function drawLine(
  frame: Frame,
  x: number,
  y: number,
  maxWidth: number,
  content: string,
  style?: StyleInput,
): void {
  if (maxWidth <= 0) return;
  const clipped = truncate(content, maxWidth);
  text(frame, x, y, clipped, style ?? palette.text);
}

export function drawSplitLine(
  frame: Frame,
  rect: Rect,
  y: number,
  leftText: string,
  rightText: string,
  leftStyle: StyleInput = palette.text,
  rightStyle: StyleInput = palette.muted,
): void {
  if (y < rect.y || y >= rect.y + rect.rows || rect.columns <= 0) return;
  const rightClip = truncate(rightText, Math.max(0, Math.floor(rect.columns * 0.45)));
  const gap = rightClip.length > 0 ? 1 : 0;
  const leftBudget = Math.max(0, rect.columns - rightClip.length - gap);
  if (leftBudget > 0) {
    text(frame, rect.x, y, truncate(leftText, leftBudget), leftStyle);
  }
  if (rightClip.length > 0) {
    const rx = rect.x + Math.max(0, rect.columns - rightClip.length);
    text(frame, rx, y, rightClip, rightStyle);
  }
}

export function gridColumnsFor(tier: LayoutTier, count: number, availableCols: number): number {
  if (count <= 1) return 1;
  if (tier === "compact") return 1;
  if (tier === "standard") return Math.min(2, Math.max(1, Math.floor(availableCols / 36)));
  if (tier === "wide") return Math.min(4, Math.max(2, Math.floor(availableCols / 38)));
  return Math.min(6, Math.max(3, Math.floor(availableCols / 36)));
}
