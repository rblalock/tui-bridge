import {
  formatAge,
  formatCompactNumber,
  formatUsd,
  type AgentItem,
  type BridgeSnapshot,
  type HostSection,
  type PluginActionRef,
  type UsageWindowKey,
  type WorkItem,
  type WorkLane,
} from "@tui-bridge/sdk";
import {
  center,
  createSpring,
  createTransition,
  definePrimitive,
  drawBox,
  easeOut,
  type Frame,
  inset,
  paint,
  type Rect,
  type RootProps,
  type Spring,
  split,
  text,
  type Transition,
  truncate,
  wrap,
} from "tui";
import { gridColumnsFor, type LayoutTier } from "./layout.ts";
import {
  type BridgeThemeName,
  type CurveHoverHit,
  inkOn,
  mixColor,
  type PixelSurface,
  type SurfacePalette,
  writeOnPanel,
  writeSplitOnPanel,
} from "./surface.ts";
import { statusColorNum, toneColorNum } from "./theme.ts";

export type BridgeTab = string;
export type CmdMode = "lanes" | "split" | "cards" | "graph" | "recent";

export interface BridgeActionsApi {
  setTab: (tab: BridgeTab) => boolean;
  setCmdMode: (mode: CmdMode) => boolean;
  setUsageWindow: (window: UsageWindowKey) => boolean;
  cycleUsageWindow: () => UsageWindowKey;
  setTheme: (theme: BridgeThemeName) => boolean;
  cycleTheme: () => BridgeThemeName;
  setHostFilter: (host: string) => boolean;
  cycleHostFilter: () => string;
  openPalette: (query?: string) => void;
  closePalette: () => void;
  toggleHelp: (open?: boolean) => void;
  inspectAgent: (agentId: string) => boolean;
  closeInspector: () => void;
  selectWorkLane: (index: number) => void;
  refresh: () => void;
  runAction: (action: PluginActionRef) => void;
}

export interface BridgeControllerProps extends RootProps {
  snapshot: BridgeSnapshot;
  tab: BridgeTab;
  availableTabs?: string[];
  cmdMode: CmdMode;
  usageWindow: UsageWindowKey;
  themeName: BridgeThemeName;
  availableThemes?: string[];
  hostFilter: string;
  paletteOpen: boolean;
  helpOpen: boolean;
  inspectedAgentId: string;
  connected: boolean;
  actions: BridgeActionsApi;
}

export const BridgeController = definePrimitive<
  Record<string, never>,
  BridgeActionsApi,
  BridgeControllerProps,
  {
    Root: import("tui").RootFunction<Record<string, never>, BridgeActionsApi, BridgeControllerProps>;
    Bar: import("tui").PartFunction<Record<string, never>, BridgeActionsApi, BridgeControllerProps>;
  }
>({
  name: "bridge-controller",
  state: () => ({}),
  api: (ctx) => ({
    setTab: (tab) => {
      const ok = ctx.props().actions.setTab(tab);
      ctx.redraw();
      return ok;
    },
    setCmdMode: (mode) => {
      const ok = ctx.props().actions.setCmdMode(mode);
      ctx.redraw();
      return ok;
    },
    setUsageWindow: (w) => {
      const ok = ctx.props().actions.setUsageWindow(w);
      ctx.redraw();
      return ok;
    },
    cycleUsageWindow: () => {
      const res = ctx.props().actions.cycleUsageWindow();
      ctx.redraw();
      return res;
    },
    setTheme: (t) => {
      const ok = ctx.props().actions.setTheme(t);
      ctx.redraw();
      return ok;
    },
    cycleTheme: () => {
      const res = ctx.props().actions.cycleTheme();
      ctx.redraw();
      return res;
    },
    setHostFilter: (h) => {
      const ok = ctx.props().actions.setHostFilter(h);
      ctx.redraw();
      return ok;
    },
    cycleHostFilter: () => {
      const res = ctx.props().actions.cycleHostFilter();
      ctx.redraw();
      return res;
    },
    openPalette: (q) => {
      ctx.props().actions.openPalette(q);
      ctx.redraw();
    },
    closePalette: () => {
      ctx.props().actions.closePalette();
      ctx.redraw();
    },
    toggleHelp: (open) => {
      ctx.props().actions.toggleHelp(open);
      ctx.redraw();
    },
    inspectAgent: (id) => {
      const ok = ctx.props().actions.inspectAgent(id);
      ctx.redraw();
      return ok;
    },
    closeInspector: () => {
      ctx.props().actions.closeInspector();
      ctx.redraw();
    },
    selectWorkLane: (idx) => {
      ctx.props().actions.selectWorkLane(idx);
      ctx.redraw();
    },
    refresh: () => {
      ctx.props().actions.refresh();
      ctx.redraw();
    },
    runAction: (a) => {
      ctx.props().actions.runAction(a);
      ctx.redraw();
    },
  }),
  agent: (root) => {
    const p = root.props;
    const snap = p.snapshot;
    return {
      state: {
        tab: p.tab,
        cmdMode: p.cmdMode,
        usageWindow: p.usageWindow,
        theme: p.themeName,
        hostFilter: p.hostFilter || "all",
        paletteOpen: p.paletteOpen,
        helpOpen: p.helpOpen,
        inspectedAgentId: p.inspectedAgentId,
        connected: p.connected,
        agentCount: snap.agents.length,
        machinesOnline: snap.machines.filter((m) => m.online).length,
      },
      items: snap.machines.map((m) => ({
        value: m.hostname,
        label: `${m.hostname} (${m.online ? "online" : "offline"}, ${m.agentCount} agents)`,
      })),
      actions: {
        setTab: (args) => {
          const t = (args[0] ?? "") as BridgeTab;
          const allowed = root.props.availableTabs ?? ["cmd", "work", "desk", "plugins"];
          if (!allowed.includes(t)) {
            return `invalid tab "${t}" (use ${allowed.join(", ")})`;
          }
          root.api.setTab(t);
          return "";
        },
        setCmdMode: (args) => {
          const raw = args[0] ?? "";
          const m = (raw === "live" || raw === "board" ? "lanes" : raw) as CmdMode;
          if (!["lanes", "split", "cards", "graph", "recent"].includes(m)) {
            return `invalid cmdMode "${raw}" (use board/lanes, split, cards, graph, or recent)`;
          }
          root.api.setCmdMode(m);
          return "";
        },
        setUsageWindow: (args) => {
          const w = (args[0] ?? "") as UsageWindowKey;
          if (!["24h", "7d", "30d", "90d"].includes(w)) {
            return `invalid usage window "${w}" (use 24h, 7d, 30d, or 90d)`;
          }
          root.api.setUsageWindow(w);
          return "";
        },
        setTheme: (args) => {
          const t = (args[0] ?? "") as BridgeThemeName;
          const allowed = root.props.availableThemes ?? ["omarchy", "obsidian", "midnight", "daylight"];
          if (!allowed.includes(t)) {
            return `invalid theme "${t}" (use ${allowed.join(", ")})`;
          }
          root.api.setTheme(t);
          return "";
        },
        setHostFilter: (args) => {
          const raw = args[0] ?? "";
          const next = raw === "all" ? "" : raw;
          if (next && !snap.machines.some((m) => m.hostname === next)) {
            return `unknown host "${next}"`;
          }
          root.api.setHostFilter(next);
          return "";
        },
        openPalette: (args) => {
          root.api.openPalette(args[0] ?? "");
          return "";
        },
        closePalette: () => {
          root.api.closePalette();
          return "";
        },
        toggleHelp: (args) => {
          const v = args[0];
          root.api.toggleHelp(v === undefined ? undefined : v === "true");
          return "";
        },
        inspectAgent: (args) => {
          const id = args[0] ?? "";
          return root.api.inspectAgent(id) ? "" : `agent "${id}" not found`;
        },
        closeInspector: () => {
          root.api.closeInspector();
          return "";
        },
        selectWorkLane: (args) => {
          const n = Number(args[0] ?? 0);
          if (!Number.isFinite(n) || n < 0) return `invalid lane index "${args[0] ?? ""}"`;
          root.api.selectWorkLane(Math.floor(n));
          return "";
        },
        refresh: () => {
          root.api.refresh();
          return "";
        },
      },
    };
  },
  slots: (slot, Root) => {
    const Bar = slot("bar", { draw: () => {} });
    return { Root, Bar };
  },
});

export interface AgentGridProps extends RootProps {
  agents: readonly AgentItem[];
  selectedIndex: number;
  mode: "lanes" | "split" | "cards";
  showSubAgents?: boolean;
  tier: LayoutTier;
  pal: SurfacePalette;
  localHostname?: string;
  onSelectIndex: (index: number) => void;
  onInspect: (agent: AgentItem) => void;
  onRunPrimaryAction: (agent: AgentItem) => void;
  onCopyCommand: (agent: AgentItem, copyFn: (text: string) => void) => void;
  onInterrupt?: (agent: AgentItem) => void;
}

export interface AgentHierarchy {
  roots: Array<{ agent: AgentItem; globalIdx: number }>;
  childrenByParent: Map<string, Array<{ agent: AgentItem; globalIdx: number }>>;
  childCount: number;
  blockedChildren: Array<{ agent: AgentItem; globalIdx: number }>;
}

export function buildAgentHierarchy(agents: readonly AgentItem[]): AgentHierarchy {
  const idSet = new Set(agents.map((a) => a.id));
  const childrenByParent = new Map<string, Array<{ agent: AgentItem; globalIdx: number }>>();
  const roots: Array<{ agent: AgentItem; globalIdx: number }> = [];
  const blockedChildren: Array<{ agent: AgentItem; globalIdx: number }> = [];
  let childCount = 0;

  agents.forEach((agent, globalIdx) => {
    if (agent.parentId && idSet.has(agent.parentId)) {
      childCount++;
      const list = childrenByParent.get(agent.parentId) ?? [];
      list.push({ agent, globalIdx });
      childrenByParent.set(agent.parentId, list);
      if (agent.status === "blocked") {
        blockedChildren.push({ agent, globalIdx });
      }
    } else {
      roots.push({ agent, globalIdx });
    }
  });

  return { roots, childrenByParent, childCount, blockedChildren };
}

function visibleAgentsForBoardOrCards(
  agents: readonly AgentItem[],
  showSubAgents: boolean,
): {
  entries: Array<{ agent: AgentItem; globalIdx: number; liveChildren: AgentItem[] }>;
  hierarchy: AgentHierarchy;
} {
  const hierarchy = buildAgentHierarchy(agents);
  if (showSubAgents || hierarchy.childCount === 0) {
    return {
      hierarchy,
      entries: agents.map((agent, globalIdx) => ({
        agent,
        globalIdx,
        liveChildren: (hierarchy.childrenByParent.get(agent.id) ?? []).map((c) => c.agent),
      })),
    };
  }
  // Default nested mode: show top-level roots + any blocked child requiring direct human approval
  const entries: Array<{ agent: AgentItem; globalIdx: number; liveChildren: AgentItem[] }> = [];
  for (const bc of hierarchy.blockedChildren) {
    entries.push({ agent: bc.agent, globalIdx: bc.globalIdx, liveChildren: [] });
  }
  for (const r of hierarchy.roots) {
    entries.push({
      agent: r.agent,
      globalIdx: r.globalIdx,
      liveChildren: (hierarchy.childrenByParent.get(r.agent.id) ?? []).map((c) => c.agent),
    });
  }
  return { entries, hierarchy };
}

function computeGridCards(
  rect: Rect,
  agents: readonly AgentItem[],
  selectedIndex: number,
  tier: LayoutTier,
  showSubAgents = false,
): Array<{ agent: AgentItem; globalIdx: number; liveChildren: AgentItem[]; cardRect: Rect }> {
  const { entries } = visibleAgentsForBoardOrCards(agents, showSubAgents);
  if (entries.length === 0) return [];
  const selectedPos = Math.max(0, entries.findIndex((e) => e.globalIdx === selectedIndex));
  const cols = gridColumnsFor(tier, entries.length, rect.columns);
  const rowsNeeded = Math.max(1, Math.ceil(entries.length / cols));
  const idealHeight = Math.floor((rect.rows + 1) / rowsNeeded) - 1;
  const cardHeight = Math.max(5, Math.min(tier === "ultrawide" ? 7 : 8, idealHeight));
  const visibleRows = Math.max(1, Math.floor((rect.rows + 1) / (cardHeight + 1)));
  const maxCards = cols * visibleRows;
  const pageStart = Math.floor(selectedPos / maxCards) * maxCards;
  const shown = entries.slice(pageStart, pageStart + maxCards);

  const colRects = split(
    rect,
    "columns",
    Array.from({ length: cols }, () => -1),
    1,
  );

  const out: Array<{ agent: AgentItem; globalIdx: number; liveChildren: AgentItem[]; cardRect: Rect }> = [];
  for (let i = 0; i < shown.length; i++) {
    const item = shown[i]!;
    const r = Math.floor(i / cols);
    const c = i % cols;
    const colRect = colRects[c]!;
    const y = rect.y + r * (cardHeight + 1);
    const h = Math.min(cardHeight, rect.y + rect.rows - y);
    if (h < 4) continue;
    out.push({
      agent: item.agent,
      globalIdx: item.globalIdx,
      liveChildren: item.liveChildren,
      cardRect: { x: colRect.x, y, columns: colRect.columns, rows: h },
    });
  }
  return out;
}

interface LaneEntry {
  agent: AgentItem;
  globalIdx: number;
  liveChildren: AgentItem[];
  cardRect: Rect;
  compact: boolean;
}

interface LaneGroupLayout {
  id: "ready" | "working" | "quiet";
  title: string;
  count: number;
  accent: number;
  laneRect: Rect;
  entries: LaneEntry[];
}

interface SplitRowHit {
  agent: AgentItem;
  globalIdx: number;
  rowRect: Rect;
  isChild: boolean;
  isLastChild: boolean;
  liveChildCount: number;
}

interface SplitButtonHit {
  id: "reply" | "open" | "copy" | "stop";
  label: string;
  rect: Rect;
  primary?: boolean;
}

interface SplitLayout {
  listRect: Rect;
  detailRect: Rect | null;
  rows: SplitRowHit[];
  buttons: SplitButtonHit[];
}

function classifyAgentLane(a: AgentItem): "ready" | "working" | "quiet" {
  if (a.status === "blocked" || a.status === "review") return "ready";
  if (a.status === "working") return "working";
  return "quiet";
}

function statusOrderRank(a: AgentItem): number {
  if (a.status === "blocked") return 0;
  if (a.status === "review") return 1;
  if (a.status === "working") return 2;
  if (a.status === "idle") return 3;
  return 4;
}

function computeLanesLayout(
  rect: Rect,
  agents: readonly AgentItem[],
  pal: SurfacePalette,
  showSubAgents = false,
): LaneGroupLayout[] {
  if (agents.length === 0 || rect.rows < 4 || rect.columns < 20) return [];

  const { entries: visible } = visibleAgentsForBoardOrCards(agents, showSubAgents);
  const readyItems: Array<{ agent: AgentItem; globalIdx: number; liveChildren: AgentItem[] }> = [];
  const workingItems: Array<{ agent: AgentItem; globalIdx: number; liveChildren: AgentItem[] }> = [];
  const quietItems: Array<{ agent: AgentItem; globalIdx: number; liveChildren: AgentItem[] }> = [];

  for (const item of visible) {
    const lane = classifyAgentLane(item.agent);
    if (lane === "ready") readyItems.push(item);
    else if (lane === "working") workingItems.push(item);
    else quietItems.push(item);
  }

  readyItems.sort((a, b) => statusOrderRank(a.agent) - statusOrderRank(b.agent));

  const defs: Array<{
    id: "ready" | "working" | "quiet";
    title: string;
    accent: number;
    items: Array<{ agent: AgentItem; globalIdx: number; liveChildren: AgentItem[] }>;
    weight: number;
  }> = [];

  if (readyItems.length > 0) {
    defs.push({
      id: "ready",
      title: "NEEDS YOU",
      accent: readyItems.some((x) => x.agent.status === "blocked") ? pal.red : pal.amber,
      items: readyItems,
      weight: workingItems.length > 0 ? 35 : 70,
    });
  }
  if (workingItems.length > 0) {
    defs.push({
      id: "working",
      title: "WORKING",
      accent: pal.blue,
      items: workingItems,
      weight: readyItems.length > 0 && quietItems.length > 0 ? 47 : readyItems.length > 0 ? 65 : 78,
    });
  }
  if (quietItems.length > 0) {
    defs.push({
      id: "quiet",
      title: "SLEEPING",
      accent: pal.green,
      items: quietItems,
      weight: readyItems.length > 0 || workingItems.length > 0 ? 18 : 100,
    });
  }

  if (defs.length === 0) return [];

  const gap = 1;
  const totalWeight = defs.reduce((s, d) => s + d.weight, 0);
  const availCols = Math.max(10, rect.columns - gap * (defs.length - 1));
  const laneWidths: number[] = [];
  let assigned = 0;
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i]!;
    if (i === defs.length - 1) {
      laneWidths.push(Math.max(12, availCols - assigned));
    } else {
      const w = Math.max(20, Math.round((availCols * d.weight) / totalWeight));
      laneWidths.push(w);
      assigned += w;
    }
  }

  const out: LaneGroupLayout[] = [];
  let curX = rect.x;

  for (let i = 0; i < defs.length; i++) {
    const d = defs[i]!;
    const laneCols = laneWidths[i]!;
    const laneRect: Rect = { x: curX, y: rect.y, columns: laneCols, rows: rect.rows };
    curX += laneCols + gap;

    const innerX = laneRect.x + 1;
    const innerW = Math.max(8, laneRect.columns - 2);
    const bodyY = laneRect.y + 2;
    const bodyRows = Math.max(1, laneRect.rows - 2);

    // Pack WORKING lane into 2 crisp columns when there are >=4 items and room for 2 readable columns
    const useTwoCols = d.id === "working" && d.items.length >= 4 && innerW >= 54;
    const cols = useTwoCols ? 2 : 1;
    const colGap = 1;
    const cellW = cols === 2 ? Math.floor((innerW - colGap) / 2) : innerW;
    const rowsNeeded = Math.ceil(d.items.length / cols);

    let cardH: number;
    if (d.id === "ready") {
      const ideal = Math.floor((bodyRows + 1) / Math.max(1, rowsNeeded)) - 1;
      cardH = Math.max(3, Math.min(5, ideal));
    } else if (d.id === "working") {
      const ideal = Math.floor((bodyRows + 1) / Math.max(1, rowsNeeded)) - 1;
      cardH = Math.max(2, Math.min(useTwoCols ? 3 : 4, ideal));
    } else {
      const ideal = Math.floor((bodyRows + 1) / Math.max(1, rowsNeeded)) - 1;
      cardH = Math.max(2, Math.min(4, ideal));
    }

    const rowPitch = cardH + (bodyRows >= rowsNeeded * (cardH + 1) - 1 ? 1 : 0);
    const maxRowsVisible = Math.max(1, Math.floor((bodyRows + (rowPitch > cardH ? 1 : 0)) / Math.max(1, rowPitch)));
    const maxCards = cols * maxRowsVisible;

    const entries: LaneEntry[] = [];
    for (let idx = 0; idx < Math.min(d.items.length, maxCards); idx++) {
      const item = d.items[idx]!;
      const r = Math.floor(idx / cols);
      const c = idx % cols;
      const x = innerX + c * (cellW + colGap);
      const w = c === cols - 1 ? innerX + innerW - x : cellW;
      const y = bodyY + r * rowPitch;
      const h = Math.min(cardH, laneRect.y + laneRect.rows - y);
      if (h < 2) continue;
      entries.push({
        agent: item.agent,
        globalIdx: item.globalIdx,
        liveChildren: item.liveChildren,
        cardRect: { x, y, columns: w, rows: h },
        compact: h <= 3 || useTwoCols,
      });
    }

    out.push({
      id: d.id,
      title: d.title,
      count: d.items.length,
      accent: d.accent,
      laneRect,
      entries,
    });
  }

  return out;
}

function computeSplitLayout(
  rect: Rect,
  agents: readonly AgentItem[],
  selectedIndex: number,
): SplitLayout {
  const showDetail = rect.columns >= 88;
  const listCols = showDetail ? Math.max(46, Math.round(rect.columns * 0.56)) : rect.columns;
  const listRect: Rect = { x: rect.x, y: rect.y, columns: listCols, rows: rect.rows };
  const detailRect: Rect | null = showDetail
    ? {
        x: rect.x + listCols + 1,
        y: rect.y,
        columns: Math.max(24, rect.columns - listCols - 1),
        rows: rect.rows,
      }
    : null;

  // Build hierarchical display order: top-level roots sorted by urgency, with children indented right underneath!
  const hierarchy = buildAgentHierarchy(agents);
  const sortedRoots = [...hierarchy.roots].sort((a, b) => statusOrderRank(a.agent) - statusOrderRank(b.agent));
  const ordered: Array<{
    agent: AgentItem;
    globalIdx: number;
    isChild: boolean;
    isLastChild: boolean;
    liveChildCount: number;
  }> = [];

  for (const r of sortedRoots) {
    const kids = [...(hierarchy.childrenByParent.get(r.agent.id) ?? [])].sort(
      (a, b) => statusOrderRank(a.agent) - statusOrderRank(b.agent),
    );
    ordered.push({
      agent: r.agent,
      globalIdx: r.globalIdx,
      isChild: false,
      isLastChild: false,
      liveChildCount: kids.length,
    });
    kids.forEach((k, idx) => {
      ordered.push({
        agent: k.agent,
        globalIdx: k.globalIdx,
        isChild: true,
        isLastChild: idx === kids.length - 1,
        liveChildCount: 0,
      });
    });
  }

  const safeIdx = Math.max(0, Math.min(selectedIndex, Math.max(0, agents.length - 1)));
  const selectedPos = Math.max(0, ordered.findIndex((s) => s.globalIdx === safeIdx));
  const bodyY = listRect.y + 2;
  const visibleRows = Math.max(1, listRect.rows - 3);
  let scrollStart = 0;
  if (selectedPos >= visibleRows) {
    scrollStart = selectedPos - visibleRows + 1;
  }

  const rows: SplitRowHit[] = [];
  for (let i = 0; i < Math.min(visibleRows, ordered.length - scrollStart); i++) {
    const item = ordered[scrollStart + i]!;
    rows.push({
      agent: item.agent,
      globalIdx: item.globalIdx,
      isChild: item.isChild,
      isLastChild: item.isLastChild,
      liveChildCount: item.liveChildCount,
      rowRect: {
        x: listRect.x + 1,
        y: bodyY + i,
        columns: Math.max(4, listRect.columns - 2),
        rows: 1,
      },
    });
  }

  const buttons: SplitButtonHit[] = [];
  const selected = agents[safeIdx];
  if (detailRect && selected && detailRect.rows >= 8) {
    const canReply = Boolean(selected.actions?.some((a) => a.id === "send"));
    const canStop = Boolean(selected.actions?.some((a) => a.id === "interrupt"));
    const specs: Array<{ id: SplitButtonHit["id"]; label: string; primary?: boolean }> = [];
    if (canReply) specs.push({ id: "reply", label: " [r] Reply ", primary: true });
    specs.push({ id: "open", label: " [o] Open ", primary: !canReply });
    specs.push({ id: "copy", label: " [y] Copy " });
    if (canStop) specs.push({ id: "stop", label: " [x] Stop " });

    let bx = detailRect.x + 2;
    const by = detailRect.y + detailRect.rows - 2;
    const maxX = detailRect.x + detailRect.columns - 2;
    for (const sp of specs) {
      if (bx + sp.label.length > maxX) break;
      buttons.push({
        id: sp.id,
        label: sp.label,
        primary: sp.primary,
        rect: { x: bx, y: by, columns: sp.label.length, rows: 1 },
      });
      bx += sp.label.length + 1;
    }
  }

  return { listRect, detailRect, rows, buttons };
}

const agentAttentionFlashes = new Map<string, { prevStatus: string; transition: Transition }>();

function resolveAttentionAccent(agent: AgentItem, pal: SurfacePalette, frame?: Frame): number {
  const baseAccent = statusColorNum(agent.status, pal);
  let accent = baseAccent;
  let entry = agentAttentionFlashes.get(agent.id);
  if (!entry) {
    entry = { prevStatus: agent.status, transition: createTransition(1, { duration: 350, easing: easeOut }) };
    agentAttentionFlashes.set(agent.id, entry);
  } else if (entry.prevStatus !== agent.status) {
    if (agent.status === "blocked" || agent.status === "review") {
      entry.transition.set(0);
      entry.transition.to(1);
    }
    entry.prevStatus = agent.status;
  }
  if (frame && entry.transition.moving) {
    const progress = entry.transition.update(frame);
    accent = mixColor(pal.white, baseAccent, progress);
  }
  return accent;
}

export function paintAgentGridPixels(
  surface: PixelSurface,
  rect: Rect,
  agents: readonly AgentItem[],
  selectedIndex: number,
  tier: LayoutTier,
  frame?: Frame,
  mode: "lanes" | "split" | "cards" = "lanes",
  showSubAgents = false,
): void {
  const pal = surface.palette;
  const safeIdx = Math.max(0, Math.min(selectedIndex, Math.max(0, agents.length - 1)));

  if (mode === "cards") {
    const cards = computeGridCards(rect, agents, safeIdx, tier, showSubAgents);
    for (const { globalIdx, cardRect } of cards) {
      const isSelected = globalIdx === safeIdx;
      surface.panel(cardRect, {
        bg: isSelected ? pal.panelFocus : pal.panel,
      });
    }
    return;
  }

  if (mode === "split") {
    const layout = computeSplitLayout(rect, agents, safeIdx);
    surface.panel(layout.listRect, { bg: pal.panel });
    if (layout.detailRect) {
      surface.panel(layout.detailRect, { bg: pal.panelFocus });
    }
    return;
  }

  // LANES mode (Concept A) — clean flat panels with thin left rails drawn in Pass 2 (no chunky topAccent bars!)
  const laneBg = mixColor(pal.bg, pal.panel, 0.45);
  const lanes = computeLanesLayout(rect, agents, pal, showSubAgents);
  for (const lane of lanes) {
    surface.panel(lane.laneRect, { bg: laneBg });
    for (const entry of lane.entries) {
      const isSelected = entry.globalIdx === safeIdx;
      surface.panel(entry.cardRect, {
        bg: isSelected ? pal.panelFocus : pal.panel,
      });
    }
  }
}

export const AgentGrid = definePrimitive<
  Record<string, never>,
  {
    move: (delta: number) => void;
    selectIndex: (idx: number) => void;
    selectById: (id: string) => boolean;
    inspectCurrent: () => boolean;
    inspectById: (id: string) => boolean;
    openById: (id: string) => boolean;
  },
  AgentGridProps,
  {
    Root: import("tui").RootFunction<
      Record<string, never>,
      {
        move: (delta: number) => void;
        selectIndex: (idx: number) => void;
        selectById: (id: string) => boolean;
        inspectCurrent: () => boolean;
        inspectById: (id: string) => boolean;
        openById: (id: string) => boolean;
      },
      AgentGridProps
    >;
    Grid: import("tui").PartFunction<
      Record<string, never>,
      {
        move: (delta: number) => void;
        selectIndex: (idx: number) => void;
        selectById: (id: string) => boolean;
        inspectCurrent: () => boolean;
        inspectById: (id: string) => boolean;
        openById: (id: string) => boolean;
      },
      AgentGridProps
    >;
  }
>({
  name: "agent-grid",
  state: () => ({}),
  api: (ctx) => ({
    move: (delta) => {
      const p = ctx.props();
      if (p.agents.length === 0) return;
      const next = (p.selectedIndex + delta + p.agents.length) % p.agents.length;
      p.onSelectIndex(next);
      ctx.redraw();
    },
    selectIndex: (idx) => {
      const p = ctx.props();
      if (idx < 0 || idx >= p.agents.length) return;
      p.onSelectIndex(idx);
      ctx.redraw();
    },
    selectById: (id) => {
      const p = ctx.props();
      const idx = p.agents.findIndex((a) => a.id === id || a.name.toLowerCase().includes(id.toLowerCase()));
      if (idx < 0) return false;
      p.onSelectIndex(idx);
      ctx.redraw();
      return true;
    },
    inspectCurrent: () => {
      const p = ctx.props();
      const target = p.agents[p.selectedIndex];
      if (!target) return false;
      p.onInspect(target);
      ctx.redraw();
      return true;
    },
    inspectById: (id) => {
      const p = ctx.props();
      const idx = p.agents.findIndex((a) => a.id === id || a.name.toLowerCase().includes(id.toLowerCase()));
      if (idx < 0) return false;
      p.onSelectIndex(idx);
      p.onInspect(p.agents[idx]!);
      ctx.redraw();
      return true;
    },
    openById: (id) => {
      const p = ctx.props();
      const target = p.agents.find((a) => a.id === id || a.name.toLowerCase().includes(id.toLowerCase()));
      if (!target) return false;
      p.onRunPrimaryAction(target);
      ctx.redraw();
      return true;
    },
  }),
  agent: (root) => {
    const p = root.props;
    const selected = p.agents[p.selectedIndex];
    return {
      state: {
        count: p.agents.length,
        selectedId: selected?.id ?? "",
        selectedName: selected?.name ?? "",
        blockedCount: p.agents.filter((a) => a.status === "blocked").length,
        reviewCount: p.agents.filter((a) => a.status === "review").length,
        workingCount: p.agents.filter((a) => a.status === "working").length,
      },
      items: p.agents.map((a) => ({
        value: a.id,
        label: `[${a.statusLabel}] ${a.kindLabel}: ${a.name} (${a.workspace} @ ${a.host})`,
      })),
      actions: {
        select: (args) => (root.api.selectById(args[0] ?? "") ? "" : `no agent "${args[0] ?? ""}"`),
        inspect: (args) => {
          if (!args[0]) return root.api.inspectCurrent() ? "" : "no selected agent";
          return root.api.inspectById(args[0]) ? "" : `no agent "${args[0]}"`;
        },
        open: (args) => {
          const id = args[0] ?? selected?.id ?? "";
          return root.api.openById(id) ? "" : `no agent "${id}"`;
        },
        next: () => {
          root.api.move(1);
          return "";
        },
        prev: () => {
          root.api.move(-1);
          return "";
        },
      },
    };
  },
  slots: (slot, Root) => {
    const Grid = slot("grid", {
      focusable: true,
      keys: (key, part) => {
        if (key.name === "right" || key.name === "down" || (key.name === "char" && key.text === "j")) {
          part.api.move(1);
          return true;
        }
        if (key.name === "left" || key.name === "up" || (key.name === "char" && key.text === "k")) {
          part.api.move(-1);
          return true;
        }
        if (key.name === "enter" || (key.name === "char" && key.text === " ")) {
          return part.api.inspectCurrent();
        }
        return false;
      },
      mouse: (key, part) => {
        const m = key.mouse;
        if (!m) return false;
        if (m.action === "scroll-down") {
          part.api.move(1);
          return true;
        }
        if (m.action === "scroll-up") {
          part.api.move(-1);
          return true;
        }
        if (m.action !== "press" || m.button !== "left") return false;

        if (part.props.mode === "cards") {
          const cards = computeGridCards(
            part.rect,
            part.props.agents,
            part.props.selectedIndex,
            part.props.tier,
            Boolean(part.props.showSubAgents),
          );
          for (const { agent, globalIdx, cardRect } of cards) {
            if (
              m.x >= cardRect.x &&
              m.x < cardRect.x + cardRect.columns &&
              m.y >= cardRect.y &&
              m.y < cardRect.y + cardRect.rows
            ) {
              part.api.selectIndex(globalIdx);
              part.api.inspectById(agent.id);
              return true;
            }
          }
          return false;
        }

        if (part.props.mode === "split") {
          const layout = computeSplitLayout(part.rect, part.props.agents, part.props.selectedIndex);
          for (const row of layout.rows) {
            const r = row.rowRect;
            if (m.x >= r.x && m.x < r.x + r.columns && m.y >= r.y && m.y < r.y + r.rows) {
              if (row.globalIdx === part.props.selectedIndex && !layout.detailRect) {
                part.api.inspectById(row.agent.id);
              } else {
                part.api.selectIndex(row.globalIdx);
              }
              return true;
            }
          }
          const selected = part.props.agents[part.props.selectedIndex];
          if (selected) {
            for (const btn of layout.buttons) {
              const r = btn.rect;
              if (m.x >= r.x && m.x < r.x + r.columns && m.y >= r.y && m.y < r.y + r.rows) {
                if (btn.id === "reply") {
                  part.api.inspectById(selected.id);
                } else if (btn.id === "open") {
                  part.props.onRunPrimaryAction(selected);
                } else if (btn.id === "copy") {
                  part.props.onCopyCommand(selected, (t) => part.frame.copy(t));
                } else if (btn.id === "stop") {
                  part.props.onInterrupt?.(selected);
                }
                return true;
              }
            }
          }
          return false;
        }

        const lanes = computeLanesLayout(part.rect, part.props.agents, part.props.pal, Boolean(part.props.showSubAgents));
        for (const lane of lanes) {
          for (const entry of lane.entries) {
            const r = entry.cardRect;
            if (m.x >= r.x && m.x < r.x + r.columns && m.y >= r.y && m.y < r.y + r.rows) {
              part.api.selectIndex(entry.globalIdx);
              part.api.inspectById(entry.agent.id);
              return true;
            }
          }
        }
        return false;
      },
      draw: (part) => {
        const { frame, rect, props } = part;
        const pal = props.pal;
        const safeIdx = Math.max(0, Math.min(props.selectedIndex, Math.max(0, props.agents.length - 1)));

        if (props.mode === "cards") {
          const cards = computeGridCards(rect, props.agents, safeIdx, props.tier, Boolean(props.showSubAgents));
          for (const { agent, globalIdx, liveChildren, cardRect } of cards) {
            const isSelected = globalIdx === safeIdx;
            const bg = isSelected ? pal.panelFocus : pal.panel;
            const accent = resolveAttentionAccent(agent, pal, frame);
            const railGlyph = isSelected ? "┃" : "▎";
            for (let ry = 0; ry < cardRect.rows; ry++) {
              text(frame, cardRect.x, cardRect.y + ry, railGlyph, inkOn(accent, bg, { bold: isSelected }));
            }
            const x = cardRect.x + 2;
            const y0 = cardRect.y;
            const h = cardRect.rows;
            const w = Math.max(4, cardRect.columns - 3);

            const dot = agent.status === "blocked" ? "✕" : "●";
            text(frame, x, y0, dot, inkOn(accent, bg, { bold: true }));
            writeSplitOnPanel(
              frame,
              x + 2,
              y0,
              Math.max(1, w - 2),
              agent.kindLabel,
              agent.statusLabel,
              accent,
              accent,
              bg,
              { leftBold: true, rightBold: true },
            );

            const titleLines = wrap(agent.name, w);
            writeOnPanel(frame, x, y0 + 1, w, titleLines[0] ?? agent.name, pal.white, bg, {
              bold: true,
              link: agent.jump?.url,
            });
            let nextY = y0 + 2;
            if (titleLines.length > 1 && nextY < y0 + h - 2) {
              writeOnPanel(frame, x, nextY++, w, truncate(titleLines[1]!, w), pal.white, bg, { bold: true });
            }

            if (agent.parentName && nextY < y0 + h - 1) {
              writeOnPanel(frame, x, nextY++, w, truncate(`↳ sub of ${agent.parentName}`, w), pal.violet, bg);
            } else {
              const previewText = agent.latest || agent.activity || "—";
              if (nextY < y0 + h - 1) {
                writeOnPanel(frame, x, nextY++, w, truncate(previewText, w), pal.muted, bg);
              }
            }

            const totalSubs = Math.max(liveChildren.length, agent.graph?.length ?? 0);
            const activeSubs =
              liveChildren.length > 0
                ? liveChildren.filter((c) => c.status === "working").length
                : (agent.graph ?? []).filter((g) => g.status === "working").length;
            if (totalSubs > 0 && nextY < y0 + h - 1) {
              writeOnPanel(
                frame,
                x,
                nextY++,
                w,
                `↳ ${totalSubs} sub-agent${totalSubs > 1 ? "s" : ""}${activeSubs ? ` · ${activeSubs} active` : ""}`,
                pal.violet,
                bg,
              );
            }

            const bottomY = y0 + h - 1;
            if (bottomY >= nextY) {
              const hostText =
                [agent.workspace, agent.host && agent.host !== "cloud" ? agent.host : ""]
                  .filter(Boolean)
                  .join(" · ") || agent.host;
              writeSplitOnPanel(
                frame,
                x,
                bottomY,
                w,
                hostText,
                `${agent.usageModel ? `${truncate(agent.usageModel, 14)} · ` : ""}${formatAge(agent.sinceMs)}`,
                pal.teal,
                pal.faint,
                bg,
              );
            }
          }
          return;
        }

        if (props.mode === "split") {
          const layout = computeSplitLayout(rect, props.agents, safeIdx);
          const { listRect, detailRect, rows, buttons } = layout;

          // List header
          const hdrW = Math.max(8, listRect.columns - 2);
          const showClient = hdrW >= 68;
          const showWs = hdrW >= 48;
          const statusW = 9;
          const clientW = showClient ? Math.min(18, Math.max(12, Math.floor(hdrW * 0.16))) : 0;
          const rightW = 6;
          const wsW = showWs ? Math.min(18, Math.max(10, Math.floor(hdrW * 0.22))) : 0;
          const titleW = Math.max(
            10,
            hdrW - statusW - (showClient ? clientW + 1 : 0) - rightW - (showWs ? wsW + 2 : 1) - 1,
          );
          const titleOff = statusW + (showClient ? clientW + 1 : 0);

          writeOnPanel(frame, listRect.x + 1, listRect.y, statusW, "STATUS", pal.faint, pal.panel, { bold: true });
          if (showClient) {
            writeOnPanel(frame, listRect.x + 1 + statusW, listRect.y, clientW, "CLIENT", pal.faint, pal.panel, { bold: true });
          }
          writeOnPanel(frame, listRect.x + 1 + titleOff, listRect.y, titleW, "AGENT", pal.faint, pal.panel, { bold: true });
          if (showWs) {
            writeOnPanel(frame, listRect.x + 1 + titleOff + titleW + 1, listRect.y, wsW, "WORKSPACE", pal.faint, pal.panel, { bold: true });
          }
          writeOnPanel(
            frame,
            listRect.x + listRect.columns - 1 - rightW,
            listRect.y,
            rightW,
            "   SUB",
            pal.faint,
            pal.panel,
            { bold: true },
          );
          if (listRect.rows >= 3) {
            writeOnPanel(frame, listRect.x + 1, listRect.y + 1, Math.max(4, listRect.columns - 2), "─".repeat(Math.max(4, listRect.columns - 2)), pal.grid, pal.panel);
          }

          for (const row of rows) {
            const { agent, globalIdx, rowRect, isChild, isLastChild, liveChildCount } = row;
            const isSel = globalIdx === safeIdx;
            const rowBg = isSel ? pal.raised : pal.panel;
            const accent = statusColorNum(agent.status, pal);
            if (isSel) {
              paint(
                frame,
                { x: listRect.x, y: rowRect.y, columns: listRect.columns, rows: 1 },
                inkOn(pal.white, rowBg),
              );
              text(frame, listRect.x, rowRect.y, "▎", inkOn(accent, rowBg));
            }
            const shortStatus =
              agent.status === "blocked"
                ? "✕ BLOCK"
                : agent.status === "review"
                  ? "● READY"
                  : agent.status === "working"
                    ? "● WORK"
                    : agent.status === "done"
                      ? "✓ DONE"
                      : "● SLEEP";
            writeOnPanel(
              frame,
              rowRect.x,
              rowRect.y,
              statusW,
              isChild ? ` ${shortStatus}` : shortStatus,
              accent,
              rowBg,
              {
                bold: isSel || agent.status === "blocked" || agent.status === "review",
              },
            );
            if (showClient) {
              writeOnPanel(
                frame,
                rowRect.x + statusW,
                rowRect.y,
                clientW,
                truncate(isChild ? "↳ sub-agent" : agent.kindLabel, clientW),
                isChild ? pal.violet : pal.muted,
                rowBg,
              );
            }
            const treePrefix = isChild ? (isLastChild ? "└─ " : "├─ ") : "";
            writeOnPanel(
              frame,
              rowRect.x + titleOff,
              rowRect.y,
              titleW,
              truncate(`${treePrefix}${agent.name}`, titleW),
              isSel ? pal.white : isChild ? pal.muted : pal.text,
              rowBg,
              { bold: isSel },
            );
            if (showWs) {
              writeOnPanel(
                frame,
                rowRect.x + titleOff + titleW + 1,
                rowRect.y,
                wsW,
                truncate(agent.workspace || agent.host, wsW),
                pal.muted,
                rowBg,
              );
            }
            const subTotal = Math.max(liveChildCount, agent.graph?.length ?? 0);
            const rightLabel = subTotal > 0 ? `↳${subTotal}` : formatAge(agent.sinceMs);
            const paddedRight = rightLabel.padStart(rightW, " ");
            writeOnPanel(
              frame,
              rowRect.x + rowRect.columns - rightW,
              rowRect.y,
              rightW,
              paddedRight,
              subTotal > 0 ? pal.violet : pal.faint,
              rowBg,
            );
          }

          // Right-hand Always-On Live Inspector Pane (with crisp thin left accent rail)
          const selected = props.agents[safeIdx];
          if (detailRect && selected) {
            const dbg = pal.panelFocus;
            const accent = resolveAttentionAccent(selected, pal, frame);
            for (let ry = 0; ry < detailRect.rows; ry++) {
              text(frame, detailRect.x, detailRect.y + ry, "▎", inkOn(accent, dbg));
            }
            const dx = detailRect.x + 2;
            const dw = Math.max(10, detailRect.columns - 4);
            let y = detailRect.y + 1;
            const maxY = detailRect.y + detailRect.rows - 3;

            writeSplitOnPanel(
              frame,
              dx,
              y++,
              dw,
              `● ${selected.statusLabel}`,
              formatAge(selected.sinceMs),
              accent,
              pal.faint,
              dbg,
              { leftBold: true },
            );
            const titleLines = wrap(selected.name, dw);
            for (let ti = 0; ti < Math.min(2, titleLines.length) && y < maxY; ti++) {
              writeOnPanel(frame, dx, y++, dw, titleLines[ti]!, pal.white, dbg, {
                bold: true,
                link: selected.jump?.url,
              });
            }
            y++;

            const kvRows: Array<[string, string, number]> = [
              ["Provider", selected.kindLabel, pal.text],
              [
                "Project",
                [selected.workspace, selected.host && selected.host !== "cloud" ? selected.host : ""]
                  .filter(Boolean)
                  .join(" · ") || selected.host,
                pal.teal,
              ],
            ];
            if (selected.parentName) {
              kvRows.push(["Parent", `↳ ${selected.parentName}`, pal.violet]);
            }
            if (selected.usageModel) {
              kvRows.push([
                "Model",
                `${selected.usageModel}${selected.usageCost ? ` · ${selected.usageCost}` : ""}`,
                pal.muted,
              ]);
            }
            for (const [k, v, vc] of kvRows) {
              if (y >= maxY) break;
              writeOnPanel(frame, dx, y, 10, k, pal.faint, dbg);
              writeOnPanel(frame, dx + 10, y, Math.max(4, dw - 10), truncate(v, Math.max(4, dw - 10)), vc, dbg);
              y++;
            }

            if (selected.graph && selected.graph.length > 0 && y + 1 < maxY) {
              y++;
              const activeSubs = selected.graph.filter((g) => g.status === "working").length;
              writeOnPanel(
                frame,
                dx,
                y++,
                dw,
                `SUB-AGENTS (${selected.graph.length}${activeSubs ? ` · ${activeSubs} active` : ""})`,
                pal.violet,
                dbg,
                { bold: true },
              );
              for (const node of selected.graph.slice(0, Math.min(4, maxY - y))) {
                const nCol = node.status === "blocked" ? pal.red : node.status === "working" ? pal.blue : pal.green;
                const glyph = node.status === "done" ? "✓" : node.status === "blocked" ? "✕" : "●";
                writeOnPanel(
                  frame,
                  dx,
                  y++,
                  dw,
                  `  ${glyph} ${truncate(`${node.label}${node.detail ? ` · ${node.detail}` : ""}`, Math.max(4, dw - 4))}`,
                  nCol,
                  dbg,
                );
              }
            }

            if (y + 1 < maxY) {
              y++;
              writeOnPanel(frame, dx, y++, dw, "LATEST", pal.faint, dbg, { bold: true });
              const bodyText = [selected.activity, selected.latest]
                .filter((s, i, arr) => Boolean(s) && arr.indexOf(s) === i)
                .join(" — ");
              const wrapped = wrap(bodyText || "No recent output", dw);
              for (const line of wrapped.slice(0, Math.max(1, maxY - y))) {
                if (y >= maxY) break;
                writeOnPanel(frame, dx, y++, dw, line, pal.muted, dbg);
              }
            }

            // Clickable action buttons along bottom of detail pane
            for (const btn of buttons) {
              text(
                frame,
                btn.rect.x,
                btn.rect.y,
                btn.label,
                inkOn(btn.primary ? pal.bg : pal.text, btn.primary ? accent : pal.raised, {
                  bold: Boolean(btn.primary),
                }),
              );
            }
          }
          return;
        }

        // LANES mode (Concept A) — thin left accent rails (zero chunky horizontal bars!)
        const laneBg = mixColor(pal.bg, pal.panel, 0.45);
        const lanes = computeLanesLayout(rect, props.agents, pal, Boolean(props.showSubAgents));
        for (const lane of lanes) {
          const { laneRect, title, count, accent, entries } = lane;
          writeSplitOnPanel(
            frame,
            laneRect.x + 1,
            laneRect.y,
            Math.max(4, laneRect.columns - 2),
            `● ${title}`,
            String(count),
            accent,
            accent,
            laneBg,
            { leftBold: true, rightBold: true },
          );
          if (laneRect.rows >= 3) {
            writeOnPanel(
              frame,
              laneRect.x + 1,
              laneRect.y + 1,
              Math.max(4, laneRect.columns - 2),
              "─".repeat(Math.max(4, laneRect.columns - 2)),
              pal.grid,
              laneBg,
            );
          }

          for (const entry of entries) {
            const { agent, globalIdx, liveChildren, cardRect, compact } = entry;
            const isSelected = globalIdx === safeIdx;
            const bg = isSelected ? pal.panelFocus : pal.panel;
            const stAccent = resolveAttentionAccent(agent, pal, frame);
            const railGlyph = isSelected ? "┃" : "▎";
            const railColor =
              agent.status === "blocked" || agent.status === "review" || isSelected
                ? stAccent
                : mixColor(pal.panel, stAccent, 0.65);
            for (let ry = 0; ry < cardRect.rows; ry++) {
              text(frame, cardRect.x, cardRect.y + ry, railGlyph, inkOn(railColor, bg, { bold: isSelected }));
            }

            const x = cardRect.x + 2;
            const y0 = cardRect.y;
            const h = cardRect.rows;
            const w = Math.max(4, cardRect.columns - 3);
            const totalSubs = Math.max(liveChildren.length, agent.graph?.length ?? 0);
            const activeSubs =
              liveChildren.length > 0
                ? liveChildren.filter((c) => c.status === "working").length
                : (agent.graph ?? []).filter((g) => g.status === "working").length;

            if (compact) {
              // Dense 2-3 row card for WORKING / narrow lanes: title left + client right, zero chunky bars!
              writeSplitOnPanel(
                frame,
                x,
                y0,
                w,
                agent.name,
                agent.kindLabel,
                pal.white,
                stAccent,
                bg,
                { leftBold: true, link: agent.jump?.url },
              );
              if (h >= 2) {
                const subTag =
                  totalSubs > 0
                    ? `↳ ${totalSubs} sub${totalSubs > 1 ? "s" : ""}${activeSubs ? ` (${activeSubs} run)` : ""}`
                    : agent.usageModel
                      ? truncate(agent.usageModel, 14)
                      : formatAge(agent.sinceMs);
                const leftMeta = agent.parentName
                  ? `↳ ${agent.parentName}`
                  : agent.workspace || agent.kindLabel;
                writeSplitOnPanel(
                  frame,
                  x,
                  y0 + 1,
                  w,
                  leftMeta,
                  subTag,
                  agent.parentName ? pal.violet : pal.teal,
                  totalSubs > 0 ? pal.violet : pal.faint,
                  bg,
                );
              }
              if (h >= 3) {
                const childPreview =
                  liveChildren.length > 0
                    ? `↳ ${liveChildren.slice(0, 2).map((c) => c.name.replace(/^Sharper fleet:\s*/i, "")).join(", ")}${liveChildren.length > 2 ? `, +${liveChildren.length - 2}` : ""}`
                    : agent.latest || agent.activity || "";
                if (childPreview) {
                  writeOnPanel(
                    frame,
                    x,
                    y0 + 2,
                    w,
                    truncate(childPreview, w),
                    liveChildren.length > 0 ? pal.violet : pal.muted,
                    bg,
                  );
                }
              }
            } else {
              // Breathable hero card for NEEDS YOU / spacious lanes
              const dot = agent.status === "blocked" ? "✕" : "●";
              text(frame, x, y0, dot, inkOn(stAccent, bg, { bold: true }));
              writeSplitOnPanel(
                frame,
                x + 2,
                y0,
                Math.max(1, w - 2),
                agent.kindLabel,
                formatAge(agent.sinceMs),
                stAccent,
                pal.faint,
                bg,
                { leftBold: true },
              );
              const titleLines = wrap(agent.name, w);
              writeOnPanel(frame, x, y0 + 1, w, titleLines[0] ?? agent.name, pal.white, bg, {
                bold: true,
                link: agent.jump?.url,
              });
              let nextY = y0 + 2;
              if (titleLines.length > 1 && nextY < y0 + h - 1) {
                writeOnPanel(frame, x, nextY++, w, truncate(titleLines[1]!, w), pal.white, bg, { bold: true });
              }
              if (agent.parentName && nextY < y0 + h - 1) {
                writeOnPanel(frame, x, nextY++, w, truncate(`↳ sub of ${agent.parentName}`, w), pal.violet, bg);
              } else if (nextY < y0 + h - 1) {
                const previewText = agent.latest || agent.activity || "—";
                writeOnPanel(frame, x, nextY++, w, truncate(previewText, w), pal.muted, bg);
              }
              const bottomY = y0 + h - 1;
              if (bottomY >= nextY && bottomY < y0 + h) {
                const hostText =
                  [agent.workspace, agent.host && agent.host !== "cloud" ? agent.host : ""]
                    .filter(Boolean)
                    .join(" · ") || agent.host;
                const rightInfo =
                  totalSubs > 0
                    ? `↳ ${totalSubs} ${totalSubs === 1 ? "sub" : "subs"}${activeSubs ? ` (${activeSubs})` : ""}`
                    : agent.usageModel
                      ? truncate(agent.usageModel, 14)
                      : "";
                writeSplitOnPanel(
                  frame,
                  x,
                  bottomY,
                  w,
                  hostText,
                  rightInfo,
                  pal.teal,
                  totalSubs > 0 ? pal.violet : pal.faint,
                  bg,
                );
              }
            }
          }

          if (entries.length < count) {
            writeOnPanel(
              frame,
              laneRect.x + 1,
              laneRect.y + laneRect.rows - 1,
              Math.max(4, laneRect.columns - 2),
              `+${count - entries.length} more (press s for SPLIT)`,
              pal.faint,
              laneBg,
            );
          }
        }
      },
    });
    return { Root, Grid };
  },
});

export interface UsagePanelProps extends RootProps {
  snapshot: BridgeSnapshot;
  windowKey: UsageWindowKey;
  focused: boolean;
  pal: SurfacePalette;
  hoverHit: CurveHoverHit | null;
  surface: PixelSurface;
  onWindowChange: (next: UsageWindowKey) => void;
}

const USAGE_WINDOWS: readonly UsageWindowKey[] = ["24h", "7d", "30d", "90d"];

function usageChipPositions(rect: Rect): Array<{ key: UsageWindowKey; x: number; w: number; y: number }> {
  const y = rect.y + 1;
  const chips: Array<{ key: UsageWindowKey; x: number; w: number; y: number }> = [];
  let rx = rect.x + rect.columns - 2;
  for (let i = USAGE_WINDOWS.length - 1; i >= 0; i--) {
    const k = USAGE_WINDOWS[i]!;
    const label = ` ${k.toUpperCase()} `;
    const w = label.length;
    rx -= w;
    if (rx <= rect.x + 10) break;
    chips.unshift({ key: k, x: rx, w, y });
    rx -= 1;
  }
  return chips;
}

const usageMorphState: {
  lastWindow: UsageWindowKey | null;
  fromSeries: number[];
  lastSeries: number[];
  transition: Transition;
} = {
  lastWindow: null,
  fromSeries: [],
  lastSeries: [],
  transition: createTransition(1, { duration: 180, easing: easeOut }),
};

function interpolateSeries(from: number[], to: number[], t: number): number[] {
  if (t >= 0.999 || from.length === 0 || to.length === 0) return to;
  return to.map((v, i) => {
    const fi = Math.min(from.length - 1, Math.round((i / Math.max(1, to.length - 1)) * (from.length - 1)));
    const a = from[fi] ?? 0;
    return a + (v - a) * t;
  });
}

export function paintUsagePanelPixels(
  surface: PixelSurface,
  rect: Rect,
  snapshot: BridgeSnapshot,
  windowKey: UsageWindowKey,
  focused: boolean,
  pointer?: { x: number; y: number },
  frame?: Frame,
): CurveHoverHit | null {
  const usage = snapshot.usage;
  if (!usage) return null;
  const pal = surface.palette;
  const win = usage.windows[windowKey];
  surface.panel(rect, { focused, topAccent: focused ? pal.teal : undefined });

  const x = rect.x + 2;
  const w = Math.max(4, rect.columns - 4);
  if (rect.rows < 8) return null;

  // Trigger 180ms easeOut curve morph ONLY when switching usage windows (0 FPS once settled)
  if (usageMorphState.lastWindow && usageMorphState.lastWindow !== windowKey && usageMorphState.lastSeries.length > 0) {
    usageMorphState.fromSeries = [...usageMorphState.lastSeries];
    usageMorphState.transition.set(0);
    usageMorphState.transition.to(1);
  }
  usageMorphState.lastWindow = windowKey;
  const morphT = frame && usageMorphState.transition.moving ? usageMorphState.transition.update(frame) : 1;
  const animatedSeries = interpolateSeries(usageMorphState.fromSeries, win.dailyTokens, morphT);
  usageMorphState.lastSeries = animatedSeries;

  const heroText = formatCompactNumber(win.totalTokens);
  const heroWidth = surface.digits(x, (rect.y + 3) * 2, heroText, pal.white);

  let hoverHit: CurveHoverHit | null = null;
  if (animatedSeries.length > 1) {
    if (w - heroWidth > 14) {
      hoverHit = surface.areaCurve(
        x + heroWidth + 3,
        (rect.y + 2) * 2 + 1,
        w - heroWidth - 3,
        7,
        animatedSeries,
        pal.teal,
        { fillAlpha: 0.42, fadeLeft: 3, glowTip: true, min: 0, pointer, tipWidth: 16 },
      );
    } else if (rect.rows >= 14) {
      hoverHit = surface.areaCurve(x, (rect.y + 7) * 2, w, 5, animatedSeries, pal.teal, {
        fillAlpha: 0.42,
        glowTip: true,
        min: 0,
        pointer,
        tipWidth: 16,
      });
    }
  }

  const listStartY = w - heroWidth > 14 ? rect.y + 7 : rect.y + 10;

  let y = listStartY + 1;
  const maxY = rect.y + rect.rows - 1;
  for (const p of win.providers) {
    if (y + 2 >= maxY) break;
    if (typeof p.quotaUsedPct === "number") {
      const barColor =
        p.quotaUsedPct >= 85 ? pal.red : p.quotaUsedPct >= 65 ? pal.amber : pal.teal;
      surface.bar(x, (y + 2) * 2 + 1, w, p.quotaUsedPct / 100, barColor);
      y += 4;
    } else {
      y += 3;
    }
  }
  return hoverHit;
}

export const UsagePanelPrimitive = definePrimitive<
  Record<string, never>,
  { setWindow: (next: UsageWindowKey) => void; cycleWindow: () => void },
  UsagePanelProps,
  {
    Root: import("tui").RootFunction<
      Record<string, never>,
      { setWindow: (next: UsageWindowKey) => void; cycleWindow: () => void },
      UsagePanelProps
    >;
    Panel: import("tui").PartFunction<
      Record<string, never>,
      { setWindow: (next: UsageWindowKey) => void; cycleWindow: () => void },
      UsagePanelProps
    >;
  }
>({
  name: "usage-panel",
  state: () => ({}),
  api: (ctx) => ({
    setWindow: (next) => {
      ctx.props().onWindowChange(next);
      ctx.redraw();
    },
    cycleWindow: () => {
      const cur = ctx.props().windowKey;
      const next = USAGE_WINDOWS[(USAGE_WINDOWS.indexOf(cur) + 1) % USAGE_WINDOWS.length]!;
      ctx.props().onWindowChange(next);
      ctx.redraw();
    },
  }),
  agent: (root) => {
    const usage = root.props.snapshot.usage;
    const win = usage?.windows[root.props.windowKey];
    return {
      state: {
        window: root.props.windowKey,
        totalTokens: win?.totalTokens ?? 0,
        sessions: win?.sessions ?? 0,
        estimatedCostUsd: win ? Number(win.estimatedCostUsd.toFixed(2)) : 0,
        reportedCostUsd: win ? Number(win.reportedCostUsd.toFixed(2)) : 0,
      },
      items: (win?.providers ?? []).map((p) => ({
        value: p.id,
        label: `${p.label}: ${formatCompactNumber(p.tokens)} tok${typeof p.quotaUsedPct === "number" ? ` · ${p.quotaUsedPct}% used` : ""}`,
      })),
      actions: {
        setWindow: (args) => {
          const w = (args[0] ?? "") as UsageWindowKey;
          if (!USAGE_WINDOWS.includes(w)) {
            return `invalid window "${w}" (use 24h, 7d, 30d, or 90d)`;
          }
          root.api.setWindow(w);
          return "";
        },
        cycleWindow: () => {
          root.api.cycleWindow();
          return "";
        },
      },
    };
  },
  slots: (slot, Root) => {
    const Panel = slot("panel", {
      mouse: (key, part) => {
        const m = key.mouse;
        if (!m || m.action !== "press" || m.button !== "left") return false;
        for (const chip of usageChipPositions(part.rect)) {
          if (m.y === chip.y && m.x >= chip.x && m.x < chip.x + chip.w) {
            part.api.setWindow(chip.key);
            return true;
          }
        }
        return false;
      },
      draw: (part) => {
        const { frame, rect, props } = part;
        const usage = props.snapshot.usage;
        if (!usage) return;
        const pal = props.pal;
        const win = usage.windows[props.windowKey];
        const bg = props.focused ? pal.panelFocus : pal.panel;
        const x = rect.x + 2;
        const w = Math.max(4, rect.columns - 4);
        const maxY = rect.y + rect.rows - 1;

        writeOnPanel(frame, x, rect.y + 1, 10, "USAGE", props.focused ? pal.teal : pal.white, bg, { bold: true });

        // Directly clickable 24H / 7D / 30D / 90D pills
        for (const chip of usageChipPositions(rect)) {
          const active = chip.key === props.windowKey;
          text(
            frame,
            chip.x,
            chip.y,
            ` ${chip.key.toUpperCase()} `,
            inkOn(active ? pal.white : pal.faint, active ? pal.raised : bg, { bold: active }),
          );
        }

        const costLine = `${formatUsd(win.estimatedCostUsd)} est${win.reportedCostUsd > 0 ? ` · ${formatUsd(win.reportedCostUsd)} rep` : ""} · ${usage.scopeLabel}`;
        writeOnPanel(frame, x, rect.y + 6, w, costLine, pal.teal, bg);

        if (props.hoverHit) {
          const h = props.hoverHit;
          const dayLabel = win.dailyLabels[h.index] ?? "";
          props.surface.mark(frame, h.col, Math.floor(h.pixelY / 2), 0x25cf, pal.white);
          writeOnPanel(frame, h.tipX + 1, h.tipY, 14, dayLabel || "sample", pal.muted, pal.raised);
          writeOnPanel(
            frame,
            h.tipX + 1,
            h.tipY + 1,
            14,
            `${formatCompactNumber(h.value)} tok`,
            pal.white,
            pal.raised,
            { bold: true },
          );
        }

        const heroWidth = formatCompactNumber(win.totalTokens).length * 4;
        const listStartY = w - heroWidth > 14 ? rect.y + 7 : rect.y + 10;
        if (listStartY < maxY) {
          writeOnPanel(frame, x, listStartY, w, "─".repeat(w), pal.grid, bg);
        }
        let y = listStartY + 1;

        for (const p of win.providers) {
          if (y + 1 >= maxY) break;
          const right = p.tokens > 0 ? formatCompactNumber(p.tokens) : "limits";
          writeSplitOnPanel(frame, x, y, w, p.label, right, pal.white, pal.teal, bg, {
            leftBold: true,
          });
          if (y + 1 < maxY) {
            const subLeft = [
              p.estimatedCostUsd ? `${formatUsd(p.estimatedCostUsd)} est` : "",
              p.reportedCostUsd ? `${formatUsd(p.reportedCostUsd)} rep` : "",
              p.quotaLabel && p.quotaUsedPct !== null && p.quotaUsedPct !== undefined
                ? `${p.quotaLabel} ${p.quotaUsedPct}%`
                : "",
            ]
              .filter(Boolean)
              .join(" · ");
            writeSplitOnPanel(
              frame,
              x,
              y + 1,
              w,
              subLeft || (p.note ?? ""),
              p.resetLabel ?? "",
              pal.muted,
              pal.faint,
              bg,
            );
          }
          y += typeof p.quotaUsedPct === "number" ? 4 : 3;
        }
      },
    });
    return { Root, Panel };
  },
});

export interface AgentInspectorProps extends RootProps {
  item: AgentItem;
  localHostname: string;
  pal: SurfacePalette;
  onOpen: () => void;
  onCopy: (text: string) => void;
  onReply?: (text: string) => void;
  onInterrupt?: () => void;
  onClose: () => void;
}

export const AgentInspectorPrimitive = definePrimitive<
  { replying: boolean; draft: string },
  { open: () => void; copy: () => void; reply: (text: string) => boolean; interrupt: () => boolean; close: () => void },
  AgentInspectorProps,
  {
    Root: import("tui").RootFunction<
      { replying: boolean; draft: string },
      { open: () => void; copy: () => void; reply: (text: string) => boolean; interrupt: () => boolean; close: () => void },
      AgentInspectorProps
    >;
    Modal: import("tui").PartFunction<
      { replying: boolean; draft: string },
      { open: () => void; copy: () => void; reply: (text: string) => boolean; interrupt: () => boolean; close: () => void },
      AgentInspectorProps
    >;
  }
>({
  name: "agent-inspector",
  state: () => ({ replying: false, draft: "" }),
  api: (ctx, state) => ({
    open: () => {
      ctx.props().onOpen();
      ctx.redraw();
    },
    copy: () => {
      const p = ctx.props();
      const ag = p.item;
      const textToCopy =
        ag.jump?.resumeCommand ||
        ag.jump?.url ||
        (ag.host !== p.localHostname ? `ssh ${ag.host}` : ag.name);
      p.onCopy(textToCopy);
      ctx.redraw();
    },
    reply: (msg) => {
      const p = ctx.props();
      const trimmed = msg.trim();
      if (!trimmed || !p.onReply) return false;
      p.onReply(trimmed);
      state.replying = false;
      state.draft = "";
      ctx.redraw();
      return true;
    },
    interrupt: () => {
      const p = ctx.props();
      if (!p.onInterrupt) return false;
      p.onInterrupt();
      ctx.redraw();
      return true;
    },
    close: () => {
      state.replying = false;
      state.draft = "";
      ctx.props().onClose();
      ctx.redraw();
    },
  }),
  agent: (root) => {
    const ag = root.props.item;
    const canReply = Boolean(root.props.onReply && ag.actions?.some((a) => a.id === "send"));
    const canInterrupt = Boolean(root.props.onInterrupt && ag.actions?.some((a) => a.id === "interrupt"));
    return {
      state: {
        id: ag.id,
        name: ag.name,
        kind: ag.kind,
        workspace: ag.workspace,
        host: ag.host,
        status: ag.status,
        latest: ag.latest || ag.activity || "",
        model: ag.usageModel || "",
        resumeCommand: ag.jump?.resumeCommand || ag.jump?.url || "",
        canReply,
        canInterrupt,
        replying: root.state.replying,
      },
      items: (ag.graph ?? []).map((g) => ({
        value: g.id,
        label: `${g.label} (${g.status})`,
      })),
      actions: {
        open: () => {
          root.api.open();
          return "";
        },
        copy: () => {
          root.api.copy();
          return "";
        },
        reply: (args) => {
          const msg = args.join(" ").trim();
          if (!msg) return "missing reply message";
          return root.api.reply(msg) ? "" : "reply not supported for this agent";
        },
        interrupt: () => (root.api.interrupt() ? "" : "interrupt not supported for this agent"),
        close: () => {
          root.api.close();
          return "";
        },
      },
    };
  },
  slots: (slot, Root) => {
    const Modal = slot("modal", {
      trap: true,
      keys: (key, part) => {
        const canReply = Boolean(part.props.onReply && part.props.item.actions?.some((a) => a.id === "send"));
        const canInterrupt = Boolean(part.props.onInterrupt && part.props.item.actions?.some((a) => a.id === "interrupt"));

        if (part.state.replying) {
          if (key.name === "escape") {
            part.state.replying = false;
            part.state.draft = "";
            return true;
          }
          if (key.name === "enter") {
            if (part.state.draft.trim()) {
              part.api.reply(part.state.draft);
            } else {
              part.state.replying = false;
              }
            return true;
          }
          if (key.name === "backspace") {
            part.state.draft = part.state.draft.slice(0, -1);
            return true;
          }
          if ((key.name === "char" || key.name === "paste") && key.text && !key.ctrl && !key.alt) {
            part.state.draft += key.text;
            return true;
          }
          return true;
        }

        if (key.name === "escape") {
          part.api.close();
          return true;
        }
        if (key.name === "char" && key.text === "o") {
          part.api.open();
          return true;
        }
        if (key.name === "char" && key.text === "c") {
          part.api.copy();
          return true;
        }
        if (key.name === "char" && key.text === "r" && canReply) {
          part.state.replying = true;
          part.state.draft = "";
          return true;
        }
        if (key.name === "char" && key.text === "x" && canInterrupt) {
          part.api.interrupt();
          return true;
        }
        return false;
      },
      mouse: (key, part) => {
        const m = key.mouse;
        if (!m || m.action !== "press" || m.button !== "left") return false;
        const w = Math.min(82, Math.max(46, part.frame.rect.columns - 6));
        const h = Math.min(19, Math.max(12, part.frame.rect.rows - 4));
        const box = center(part.frame.rect, w, h);
        const inner = inset(box, 2);
        const btnY = inner.y + inner.rows - 1;
        // Click outside dialog closes it
        if (m.x < box.x || m.x >= box.x + box.columns || m.y < box.y || m.y >= box.y + box.rows) {
          part.api.close();
          return true;
        }
        const canReply = Boolean(part.props.onReply && part.props.item.actions?.some((a) => a.id === "send"));
        if (m.y === btnY && !part.state.replying) {
          let bx = inner.x;
          if (m.x >= bx && m.x < bx + 16) {
            part.api.open();
            return true;
          }
          bx += 17;
          if (canReply) {
            if (m.x >= bx && m.x < bx + 11) {
              part.state.replying = true;
              part.state.draft = "";
                return true;
            }
            bx += 12;
          }
          if (m.x >= bx && m.x < bx + 14) {
            part.api.copy();
            return true;
          }
          bx += 15;
          if (m.x >= bx && m.x < bx + 13) {
            part.api.close();
            return true;
          }
        }
        return false;
      },
      draw: (part) => {
        const { frame, props } = part;
        const pal = props.pal;
        const agent = props.item;
        const canReply = Boolean(props.onReply && agent.actions?.some((a) => a.id === "send"));
        const canInterrupt = Boolean(props.onInterrupt && agent.actions?.some((a) => a.id === "interrupt"));
        const w = Math.min(82, Math.max(46, frame.rect.columns - 6));
        const h = Math.min(19, Math.max(12, frame.rect.rows - 4));
        const box = center(frame.rect, w, h);

        paint(frame, box, inkOn(pal.text, pal.panel));
        drawBox(frame.cells, box, {
          border: "rounded",
          title: `${agent.kindLabel} · ${agent.statusLabel}`,
          style: frame.styles.style(inkOn(pal.blue, pal.panel)),
          titleStyle: frame.styles.style(inkOn(pal.white, pal.panel, { bold: true })),
        });
        const inner = inset(box, 2);
        let y = inner.y;
        text(frame, inner.x, y++, truncate(agent.name, inner.columns), inkOn(pal.white, pal.panel, { bold: true }));
        const loc = [agent.workspace, agent.host].filter(Boolean).join(" @ ");
        text(
          frame,
          inner.x,
          y++,
          truncate(`${loc} · ${formatAge(agent.sinceMs)}`, inner.columns),
          inkOn(pal.teal, pal.panel),
        );
        if (agent.parentName) {
          text(
            frame,
            inner.x,
            y++,
            truncate(`↳ Sub-agent of ${agent.parentName}`, inner.columns),
            inkOn(pal.violet, pal.panel),
          );
        }
        if (agent.usageModel || agent.usageTokens || agent.usageCost) {
          const parts = [
            agent.usageModel ? `Model ${agent.usageModel}` : "",
            agent.usageTokens ? `Tokens ${agent.usageTokens}` : "",
            agent.usageCost ? `Cost ${agent.usageCost}` : "",
          ].filter(Boolean);
          text(frame, inner.x, y++, truncate(parts.join(" · "), inner.columns), inkOn(pal.muted, pal.panel));
        }
        y++;
        const latestLines = wrap(agent.latest || agent.activity || "—", inner.columns);
        for (let li = 0; li < Math.min(3, latestLines.length) && y < inner.y + inner.rows - 2; li++) {
          text(frame, inner.x, y++, latestLines[li]!, inkOn(pal.text, pal.panel));
        }

        if (agent.graph && agent.graph.length > 0 && y + 2 < inner.y + inner.rows - 1) {
          y++;
          text(frame, inner.x, y++, "Sub-agents", inkOn(pal.violet, pal.panel, { bold: true }));
          for (const g of agent.graph.slice(0, 4)) {
            if (y >= inner.y + inner.rows - 2) break;
            text(
              frame,
              inner.x,
              y++,
              truncate(`  ● ${g.label} (${g.status})`, inner.columns),
              inkOn(g.status === "working" ? pal.blue : pal.muted, pal.panel),
            );
          }
        }

        const btnY = inner.y + inner.rows - 1;
        if (part.state.replying) {
          const promptRect: Rect = { x: inner.x, y: btnY, columns: inner.columns, rows: 1 };
          paint(frame, promptRect, inkOn(pal.white, pal.raised));
          text(frame, inner.x + 1, btnY, "Reply > ", inkOn(pal.blue, pal.raised, { bold: true }));
          const maxDraft = Math.max(4, inner.columns - 12);
          const shown = part.state.draft.length > maxDraft ? part.state.draft.slice(-maxDraft) : part.state.draft;
          text(frame, inner.x + 9, btnY, `${shown}█`, inkOn(pal.white, pal.raised, { bold: true }));
        } else {
          let bx = inner.x;
          text(frame, bx, btnY, " [o] Open/Focus ", inkOn(pal.white, pal.raised, { bold: true }));
          bx += 17;
          if (canReply) {
            text(frame, bx, btnY, " [r] Reply ", inkOn(pal.teal, pal.raised, { bold: true }));
            bx += 12;
          }
          text(frame, bx, btnY, " [c] Copy Cmd ", inkOn(pal.text, pal.raised));
          bx += 15;
          text(frame, bx, btnY, " [Esc] Close ", inkOn(pal.muted, pal.panel));
          if (canInterrupt && bx + 28 < inner.x + inner.columns) {
            text(frame, bx + 14, btnY, " [x] Stop ", inkOn(pal.amber, pal.panel));
          }
        }
      },
    });
    return { Root, Modal };
  },
});

export interface CommandPalettePrimitiveProps extends RootProps {
  query: string;
  selectedIndex: number;
  matches: Array<{ id: string; label: string }>;
  onSetQuery: (q: string) => void;
  onSelectIndex: (idx: number) => void;
  onActivateIndex: (idx: number) => void;
  onClose: () => void;
}

export const CommandPalettePrimitive = definePrimitive<
  Record<string, never>,
  {
    setQuery: (q: string) => void;
    select: (idx: number) => boolean;
    next: () => void;
    prev: () => void;
    close: () => void;
  },
  CommandPalettePrimitiveProps,
  {
    Root: import("tui").RootFunction<
      Record<string, never>,
      { setQuery: (q: string) => void; select: (idx: number) => boolean; next: () => void; prev: () => void; close: () => void },
      CommandPalettePrimitiveProps
    >;
    Bar: import("tui").PartFunction<
      Record<string, never>,
      { setQuery: (q: string) => void; select: (idx: number) => boolean; next: () => void; prev: () => void; close: () => void },
      CommandPalettePrimitiveProps
    >;
  }
>({
  name: "command-palette",
  state: () => ({}),
  api: (ctx) => ({
    setQuery: (q) => {
      ctx.props().onSetQuery(q);
      ctx.redraw();
    },
    select: (idx) => {
      const p = ctx.props();
      if (idx < 0 || idx >= p.matches.length) return false;
      p.onActivateIndex(idx);
      ctx.redraw();
      return true;
    },
    next: () => {
      const p = ctx.props();
      if (p.matches.length === 0) return;
      p.onSelectIndex((p.selectedIndex + 1) % p.matches.length);
      ctx.redraw();
    },
    prev: () => {
      const p = ctx.props();
      if (p.matches.length === 0) return;
      p.onSelectIndex((p.selectedIndex - 1 + p.matches.length) % p.matches.length);
      ctx.redraw();
    },
    close: () => {
      ctx.props().onClose();
      ctx.redraw();
    },
  }),
  agent: (root) => ({
    state: {
      query: root.props.query,
      matchCount: root.props.matches.length,
      selectedIndex: root.props.selectedIndex,
    },
    items: root.props.matches.slice(0, 20).map((m) => ({ value: m.id, label: m.label })),
    actions: {
      setQuery: (args) => {
        root.api.setQuery(args.join(" "));
        return "";
      },
      select: (args) => {
        const arg = args[0] ?? "0";
        const asNum = Number(arg);
        if (Number.isInteger(asNum) && asNum >= 0 && asNum < root.props.matches.length) {
          return root.api.select(asNum) ? "" : `index ${asNum} out of range`;
        }
        const idx = root.props.matches.findIndex(
          (m) => m.id === arg || m.label.toLowerCase().includes(arg.toLowerCase()),
        );
        return idx >= 0 && root.api.select(idx) ? "" : `no match for "${arg}"`;
      },
      next: () => {
        root.api.next();
        return "";
      },
      prev: () => {
        root.api.prev();
        return "";
      },
      close: () => {
        root.api.close();
        return "";
      },
    },
  }),
  slots: (slot, Root) => {
    const Bar = slot("bar", { draw: () => {} });
    return { Root, Bar };
  },
});

export interface AgentGraphPrimitiveProps extends RootProps {
  agents: readonly AgentItem[];
  selectedIndex: number;
  onSelectIndex: (idx: number) => void;
  onInspect: (agentId: string) => void;
}

export const AgentGraphPrimitive = definePrimitive<
  Record<string, never>,
  { selectById: (id: string) => boolean; inspectById: (id: string) => boolean; move: (delta: number) => void },
  AgentGraphPrimitiveProps,
  {
    Root: import("tui").RootFunction<
      Record<string, never>,
      { selectById: (id: string) => boolean; inspectById: (id: string) => boolean; move: (delta: number) => void },
      AgentGraphPrimitiveProps
    >;
    Canvas: import("tui").PartFunction<
      Record<string, never>,
      { selectById: (id: string) => boolean; inspectById: (id: string) => boolean; move: (delta: number) => void },
      AgentGraphPrimitiveProps
    >;
  }
>({
  name: "agent-graph",
  state: () => ({}),
  api: (ctx) => ({
    selectById: (id) => {
      const p = ctx.props();
      const idx = p.agents.findIndex((a) => a.id === id || a.name.toLowerCase().includes(id.toLowerCase()));
      if (idx < 0) return false;
      p.onSelectIndex(idx);
      ctx.redraw();
      return true;
    },
    inspectById: (id) => {
      const p = ctx.props();
      const idx = p.agents.findIndex((a) => a.id === id || a.name.toLowerCase().includes(id.toLowerCase()));
      if (idx < 0) return false;
      p.onSelectIndex(idx);
      p.onInspect(p.agents[idx]!.id);
      ctx.redraw();
      return true;
    },
    move: (delta) => {
      const p = ctx.props();
      if (p.agents.length === 0) return;
      p.onSelectIndex((p.selectedIndex + delta + p.agents.length) % p.agents.length);
      ctx.redraw();
    },
  }),
  agent: (root) => ({
    state: {
      count: root.props.agents.length,
      selectedId: root.props.agents[root.props.selectedIndex]?.id ?? "",
      subAgentCount: root.props.agents.reduce((s, a) => s + (a.graph?.length ?? 0), 0),
    },
    items: root.props.agents.map((a) => ({
      value: a.id,
      label: `[${a.statusLabel}] ${a.kindLabel}: ${a.name} (${a.host})${a.graph?.length ? ` [${a.graph.length} sub-agents]` : ""}`,
    })),
    actions: {
      select: (args) => (root.api.selectById(args[0] ?? "") ? "" : `no agent "${args[0] ?? ""}"`),
      inspect: (args) => (root.api.inspectById(args[0] ?? "") ? "" : `no agent "${args[0] ?? ""}"`),
      next: () => {
        root.api.move(1);
        return "";
      },
      prev: () => {
        root.api.move(-1);
        return "";
      },
    },
  }),
  slots: (slot, Root) => {
    const Canvas = slot("canvas", { draw: () => {} });
    return { Root, Canvas };
  },
});

export interface DeskSectionProps extends RootProps {
  section: HostSection;
  pal: SurfacePalette;
  omitHostSuffix?: boolean;
  onRowAction?: (action: PluginActionRef) => void;
  onInspectRow?: (row: NonNullable<HostSection["rows"]>[number]) => void;
}

const deskMeterSprings = new Map<string, Spring>();

function parseCanvasColor(raw: number | string | undefined): number | null {
  if (typeof raw === "number") return raw > 0 ? raw & 0xffffff : null;
  if (typeof raw === "string") {
    const s = raw.trim().replace(/^#/, "");
    if (/^[0-9a-fA-F]{6}$/.test(s)) return Number.parseInt(s, 16);
  }
  return null;
}

interface DeskSectionLayout {
  errorY: number | null;
  meters: Array<{
    meter: NonNullable<HostSection["meters"]>[number];
    labelY: number;
    barPixelY: number | null;
    curveTopRow: number | null;
    curveRows: number;
    axisY: number | null;
  }>;
  canvas: {
    topRow: number;
    rows: number;
    captionY: number | null;
  } | null;
  kvStartY: number;
  kvs: Array<{ kv: NonNullable<HostSection["keyValues"]>[number]; y: number }>;
  autoDividerY: number | null;
  rows: Array<{ row: NonNullable<HostSection["rows"]>[number]; y: number }>;
  hiddenFooterY: number | null;
}

function computeDeskCanvasRows(rect: Rect, sec: HostSection, startY: number): number {
  if (!sec.canvas) return 0;
  const maxY = rect.y + rect.rows - 1;
  let afterCanvas = 0;
  if (sec.canvas.caption || sec.canvas.legend) afterCanvas += 2;
  const kvCount = sec.keyValues?.length ?? 0;
  const rowCount = Math.min(sec.rows?.length ?? 0, 6);
  afterCanvas += kvCount + rowCount;
  if (kvCount > 0 && rowCount > 0 && !(sec.keyValues ?? []).some((k) => k.layout === "divider")) {
    afterCanvas += 1;
  }
  const avail = maxY - startY - afterCanvas;
  if (sec.canvas.worldMap) {
    const innerW = Math.max(16, rect.columns - 4);
    const idealMapRows = Math.max(8, Math.min(14, Math.round(innerW / 4.6)));
    return Math.max(6, Math.min(avail, idealMapRows));
  }
  return Math.max(6, Math.min(avail, Math.max(8, rect.rows - 8)));
}

/**
 * Single source of truth for vertical row placement inside a Desk / Custom card.
 * Shared by pixel painting, text drawing, AND mouse click hit-testing so clicks
 * never drift from rendered rows!
 */
function layoutDeskSection(rect: Rect, sec: HostSection): DeskSectionLayout {
  const maxY = rect.y + rect.rows - 1;
  let y = rect.y + 3;
  let errorY: number | null = null;
  if (sec.error && y < maxY) {
    errorY = y++;
  }

  const meters: DeskSectionLayout["meters"] = [];
  for (const m of sec.meters ?? []) {
    if (y + 1 >= maxY) break;
    const labelY = y;
    const showBar = !m.hideBar;
    const barPixelY = showBar ? (y + 1) * 2 + 1 : null;
    y += showBar ? 2 : 1;

    const curveRows = m.curveRows ?? 2;
    const minRectForCurve = curveRows > 2 ? 12 : 16;
    let curveTopRow: number | null = null;
    let axisY: number | null = null;
    if (m.history && m.history.length > 2 && y + curveRows < maxY && rect.rows >= minRectForCurve) {
      curveTopRow = y;
      y += curveRows;
      if (m.axisLabels && m.axisLabels.length > 0 && y < maxY) {
        axisY = y++;
      }
    }
    y += 1;
    meters.push({ meter: m, labelY, barPixelY, curveTopRow, curveRows, axisY });
  }

  let canvas: DeskSectionLayout["canvas"] = null;
  if (sec.canvas && y + 6 < maxY) {
    const reservedCaption = sec.canvas.caption || sec.canvas.legend ? 1 : 0;
    const canvasRows = Math.min(maxY - y - reservedCaption, computeDeskCanvasRows(rect, sec, y));
    if (canvasRows >= 6) {
      const topRow = y;
      y += canvasRows;
      let captionY: number | null = null;
      if ((sec.canvas.caption || sec.canvas.legend) && y < maxY) {
        captionY = y++;
      }
      if (y < maxY) y += 1;
      canvas = { topRow, rows: canvasRows, captionY };
    }
  }

  const kvStartY = y;
  const kvs: DeskSectionLayout["kvs"] = [];
  let hasExplicitDivider = false;
  for (const kv of sec.keyValues ?? []) {
    if (y >= maxY) break;
    if (kv.layout === "divider") hasExplicitDivider = true;
    kvs.push({ kv, y: y++ });
  }

  const rawKvs = sec.keyValues ?? [];
  const lastKvIsHeading = rawKvs.length > 0 && rawKvs[rawKvs.length - 1]!.layout === "heading";
  let autoDividerY: number | null = null;
  if ((sec.meters?.length || rawKvs.length) && sec.rows?.length && !hasExplicitDivider && !lastKvIsHeading && y < maxY) {
    autoDividerY = y++;
  }

  const reservedFooter = sec.hiddenRowLabel ? 1 : 0;
  const rows: DeskSectionLayout["rows"] = [];
  for (const row of sec.rows ?? []) {
    if (y >= maxY - reservedFooter) break;
    rows.push({ row, y: y++ });
  }

  const hiddenFooterY = sec.hiddenRowLabel && maxY - 1 >= y ? maxY - 1 : null;
  return { errorY, meters, canvas, kvStartY, kvs, autoDividerY, rows, hiddenFooterY };
}

// Compact 48x20 equirectangular world-continent bitmap (-180..+180 lon, +75..-55 lat)
const WORLD_BITMAP_48X20 = [
  "......#####.......#####....###....#########.....",
  "....###########....###....###################...",
  "...############........########################.",
  "....###########.......########################..",
  ".....#########........#######################...",
  "......#######.........######################....",
  ".......######..........###.################.....",
  "........####..........#####..############.......",
  ".........###.........#######..#########.........",
  "..........##........#########..######..##.......",
  "...........###......#########....###...###......",
  "...........#####.....#######......#.....###.....",
  "............######....#####.............####....",
  "............######.....####..............#......",
  ".............#####.....###.............####.....",
  ".............####......###............######....",
  ".............###.......................#####....",
  ".............##.........................###.....",
  ".............#..................................",
  "................................................",
];

function paintSectionCanvasPixels(
  surface: PixelSurface,
  left: number,
  topRow: number,
  width: number,
  rows: number,
  canvas: NonNullable<HostSection["canvas"]>,
): void {
  const pal = surface.palette;
  const pxH = rows * 2;
  const topPx = topRow * 2;
  if (width < 6 || pxH < 6) return;

  // Subtle recessed viewport frame for the canvas
  const canvasBg = mixColor(pal.bg, pal.panel, 0.35);
  surface.block(left, topPx, left + width, topPx + pxH, canvasBg);

  const cx = left + (width - 1) / 2;
  const cy = topPx + (pxH - 1) / 2;
  const radR = Math.min(width / 2 - 1, pxH / 2 - 1);

  // Draw crisp equirectangular world map with glowing lat/lon beacons & optional arcs
  if (canvas.worldMap) {
    const landColor = mixColor(canvasBg, pal.muted, 0.28);
    const gridColor = mixColor(canvasBg, pal.grid, 0.45);
    const bmH = WORLD_BITMAP_48X20.length;
    const bmW = WORLD_BITMAP_48X20[0]!.length;

    // Subtle latitude/longitude grid lines
    for (let x = left; x < left + width; x += 2) {
      surface.dot(x, Math.round(topPx + pxH * 0.58), gridColor, 0.5); // equator
    }
    for (let y = topPx; y < topPx + pxH; y += 2) {
      surface.dot(Math.round(left + width * 0.5), y, gridColor, 0.5); // prime meridian
    }

    // Continents
    for (let py = 0; py < pxH; py++) {
      const by = Math.min(bmH - 1, Math.floor((py / pxH) * bmH));
      const rowStr = WORLD_BITMAP_48X20[by]!;
      for (let px = 0; px < width; px++) {
        const bx = Math.min(bmW - 1, Math.floor((px / width) * bmW));
        if (rowStr[bx] === "#") {
          surface.dot(left + px, topPx + py, landColor, 0.92);
        }
      }
    }

    const project = (lat: number, lon: number): { x: number; y: number } => {
      const u = Math.max(0, Math.min(1, (lon + 180) / 360));
      const v = Math.max(0, Math.min(1, (75 - lat) / 130));
      return {
        x: left + u * (width - 1),
        y: topPx + v * (pxH - 1),
      };
    };

    // Curved region arcs (inspired by tui-sdk examples/regions.ts)
    for (const arc of canvas.worldMap.arcs ?? []) {
      const a = project(arc.fromLat, arc.fromLon);
      const b = project(arc.toLat, arc.toLon);
      const midX = (a.x + b.x) / 2;
      const lift = Math.min(pxH * 0.35, Math.hypot(b.x - a.x, b.y - a.y) * 0.28);
      const midY = Math.max(topPx, (a.y + b.y) / 2 - lift);
      const color = toneColorNum(arc.tone ?? "accent", pal);
      const steps = Math.max(12, Math.round(Math.hypot(b.x - a.x, b.y - a.y) * 1.5));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const omt = 1 - t;
        const ax = omt * omt * a.x + 2 * omt * t * midX + t * t * b.x;
        const ay = omt * omt * a.y + 2 * omt * t * midY + t * t * b.y;
        surface.dot(Math.round(ax), Math.round(ay), color, 0.55);
      }
    }

    // Glowing traffic / PoP beacons
    for (const pt of canvas.worldMap.points) {
      const pos = project(pt.lat, pt.lon);
      const intensity = Math.max(0.2, Math.min(1, pt.intensity ?? 0.65));
      const color = toneColorNum(pt.tone ?? (intensity > 0.75 ? "warn" : "accent"), pal);
      surface.glow(pos.x, pos.y, 1.5 + intensity * 2.1, color, 0.5 + intensity * 0.4);
      surface.dot(Math.round(pos.x), Math.round(pos.y), intensity > 0.7 ? pal.white : color, 1);
    }
  }

  // Draw subtle concentric range rings + crosshairs behind radar data
  if (canvas.radarOverlay) {
    const rings = canvas.radarOverlay.rings ?? 3;
    const ringColor = mixColor(canvasBg, pal.teal, 0.24);
    const axisColor = mixColor(canvasBg, pal.grid, 0.65);

    // Crosshairs
    for (let x = left; x < left + width; x++) {
      if ((x - left) % 2 === 0) surface.dot(x, Math.round(cy), axisColor, 0.6);
    }
    for (let y = topPx; y < topPx + pxH; y++) {
      if ((y - topPx) % 2 === 0) surface.dot(Math.round(cx), y, axisColor, 0.6);
    }

    // Concentric range circles (compensated slightly for ~1:1 half-block pixel aspect)
    for (let ri = 1; ri <= rings; ri++) {
      const r = (radR * ri) / rings;
      const steps = Math.max(36, Math.round(r * 8));
      for (let s = 0; s < steps; s++) {
        const ang = (s / steps) * Math.PI * 2;
        const px = Math.round(cx + Math.cos(ang) * r);
        const py = Math.round(cy + Math.sin(ang) * r);
        if (px >= left && px < left + width && py >= topPx && py < topPx + pxH) {
          surface.dot(px, py, ringColor, 0.72);
        }
      }
    }

    // Subtle sweeping phosphor wedge (like tui-sdk examples/radar.ts!)
    const sweepDeg = canvas.radarOverlay.sweepAngleDeg ?? 38;
    const sweepRad = ((sweepDeg - 90) * Math.PI) / 180;
    for (let py = topPx; py < topPx + pxH; py++) {
      for (let px = left; px < left + width; px++) {
        const dx = px - cx;
        const dy = py - cy;
        const dist = Math.hypot(dx, dy);
        if (dist > radR || dist < 1.2) continue;
        let diff = sweepRad - Math.atan2(dy, dx);
        while (diff < 0) diff += Math.PI * 2;
        while (diff >= Math.PI * 2) diff -= Math.PI * 2;
        if (diff < 0.55) {
          const fade = (1 - diff / 0.55) * (0.32 - 0.1 * (dist / Math.max(1, radR)));
          surface.dot(px, py, pal.teal, Math.max(0, fade));
        }
      }
    }
  }

  // Decode & blit RGBA32 base64 or RGB pixel array
  if (canvas.rgbaBase64 && canvas.width > 0 && canvas.height > 0) {
    const buf = Buffer.from(canvas.rgbaBase64, "base64");
    const expected = canvas.width * canvas.height * 4;
    if (buf.length >= expected) {
      for (let py = 0; py < pxH; py++) {
        const sy = Math.min(canvas.height - 1, Math.floor((py / pxH) * canvas.height));
        for (let px = 0; px < width; px++) {
          const sx = Math.min(canvas.width - 1, Math.floor((px / width) * canvas.width));
          const off = (sy * canvas.width + sx) * 4;
          const a = buf[off + 3]! / 255;
          if (a <= 0.04) continue;
          const rgb = (buf[off]! << 16) | (buf[off + 1]! << 8) | buf[off + 2]!;
          surface.dot(left + px, topPx + py, rgb, Math.min(0.95, a));
        }
      }
    }
  } else if (canvas.pixels && canvas.width > 0 && canvas.height > 0) {
    for (let py = 0; py < pxH; py++) {
      const sy = Math.min(canvas.height - 1, Math.floor((py / pxH) * canvas.height));
      for (let px = 0; px < width; px++) {
        const sx = Math.min(canvas.width - 1, Math.floor((px / width) * canvas.width));
        const rgb = parseCanvasColor(canvas.pixels[sy * canvas.width + sx]);
        if (rgb !== null) surface.dot(left + px, topPx + py, rgb, 0.92);
      }
    }
  }

  // Center spot beacon + wind direction vector on top of radar echoes
  if (canvas.radarOverlay) {
    if (typeof canvas.radarOverlay.windDeg === "number") {
      // Wind blows FROM windDeg; draw vector pointing downwind from center
      const toRad = (((canvas.radarOverlay.windDeg + 180) - 90) * Math.PI) / 180;
      const vecLen = Math.max(4, Math.min(radR * 0.62, 10));
      for (let step = 2; step <= vecLen; step += 0.6) {
        const wx = Math.round(cx + Math.cos(toRad) * step);
        const wy = Math.round(cy + Math.sin(toRad) * step);
        if (wx >= left && wx < left + width && wy >= topPx && wy < topPx + pxH) {
          surface.dot(wx, wy, pal.amber, 0.9);
        }
      }
    }
    surface.glow(cx, cy, 2.6, pal.teal, 0.75);
    surface.dot(Math.round(cx), Math.round(cy), pal.white, 1);
  }
}

export function paintDeskSectionPixels(surface: PixelSurface, rect: Rect, sec: HostSection, frame?: Frame): void {
  const pal = surface.palette;
  surface.panel(rect);
  const x = rect.x + 2;
  const w = Math.max(4, rect.columns - 4);
  const layout = layoutDeskSection(rect, sec);

  for (const entry of layout.meters) {
    const m = entry.meter;
    const color = toneColorNum(m.tone, pal);
    if (entry.barPixelY !== null) {
      const key = `${sec.id}:${m.label}`;
      let spring = deskMeterSprings.get(key);
      if (!spring) {
        spring = createSpring(m.fraction, { stiffness: 180, damping: 26, precision: 0.004 });
        deskMeterSprings.set(key, spring);
      } else {
        spring.to(m.fraction);
      }
      const smoothed = frame ? spring.update(frame) : m.fraction;
      surface.bar(x, entry.barPixelY, w, Math.max(0, Math.min(1, smoothed)), color);
    }
    if (entry.curveTopRow !== null && m.history && m.history.length > 2) {
      const hPx = entry.curveRows * 2;
      const minVal = m.historyMin ?? 0;
      const maxVal = m.historyMax ?? 100;
      surface.areaCurve(x, entry.curveTopRow * 2, w, hPx, m.history, color, {
        fillAlpha: 0.38,
        min: minVal,
        max: maxVal,
        glowTip: m.nowIndex === undefined,
      });
      if (typeof m.nowIndex === "number" && m.history.length > 1) {
        const clampedIdx = Math.max(0, Math.min(m.history.length - 1, m.nowIndex));
        const val = m.history[clampedIdx] ?? minVal;
        const span = Math.max(0.001, maxVal - minVal);
        const norm = Math.max(0, Math.min(1, (val - minVal) / span));
        const dotX = Math.round(x + (clampedIdx / (m.history.length - 1)) * (w - 1));
        const dotY = Math.round(entry.curveTopRow * 2 + (hPx - 1) - norm * (hPx - 2));
        surface.glow(dotX, dotY, 2.2, pal.amber, 0.85);
        surface.dot(dotX, dotY, pal.white, 1);
      }
    }
  }

  if (layout.canvas && sec.canvas) {
    paintSectionCanvasPixels(surface, x, layout.canvas.topRow, w, layout.canvas.rows, sec.canvas);
  }
}

export const DeskSectionPrimitive = definePrimitive<
  Record<string, never>,
  { activateRow: (id: string) => boolean },
  DeskSectionProps,
  {
    Root: import("tui").RootFunction<Record<string, never>, { activateRow: (id: string) => boolean }, DeskSectionProps>;
    Panel: import("tui").PartFunction<Record<string, never>, { activateRow: (id: string) => boolean }, DeskSectionProps>;
  }
>({
  name: "desk-section",
  state: () => ({}),
  api: (ctx) => ({
    activateRow: (id) => {
      const p = ctx.props();
      const row = (p.section.rows ?? []).find((r) => r.id === id || r.primary.toLowerCase().includes(id.toLowerCase()));
      const act = row?.actions?.[0];
      if (!act || !p.onRowAction) return false;
      p.onRowAction(act);
      ctx.redraw();
      return true;
    },
  }),
  agent: (root) => {
    const s = root.props.section;
    const state: Record<string, string | number | boolean> = {
      host: s.host,
      title: s.title,
      subtitle: s.subtitle ?? "",
      hiddenRowCount: s.hiddenRowCount ?? 0,
    };
    for (const m of s.meters ?? []) {
      state[`meter_${m.label.toLowerCase()}`] = m.valueText;
    }
    for (const kv of s.keyValues ?? []) {
      if (kv.label) state[`kv_${kv.label.toLowerCase()}`] = kv.value;
    }
    return {
      state,
      items: (s.rows ?? []).map((r) => ({
        value: r.id,
        label: [r.primary, r.secondary, r.right].filter(Boolean).join(" · "),
      })),
      actions: {
        activate: (args) => (root.api.activateRow(args[0] ?? "") ? "" : `no actionable row "${args[0] ?? ""}"`),
      },
    };
  },
  slots: (slot, Root) => {
    const Panel = slot("panel", {
      draw: (part) => {
        const { frame, rect, props } = part;
        const pal = props.pal;
        const sec = props.section;
        const x = rect.x + 2;
        const w = Math.max(4, rect.columns - 4);
        const maxY = rect.y + rect.rows - 1;

        const layout = layoutDeskSection(rect, sec);

        writeSplitOnPanel(
          frame,
          x,
          rect.y + 1,
          w,
          props.omitHostSuffix || !sec.host ? sec.title : `${sec.title} · ${sec.host}`,
          sec.subtitle ?? "",
          pal.white,
          pal.faint,
          pal.panel,
          { leftBold: true },
        );

        if (layout.errorY !== null && sec.error) {
          writeOnPanel(frame, x, layout.errorY, w, `✕ ${sec.error}`, pal.amber, pal.panel);
        }

        for (const entry of layout.meters) {
          const m = entry.meter;
          const color = toneColorNum(m.tone, pal);
          writeSplitOnPanel(frame, x, entry.labelY, w, m.label, m.valueText, pal.muted, color, pal.panel, {
            rightBold: true,
          });
          if (entry.axisY !== null && m.axisLabels && m.axisLabels.length > 0) {
            const labels = m.axisLabels;
            for (let i = 0; i < labels.length; i++) {
              const lbl = labels[i]!;
              const lw = lbl.length;
              const frac = labels.length > 1 ? i / (labels.length - 1) : 0;
              const rawX =
                i === 0
                  ? x
                  : i === labels.length - 1
                    ? x + Math.max(0, w - lw)
                    : x + Math.round(frac * (w - lw));
              if (rawX >= x && rawX + lw <= x + w) {
                text(frame, rawX, entry.axisY, lbl, inkOn(pal.faint, pal.panel));
              }
            }
          }
        }

        if (layout.canvas && layout.canvas.captionY !== null && sec.canvas) {
          writeSplitOnPanel(
            frame,
            x,
            layout.canvas.captionY,
            w,
            sec.canvas.caption ?? "",
            sec.canvas.legend ?? "",
            pal.muted,
            pal.faint,
            pal.panel,
          );
        }

        for (const { kv, y } of layout.kvs) {
          if (kv.layout === "divider") {
            writeOnPanel(frame, x, y, w, "─".repeat(w), pal.grid, pal.panel);
            continue;
          }
          if (kv.layout === "hero") {
            writeOnPanel(
              frame,
              x,
              y,
              w,
              kv.value,
              kv.tone === "danger" ? pal.red : pal.white,
              pal.panel,
              { bold: true },
            );
            continue;
          }
          if (kv.layout === "subline") {
            writeOnPanel(
              frame,
              x,
              y,
              w,
              kv.value,
              kv.tone === "muted" ? pal.muted : kv.tone === "accent" ? pal.teal : pal.text,
              pal.panel,
            );
            continue;
          }
          if (kv.layout === "heading") {
            writeSplitOnPanel(
              frame,
              x,
              y,
              w,
              kv.label,
              kv.value,
              pal.faint,
              toneColorNum(kv.tone, pal),
              pal.panel,
              { leftBold: true, rightBold: kv.tone === "success" || kv.tone === "danger" },
            );
            continue;
          }
          writeSplitOnPanel(
            frame,
            x,
            y,
            w,
            kv.label,
            kv.value,
            pal.faint,
            toneColorNum(kv.tone, pal),
            pal.panel,
            { rightBold: kv.tone === "success" || kv.tone === "danger" },
          );
        }

        if (layout.autoDividerY !== null) {
          writeOnPanel(frame, x, layout.autoDividerY, w, "─".repeat(w), pal.grid, pal.panel);
        }

        for (const { row, y } of layout.rows) {
          const dot =
            row.tone === "success" ? "● " : row.tone === "danger" ? "✕ " : row.tone === "warn" ? "● " : "";
          writeSplitOnPanel(
            frame,
            x,
            y,
            w,
            `${dot}${row.primary}${row.secondary ? `  ${row.secondary}` : ""}`,
            row.right ?? "",
            toneColorNum(row.tone, pal),
            pal.muted,
            pal.panel,
          );
        }

        if (layout.hiddenFooterY !== null && sec.hiddenRowLabel) {
          writeOnPanel(frame, x, layout.hiddenFooterY, w, `▸ ${sec.hiddenRowLabel}`, pal.faint, pal.panel);
        }
      },
      mouse: (key, part) => {
        const m = key.mouse;
        if (!m || m.action !== "press" || m.button !== "left") return false;
        const { rect, props } = part;
        const sec = props.section;
        if (!sec.rows?.length) return false;
        const layout = layoutDeskSection(rect, sec);
        for (const { row, y } of layout.rows) {
          if (m.y !== y) continue;
          if (row.detail && props.onInspectRow) {
            props.onInspectRow(row);
            return true;
          }
          const act = row.actions?.[0];
          if (act && props.onRowAction) {
            props.onRowAction(act);
            return true;
          }
        }
        return false;
      },
    });
    return { Root, Panel };
  },
});

export interface WorkLanePrimitiveProps extends RootProps {
  lane: WorkLane;
  focused: boolean;
  onFocus: () => void;
  onOpenItem: (item: WorkItem) => void;
  onCompleteItem: (item: WorkItem) => void;
}

export const WorkLanePrimitive = definePrimitive<
  Record<string, never>,
  { focus: () => void; openItem: (query: string) => boolean; completeItem: (query: string) => boolean },
  WorkLanePrimitiveProps,
  {
    Root: import("tui").RootFunction<
      Record<string, never>,
      { focus: () => void; openItem: (query: string) => boolean; completeItem: (query: string) => boolean },
      WorkLanePrimitiveProps
    >;
    Panel: import("tui").PartFunction<
      Record<string, never>,
      { focus: () => void; openItem: (query: string) => boolean; completeItem: (query: string) => boolean },
      WorkLanePrimitiveProps
    >;
  }
>({
  name: "work-lane",
  state: () => ({}),
  api: (ctx) => ({
    focus: () => {
      ctx.props().onFocus();
      ctx.redraw();
    },
    openItem: (query) => {
      const p = ctx.props();
      const item = p.lane.items.find(
        (i) => i.id === query || i.title.toLowerCase().includes(query.toLowerCase()),
      );
      if (!item) return false;
      p.onOpenItem(item);
      ctx.redraw();
      return true;
    },
    completeItem: (query) => {
      const p = ctx.props();
      const item = p.lane.items.find(
        (i) => i.id === query || i.title.toLowerCase().includes(query.toLowerCase()),
      );
      if (!item) return false;
      p.onCompleteItem(item);
      ctx.redraw();
      return true;
    },
  }),
  agent: (root) => {
    const l = root.props.lane;
    return {
      state: {
        id: l.id,
        pluginId: l.pluginId,
        title: l.title,
        subtitle: l.subtitle ?? "",
        count: l.items.length,
        focused: root.props.focused,
        error: l.error ?? "",
      },
      items: l.items.map((i) => ({
        value: i.id,
        label: [i.checked ? "[x]" : i.completable ? "[ ]" : "", i.title, i.meta, i.badge]
          .filter(Boolean)
          .join(" · "),
      })),
      actions: {
        focus: () => {
          root.api.focus();
          return "";
        },
        open: (args) => (root.api.openItem(args[0] ?? "") ? "" : `no item "${args[0] ?? ""}"`),
        complete: (args) => (root.api.completeItem(args[0] ?? "") ? "" : `no item "${args[0] ?? ""}"`),
      },
    };
  },
  slots: (slot, Root) => {
    const Panel = slot("panel", { draw: () => {} });
    return { Root, Panel };
  },
});
