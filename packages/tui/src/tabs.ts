import type {
  BridgeSnapshot,
  HostSection,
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
  kind: "cmd" | "work" | "desk" | "plugins" | "custom";
  plugins?: string[];
  layout: TabLayoutMode;
  columns?: number;
  exclusive?: boolean;
}

export type TabWidget =
  | { kind: "lane"; pluginId: string; lane: WorkLane; priority: number }
  | { kind: "usage"; pluginId: string; priority: number }
  | { kind: "section"; pluginId: string; section: HostSection; priority: number };

export interface ResolvedTabLayout {
  collapsedLanes: WorkLane[];
  collapsedBar: Rect | null;
  items: Array<{ widget: TabWidget; rect: Rect; index: number }>;
  totalSlots: number;
  paged: boolean;
}

const DEFAULT_TABS: ResolvedTab[] = [
  { id: "cmd", label: "CMD", kind: "cmd", layout: "auto" },
  { id: "work", label: "WORK", kind: "work", layout: "auto" },
  { id: "desk", label: "DESK", kind: "desk", layout: "auto" },
  { id: "plugins", label: "PLUGINS", kind: "plugins", layout: "auto" },
];

function kindOfTabId(id: string): ResolvedTab["kind"] {
  if (id === "cmd" || id === "work" || id === "desk" || id === "plugins") return id;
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
export function resolveTabs(ui?: UiConfig): ResolvedTab[] {
  if (!ui) return DEFAULT_TABS.map((t) => ({ ...t }));

  let list: Array<ResolvedTab & { hidden?: boolean }>;
  if (ui.replaceDefaultTabs && ui.tabs.length > 0) {
    list = ui.tabs.map((t) => ({ ...toResolvedTab(t), hidden: t.hidden }));
  } else {
    list = DEFAULT_TABS.map((t) => ({ ...t }));
    for (const cfg of ui.tabs) {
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

  // Auto-create any custom tab referenced by `[<plugin-id>] tab = "<custom-id>"` if not declared in [[tabs]]
  const knownIds = new Set(list.map((t) => t.id));
  for (const placement of Object.values(ui.placement)) {
    const target = placement.tab?.trim().toLowerCase();
    if (!target || knownIds.has(target)) continue;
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
  const homeTabFor = (pluginId: string, fallback: "work" | "desk"): string => {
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
    defaultTab: "work" | "desk";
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
      host: cw.host ?? snap.localHostname,
      title: cw.title,
      subtitle: cw.subtitle,
      priority: priorityFor(cw.pluginId, cw.priority),
      meters: cw.meters,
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
      defaultTab: "desk",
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
): ResolvedTabLayout {
  let collapsedBar: Rect | null = null;
  let contentRect = rect;
  if (collapsedLanes.length > 0 && rect.rows > 9) {
    const [bar, rest] = split2(rect, "rows", [1, -1], 1);
    collapsedBar = bar;
    contentRect = rest;
  }

  if (widgets.length === 0) {
    return { collapsedLanes: [...collapsedLanes], collapsedBar, items: [], totalSlots: 0, paged: false };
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
      items: slice.map((widget, i) => ({
        widget,
        rect: colRects[i]!,
        index: start + i,
      })),
      totalSlots: widgets.length,
      paged: widgets.length > visibleCount,
    };
  }

  // `grid` or `rows` layout: distributes across up to `colCount` columns, stacking vertically when needed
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

  const items: Array<{ widget: TabWidget; rect: Rect; index: number }> = [];
  buckets.forEach((colEntries, ci) => {
    if (colEntries.length === 0) return;
    const rowRects = split(
      colRects[ci]!,
      "rows",
      colEntries.map(() => -1),
      1,
    );
    colEntries.forEach((entry, ri) => {
      items.push({ widget: entry.widget, rect: rowRects[ri]!, index: entry.index });
    });
  });

  return {
    collapsedLanes: [...collapsedLanes],
    collapsedBar,
    items,
    totalSlots: widgets.length,
    paged: false,
  };
}
