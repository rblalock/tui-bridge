import type {
  BridgeSnapshot,
  HostSection,
  MachineInfo,
  TabConfig,
  TabLayoutMode,
  UiConfig,
  WorkLane,
} from "@tui-bridge/sdk";
import { type Rect, split } from "tui";
import { type LayoutTier, split2 } from "./layout.ts";

export interface ResolvedTab {
  id: string;
  label: string;
  kind: "cmd" | "board" | "work" | "desk" | "plugins" | "custom";
  plugins?: string[];
  layout: TabLayoutMode;
  columns?: number;
  exclusive?: boolean;
}

export type TabWidget =
  | { kind: "lane"; pluginId: string; lane: WorkLane; priority: number }
  | { kind: "usage"; pluginId: string; priority: number }
  | { kind: "section"; pluginId: string; section: HostSection; priority: number };

export interface HostLaneHeader {
  host: string;
  rect: Rect;
  online: boolean;
  meta: string;
}

export interface ResolvedTabLayout {
  collapsedLanes: WorkLane[];
  collapsedBar: Rect | null;
  hostHeaders: HostLaneHeader[];
  items: Array<{ widget: TabWidget; rect: Rect; index: number; inHostLane?: boolean }>;
  totalSlots: number;
  visibleStart: number;
  visibleCount: number;
  paged: boolean;
}

const DEFAULT_TABS: ResolvedTab[] = [
  { id: "cmd", label: "CMD", kind: "cmd", layout: "auto" },
  { id: "work", label: "WORK", kind: "work", layout: "auto" },
  { id: "desk", label: "DESK", kind: "desk", layout: "auto" },
  { id: "plugins", label: "PLUGINS", kind: "plugins", layout: "auto" },
];

function kindOfTabId(id: string): ResolvedTab["kind"] {
  if (id === "cmd" || id === "board" || id === "work" || id === "desk" || id === "plugins") return id;
  return "custom";
}

function toResolvedTab(cfg: TabConfig): ResolvedTab {
  return {
    id: cfg.id,
    label: cfg.label || cfg.id.toUpperCase(),
    kind: kindOfTabId(cfg.id),
    plugins: cfg.plugins,
    layout: cfg.layout ?? "auto",
    columns: cfg.columns,
    exclusive: cfg.exclusive,
  };
}

/**
 * Resolves the active tab bar from optional `config.toml` `[ui]` + `[[tabs]]` + plugin `tab = "..."` placements.
 * With zero config, returns the exact 4 default tabs: CMD, WORK, DESK, PLUGINS.
 */
export function resolveTabs(
  ui?: UiConfig,
  snap?: Pick<BridgeSnapshot, "customWidgets" | "board">,
): ResolvedTab[] {
  let list: Array<ResolvedTab & { hidden?: boolean }>;
  if (ui?.replaceDefaultTabs && ui.tabs.length > 0) {
    list = ui.tabs.map((t) => ({ ...toResolvedTab(t), hidden: t.hidden }));
  } else {
    list = DEFAULT_TABS.map((t) => ({ ...t }));
    for (const cfg of ui?.tabs ?? []) {
      const idx = list.findIndex((t) => t.id === cfg.id);
      if (idx >= 0) {
        const prev = list[idx]!;
        list[idx] = {
          ...prev,
          label: cfg.label || prev.label,
          plugins: cfg.plugins ?? prev.plugins,
          layout: cfg.layout ?? prev.layout,
          columns: cfg.columns ?? prev.columns,
          exclusive: cfg.exclusive ?? prev.exclusive,
          hidden: cfg.hidden,
        };
      } else {
        const pluginsIdx = list.findIndex((t) => t.id === "plugins");
        const entry = { ...toResolvedTab(cfg), hidden: cfg.hidden };
        if (pluginsIdx >= 0) list.splice(pluginsIdx, 0, entry);
        else list.push(entry);
      }
    }
  }

  // Auto-create any custom tab referenced by `[<plugin-id>] tab = "<custom-id>"`
  // or emitted by a live CustomWidget's `defaultTab` (so spokes automatically get Hub tabs too!)
  const knownIds = new Set(list.map((t) => t.id));
  const addAutoTab = (rawTarget: string | undefined) => {
    const target = rawTarget?.trim().toLowerCase();
    if (!target || knownIds.has(target)) return;
    knownIds.add(target);
    const autoTab: ResolvedTab = {
      id: target,
      label: target.toUpperCase(),
      kind: kindOfTabId(target),
      layout: "auto",
    };
    const pluginsIdx = list.findIndex((t) => t.id === "plugins");
    if (pluginsIdx >= 0) list.splice(pluginsIdx, 0, autoTab);
    else list.push(autoTab);
  };

  // Auto-insert the native `BOARD` tab right after `CMD` whenever the Coordination Board is enabled
  if (snap?.board?.enabled && !knownIds.has("board")) {
    const explicitlyHidden = (ui?.tabs ?? []).some((t) => t.id === "board" && t.hidden);
    if (!explicitlyHidden) {
      knownIds.add("board");
      const boardTab: ResolvedTab = { id: "board", label: "BOARD", kind: "board", layout: "auto" };
      const cmdIdx = list.findIndex((t) => t.id === "cmd");
      if (cmdIdx >= 0) list.splice(cmdIdx + 1, 0, boardTab);
      else list.unshift(boardTab);
    }
  }

  for (const placement of Object.values(ui?.placement ?? {})) {
    addAutoTab(placement.tab);
  }
  for (const cw of snap?.customWidgets ?? []) {
    const override = ui?.placement?.[cw.pluginId];
    if (override?.hidden) continue;
    addAutoTab(override?.tab ?? cw.defaultTab);
  }

  const visible = list.filter((t) => !t.hidden).map(({ hidden: _h, ...rest }) => rest);
  return visible.length > 0 ? visible : [{ ...DEFAULT_TABS[0]! }];
}

function normalizePluginRef(id: string): string {
  const aliases: Record<string, string> = {
    todoist: "work-todoist",
    linear: "work-linear",
    github: "work-github",
    calendar: "work-calendar",
    usage: "usage-aggregator",
  };
  return aliases[id] || id;
}

/**
 * Collects all normalized widgets (work lanes, usage panel, host sections, custom widgets)
 * belonging to a given tab, applying `[<plugin-id>]` / `[plugins.placement]` overrides.
 */
export function collectTabWidgets(
  tab: ResolvedTab,
  allTabs: readonly ResolvedTab[],
  snap: BridgeSnapshot,
  ui: UiConfig | undefined,
  selectedHost: string,
): { widgets: TabWidget[]; collapsedLanes: WorkLane[] } {
  const placement = ui?.placement ?? {};

  // Track plugins claimed exclusively by another [[tabs]] entry
  const exclusiveOwner = new Map<string, string>();
  for (const t of allTabs) {
    if (t.exclusive && t.plugins) {
      for (const p of t.plugins) {
        exclusiveOwner.set(normalizePluginRef(p), t.id);
      }
    }
  }

  const isHidden = (pluginId: string): boolean => placement[pluginId]?.hidden === true;
  const homeTabFor = (pluginId: string, fallback: string): string => {
    const explicit = placement[pluginId]?.tab;
    if (explicit) return explicit;
    const excl = exclusiveOwner.get(pluginId);
    if (excl) return excl;
    return fallback;
  };
  const priorityFor = (pluginId: string, defaultPriority: number): number =>
    placement[pluginId]?.priority ?? defaultPriority;

  // Build complete pool of available renderable widgets from snapshot
  const allWidgets: Array<{
    widget: TabWidget;
    defaultTab: string;
    matchKeys: string[];
  }> = [];

  for (const lane of snap.workLanes) {
    if (isHidden(lane.pluginId)) continue;
    allWidgets.push({
      widget: {
        kind: "lane",
        pluginId: lane.pluginId,
        lane,
        priority: priorityFor(lane.pluginId, lane.priority),
      },
      defaultTab: "work",
      matchKeys: [lane.pluginId, lane.id, normalizePluginRef(lane.id)],
    });
  }

  if (snap.usage && !isHidden("usage-aggregator")) {
    allWidgets.push({
      widget: {
        kind: "usage",
        pluginId: "usage-aggregator",
        priority: priorityFor("usage-aggregator", 30),
      },
      defaultTab: "work",
      matchKeys: ["usage-aggregator", "usage"],
    });
  }

  const filteredHostSections = selectedHost
    ? snap.hostSections.filter((s) => s.host === selectedHost)
    : snap.hostSections;

  for (const sec of filteredHostSections) {
    if (isHidden(sec.pluginId)) continue;
    allWidgets.push({
      widget: {
        kind: "section",
        pluginId: sec.pluginId,
        section: sec,
        priority: priorityFor(sec.pluginId, sec.priority),
      },
      defaultTab: "desk",
      matchKeys: [sec.pluginId, sec.id],
    });
  }

  for (const cw of snap.customWidgets) {
    if (isHidden(cw.pluginId)) continue;
    if (selectedHost && cw.host && cw.host !== selectedHost) continue;
    const section: HostSection = {
      id: cw.id,
      pluginId: cw.pluginId,
      host: cw.host ?? "",
      title: cw.title,
      subtitle: cw.subtitle,
      priority: priorityFor(cw.pluginId, cw.priority),
      meters: cw.meters,
      canvas: cw.canvas,
      keyValues: cw.keyValues,
      rows: cw.rows,
      error: cw.error,
    };
    allWidgets.push({
      widget: {
        kind: "section",
        pluginId: cw.pluginId,
        section,
        priority: section.priority,
      },
      defaultTab: cw.defaultTab?.trim().toLowerCase() || "desk",
      matchKeys: [cw.pluginId, cw.id],
    });
  }

  const picked: TabWidget[] = [];
  const seen = new Set<TabWidget>();

  if (tab.plugins && tab.plugins.length > 0) {
    // Explicit ordered plugin list on this tab
    for (const ref of tab.plugins) {
      const norm = normalizePluginRef(ref);
      for (const entry of allWidgets) {
        if (seen.has(entry.widget)) continue;
        if (entry.matchKeys.includes(ref) || entry.matchKeys.includes(norm)) {
          picked.push(entry.widget);
          seen.add(entry.widget);
        }
      }
    }
    // Also include any plugin explicitly pointed at this tab via `[<plugin-id>] tab = "<tab.id>"`
    const extraPlaced = allWidgets
      .filter((e) => !seen.has(e.widget) && placement[e.widget.pluginId]?.tab === tab.id)
      .sort((a, b) => a.widget.priority - b.widget.priority);
    for (const e of extraPlaced) {
      picked.push(e.widget);
      seen.add(e.widget);
    }
  } else {
    // Default / auto-created tab: collect everything whose home tab is `tab.id`, ordered by priority
    const matched = allWidgets
      .filter((e) => homeTabFor(e.widget.pluginId, e.defaultTab) === tab.id)
      .sort((a, b) => {
        if (a.widget.priority !== b.widget.priority) return a.widget.priority - b.widget.priority;
        // Keep usage centered between priority < 30 and >= 30 on equal priority 30
        if (a.widget.kind === "usage" && b.widget.kind !== "usage") return -1;
        if (b.widget.kind === "usage" && a.widget.kind !== "usage") return 1;
        return 0;
      });
    for (const e of matched) {
      picked.push(e.widget);
    }
  }

  // Collapse empty collapsible work lanes into a sleek 1-line top bar
  const collapsedLanes: WorkLane[] = [];
  const activeWidgets: TabWidget[] = [];
  for (const w of picked) {
    if (
      w.kind === "lane" &&
      w.lane.collapsible &&
      w.lane.items.length === 0 &&
      !w.lane.error &&
      !w.lane.stats
    ) {
      collapsedLanes.push(w.lane);
    } else {
      activeWidgets.push(w);
    }
  }

  return { widgets: activeWidgets, collapsedLanes };
}

function estimateWidgetDesiredRows(widget: TabWidget): number {
  if (widget.kind !== "section") return 18;
  const sec = widget.section;
  let rows = 4; // top padding + title + spacer + bottom padding
  if (sec.error) rows += 1;
  for (const m of sec.meters ?? []) {
    const curveRows = m.history && m.history.length > 2 ? (m.curveRows ?? 2) : 0;
    rows += 3 + curveRows;
  }
  if (sec.canvas) {
    rows += Math.max(10, Math.min(20, Math.ceil(sec.canvas.height / 2))) + (sec.canvas.caption || sec.canvas.legend ? 2 : 1);
  }
  rows += (sec.keyValues ?? []).length;
  const maxEstimatedRows = (sec.keyValues?.length ?? 0) >= 6 ? 4 : 6;
  const rowCount = Math.min(sec.rows?.length ?? 0, maxEstimatedRows);
  if (rowCount > 0) {
    if ((sec.meters?.length ?? 0) > 0 || (sec.keyValues?.length ?? 0) > 0) rows += 1;
    rows += rowCount;
  }
  if (sec.hiddenRowLabel) rows += 1;
  return Math.max(5, rows);
}

function isExpandableWidget(widget: TabWidget): boolean {
  if (widget.kind !== "section") return true;
  const sec = widget.section;
  return Boolean(sec.canvas) || (sec.rows?.length ?? 0) > 0 || (sec.meters?.length ?? 0) > 0;
}

/**
 * Allocates vertical heights to stacked cards inside a single column based on each card's
 * content needs so compact 2-line cards stay sleek while rich SYSTEM/NETWORK cards breathe.
 */
export function allocateVerticalCards(
  colRect: Rect,
  entries: Array<{ widget: TabWidget; index: number }>,
  inHostLane: boolean,
): Array<{ widget: TabWidget; rect: Rect; index: number; inHostLane?: boolean }> {
  if (entries.length === 0 || colRect.rows <= 0) return [];
  if (entries.length === 1) {
    const only = entries[0]!;
    const desired = estimateWidgetDesiredRows(only.widget);
    const h = isExpandableWidget(only.widget)
      ? colRect.rows
      : Math.min(colRect.rows, Math.max(8, desired + 2));
    return [
      {
        widget: only.widget,
        rect: { x: colRect.x, y: colRect.y, columns: colRect.columns, rows: h },
        index: only.index,
        inHostLane,
      },
    ];
  }

  const gap = colRect.rows >= entries.length * 6 ? 1 : 0;
  const totalGaps = gap * (entries.length - 1);
  const availRows = Math.max(entries.length * 3, colRect.rows - totalGaps);
  const desired = entries.map((e) => estimateWidgetDesiredRows(e.widget));
  const sumDesired = desired.reduce((a, b) => a + b, 0);

  let heights: number[];
  if (sumDesired <= availRows) {
    heights = [...desired];
    let slack = availRows - sumDesired;
    // Give extra breathing room only to rich cards (e.g. SYSTEM processes / NETWORK peers),
    // keeping tiny 1-2 line cards (e.g. Ethernet-only or unavailable Docker) compact.
    const expandableIdx = entries
      .map((e, i) => (isExpandableWidget(e.widget) ? i : -1))
      .filter((i) => i >= 0);
    if (slack > 0 && expandableIdx.length > 0) {
      const capPerCard = 5;
      const given = new Map<number, number>();
      let progressed = true;
      while (slack > 0 && progressed) {
        progressed = false;
        for (const i of expandableIdx) {
          if (slack <= 0) break;
          const already = given.get(i) ?? 0;
          if (already >= capPerCard) continue;
          heights[i] = (heights[i] ?? 5) + 1;
          given.set(i, already + 1);
          slack -= 1;
          progressed = true;
        }
      }
    }
  } else {
    // Protect compact cards (<= 6 desired rows, e.g. 2-line Network or Docker error) from
    // losing their last line while taller cards absorb the vertical squeeze proportionally.
    const rawFloors = desired.map((d) => Math.min(d, 6));
    const sumFloors = rawFloors.reduce((a, b) => a + b, 0);
    const floors =
      sumFloors <= availRows
        ? rawFloors
        : desired.map(() => Math.max(3, Math.floor(availRows / entries.length)));
    const flexPool = Math.max(0, availRows - floors.reduce((a, b) => a + b, 0));
    const flexWeights = desired.map((d, i) => Math.max(0, d - floors[i]!));
    const totalFlex = flexWeights.reduce((a, b) => a + b, 0);
    heights = desired.map((_, i) =>
      totalFlex > 0
        ? floors[i]! + Math.floor((flexPool * flexWeights[i]!) / totalFlex)
        : floors[i]!,
    );
    let rem = availRows - heights.reduce((a, b) => a + b, 0);
    // Distribute rounding remainder to the tallest cards first
    const byNeed = desired
      .map((d, i) => ({ d, i }))
      .sort((a, b) => b.d - a.d);
    for (let k = 0; rem > 0 && k < byNeed.length; k++) {
      const idx = byNeed[k]!.i;
      heights[idx] = (heights[idx] ?? 3) + 1;
      rem -= 1;
    }
  }

  const out: Array<{ widget: TabWidget; rect: Rect; index: number; inHostLane?: boolean }> = [];
  let curY = colRect.y;
  const maxY = colRect.y + colRect.rows;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const h = Math.min(heights[i]!, Math.max(0, maxY - curY));
    if (h <= 0) break;
    out.push({
      widget: entry.widget,
      rect: { x: colRect.x, y: curY, columns: colRect.columns, rows: h },
      index: entry.index,
      inHostLane,
    });
    curY += h + gap;
  }
  return out;
}

/**
 * Computes responsive rectangles for any WORK, DESK, or custom tab without ever crushing columns.
 */
export function computeUnifiedTabLayout(
  rect: Rect,
  tab: ResolvedTab,
  widgets: readonly TabWidget[],
  collapsedLanes: readonly WorkLane[],
  tier: LayoutTier,
  activeSlotIndex: number,
  machines: readonly MachineInfo[] = [],
): ResolvedTabLayout {
  let collapsedBar: Rect | null = null;
  let contentRect = rect;
  if (collapsedLanes.length > 0 && rect.rows > 9) {
    const [bar, rest] = split2(rect, "rows", [1, -1], 1);
    collapsedBar = bar;
    contentRect = rest;
  }

  if (widgets.length === 0) {
    return {
      collapsedLanes: [...collapsedLanes],
      collapsedBar,
      hostHeaders: [],
      items: [],
      totalSlots: 0,
      visibleStart: 0,
      visibleCount: 0,
      paged: false,
    };
  }

  const hasSections = widgets.some((w) => w.kind === "section");
  const mode: "columns" | "grid" | "rows" =
    tab.layout !== "auto"
      ? tab.layout
      : tab.kind === "desk" || (tab.kind === "custom" && hasSections && widgets.length > 3)
        ? "grid"
        : "columns";

  const tierMaxCols =
    tier === "compact" ? 1 : tier === "standard" ? 2 : tier === "wide" ? 3 : 4;
  const maxCols = tab.columns ? Math.min(tierMaxCols, tab.columns) : tierMaxCols;

  if (mode === "columns") {
    const visibleCount = Math.min(maxCols, widgets.length);
    const clampedIdx = Math.max(0, Math.min(activeSlotIndex, widgets.length - 1));
    const start = Math.min(clampedIdx, Math.max(0, widgets.length - visibleCount));
    const slice = widgets.slice(start, start + visibleCount);
    const colRects = split(
      contentRect,
      "columns",
      slice.map(() => -1),
      1,
    );
    return {
      collapsedLanes: [...collapsedLanes],
      collapsedBar,
      hostHeaders: [],
      items: slice.map((widget, i) => ({
        widget,
        rect: colRects[i]!,
        index: start + i,
      })),
      totalSlots: widgets.length,
      visibleStart: start,
      visibleCount,
      paged: widgets.length > visibleCount,
    };
  }

  // Multi-host section grids (e.g. DESK across hub + laptop + mini):
  // Organize into crisp vertical host lanes (1 column per machine) instead of scrambling
  // hosts across round-robin grid cells!
  const allSections = widgets.every((w) => w.kind === "section");
  if (mode === "grid" && allSections) {
    const byHost = new Map<string, Array<{ widget: TabWidget; index: number }>>();
    widgets.forEach((widget, index) => {
      const host = widget.kind === "section" ? widget.section.host : "";
      const list = byHost.get(host) ?? [];
      list.push({ widget, index });
      byHost.set(host, list);
    });

    if (byHost.size >= 2) {
      const machineMap = new Map<string, MachineInfo>();
      const sortedMachines = [...machines].sort((a, b) => {
        if (a.role === "hub" && b.role !== "hub") return -1;
        if (b.role === "hub" && a.role !== "hub") return 1;
        return a.hostname.localeCompare(b.hostname);
      });
      const orderedHosts: string[] = [];
      for (const m of sortedMachines) {
        machineMap.set(m.hostname, m);
        if (byHost.has(m.hostname) && !orderedHosts.includes(m.hostname)) {
          orderedHosts.push(m.hostname);
        }
      }
      const extraHosts = [...byHost.keys()]
        .filter((h) => !orderedHosts.includes(h))
        .sort((a, b) => a.localeCompare(b));
      orderedHosts.push(...extraHosts);

      const visibleCount = Math.min(maxCols, orderedHosts.length);
      const clampedIdx = Math.max(0, Math.min(activeSlotIndex, orderedHosts.length - 1));
      const start = Math.min(clampedIdx, Math.max(0, orderedHosts.length - visibleCount));
      const visibleHosts = orderedHosts.slice(start, start + visibleCount);

      const colRects = split(
        contentRect,
        "columns",
        visibleHosts.map(() => -1),
        1,
      );

      const hostHeaders: HostLaneHeader[] = [];
      const items: Array<{ widget: TabWidget; rect: Rect; index: number; inHostLane?: boolean }> = [];

      visibleHosts.forEach((host, ci) => {
        const colRect = colRects[ci]!;
        const entries = byHost.get(host) ?? [];
        const m = machineMap.get(host);
        const metaParts: string[] = [];
        if (m?.role) metaParts.push(m.role);
        if (m?.tailscaleIp) metaParts.push(m.tailscaleIp);
        else if (m?.os) metaParts.push(m.os);

        let cardsRect = colRect;
        if (colRect.rows >= 8) {
          const [headerRect, bodyRect] = split2(colRect, "rows", [1, -1], 0);
          hostHeaders.push({
            host,
            rect: headerRect,
            online: m ? m.online : true,
            meta: metaParts.join(" · "),
          });
          cardsRect = bodyRect;
        }
        items.push(...allocateVerticalCards(cardsRect, entries, true));
      });

      return {
        collapsedLanes: [...collapsedLanes],
        collapsedBar,
        hostHeaders,
        items,
        totalSlots: orderedHosts.length,
        visibleStart: start,
        visibleCount,
        paged: orderedHosts.length > visibleCount,
      };
    }
  }

  // Single-host `grid`, mixed-widget `grid`, or explicit `rows` layout:
  // distributes across up to `colCount` columns with content-aware vertical card heights
  const colCount = mode === "rows" ? 1 : Math.min(maxCols, widgets.length);
  const colRects = split(
    contentRect,
    "columns",
    Array.from({ length: colCount }, () => -1),
    1,
  );
  const buckets: Array<Array<{ widget: TabWidget; index: number }>> = Array.from(
    { length: colCount },
    () => [],
  );
  widgets.forEach((widget, index) => {
    buckets[index % colCount]!.push({ widget, index });
  });

  const items: Array<{ widget: TabWidget; rect: Rect; index: number; inHostLane?: boolean }> = [];
  buckets.forEach((colEntries, ci) => {
    if (colEntries.length === 0) return;
    items.push(...allocateVerticalCards(colRects[ci]!, colEntries, false));
  });

  return {
    collapsedLanes: [...collapsedLanes],
    collapsedBar,
    hostHeaders: [],
    items,
    totalSlots: widgets.length,
    visibleStart: 0,
    visibleCount: widgets.length,
    paged: false,
  };
}
