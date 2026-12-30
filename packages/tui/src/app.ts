import {
  buildChoiceReplyPayload,
  buildPlanReplyPayload,
  formatAge,
  formatDuration,
  parseBoardBlocks,
  parseBoardFilterQuery,
  type AgentItem,
  type BoardChoiceBlock,
  type BoardMessage,
  type BoardPlanBlock,
  type BoardReviewBlock,
  type BoardThread,
  type BridgeSnapshot,
  type HostRow,
  type MachineInfo,
  type PluginActionRef,
  type PluginActionResult,
  type UiConfig,
  type UsageWindowKey,
  type WorkItem,
  type WorkLane,
} from "@tui-bridge/sdk";
import {
  center,
  createFilter,
  Dialog,
  drawBox,
  drawMatches,
  type Frame,
  inset,
  type Key,
  Listbox,
  matchesShortcut,
  paint,
  type Rect,
  runApp,
  scrollIntoView,
  split,
  Table,
  Tabs,
  text,
  truncate,
  widthOf,
} from "tui";
import { agentServer } from "tui/agent";
import { layoutTierOf, split2, split3, type LayoutTier } from "./layout.ts";
import { isOmarchyPresent, loadOmarchyPalette, watchOmarchyTheme } from "./omarchy.ts";
import {
  AgentGraphPrimitive,
  AgentGrid,
  AgentInspectorPrimitive,
  type BridgeActionsApi,
  BridgeController,
  type BridgeTab,
  buildAgentHierarchy,
  type CmdMode,
  CommandPalettePrimitive,
  DeskSectionPrimitive,
  paintAgentGridPixels,
  paintDeskSectionPixels,
  paintUsagePanelPixels,
  UsagePanelPrimitive,
  WorkLanePrimitive,
} from "./primitives.ts";
import {
  type BridgeThemeName,
  type CurveHoverHit,
  inkOn,
  PALETTES,
  PixelSurface,
  resolvePalette,
  type SurfacePalette,
  writeOnPanel,
  writeSplitOnPanel,
} from "./surface.ts";
import {
  allocateVerticalCards,
  collectTabWidgets,
  computeUnifiedTabLayout,
  type ResolvedTab,
  type ResolvedTabLayout,
  resolveTabs,
  type TabWidget,
} from "./tabs.ts";
import { bridgeTheme, statusColorNum, toneColorNum, tuiThemeFor } from "./theme.ts";

export type { BridgeTab, CmdMode, BridgeActionsApi, BridgeThemeName };

export interface BridgeUiCallbacks {
  onRefresh?: () => void;
  onAction?: (action: PluginActionRef) => Promise<PluginActionResult> | PluginActionResult;
  onQuit?: () => void;
  onRedraw?: () => void;
}

export interface BridgeUiState {
  tab: BridgeTab;
  cmdMode: CmdMode;
  usageWindow: UsageWindowKey;
  theme: BridgeThemeName;
  selectedHost: string;
  deskSelectedHost: string;
  selectedAgentIndex: number;
  activeWorkLaneIndex: number;
  showSubAgents: boolean;
  graphZoom: "auto" | "compact" | "detailed";
  graphPage: number;
  paletteOpen: boolean;
  paletteQuery: string;
  paletteIndex: number;
  helpOpen: boolean;
  inspectorAgent: AgentItem | null;
  inspectedRow: HostRow | null;
  inspectedRowScroll: number;
  boardFilter: string;
  boardSearchOpen: boolean;
  boardSearchQuery: string;
  boardSearchResults: BoardThread[] | null;
  boardSearchTotal: number | null;
  boardSearchLoading: boolean;
  boardSelectedThreadId: string | null;
  boardListScroll: number;
  boardThreadMessages: Record<string, BoardMessage[]>;
  boardComposerMode: "reply" | "new_task" | "new_post" | "new_channel" | null;
  boardComposerText: string;
  boardDetailScroll: number;
  toast: string;
  toastAt: number;
  connected: boolean;
  connectionLabel: string;
}

export function createInitialUiState(
  initialTheme?: BridgeThemeName,
  uiConfig?: UiConfig,
): BridgeUiState {
  const autoTheme: BridgeThemeName =
    initialTheme ?? uiConfig?.theme ?? (isOmarchyPresent() ? "omarchy" : "obsidian");
  const resolvedTabs = resolveTabs(uiConfig);
  const initialTab =
    uiConfig?.defaultTab && resolvedTabs.some((t) => t.id === uiConfig.defaultTab)
      ? uiConfig.defaultTab
      : (resolvedTabs[0]?.id ?? "cmd");
  return {
    tab: initialTab,
    cmdMode: uiConfig?.cmdMode ?? "lanes",
    usageWindow: uiConfig?.usageWindow ?? "7d",
    theme: autoTheme,
    selectedHost: "",
    deskSelectedHost: "",
    selectedAgentIndex: 0,
    activeWorkLaneIndex: 0,
    showSubAgents: uiConfig?.showSubAgents ?? false,
    graphZoom: "auto",
    graphPage: 0,
    paletteOpen: false,
    paletteQuery: "",
    paletteIndex: 0,
    helpOpen: false,
    inspectorAgent: null,
    inspectedRow: null,
    inspectedRowScroll: 0,
    boardFilter: "all",
    boardSearchOpen: false,
    boardSearchQuery: "",
    boardSearchResults: null,
    boardSearchTotal: null,
    boardSearchLoading: false,
    boardSelectedThreadId: null,
    boardListScroll: 0,
    boardThreadMessages: {},
    boardComposerMode: null,
    boardComposerText: "",
    boardDetailScroll: 0,
    toast: "",
    toastAt: 0,
    connected: true,
    connectionLabel: "local",
  };
}

interface PaletteEntry {
  id: string;
  label: string;
  onSelect: () => void;
}

interface ClickRegion {
  rect: Rect;
  onClick: () => void;
  onRightClick?: () => void;
}

interface ScrollRegion {
  rect: Rect;
  onScroll: (delta: number) => void;
}

export function createBridgeView(
  getSnapshot: () => BridgeSnapshot,
  state: BridgeUiState,
  callbacks: BridgeUiCallbacks = {},
  uiConfig?: UiConfig,
) {
  const filter = createFilter();
  const surface = new PixelSurface();
  let liveOmarchyPalette: SurfacePalette | null = loadOmarchyPalette();
  let clickRegions: ClickRegion[] = [];
  let scrollRegions: ScrollRegion[] = [];
  const customThemeNames = Object.keys(uiConfig?.themes ?? {});

  function activeTabs(snap?: BridgeSnapshot): ResolvedTab[] {
    return resolveTabs(uiConfig, snap ?? getSnapshot());
  }

  function availableThemes(): BridgeThemeName[] {
    const builtins: BridgeThemeName[] = isOmarchyPresent()
      ? ["omarchy", "obsidian", "midnight", "daylight"]
      : ["obsidian", "midnight", "daylight"];
    const out: BridgeThemeName[] = [...builtins];
    for (const name of customThemeNames) {
      if (!out.includes(name)) out.push(name);
    }
    return out;
  }

  function currentTabSpec(snap?: BridgeSnapshot): ResolvedTab {
    const tabs = activeTabs(snap);
    return tabs.find((t) => t.id === state.tab) ?? tabs[0]!;
  }

  function activePalette(): SurfacePalette {
    if (state.theme === "omarchy" && !uiConfig?.themes?.["omarchy"]) {
      return liveOmarchyPalette ?? loadOmarchyPalette() ?? PALETTES.obsidian;
    }
    return resolvePalette(state.theme, uiConfig?.themes);
  }

  function setLiveOmarchyPalette(next: SurfacePalette) {
    liveOmarchyPalette = next;
    if (state.theme === "omarchy") {
      setToast(`Theme · ${next.label}`);
    }
  }

  function setToast(msg: string) {
    state.toast = msg;
    state.toastAt = Date.now();
    callbacks.onRedraw?.();
  }

  function triggerAction(action: PluginActionRef) {
    setToast(`Running ${action.label}…`);
    Promise.resolve(callbacks.onAction?.(action))
      .then((res) => {
        if (res) setToast(res.ok ? `● ${res.message}` : `✕ ${res.message}`);
      })
      .catch((err) => {
        setToast(`✕ ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  const actions: BridgeActionsApi = {
    setTab(tab) {
      state.tab = tab;
      return true;
    },
    setCmdMode(mode) {
      state.cmdMode = mode;
      return true;
    },
    setUsageWindow(w) {
      state.usageWindow = w;
      setToast(`Usage · ${w.toUpperCase()}`);
      return true;
    },
    cycleUsageWindow() {
      const order: UsageWindowKey[] = ["24h", "7d", "30d", "90d"];
      const next = order[(order.indexOf(state.usageWindow) + 1) % order.length]!;
      actions.setUsageWindow(next);
      return next;
    },
    setTheme(t) {
      state.theme = t;
      if (t === "omarchy") liveOmarchyPalette = loadOmarchyPalette();
      setToast(`Theme · ${activePalette().label}`);
      return true;
    },
    cycleTheme() {
      const order = availableThemes();
      const idx = order.indexOf(state.theme);
      const next = order[(idx + 1 + order.length) % order.length]!;
      actions.setTheme(next);
      return next;
    },
    setHostFilter(host) {
      state.selectedHost = host;
      setToast(host ? `Host · ${host}` : "Host · all");
      return true;
    },
    cycleHostFilter() {
      const snap = getSnapshot();
      const hosts = ["", ...snap.machines.map((m) => m.hostname)];
      const next = hosts[(hosts.indexOf(state.selectedHost) + 1) % hosts.length] ?? "";
      actions.setHostFilter(next);
      return next;
    },
    openPalette(query = "") {
      state.paletteOpen = true;
      state.paletteQuery = query;
      state.paletteIndex = 0;
      state.helpOpen = false;
      state.inspectorAgent = null;
    },
    closePalette() {
      state.paletteOpen = false;
      state.paletteIndex = 0;
    },
    toggleHelp(open) {
      state.helpOpen = open ?? !state.helpOpen;
    },
    inspectAgent(agentId) {
      const snap = getSnapshot();
      const all = [...snap.agents, ...snap.recentAgents];
      const found = all.find(
        (a) => a.id === agentId || a.name.toLowerCase().includes(agentId.toLowerCase()),
      );
      if (!found) return false;
      state.inspectorAgent = found;
      return true;
    },
    closeInspector() {
      state.inspectorAgent = null;
    },
    selectWorkLane(index) {
      state.activeWorkLaneIndex = Math.max(0, index);
    },
    refresh() {
      setToast("Refreshing…");
      callbacks.onRefresh?.();
    },
    runAction(action) {
      triggerAction(action);
    },
  };

  function filteredAgents(snap: BridgeSnapshot): AgentItem[] {
    const list = state.cmdMode === "recent" ? snap.recentAgents : snap.agents;
    if (!state.selectedHost) return list;
    return list.filter((a) => a.host === state.selectedHost || a.host === "cloud");
  }

  interface DeskDeepDivePlan {
    machines: MachineInfo[];
    selectedHost: string;
    selectedIndex: number;
    tableScroll: number;
    visibleRows: number;
    tableRect: Rect;
    hostBarRect: Rect | null;
    items: Array<{ widget: TabWidget; rect: Rect; index: number; inHostLane?: boolean }>;
  }

  function isDeskFleetMode(tab: ResolvedTab): boolean {
    return tab.kind === "desk" && (!tab.plugins || tab.plugins.length === 0);
  }

  function getOrderedDeskMachines(snap: BridgeSnapshot): MachineInfo[] {
    const byName = new Map<string, MachineInfo>();
    for (const m of snap.machines) {
      byName.set(m.hostname, m);
    }
    for (const sec of snap.hostSections) {
      if (sec.host && !byName.has(sec.host)) {
        byName.set(sec.host, {
          id: `host:${sec.host}`,
          hostname: sec.host,
          os: "",
          arch: "",
          role: sec.host === snap.localHostname ? "hub" : "spoke",
          online: true,
          lastSeenMs: snap.generatedAt,
          agentCount: 0,
          attentionCount: 0,
        });
      }
    }
    return [...byName.values()].sort((a, b) => {
      if (a.role === "hub" && b.role !== "hub") return -1;
      if (b.role === "hub" && a.role !== "hub") return 1;
      return a.hostname.localeCompare(b.hostname);
    });
  }

  function resolveDeskSelectedHost(snap: BridgeSnapshot, machines: readonly MachineInfo[]): { host: string; index: number } {
    if (machines.length === 0) return { host: snap.localHostname, index: 0 };
    if (state.selectedHost) {
      const idx = machines.findIndex((m) => m.hostname === state.selectedHost);
      if (idx >= 0) return { host: machines[idx]!.hostname, index: idx };
    }
    if (state.deskSelectedHost) {
      const idx = machines.findIndex((m) => m.hostname === state.deskSelectedHost);
      if (idx >= 0) return { host: machines[idx]!.hostname, index: idx };
    }
    state.deskSelectedHost = machines[0]!.hostname;
    return { host: machines[0]!.hostname, index: 0 };
  }

  function stepDeskHost(snap: BridgeSnapshot, delta: number): boolean {
    const machines = getOrderedDeskMachines(snap);
    if (machines.length <= 1) return false;
    const { index } = resolveDeskSelectedHost(snap, machines);
    const nextIdx = Math.max(0, Math.min(machines.length - 1, index + delta));
    state.deskSelectedHost = machines[nextIdx]!.hostname;
    if (state.selectedHost) state.selectedHost = "";
    return nextIdx !== index;
  }

  function buildDeskDeepDivePlan(rect: Rect, tab: ResolvedTab, snap: BridgeSnapshot, tier: LayoutTier): DeskDeepDivePlan {
    const machines = getOrderedDeskMachines(snap);
    const { host: selectedHost, index: selectedIndex } = resolveDeskSelectedHost(snap, machines);

    const maxTableRows = Math.max(6, Math.floor(rect.rows * 0.42));
    const desiredTableRows = Math.max(6, machines.length + 4);
    const tableRows = Math.min(desiredTableRows, maxTableRows, Math.max(5, rect.rows - 6));
    const visibleRows = Math.max(1, tableRows - 4);
    const tableScroll = Math.max(
      0,
      Math.min(
        Math.max(0, machines.length - visibleRows),
        selectedIndex >= visibleRows ? selectedIndex - visibleRows + 1 : 0,
      ),
    );

    const [tableRect, lowerRect] =
      rect.rows >= 12 ? split2(rect, "rows", [tableRows, -1], 1) : [rect, { x: rect.x, y: rect.y + rect.rows, columns: rect.columns, rows: 0 }];

    let hostBarRect: Rect | null = null;
    let detailRect = lowerRect;
    if (lowerRect.rows >= 8) {
      const [bar, rest] = split2(lowerRect, "rows", [1, -1], 0);
      hostBarRect = bar;
      detailRect = rest;
    }

    const { widgets } = collectTabWidgets(tab, activeTabs(snap), snap, uiConfig, selectedHost);
    // Keep the deep-dive pure signal: skip completely idle Herdr cards with 0 live terminals and 0 remote rows
    const hostWidgets = widgets.filter((w) => {
      if (w.kind !== "section") return true;
      const sec = w.section;
      if (sec.pluginId === "desk-herdr" && (sec.rows?.length ?? 0) === 0 && sec.subtitle === "0 live") {
        return false;
      }
      return true;
    });

    const items: Array<{ widget: TabWidget; rect: Rect; index: number; inHostLane?: boolean }> = [];
    if (detailRect.rows >= 4 && hostWidgets.length > 0) {
      const maxCols = tier === "compact" ? 1 : tier === "standard" ? 2 : 3;
      const colCount = Math.min(maxCols, hostWidgets.length);
      const colRects = split(
        detailRect,
        "columns",
        Array.from({ length: colCount }, () => -1),
        1,
      );
      const buckets: Array<Array<{ widget: TabWidget; index: number }>> = Array.from(
        { length: colCount },
        () => [],
      );

      // Pin SYSTEM to column 0, TOP MEMORY to column 1 (when >=2 cols), and stack services in the rightmost column
      hostWidgets.forEach((widget, idx) => {
        if (colCount === 1) {
          buckets[0]!.push({ widget, index: idx });
        } else if (widget.kind === "section" && widget.section.id.startsWith("system:")) {
          buckets[0]!.push({ widget, index: idx });
        } else if (widget.kind === "section" && widget.section.id.startsWith("memory:")) {
          buckets[1]!.push({ widget, index: idx });
        } else if (colCount === 3) {
          const targetCol = buckets[1]!.length === 0 ? 1 : 2;
          buckets[targetCol]!.push({ widget, index: idx });
        } else {
          buckets[1]!.push({ widget, index: idx });
        }
      });

      // Avoid leaving col 0 empty if a host has no system section yet
      if (buckets[0]!.length === 0 && colCount > 1) {
        const donor = buckets.find((b) => b.length > 0);
        if (donor) buckets[0]!.push(donor.shift()!);
      }

      buckets.forEach((entries, ci) => {
        if (entries.length > 0) {
          items.push(...allocateVerticalCards(colRects[ci]!, entries, true));
        }
      });
    }

    return {
      machines,
      selectedHost,
      selectedIndex,
      tableScroll,
      visibleRows,
      tableRect,
      hostBarRect,
      items,
    };
  }

  function paintDeskDeepDivePixels(frame: Frame, plan: DeskDeepDivePlan): void {
    const pal = surface.palette;
    surface.panel(plan.tableRect);
    if (plan.machines.length > 0 && plan.tableRect.rows >= 4) {
      const rel = plan.selectedIndex - plan.tableScroll;
      if (rel >= 0 && rel < plan.visibleRows) {
        const rowY = plan.tableRect.y + 3 + rel;
        if (rowY < plan.tableRect.y + plan.tableRect.rows - 1) {
          surface.pill(plan.tableRect.x + 1, rowY, Math.max(2, plan.tableRect.columns - 2), pal.raised);
        }
      }
    }
    for (const entry of plan.items) {
      if (entry.widget.kind === "section") {
        paintDeskSectionPixels(surface, entry.rect, entry.widget.section, frame);
      } else {
        surface.panel(entry.rect);
      }
    }
  }

  function drawDeskDeepDiveText(frame: Frame, plan: DeskDeepDivePlan, snap: BridgeSnapshot, pal: SurfacePalette): void {
    const { tableRect, machines, selectedHost, tableScroll, visibleRows } = plan;
    const x = tableRect.x + 2;
    const w = Math.max(10, tableRect.columns - 4);
    const maxY = tableRect.y + tableRect.rows - 1;

    const onlineCount = machines.filter((m) => m.online).length;
    writeSplitOnPanel(
      frame,
      x,
      tableRect.y + 1,
      w,
      "FLEET RESOURCES",
      `${onlineCount}/${machines.length} online · ↑↓ select host`,
      pal.white,
      pal.faint,
      pal.panel,
      { leftBold: true },
    );

    // Responsive fixed-width right-aligned columns
    const showUptime = w >= 116;
    const showAgents = w >= 102;
    const showLink = w >= 86;
    const showBatTmp = w >= 68;
    const showRamGb = w >= 80;

    const colUp = showUptime ? 9 : 0;
    const colAg = showAgents ? 6 : 0;
    const colLink = showLink ? 14 : 0;
    const colBat = showBatTmp ? 12 : 0;
    const colDisk = 7;
    const colRam = showRamGb ? 14 : 7;
    const colCpu = 7;
    const hostW = Math.max(12, w - (colUp + colAg + colLink + colBat + colDisk + colRam + colCpu));

    const padR = (s: string, width: number) => {
      const clipped = truncate(s, Math.max(1, width - 1));
      return clipped.padStart(width);
    };

    if (tableRect.y + 2 < maxY) {
      let cx = x;
      writeOnPanel(frame, cx, tableRect.y + 2, hostW, "HOST", pal.faint, pal.panel);
      cx += hostW;
      writeOnPanel(frame, cx, tableRect.y + 2, colCpu, padR("CPU", colCpu), pal.faint, pal.panel);
      cx += colCpu;
      writeOnPanel(frame, cx, tableRect.y + 2, colRam, padR("RAM", colRam), pal.faint, pal.panel);
      cx += colRam;
      writeOnPanel(frame, cx, tableRect.y + 2, colDisk, padR("DISK", colDisk), pal.faint, pal.panel);
      cx += colDisk;
      if (showBatTmp) {
        writeOnPanel(frame, cx, tableRect.y + 2, colBat, padR("TMP/BAT", colBat), pal.faint, pal.panel);
        cx += colBat;
      }
      if (showLink) {
        writeOnPanel(frame, cx, tableRect.y + 2, colLink, padR("LINK", colLink), pal.faint, pal.panel);
        cx += colLink;
      }
      if (showAgents) {
        writeOnPanel(frame, cx, tableRect.y + 2, colAg, padR("AGTS", colAg), pal.faint, pal.panel);
        cx += colAg;
      }
      if (showUptime) {
        writeOnPanel(frame, cx, tableRect.y + 2, colUp, padR("UPTIME", colUp), pal.faint, pal.panel);
      }
    }

    const slice = machines.slice(tableScroll, tableScroll + visibleRows);
    slice.forEach((m, i) => {
      const rowY = tableRect.y + 3 + i;
      if (rowY >= maxY) return;
      const isSelected = m.hostname === selectedHost;
      const rowBg = isSelected ? pal.raised : pal.panel;

      let cx = x;
      const prefix = isSelected ? "▸ " : "  ";
      text(frame, cx, rowY, prefix, inkOn(isSelected ? pal.teal : pal.faint, rowBg, { bold: isSelected }));
      text(frame, cx + 2, rowY, "● ", inkOn(m.online ? pal.green : pal.red, rowBg));
      const roleSuffix = m.role === "hub" ? " ★" : "";
      const nameBudget = Math.max(4, hostW - 4);
      writeOnPanel(
        frame,
        cx + 4,
        rowY,
        nameBudget,
        `${m.hostname}${roleSuffix}`,
        isSelected ? pal.white : m.online ? pal.text : pal.faint,
        rowBg,
        { bold: isSelected },
      );
      cx += hostW;

      const cpuVal = typeof m.cpuPct === "number" ? `${m.cpuPct}%` : "—";
      const cpuCol =
        typeof m.cpuPct === "number"
          ? m.cpuPct >= 85
            ? pal.red
            : m.cpuPct >= 65
              ? pal.amber
              : pal.text
          : pal.faint;
      writeOnPanel(frame, cx, rowY, colCpu, padR(cpuVal, colCpu), cpuCol, rowBg);
      cx += colCpu;

      const ramVal =
        typeof m.memPct === "number"
          ? showRamGb && typeof m.memUsedGb === "number" && typeof m.memTotalGb === "number"
            ? `${m.memUsedGb.toFixed(0)}/${m.memTotalGb.toFixed(0)}G ${m.memPct}%`
            : `${m.memPct}%`
          : "—";
      const ramCol =
        typeof m.memPct === "number"
          ? m.memPct >= 88
            ? pal.red
            : m.memPct >= 75
              ? pal.amber
              : pal.text
          : pal.faint;
      writeOnPanel(frame, cx, rowY, colRam, padR(ramVal, colRam), ramCol, rowBg);
      cx += colRam;

      const diskVal = typeof m.diskPct === "number" ? `${m.diskPct}%` : "—";
      const diskCol =
        typeof m.diskPct === "number"
          ? m.diskPct >= 90
            ? pal.red
            : m.diskPct >= 78
              ? pal.amber
              : pal.text
          : pal.faint;
      writeOnPanel(frame, cx, rowY, colDisk, padR(diskVal, colDisk), diskCol, rowBg);
      cx += colDisk;

      if (showBatTmp) {
        const parts: string[] = [];
        if (typeof m.cpuTempC === "number") parts.push(`${m.cpuTempC}°C`);
        if (typeof m.batteryPct === "number") parts.push(`${m.batteryPct}%${m.batteryCharging ? "+" : ""}`);
        else if (typeof m.gpuPct === "number") parts.push(`G:${m.gpuPct}%`);
        const batTmpStr = parts.length > 0 ? parts.join(" ") : "—";
        const batCol =
          (typeof m.cpuTempC === "number" && m.cpuTempC >= 85) ||
          (typeof m.batteryPct === "number" && m.batteryPct <= 15 && !m.batteryCharging)
            ? pal.red
            : (typeof m.batteryPct === "number" && m.batteryPct <= 30)
              ? pal.amber
              : parts.length > 0
                ? pal.muted
                : pal.faint;
        writeOnPanel(frame, cx, rowY, colBat, padR(batTmpStr, colBat), batCol, rowBg);
        cx += colBat;
      }

      if (showLink) {
        const linkVal = m.netLink || (m.tailscaleIp ? "TS" : "—");
        const linkCol =
          m.netLink === "Offline"
            ? pal.red
            : typeof m.netSignalPct === "number"
              ? m.netSignalPct <= 35
                ? pal.red
                : m.netSignalPct <= 60
                  ? pal.amber
                  : pal.teal
              : m.netLink
                ? pal.muted
                : pal.faint;
        writeOnPanel(frame, cx, rowY, colLink, padR(linkVal, colLink), linkCol, rowBg);
        cx += colLink;
      }

      if (showAgents) {
        const liveAgents = snap.agents.filter((a) => a.host === m.hostname).length || m.agentCount;
        writeOnPanel(
          frame,
          cx,
          rowY,
          colAg,
          padR(liveAgents > 0 ? String(liveAgents) : "0", colAg),
          liveAgents > 0 ? pal.teal : pal.faint,
          rowBg,
          { bold: liveAgents > 0 },
        );
        cx += colAg;
      }

      if (showUptime) {
        const upVal = typeof m.uptimeSec === "number" ? formatDuration(m.uptimeSec) : "—";
        writeOnPanel(frame, cx, rowY, colUp, padR(upVal, colUp), pal.muted, rowBg);
      }

      clickRegions.push({
        rect: { x: tableRect.x + 1, y: rowY, columns: Math.max(4, tableRect.columns - 2), rows: 1 },
        onClick: () => {
          state.deskSelectedHost = m.hostname;
          if (state.selectedHost) state.selectedHost = "";
        },
      });
    });

    // Selected host banner directly above Deep-Dive cards
    const selectedMachine = machines[plan.selectedIndex];
    if (plan.hostBarRect && selectedMachine) {
      const hr = plan.hostBarRect;
      const dotColor = selectedMachine.online ? pal.teal : pal.red;
      const metaParts = [
        selectedMachine.role,
        selectedMachine.os ? `${selectedMachine.os}/${selectedMachine.arch}` : "",
        selectedMachine.tailscaleIp || "",
        selectedMachine.netLink || "",
        selectedMachine.netRateLabel || "",
        selectedMachine.bridge?.commit ? `@${selectedMachine.bridge.commit}` : "",
      ].filter(Boolean);
      const leftLabel = selectedMachine.hostname;
      const rightLabel = metaParts.join(" · ");
      const availW = Math.max(6, hr.columns - 2);
      const rightW = Math.min(Math.max(0, availW - widthOf(leftLabel) - 4), widthOf(rightLabel));
      text(frame, hr.x + 1, hr.y, "● ", inkOn(dotColor, pal.bg, { bold: true }));
      text(
        frame,
        hr.x + 3,
        hr.y,
        truncate(leftLabel, Math.max(4, availW - rightW - 3)),
        inkOn(pal.white, pal.bg, { bold: true }),
      );
      if (rightW > 0) {
        text(
          frame,
          hr.x + hr.columns - rightW - 1,
          hr.y,
          truncate(rightLabel, rightW),
          inkOn(pal.muted, pal.bg),
        );
      }
    }

    // Selected host deep-dive cards
    for (const entry of plan.items) {
      if (entry.widget.kind === "section") {
        const sec = entry.widget.section;
        DeskSectionPrimitive.Root(
          frame,
          {
            id: `desk-${sec.id}`,
            label: `${sec.title} (${sec.host})`,
            section: sec,
            pal,
            omitHostSuffix: true,
            onRowAction: (act) => actions.runAction(act),
            onInspectRow: (row) => {
              const cloned: HostRow = row.detail
                ? { ...row, detail: { ...row.detail } }
                : { ...row };
              state.inspectedRow = cloned;
              state.inspectedRowScroll = 0;
              const loadAct = cloned.detail?.loadAction;
              if (loadAct && callbacks.onAction) {
                void Promise.resolve(callbacks.onAction(loadAct)).then((res) => {
                  if (state.inspectedRow !== cloned || !cloned.detail) return;
                  if (res.ok && res.data && typeof res.data === "object") {
                    const d = res.data as Record<string, unknown>;
                    if (typeof d["body"] === "string") cloned.detail.body = d["body"];
                    if (typeof d["subtitle"] === "string") cloned.detail.subtitle = d["subtitle"];
                    if (typeof d["copyText"] === "string") cloned.detail.copyText = d["copyText"];
                    if (typeof d["url"] === "string") cloned.detail.url = d["url"];
                  } else if (!res.ok) {
                    cloned.detail.body = `${cloned.detail.body}\n\n✕ ${res.message}`;
                  }
                  setToast(res.ok ? `Loaded · ${truncate(cloned.detail.title, 32)}` : `✕ ${res.message}`);
                });
              }
            },
          },
          (root) => DeskSectionPrimitive.Panel(root, entry.rect),
        );
      }
    }
  }

  function buildTabPlan(rect: Rect, tab: ResolvedTab, snap: BridgeSnapshot, tier: LayoutTier): ResolvedTabLayout {
    const { widgets, collapsedLanes } = collectTabWidgets(tab, activeTabs(snap), snap, uiConfig, state.selectedHost);
    const plan = computeUnifiedTabLayout(
      rect,
      tab,
      widgets,
      collapsedLanes,
      tier,
      state.activeWorkLaneIndex,
      snap.machines,
    );
    const maxSlot =
      plan.hostHeaders.length > 0
        ? Math.max(0, plan.totalSlots - plan.visibleCount)
        : Math.max(0, plan.totalSlots - 1);
    state.activeWorkLaneIndex = Math.max(0, Math.min(state.activeWorkLaneIndex, maxSlot));
    return plan;
  }

  function view(frame: Frame): void {
    const snap = getSnapshot();
    const pal = activePalette();
    const tier = layoutTierOf(frame.rect);
    const [headerRect, bodyRect, footerRect] = split3(frame.rect, "rows", [2, -1, 1]);
    clickRegions = [];
    scrollRegions = [];

    const activeTab = currentTabSpec();
    const isDeskFleet = isDeskFleetMode(activeTab);
    const isWidgetTab = !isDeskFleet && (activeTab.kind === "work" || activeTab.kind === "desk" || activeTab.kind === "custom");
    const deskPlan = isDeskFleet ? buildDeskDeepDivePlan(bodyRect, activeTab, snap, tier) : null;
    const tabPlan = isWidgetTab ? buildTabPlan(bodyRect, activeTab, snap, tier) : null;

    // ── PASS 1: Pixel-baked dark/light surface ──
    surface.begin(frame.rect.columns, frame.rect.rows, pal);

    let usageHover: CurveHoverHit | null = null;

    if (activeTab.kind === "cmd") {
      const [, mainRect] = split2(bodyRect, "rows", [1, -1], 1);
      const agents = filteredAgents(snap);
      if (agents.length === 0 || state.cmdMode === "graph" || tier === "compact" || state.cmdMode === "recent") {
        surface.panel(mainRect);
      } else {
        const gridMode: "lanes" | "split" | "cards" =
          state.cmdMode === "split" ? "split" : state.cmdMode === "cards" ? "cards" : "lanes";
        paintAgentGridPixels(
          surface,
          mainRect,
          agents,
          state.selectedAgentIndex,
          tier,
          frame,
          gridMode,
          state.showSubAgents,
        );
      }
    } else if (activeTab.kind === "board") {
      if (tier === "compact") {
        surface.panel(bodyRect);
      } else if (tier === "standard") {
        const [leftR, rightR] = split2(bodyRect, "columns", [38, -1], 1);
        surface.panel(leftR);
        surface.panel(rightR);
      } else {
        const [chR, listR, detailR] = split3(bodyRect, "columns", [25, 48, -1], 1);
        surface.panel(chR);
        surface.panel(listR);
        surface.panel(detailR);
      }
    } else if (isDeskFleet && deskPlan) {
      paintDeskDeepDivePixels(frame, deskPlan);
    } else if (isWidgetTab && tabPlan) {
      usageHover = paintUnifiedTabPixels(frame, bodyRect, tabPlan, snap);
    } else if (activeTab.kind === "plugins") {
      const [topRect, hintRect] = split2(bodyRect, "rows", [-1, 3], 1);
      surface.panel(topRect);
      surface.panel(hintRect, { bg: pal.panel });
    }

    surface.flush(frame);

    // ── PASS 2: Crisp typography, native clickable components, and `definePrimitive` controls ──
    BridgeController.Root(
      frame,
      {
        id: "bridge-controller",
        label: "Bridge Controller",
        snapshot: snap,
        tab: state.tab,
        availableTabs: activeTabs(snap).map((t) => t.id),
        cmdMode: state.cmdMode,
        usageWindow: state.usageWindow,
        themeName: state.theme,
        availableThemes: availableThemes(),
        hostFilter: state.selectedHost,
        paletteOpen: state.paletteOpen,
        helpOpen: state.helpOpen,
        inspectedAgentId: state.inspectorAgent?.id ?? "",
        connected: state.connected,
        actions,
      },
      (root) => BridgeController.Bar(root, headerRect),
    );

    drawHeader(frame, headerRect, snap, tier, pal);

    if (activeTab.kind === "cmd") {
      drawCmdText(frame, bodyRect, snap, tier, pal);
    } else if (activeTab.kind === "board") {
      drawBoardText(frame, bodyRect, snap, tier, pal);
    } else if (isDeskFleet && deskPlan) {
      drawDeskDeepDiveText(frame, deskPlan, snap, pal);
    } else if (isWidgetTab && tabPlan) {
      drawUnifiedTabText(frame, bodyRect, activeTab, tabPlan, snap, pal, usageHover);
    } else if (activeTab.kind === "plugins") {
      drawPluginsText(frame, bodyRect, snap, tier, pal);
    }

    drawFooter(frame, footerRect, tier, pal, tabPlan, deskPlan);

    if (state.inspectorAgent) {
      const ag = state.inspectorAgent;
      AgentInspectorPrimitive.Root(
        frame,
        {
          id: "agent-inspector",
          label: "Agent Inspector",
          item: ag,
          localHostname: snap.localHostname,
          pal,
          onOpen: () => {
            const act = ag.actions?.[0];
            if (act) actions.runAction(act);
            else setToast("No direct open action; press [c] to copy");
          },
          onCopy: (copied) => {
            frame.copy(copied);
            setToast(`Copied · ${copied}`);
          },
          onReply: (replyText) => {
            const sendAct = ag.actions?.find((a) => a.id === "send");
            if (!sendAct) {
              setToast("Reply not supported for this agent");
              return;
            }
            actions.runAction({
              ...sendAct,
              args: { ...(sendAct.args ?? {}), text: replyText },
            });
          },
          onInterrupt: () => {
            const stopAct = ag.actions?.find((a) => a.id === "interrupt");
            if (stopAct) actions.runAction(stopAct);
          },
          onClose: () => actions.closeInspector(),
        },
        (root) => AgentInspectorPrimitive.Modal(root, frame.rect),
      );
    }
    if (state.inspectedRow) drawRowInspector(frame, pal);
    if (state.paletteOpen) drawCommandPalette(frame, snap, pal);
    if (state.helpOpen) drawHelpDialog(frame, pal);
  }

  function paintUnifiedTabPixels(
    frame: Frame,
    rect: Rect,
    plan: ResolvedTabLayout,
    snap: BridgeSnapshot,
  ): CurveHoverHit | null {
    const pal = surface.palette;
    if (plan.collapsedBar) {
      surface.panel(plan.collapsedBar, { bg: pal.panel });
    }
    if (plan.items.length === 0) {
      surface.panel(rect);
      return null;
    }
    let usageHover: CurveHoverHit | null = null;
    for (const entry of plan.items) {
      const focused = entry.index === state.activeWorkLaneIndex && plan.items.some((x) => x.widget.kind !== "section");
      if (entry.widget.kind === "usage") {
        usageHover = paintUsagePanelPixels(
          surface,
          entry.rect,
          snap,
          state.usageWindow,
          focused,
          frame.pointer,
          frame,
        );
      } else if (entry.widget.kind === "section") {
        paintDeskSectionPixels(surface, entry.rect, entry.widget.section, frame);
      } else {
        surface.panel(entry.rect, { focused });
      }
    }
    return usageHover;
  }

  function drawHeader(
    frame: Frame,
    rect: Rect,
    snap: BridgeSnapshot,
    tier: LayoutTier,
    pal: SurfacePalette,
  ): void {
    const [row0] = split2(rect, "rows", [1, 1]);

    // Clean, minimal tabs driven by activeTabs (default 4 tabs + custom/plugin tabs)
    const tabItems = activeTabs(snap).map((t) => {
      let label = t.label;
      if (t.kind === "cmd" && snap.agents.length > 0) {
        label = `${t.label} (${snap.agents.length})`;
      } else if (t.kind === "board" && snap.board) {
        const attn = snap.board.threads.filter(
          (th) => th.status === "held" || (th.kind === "proposal" && th.status === "open"),
        ).length;
        if (attn > 0) label = `${t.label} (${attn})`;
      } else if (t.kind === "plugins" && tier === "compact" && t.label === "PLUGINS") {
        label = "PLG";
      }
      return { value: t.id, label };
    });

    const onlineCount = snap.machines.filter((m) => m.online).length;
    const hostDisplay = state.selectedHost
      ? `● ${state.selectedHost}`
      : onlineCount > 1
        ? `● ${snap.localHostname} +${onlineCount - 1}`
        : `● ${snap.localHostname}`;

    const rightW = widthOf(hostDisplay) + 2;
    const tabsRect: Rect = {
      x: row0.x + 1,
      y: row0.y,
      columns: Math.max(10, row0.columns - rightW - 2),
      rows: 1,
    };

    Tabs.Root(
      frame,
      {
        id: "main-tabs",
        label: "Navigation Tabs",
        items: tabItems,
        value: state.tab,
        onValueChange: (val) => {
          actions.setTab(val as BridgeTab);
        },
      },
      (root) =>
        Tabs.List(root, tabsRect, (listPart) => {
          let tx = listPart.rect.x;
          const ty = listPart.rect.y;
          const maxX = listPart.rect.x + listPart.rect.columns;
          for (const item of tabItems) {
            const active = item.value === state.tab;
            const pill = ` ${item.label} `;
            const w = widthOf(pill);
            if (tx + w > maxX) break;
            text(
              frame,
              tx,
              ty,
              pill,
              inkOn(active ? pal.white : pal.muted, active ? pal.raised : pal.bg, {
                bold: active,
              }),
            );
            tx += w;
          }
        }),
    );

    const hx = row0.x + Math.max(tabsRect.columns + 2, row0.columns - widthOf(hostDisplay) - 1);
    text(
      frame,
      hx,
      row0.y,
      hostDisplay,
      inkOn(state.connected ? pal.green : pal.red, pal.bg, { bold: false }),
    );
    if (snap.machines.length > 1) {
      clickRegions.push({
        rect: { x: hx, y: row0.y, columns: widthOf(hostDisplay), rows: 1 },
        onClick: () => actions.cycleHostFilter(),
      });
    }
    if (rect.rows >= 2) {
      const ruleW = Math.max(0, rect.columns - 2);
      if (ruleW > 0) {
        writeOnPanel(frame, rect.x + 1, rect.y + 1, ruleW, "─".repeat(ruleW), pal.grid, pal.bg);
      }
    }
  }

  function drawCmdText(frame: Frame, rect: Rect, snap: BridgeSnapshot, tier: LayoutTier, pal: SurfacePalette): void {
    const [topBar, mainRect] = split2(rect, "rows", [1, -1], 1);
    const agents = filteredAgents(snap);

    // Clickable LANES / SPLIT / CARDS / GRAPH / RECENT mode pills with underlined shortcut letters
    const modes: Array<{ id: CmdMode; label: string; keyIdx: number }> = [
      { id: "lanes", label: "LANES", keyIdx: 0 },
      { id: "split", label: "SPLIT", keyIdx: 0 },
      { id: "cards", label: "CARDS", keyIdx: 0 },
      { id: "graph", label: "GRAPH", keyIdx: 0 },
      { id: "recent", label: "RECENT", keyIdx: 1 },
    ];
    let mx = topBar.x + 1;
    for (const m of modes) {
      const active = state.cmdMode === m.id;
      const pillBg = active ? pal.raised : pal.bg;
      const pillFg = active ? pal.white : pal.muted;
      const keyFg = active ? pal.white : pal.text;
      const pill = ` ${m.label} `;
      const w = widthOf(pill);
      const before = ` ${m.label.slice(0, m.keyIdx)}`;
      const keyChar = m.label.slice(m.keyIdx, m.keyIdx + 1);
      const after = `${m.label.slice(m.keyIdx + 1)} `;
      text(frame, mx, topBar.y, before, inkOn(pillFg, pillBg, { bold: active }));
      text(frame, mx + widthOf(before), topBar.y, keyChar, inkOn(keyFg, pillBg, { bold: active, underline: true }));
      text(frame, mx + widthOf(before) + widthOf(keyChar), topBar.y, after, inkOn(pillFg, pillBg, { bold: active }));
      clickRegions.push({
        rect: { x: mx, y: topBar.y, columns: w, rows: 1 },
        onClick: () => actions.setCmdMode(m.id),
      });
      mx += w + 1;
    }

    const hierarchy = buildAgentHierarchy(agents);
    if (hierarchy.childCount > 0 && (state.cmdMode === "lanes" || state.cmdMode === "cards")) {
      const subSuffix = state.showSubAgents ? `BS: FLAT ` : `BS: NESTED (${hierarchy.childCount}) `;
      const subPill = ` SU${subSuffix}`;
      const sw = widthOf(subPill);
      if (mx + sw < topBar.x + topBar.columns - 18) {
        const subBg = state.showSubAgents ? pal.raised : pal.bg;
        const subFg = state.showSubAgents ? pal.white : pal.violet;
        text(frame, mx, topBar.y, " S", inkOn(subFg, subBg));
        text(frame, mx + 2, topBar.y, "U", inkOn(pal.white, subBg, { bold: state.showSubAgents, underline: true }));
        text(frame, mx + 3, topBar.y, subSuffix, inkOn(subFg, subBg));
        clickRegions.push({
          rect: { x: mx, y: topBar.y, columns: sw, rows: 1 },
          onClick: () => {
            state.showSubAgents = !state.showSubAgents;
            setToast(state.showSubAgents ? "Sub-agents · FLAT" : "Sub-agents · NESTED");
          },
        });
        mx += sw + 1;
      }
    }

    if (state.cmdMode === "graph") {
      const zoomSuffix =
        state.graphZoom === "auto" ? "OOM: AUTO " : state.graphZoom === "compact" ? "OOM: COMPACT " : "OOM: BOX ";
      const zoomLabel = ` Z${zoomSuffix}`;
      const zw = widthOf(zoomLabel);
      if (mx + zw < topBar.x + topBar.columns - 18) {
        text(frame, mx, topBar.y, " ", inkOn(pal.teal, pal.bg));
        text(frame, mx + 1, topBar.y, "Z", inkOn(pal.white, pal.bg, { underline: true }));
        text(frame, mx + 2, topBar.y, zoomSuffix, inkOn(pal.teal, pal.bg));
        clickRegions.push({
          rect: { x: mx, y: topBar.y, columns: zw, rows: 1 },
          onClick: () => {
            const order: Array<"auto" | "compact" | "detailed"> = ["auto", "compact", "detailed"];
            state.graphZoom = order[(order.indexOf(state.graphZoom) + 1) % order.length]!;
            state.graphPage = 0;
            setToast(`Graph zoom · ${state.graphZoom.toUpperCase()}`);
          },
        });
        mx += zw + 1;
      }
    }

    const reviewCount = agents.filter((a) => a.status === "review" || a.status === "blocked").length;
    const workingCount = agents.filter((a) => a.status === "working").length;
    const quietCount = agents.length - reviewCount - workingCount;
    const summaryParts = [
      reviewCount > 0 ? `${reviewCount} ready` : "",
      workingCount > 0 ? `${workingCount} working` : "",
      hierarchy.childCount > 0 ? `${hierarchy.childCount} sub` : "",
      quietCount > 0 && hierarchy.childCount === 0 ? `${quietCount} sleeping` : "",
    ].filter(Boolean);
    if (summaryParts.length > 0) {
      const s = summaryParts.join(" · ");
      text(
        frame,
        topBar.x + Math.max(mx - topBar.x + 2, topBar.columns - s.length - 1),
        topBar.y,
        s,
        inkOn(reviewCount > 0 ? pal.amber : pal.muted, pal.bg),
      );
    }

    if (agents.length === 0) {
      writeOnPanel(frame, mainRect.x + 2, mainRect.y + 1, mainRect.columns - 4, "No active agents", pal.white, pal.panel, { bold: true });
      writeOnPanel(
        frame,
        mainRect.x + 2,
        mainRect.y + 3,
        mainRect.columns - 4,
        "Click RECENT above (or press e) to browse the last 7 days of sessions.",
        pal.muted,
        pal.panel,
      );
      return;
    }

    if (state.cmdMode === "graph") {
      drawCmdGraph(frame, mainRect, snap, agents, pal);
      return;
    }

    if (tier === "compact" || state.cmdMode === "recent") {
      const columns =
        tier === "compact"
          ? [
              { label: "STATUS", width: 8 },
              { label: "AGENT" },
              { label: "AGE", width: 5, align: "right" as const },
            ]
          : [
              { label: "STATUS", width: 12 },
              { label: "AGENT" },
              { label: "WORKSPACE", width: 22 },
              { label: "HOST", width: 12 },
              { label: "AGE", width: 6, align: "right" as const },
            ];
      const rows = agents.map((a) => ({
        value: a.id,
        cells:
          tier === "compact"
            ? [a.statusLabel.slice(0, 7), a.name, formatAge(a.sinceMs)]
            : [a.statusLabel, `${a.kindLabel}: ${a.name}`, a.workspace, a.host, formatAge(a.sinceMs)],
      }));
      Table.Root(
        frame,
        {
          id: "agents-table",
          label: "Agents Table",
          columns,
          rows,
          onValueChange: (val) => {
            actions.inspectAgent(val);
          },
        },
        (root) =>
          Table.Content(root, {
            x: mainRect.x + 1,
            y: mainRect.y + 1,
            columns: Math.max(4, mainRect.columns - 2),
            rows: Math.max(1, mainRect.rows - 2),
          }),
      );
      return;
    }

    const gridMode: "lanes" | "split" | "cards" =
      state.cmdMode === "split" ? "split" : state.cmdMode === "cards" ? "cards" : "lanes";
    AgentGrid.Root(
      frame,
      {
        id: "agent-grid",
        label: "Agent Grid",
        agents,
        selectedIndex: state.selectedAgentIndex,
        mode: gridMode,
        showSubAgents: state.showSubAgents,
        tier,
        pal,
        localHostname: snap.localHostname,
        onSelectIndex: (idx) => {
          state.selectedAgentIndex = idx;
        },
        onInspect: (agent) => {
          actions.inspectAgent(agent.id);
        },
        onRunPrimaryAction: (agent) => {
          const act = agent.actions?.[0];
          if (act) actions.runAction(act);
          else actions.inspectAgent(agent.id);
        },
        onCopyCommand: (agent, copyFn) => {
          const textToCopy =
            agent.jump?.resumeCommand ||
            agent.jump?.url ||
            (agent.host !== snap.localHostname ? `ssh ${agent.host}` : agent.name);
          copyFn(textToCopy);
          setToast(`Copied · ${textToCopy}`);
        },
        onInterrupt: (agent) => {
          const stopAct = agent.actions?.find((a) => a.id === "interrupt");
          if (stopAct) actions.runAction(stopAct);
        },
      },
      (root) => AgentGrid.Grid(root, mainRect),
    );
  }

  function drawUnifiedTabText(
    frame: Frame,
    rect: Rect,
    tab: ResolvedTab,
    plan: ResolvedTabLayout,
    snap: BridgeSnapshot,
    pal: SurfacePalette,
    usageHover: CurveHoverHit | null,
  ): void {
    if (plan.collapsedBar) {
      const summary = plan.collapsedLanes
        .map((l) => `${l.title}${l.subtitle ? ` · ${l.subtitle}` : ""}: ${l.emptyHint}`)
        .join("   │   ");
      writeOnPanel(
        frame,
        plan.collapsedBar.x + 2,
        plan.collapsedBar.y,
        plan.collapsedBar.columns - 4,
        summary,
        pal.muted,
        pal.panel,
      );
      const firstFallback = plan.collapsedLanes[0];
      if (firstFallback?.fallbackUrl) {
        clickRegions.push({
          rect: plan.collapsedBar,
          onClick: () =>
            actions.runAction({
              id: "open",
              pluginId: firstFallback.pluginId,
              label: `Open ${firstFallback.title}`,
              args: { url: firstFallback.fallbackUrl },
            }),
        });
      }
    }

    if (plan.items.length === 0) {
      writeOnPanel(frame, rect.x + 2, rect.y + 1, rect.columns - 4, tab.label, pal.white, pal.panel, { bold: true });
      const emptyMsg =
        tab.kind === "desk"
          ? "No host metrics collected yet."
          : tab.plugins && tab.plugins.length > 0
            ? `Waiting for plugins: ${tab.plugins.join(", ")}`
            : `No active plugins placed on "${tab.id}". Add tab = "${tab.id}" under [<plugin-id>] in config.toml.`;
      writeOnPanel(frame, rect.x + 2, rect.y + 3, rect.columns - 4, emptyMsg, pal.muted, pal.panel);
      return;
    }

    if (plan.hostHeaders.length > 0) {
      for (const h of plan.hostHeaders) {
        const dotColor = h.online ? pal.teal : pal.faint;
        const leftText = `● ${h.host}`;
        const metaText = h.meta;
        const availW = Math.max(4, h.rect.columns - 2);
        const leftW = Math.min(availW, widthOf(leftText));
        const rightW = metaText ? Math.min(Math.max(0, availW - leftW - 2), widthOf(metaText)) : 0;
        text(frame, h.rect.x + 1, h.rect.y, "● ", inkOn(dotColor, pal.bg, { bold: true }));
        text(
          frame,
          h.rect.x + 3,
          h.rect.y,
          truncate(h.host, Math.max(2, availW - rightW - 3)),
          inkOn(pal.white, pal.bg, { bold: true }),
        );
        if (rightW > 0) {
          const rx = h.rect.x + h.rect.columns - rightW - 1;
          text(frame, rx, h.rect.y, truncate(metaText, rightW), inkOn(pal.faint, pal.bg));
        }
        clickRegions.push({
          rect: h.rect,
          onClick: () => actions.setHostFilter(state.selectedHost === h.host ? "" : h.host),
        });
      }
    }

    const hasFocusable = plan.items.some((x) => x.widget.kind !== "section");
    for (const entry of plan.items) {
      const focused = hasFocusable && entry.index === state.activeWorkLaneIndex;
      if (entry.widget.kind === "usage" && snap.usage) {
        UsagePanelPrimitive.Root(
          frame,
          {
            id: "usage-panel",
            label: "Usage & Quotas",
            snapshot: snap,
            windowKey: state.usageWindow,
            focused,
            pal,
            hoverHit: usageHover,
            surface,
            onWindowChange: (next) => actions.setUsageWindow(next),
          },
          (root) => UsagePanelPrimitive.Panel(root, entry.rect),
        );
      } else if (entry.widget.kind === "lane") {
        const lane = entry.widget.lane;
        WorkLanePrimitive.Root(
          frame,
          {
            id: `work-${lane.id}`,
            label: lane.title,
            lane,
            focused,
            onFocus: () => actions.selectWorkLane(entry.index),
            onOpenItem: (item) => runWorkItemAction(item, false),
            onCompleteItem: (item) => runWorkItemAction(item, true),
          },
          (root) => WorkLanePrimitive.Panel(root, entry.rect),
        );
        drawWorkLaneText(frame, entry.rect, lane, focused, entry.index, pal);
      } else if (entry.widget.kind === "section") {
        const sec = entry.widget.section;
        DeskSectionPrimitive.Root(
          frame,
          {
            id: `desk-${sec.id}`,
            label: `${sec.title} (${sec.host})`,
            section: sec,
            pal,
            omitHostSuffix: Boolean(entry.inHostLane),
            onRowAction: (act) => actions.runAction(act),
            onInspectRow: (row) => {
              const cloned: HostRow = row.detail
                ? { ...row, detail: { ...row.detail } }
                : { ...row };
              state.inspectedRow = cloned;
              state.inspectedRowScroll = 0;
              const loadAct = cloned.detail?.loadAction;
              if (loadAct && callbacks.onAction) {
                void Promise.resolve(callbacks.onAction(loadAct)).then((res) => {
                  if (state.inspectedRow !== cloned || !cloned.detail) return;
                  if (res.ok && res.data && typeof res.data === "object") {
                    const d = res.data as Record<string, unknown>;
                    if (typeof d["body"] === "string") cloned.detail.body = d["body"];
                    if (typeof d["subtitle"] === "string") cloned.detail.subtitle = d["subtitle"];
                    if (typeof d["copyText"] === "string") cloned.detail.copyText = d["copyText"];
                    if (typeof d["url"] === "string") cloned.detail.url = d["url"];
                  } else if (!res.ok) {
                    cloned.detail.body = `${cloned.detail.body}\n\n✕ ${res.message}`;
                  }
                  setToast(res.ok ? `Loaded · ${truncate(cloned.detail.title, 32)}` : `✕ ${res.message}`);
                });
              }
            },
          },
          (root) => DeskSectionPrimitive.Panel(root, entry.rect),
        );
      }
    }
  }

  function runWorkItemAction(item: WorkItem, preferComplete: boolean): void {
    const acts = item.actions ?? [];
    if (preferComplete) {
      const comp = acts.find((a) => a.id === "complete");
      if (comp) {
        actions.runAction(comp);
        return;
      }
    }
    const openAct = acts.find((a) => a.id === "open") ?? acts[0];
    if (openAct) actions.runAction(openAct);
    else setToast(item.title);
  }

  function drawWorkLaneText(
    frame: Frame,
    rect: Rect,
    lane: WorkLane,
    focused: boolean,
    slotIndex: number,
    pal: SurfacePalette,
  ): void {
    const bg = focused ? pal.panelFocus : pal.panel;
    const x = rect.x + 2;
    const w = Math.max(4, rect.columns - 4);
    const maxY = rect.y + rect.rows - 1;

    writeSplitOnPanel(
      frame,
      x,
      rect.y + 1,
      w,
      lane.title,
      lane.subtitle ?? "",
      focused ? pal.teal : pal.white,
      pal.faint,
      bg,
      { leftBold: true },
    );

    let y = rect.y + 3;
    if (lane.error && y < maxY) {
      writeOnPanel(frame, x, y++, w, `✕ ${lane.error}`, pal.amber, bg);
    }

    if (lane.stats && y + 4 < maxY) {
      writeSplitOnPanel(frame, x, y++, w, "METRIC", "DAY   WK   MO", pal.faint, pal.faint, bg);
      for (const row of lane.stats.rows) {
        if (y >= maxY) break;
        const fmt = (v: number | null) => (v === null ? "—" : String(v)).padStart(4);
        writeSplitOnPanel(
          frame,
          x,
          y++,
          w,
          row.label,
          `${fmt(row.today)} ${fmt(row.week)} ${fmt(row.month)}`,
          pal.text,
          pal.teal,
          bg,
          { rightBold: true },
        );
      }
      if (lane.stats.badges && lane.stats.badges.length > 0 && y < maxY) {
        const badgeText = lane.stats.badges.map((b) => `${b.value} ${b.label}`).join(" · ");
        writeOnPanel(frame, x, y++, w, badgeText, pal.muted, bg);
      }
      if (y < maxY) {
        writeOnPanel(frame, x, y++, w, "─".repeat(w), pal.grid, bg);
      }
      y += 1;
    }

    const remainingRows = maxY - y;
    if (remainingRows <= 0) return;
    if (lane.items.length === 0) {
      writeOnPanel(frame, x, y, w, lane.emptyHint, pal.muted, bg);
      return;
    }

    const listItems = lane.items.map((item) => ({
      value: item.id,
      label: `${item.title} ${item.meta}`,
    }));

    const listRect: Rect = { x, y, columns: w, rows: remainingRows };
    const twoLine = remainingRows >= 6 && (lane.id === "github" || lane.id === "todoist" || lane.items.some((i) => Boolean(i.meta)));
    const rowHeight = twoLine ? 2 : 1;
    const visibleItems = Math.max(1, Math.floor(listRect.rows / rowHeight));

    // Use real `Listbox.Item(...)` for every visible item so tui registers native mouse hitboxes & wheel scrolling!
    Listbox.Root(
      frame,
      {
        id: `lane-${lane.id}`,
        label: lane.title,
        items: listItems,
        onValueChange: (val, details) => {
          state.activeWorkLaneIndex = slotIndex;
          const item = lane.items.find((i) => i.id === val);
          if (!item) return;
          // For Todoist: clicking directly on the `[ ]` checkbox (first 3 cols) completes; clicking title/subline opens!
          const mx = details.key?.mouse?.x;
          const clickedCheckbox =
            Boolean(item.completable) &&
            typeof mx === "number" &&
            mx >= listRect.x &&
            mx < listRect.x + 3;
          runWorkItemAction(item, clickedCheckbox);
        },
      },
      (root) =>
        Listbox.Content(root, listRect, (content) => {
          const cur = content.api.current();
          const curIdx = Math.max(0, lane.items.findIndex((i) => i.id === cur));
          const offset = scrollIntoView(content.state.offset, curIdx, visibleItems, lane.items.length);
          content.state.offset = offset;

          for (let i = 0; i < visibleItems && offset + i < lane.items.length; i++) {
            const item = lane.items[offset + i]!;
            const rowY = listRect.y + i * rowHeight;
            const rowRect: Rect = {
              x: listRect.x,
              y: rowY,
              columns: listRect.columns,
              rows: Math.min(rowHeight, listRect.y + listRect.rows - rowY),
            };
            Listbox.Item(
              content,
              rowRect,
              (itemPart) => {
                const isCur = itemPart.api.current() === item.id && itemPart.focusWithin;
                const rowBg = isCur ? pal.raised : bg;
                if (isCur) {
                  for (let dy = 0; dy < rowRect.rows; dy++) {
                    text(frame, rowRect.x, rowRect.y + dy, " ".repeat(rowRect.columns), inkOn(pal.white, rowBg));
                  }
                }
                const prefix = item.completable
                  ? item.checked
                    ? "[x]"
                    : "[ ]"
                  : item.tone === "danger"
                    ? "✕"
                    : item.tone === "success"
                      ? "●"
                      : item.tone === "warn"
                        ? "●"
                        : "·";
                const prefixColor = toneColorNum(item.tone, pal);
                text(
                  frame,
                  rowRect.x,
                  rowRect.y,
                  prefix,
                  inkOn(prefixColor, rowBg, { bold: item.tone === "danger" || item.tone === "warn" }),
                );
                const textOffset = item.completable ? 4 : 2;
                const textW = Math.max(1, rowRect.columns - textOffset);

                if (rowRect.rows >= 2) {
                  // Line 1: clean full-width title (bold when selected or open PR)
                  writeOnPanel(
                    frame,
                    rowRect.x + textOffset,
                    rowRect.y,
                    textW,
                    item.title,
                    isCur ? pal.white : item.tone === "muted" ? pal.muted : pal.text,
                    rowBg,
                    { bold: isCur || (lane.id === "github" && item.tone !== "muted"), link: item.url },
                  );
                  // Line 2: repo · status (left) + age (right) for GitHub; due · project for Todoist
                  const metaColor =
                    item.tone === "danger"
                      ? pal.red
                      : item.tone === "warn"
                        ? pal.amber
                        : item.tone === "success"
                          ? pal.teal
                          : pal.faint;
                  const rightMeta = lane.id === "github" ? (item.badge ?? "") : "";
                  writeSplitOnPanel(
                    frame,
                    rowRect.x + textOffset,
                    rowRect.y + 1,
                    textW,
                    item.meta,
                    rightMeta,
                    metaColor,
                    pal.faint,
                    rowBg,
                  );
                } else {
                  const rightLabel = item.badge || item.meta.split(" · ")[0] || "";
                  writeSplitOnPanel(
                    frame,
                    rowRect.x + textOffset,
                    rowRect.y,
                    textW,
                    item.title,
                    rightLabel,
                    isCur ? pal.white : pal.text,
                    item.tone === "danger" ? pal.red : item.tone === "warn" ? pal.amber : pal.faint,
                    rowBg,
                    { leftBold: isCur, link: item.url },
                  );
                }
              },
              { value: item.id, label: item.title },
            );
          }
        }),
    );
  }

  function drawPluginsText(
    frame: Frame,
    rect: Rect,
    snap: BridgeSnapshot,
    tier: LayoutTier,
    pal: SurfacePalette,
  ): void {
    const [topRect, hintRect] = split2(rect, "rows", [-1, 3], 1);
    const active = snap.plugins.filter((p) => p.status === "ok").length;
    writeSplitOnPanel(
      frame,
      topRect.x + 2,
      topRect.y + 1,
      Math.max(4, topRect.columns - 4),
      "Plugins",
      `${active}/${snap.plugins.length} active`,
      pal.white,
      pal.green,
      pal.panel,
      { leftBold: true },
    );

    const columns =
      tier === "compact"
        ? [
            { label: "PLUGIN" },
            { label: "STATUS", width: 10 },
          ]
        : [
            { label: "ID", width: 18 },
            { label: "KIND", width: 13 },
            { label: "SRC", width: 8 },
            { label: "STATUS", width: 11 },
            { label: "MS", width: 6, align: "right" as const },
            { label: "DESCRIPTION" },
          ];

    const rows = snap.plugins.map((p) => ({
      value: p.id,
      cells:
        tier === "compact"
          ? [p.id, p.status.toUpperCase()]
          : [
              p.id,
              p.kind,
              p.source,
              p.status.toUpperCase(),
              p.durationMs !== undefined ? String(p.durationMs) : "—",
              p.error ? `ERR: ${p.error}` : p.description,
            ],
    }));

    Table.Root(
      frame,
      {
        id: "plugins-table",
        label: "Plugins Table",
        columns,
        rows,
      },
      (root) =>
        Table.Content(root, {
          x: topRect.x + 1,
          y: topRect.y + 3,
          columns: Math.max(4, topRect.columns - 2),
          rows: Math.max(1, topRect.rows - 4),
        }),
    );

    writeOnPanel(
      frame,
      hintRect.x + 2,
      hintRect.y + 1,
      Math.max(4, hintRect.columns - 4),
      'Install: tui-bridge plugin install <owner/repo|path>  ·  Build with AI: tui-bridge plugin prompt "<goal>"  ·  New: plugin new <id>',
      pal.teal,
      pal.panel,
    );
  }

  function drawCmdGraph(
    frame: Frame,
    rect: Rect,
    snap: BridgeSnapshot,
    agents: AgentItem[],
    pal: SurfacePalette,
  ): void {
    const bg = pal.panel;
    const wireStyle = inkOn(pal.faint, bg);
    const maxY = rect.y + rect.rows - 1;
    const safeIdx = Math.max(0, Math.min(state.selectedAgentIndex, Math.max(0, agents.length - 1)));
    const selectedId = agents[safeIdx]?.id ?? "";

    AgentGraphPrimitive.Root(
      frame,
      {
        id: "agent-graph",
        label: "Agent Graph",
        agents,
        selectedIndex: safeIdx,
        onSelectIndex: (idx) => {
          state.selectedAgentIndex = idx;
        },
        onInspect: (id) => {
          actions.inspectAgent(id);
        },
      },
      (gRoot) => AgentGraphPrimitive.Canvas(gRoot, rect),
    );

    // Group TOP-LEVEL agents into source columns; nest delegated sub-agent threads directly under their parent!
    const hierarchy = buildAgentHierarchy(agents);
    const topAgents = hierarchy.roots.map((r) => r.agent);
    const distinctHosts = new Set(topAgents.filter((a) => a.host && a.host !== "cloud").map((a) => a.host));
    const singleHubHost = distinctHosts.size <= 1 && (distinctHosts.size === 0 || distinctHosts.has(snap.localHostname));
    const groupMap = new Map<string, { label: string; tone: number; agents: AgentItem[]; totalCount: number }>();
    const groupPalette = [pal.teal, pal.blue, pal.amber, pal.violet];
    for (const a of topAgents) {
      const baseKind = a.kindLabel.split("·")[0]!.trim().toUpperCase() || a.kind.toUpperCase();
      const groupKey = a.host === "cloud" ? `${a.kind}:cloud` : `${a.kind}:${a.host}`;
      const groupLabel =
        a.host === "cloud"
          ? `${baseKind} CLOUD`
          : singleHubHost
            ? baseKind
            : `${baseKind} · ${a.host}`;
      let g = groupMap.get(groupKey);
      if (!g) {
        const tone = groupPalette[groupMap.size % groupPalette.length]!;
        g = { label: groupLabel, tone, agents: [], totalCount: 0 };
        groupMap.set(groupKey, g);
      }
      g.agents.push(a);
      g.totalCount += 1 + (hierarchy.childrenByParent.get(a.id)?.length ?? 0);
    }

    const groups = [...groupMap.values()].sort((a, b) => b.totalCount - a.totalCount);
    const maxCols = Math.max(1, Math.min(groups.length, Math.floor((rect.columns - 2) / 30)));
    const visibleGroups = groups.slice(0, maxCols);

    const innerRect: Rect = {
      x: rect.x + 2,
      y: rect.y + 1,
      columns: Math.max(10, rect.columns - 4),
      rows: Math.max(4, rect.rows - 2),
    };

    // 1. Top root Hub Node centered across the graph
    const onlineHosts = snap.machines.filter((m) => m.online).length;
    const hubTitle = ` ● ${snap.localHostname}${onlineHosts > 1 ? ` +${onlineHosts - 1}` : ""} · ${topAgents.length} live${hierarchy.childCount > 0 ? ` · ${hierarchy.childCount} sub` : ""} `;
    const hubW = Math.min(innerRect.columns, Math.max(20, widthOf(hubTitle) + 4));
    const hubX = innerRect.x + Math.floor((innerRect.columns - hubW) / 2);
    const hubY = innerRect.y;

    // Weight columns proportionally by group size so dense groups (e.g. T3) get wider space instead of cramping!
    const colGap = 2;
    const availW = Math.max(20, innerRect.columns - colGap * Math.max(0, visibleGroups.length - 1));
    const weights = visibleGroups.map((g) => Math.max(1, Math.sqrt(g.totalCount)));
    const sumW = weights.reduce((s, w) => s + w, 0);
    const rawWidths = weights.map((wt) => Math.max(20, Math.round((availW * wt) / sumW)));
    let totalW = rawWidths.reduce((s, w) => s + w, 0);
    while (totalW > availW) {
      let widestIdx = 0;
      for (let i = 1; i < rawWidths.length; i++) {
        if (rawWidths[i]! > rawWidths[widestIdx]!) widestIdx = i;
      }
      if (rawWidths[widestIdx]! <= 16) break;
      rawWidths[widestIdx]!--;
      totalW--;
    }
    const colRects: Rect[] = [];
    let curColX = innerRect.x;
    const colY = hubY + 4;
    const colH = Math.max(2, maxY - colY);
    for (let i = 0; i < visibleGroups.length; i++) {
      const rem = Math.max(12, innerRect.x + innerRect.columns - curColX);
      const w = i === visibleGroups.length - 1 ? rem : Math.min(rawWidths[i]!, rem);
      colRects.push({ x: curColX, y: colY, columns: w, rows: colH });
      curColX += w + colGap;
    }

    const showHubHeader = rect.rows >= 14 && innerRect.columns >= 36;
    if (showHubHeader) {
      drawBox(
        frame.cells,
        { x: hubX, y: hubY, columns: hubW, rows: 3 },
        {
          border: "rounded",
          style: frame.styles.style(inkOn(pal.blue, bg)),
        },
      );
      writeOnPanel(frame, hubX + 2, hubY + 1, Math.max(1, hubW - 4), hubTitle.trim(), pal.white, bg, {
        bold: true,
      });

      // Orthogonal bus wire from Hub Node center down to each Source Group column
      const hubCenterX = hubX + Math.floor(hubW / 2);
      const busY = hubY + 3;
      const colCenters = colRects.map((c) => c.x + Math.min(6, Math.floor(c.columns / 2)));
      const minX = Math.min(hubCenterX, ...colCenters);
      const maxX = Math.max(hubCenterX, ...colCenters);

      text(frame, hubCenterX, hubY + 2, "┬", wireStyle);
      for (let bx = minX; bx <= maxX; bx++) {
        const isHub = bx === hubCenterX;
        const isCol = colCenters.includes(bx);
        let ch = "─";
        if (isHub && isCol) {
          ch = bx === minX && bx === maxX ? "│" : bx === minX ? "├" : bx === maxX ? "┤" : "┼";
        } else if (isHub) {
          ch = bx === minX ? "└" : bx === maxX ? "┘" : "┴";
        } else if (isCol) {
          ch = bx === minX ? "┌" : bx === maxX ? "┐" : "┬";
        }
        text(frame, bx, busY, ch, wireStyle);
      }
      for (const cx of colCenters) {
        if (busY + 1 < maxY) {
          text(frame, cx, busY + 1, "▼", inkOn(pal.blue, bg));
        }
      }
    }

    // 2. Render each Source Group node + tree edges + auto-zoomed Agent Nodes + clickable Sub-agent branches
    const startY = showHubHeader ? hubY + 5 : innerRect.y;

    visibleGroups.forEach((group, gi) => {
      const col = colRects[gi]!;
      let y = startY;
      if (y + 3 >= maxY) return;

      const subCountInGroup = group.totalCount - group.agents.length;
      const headerLabel =
        subCountInGroup > 0
          ? `${group.label} (${group.agents.length} · +${subCountInGroup} sub)`
          : `${group.label} (${group.agents.length})`;
      const groupBoxW = Math.min(col.columns, Math.max(18, widthOf(headerLabel) + 6));
      drawBox(
        frame.cells,
        { x: col.x, y, columns: groupBoxW, rows: 3 },
        {
          border: "rounded",
          style: frame.styles.style(inkOn(group.tone, bg)),
        },
      );
      writeOnPanel(frame, col.x + 2, y + 1, Math.max(1, groupBoxW - 4), headerLabel, pal.white, bg, {
        bold: true,
      });

      const spineX = col.x + 2;
      const nodeX = col.x + 6;
      const nodeW = Math.max(12, col.columns - 6);
      if (group.agents.length > 0 && y + 2 < maxY) {
        text(frame, spineX, y + 2, "┬", wireStyle);
      }
      y += 3;

      // Determine zoom density: auto-zoom to compact 1-line nodes when detailed 3-row boxes would overflow!
      const availRows = Math.max(1, maxY - y);
      const detailedRowsNeeded = group.agents.reduce((sum, a) => {
        const kids = hierarchy.childrenByParent.get(a.id)?.length ?? a.graph?.length ?? 0;
        return sum + 3 + Math.min(4, kids);
      }, 0);
      const useCompact =
        state.graphZoom === "compact" ||
        (state.graphZoom === "auto" && detailedRowsNeeded > availRows);

      // Build flat render items (parent + nested children) so paging works smoothly if even compact overflows
      type GraphRenderNode =
        | { kind: "parent"; agent: AgentItem; isLastParent: boolean; childTotal: number }
        | { kind: "live-child"; agent: AgentItem; parentIsLast: boolean; isLastChild: boolean }
        | { kind: "graph-sub"; label: string; detail: string; status: "working" | "done" | "blocked"; parentIsLast: boolean; isLastChild: boolean };

      const stream: GraphRenderNode[] = [];
      group.agents.forEach((a, ai) => {
        const isLastParent = ai === group.agents.length - 1;
        const liveKids = (hierarchy.childrenByParent.get(a.id) ?? []).map((k) => k.agent);
        const liveNames = new Set(liveKids.map((k) => k.name.toLowerCase()));
        const extraSubs = (a.graph ?? []).filter((g) => !liveNames.has(g.label.toLowerCase()));
        const childTotal = liveKids.length + extraSubs.length;

        stream.push({ kind: "parent", agent: a, isLastParent, childTotal });
        const maxKids = useCompact ? 6 : 8;
        const shownLive = liveKids.slice(0, maxKids);
        const shownExtra = extraSubs.slice(0, Math.max(0, maxKids - shownLive.length));
        const totalShown = shownLive.length + shownExtra.length;
        shownLive.forEach((child, ci) => {
          stream.push({
            kind: "live-child",
            agent: child,
            parentIsLast: isLastParent,
            isLastChild: ci === totalShown - 1,
          });
        });
        shownExtra.forEach((sub, si) => {
          stream.push({
            kind: "graph-sub",
            label: sub.label,
            detail: sub.detail ?? "",
            status: sub.status,
            parentIsLast: isLastParent,
            isLastChild: shownLive.length + si === totalShown - 1,
          });
        });
      });

      const pageRows = Math.max(1, availRows - 1);
      const rowCost = (n: GraphRenderNode) => (n.kind === "parent" && !useCompact ? 3 : 1);
      const pages: GraphRenderNode[][] = [[]];
      let curCost = 0;
      for (const item of stream) {
        const c = rowCost(item);
        if (pages[pages.length - 1]!.length > 0 && curCost + c > pageRows) {
          pages.push([]);
          curCost = 0;
        }
        pages[pages.length - 1]!.push(item);
        curCost += c;
      }
      const safePage = Math.max(0, Math.min(state.graphPage, pages.length - 1));
      const pageItems = pages[safePage] ?? [];

      for (const node of pageItems) {
        if (node.kind === "parent") {
          const a = node.agent;
          const isSel = a.id === selectedId;
          const accent = statusColorNum(a.status, pal);
          const nodeBg = isSel ? pal.raised : bg;
          const globalIdx = agents.findIndex((item) => item.id === a.id);

          if (useCompact) {
            if (y >= maxY) break;
            text(frame, spineX, y, node.isLastParent ? "└──►" : "├──►", inkOn(accent, bg));
            const rowRect: Rect = { x: nodeX, y, columns: nodeW, rows: 1 };
            if (isSel) paint(frame, rowRect, inkOn(pal.white, nodeBg));
            const subPill = node.childTotal > 0 ? ` ↳${node.childTotal}` : "";
            const rightText = `${a.workspace ? `${truncate(a.workspace, 14)} · ` : ""}${a.statusLabel} ${formatAge(a.sinceMs)}`;
            writeSplitOnPanel(
              frame,
              nodeX,
              y,
              nodeW,
              `● ${a.name}${subPill}`,
              rightText,
              isSel ? pal.white : pal.text,
              accent,
              nodeBg,
              { leftBold: isSel || a.status === "blocked" || a.status === "review", rightBold: a.status === "blocked" || a.status === "review" },
            );
            clickRegions.push({
              rect: rowRect,
              onClick: () => {
                if (globalIdx >= 0) state.selectedAgentIndex = globalIdx;
                actions.inspectAgent(a.id);
              },
            });
            y += 1;
          } else {
            const cardH = 3;
            if (y + cardH > maxY) break;
            text(frame, spineX, y, "│", wireStyle);
            text(frame, spineX, y + 1, node.isLastParent ? "└──►" : "├──►", inkOn(accent, bg));
            if (!node.isLastParent && y + 2 < maxY) {
              text(frame, spineX, y + 2, "│", wireStyle);
            }
            const nodeRect: Rect = { x: nodeX, y, columns: nodeW, rows: cardH };
            if (isSel) paint(frame, nodeRect, inkOn(pal.white, nodeBg));
            drawBox(frame.cells, nodeRect, {
              border: "rounded",
              title: truncate(`● ${a.name}`, Math.max(6, nodeW - 4)),
              style: frame.styles.style(inkOn(isSel ? pal.white : accent, nodeBg)),
              titleStyle: frame.styles.style(inkOn(pal.white, nodeBg, { bold: true })),
            });
            const detailLeft = [a.workspace, a.latest || a.activity].filter(Boolean).join(" · ") || a.host;
            writeSplitOnPanel(
              frame,
              nodeX + 2,
              y + 1,
              Math.max(4, nodeW - 4),
              detailLeft,
              `${a.statusLabel} ${formatAge(a.sinceMs)}`,
              pal.muted,
              accent,
              nodeBg,
              { rightBold: true },
            );
            clickRegions.push({
              rect: nodeRect,
              onClick: () => {
                if (globalIdx >= 0) state.selectedAgentIndex = globalIdx;
                actions.inspectAgent(a.id);
              },
            });
            y += cardH;
            if (node.childTotal > 0 && y - 1 >= startY) {
              const subAnchorX = nodeX + Math.min(4, Math.floor(nodeW / 3));
              text(frame, subAnchorX, y - 1, "┬", wireStyle);
            }
          }
        } else if (node.kind === "live-child") {
          if (y >= maxY) break;
          const child = node.agent;
          const isSel = child.id === selectedId;
          const subAnchorX = nodeX + Math.min(4, Math.floor(nodeW / 3));
          if (!node.parentIsLast) text(frame, spineX, y, "│", wireStyle);
          const subAccent = statusColorNum(child.status, pal);
          const subBg = isSel ? pal.raised : bg;
          text(frame, subAnchorX, y, node.isLastChild ? "└─►" : "├─►", wireStyle);
          const subX = subAnchorX + 4;
          const subW = Math.max(6, nodeX + nodeW - subX);
          const subRect: Rect = { x: subX, y, columns: subW, rows: 1 };
          if (isSel) paint(frame, subRect, inkOn(pal.white, subBg));
          writeSplitOnPanel(
            frame,
            subX,
            y,
            subW,
            `● ${child.name}`,
            `${child.statusLabel} ${formatAge(child.sinceMs)}`,
            isSel ? pal.white : pal.muted,
            subAccent,
            subBg,
            { leftBold: isSel },
          );
          const childGlobalIdx = agents.findIndex((item) => item.id === child.id);
          clickRegions.push({
            rect: subRect,
            onClick: () => {
              if (childGlobalIdx >= 0) state.selectedAgentIndex = childGlobalIdx;
              actions.inspectAgent(child.id);
            },
          });
          y += 1;
        } else {
          if (y >= maxY) break;
          const subAnchorX = nodeX + Math.min(4, Math.floor(nodeW / 3));
          if (!node.parentIsLast) text(frame, spineX, y, "│", wireStyle);
          const subTone = node.status === "working" ? pal.blue : node.status === "blocked" ? pal.red : pal.teal;
          text(frame, subAnchorX, y, node.isLastChild ? "└─►" : "├─►", wireStyle);
          const subX = subAnchorX + 4;
          const subW = Math.max(6, nodeX + nodeW - subX);
          writeSplitOnPanel(
            frame,
            subX,
            y,
            subW,
            `● ${node.label}${node.detail ? ` · ${node.detail}` : ""}`,
            node.status.toUpperCase(),
            pal.text,
            subTone,
            bg,
          );
          y++;
        }
      }

      if (pages.length > 1 && y <= maxY) {
        const remaining = stream.length - pages.slice(0, safePage + 1).reduce((s, p) => s + p.length, 0);
        const pagerLabel =
          remaining > 0
            ? ` [ +${remaining} more · page ${safePage + 1}/${pages.length} · click or PgDn ] `
            : ` [ ▲ back to page 1/${pages.length} · click or PgUp ] `;
        const pw = Math.min(col.columns - 2, widthOf(pagerLabel));
        text(frame, spineX, Math.min(y, maxY), truncate(pagerLabel, pw), inkOn(pal.amber, pal.raised, { bold: true }));
        clickRegions.push({
          rect: { x: spineX, y: Math.min(y, maxY), columns: pw, rows: 1 },
          onClick: () => {
            state.graphPage = (safePage + 1) % pages.length;
          },
        });
      }
    });
  }

  function buildPaletteEntries(snap: BridgeSnapshot): PaletteEntry[] {
    const entries: PaletteEntry[] = [];
    for (const a of [...snap.agents, ...snap.recentAgents]) {
      entries.push({
        id: `agent:${a.id}`,
        label: `[AGENT] ${a.name} (${a.workspace} · ${a.host}) · ${a.statusLabel}`,
        onSelect: () => {
          actions.setTab("cmd");
          actions.closePalette();
          actions.inspectAgent(a.id);
        },
      });
    }
    for (const lane of snap.workLanes) {
      for (const item of lane.items) {
        entries.push({
          id: `work:${lane.id}:${item.id}`,
          label: `[${lane.title}] ${item.title} · ${item.meta}`,
          onSelect: () => {
            actions.closePalette();
            runWorkItemAction(item, false);
          },
        });
      }
    }
    if (snap.board?.enabled) {
      const boardTabId = activeTabs(snap).find((tab) => tab.kind === "board")?.id ?? "board";
      for (const t of snap.board.threads) {
        const who = t.claimedBy ? `→${t.claimedBy}` : t.author;
        entries.push({
          id: `board:${t.id}`,
          label: `[BOARD] #${t.channel} · ${t.title} (${t.id} · ${t.status} · ${who})`,
          onSelect: () => {
            actions.closePalette();
            actions.setTab(boardTabId);
            state.boardFilter = "all";
            state.boardSearchOpen = false;
            state.boardSearchQuery = "";
            state.boardSearchResults = null;
            state.boardSearchTotal = null;
            state.boardSearchLoading = false;
            state.boardSelectedThreadId = t.id;
            state.boardDetailScroll = 0;
            hydrateBoardThread(t.id, t.updatedAt, true);
          },
        });
      }
    }
    for (const m of snap.machines) {
      entries.push({
        id: `machine:${m.id}`,
        label: `[HOST] Filter to ${m.hostname} (${m.os}${m.tailscaleIp ? ` · ${m.tailscaleIp}` : ""})`,
        onSelect: () => {
          actions.closePalette();
          actions.setHostFilter(state.selectedHost === m.hostname ? "" : m.hostname);
        },
      });
    }
    for (const t of activeTabs(snap)) {
      entries.push({
        id: `tab:${t.id}`,
        label: `[TAB] ${t.label} (${t.id})`,
        onSelect: () => {
          actions.closePalette();
          actions.setTab(t.id);
        },
      });
    }
    for (const t of availableThemes()) {
      const label =
        t === "omarchy" && !uiConfig?.themes?.["omarchy"]
          ? (liveOmarchyPalette?.label ?? "Omarchy")
          : resolvePalette(t, uiConfig?.themes).label;
      entries.push({
        id: `theme:${t}`,
        label: `[THEME] ${label}`,
        onSelect: () => {
          actions.closePalette();
          actions.setTheme(t);
        },
      });
    }
    return entries;
  }

  function getPaletteMatches(snap: BridgeSnapshot): PaletteEntry[] {
    const entries = buildPaletteEntries(snap);
    const labels = entries.map((e) => e.label);
    filter.update(labels, state.paletteQuery, 20);
    const matched: PaletteEntry[] = [];
    for (let i = 0; i < Math.min(filter.count, 30); i++) {
      const entry = entries[filter.at(i)];
      if (entry) matched.push(entry);
    }
    return matched;
  }

  function drawCommandPalette(frame: Frame, snap: BridgeSnapshot, pal: SurfacePalette): void {
    const matched = getPaletteMatches(snap);
    if (state.paletteIndex >= matched.length) {
      state.paletteIndex = Math.max(0, matched.length - 1);
    }

    const w = Math.min(86, Math.max(46, frame.rect.columns - 6));
    const h = Math.min(20, Math.max(10, frame.rect.rows - 4));
    const box = center(frame.rect, w, h);

    CommandPalettePrimitive.Root(
      frame,
      {
        id: "command-palette",
        label: "Command Palette",
        query: state.paletteQuery,
        selectedIndex: state.paletteIndex,
        matches: matched.map((m) => ({ id: m.id, label: m.label })),
        onSetQuery: (q) => {
          state.paletteQuery = q;
          state.paletteIndex = 0;
        },
        onSelectIndex: (idx) => {
          state.paletteIndex = idx;
        },
        onActivateIndex: (idx) => {
          const picked = matched[idx];
          if (picked) picked.onSelect();
        },
        onClose: () => actions.closePalette(),
      },
      (pRoot) => CommandPalettePrimitive.Bar(pRoot, box),
    );

    // Click anywhere outside the modal closes Search (pushed BEFORE inner row regions so rows win!)
    clickRegions.push({
      rect: frame.rect,
      onClick: () => actions.closePalette(),
    });
    // Absorb clicks inside the box background so clicking the search bar doesn't dismiss it
    clickRegions.push({
      rect: box,
      onClick: () => {},
    });

    paint(frame, box, inkOn(pal.text, pal.panel));
    drawBox(frame.cells, box, {
      border: "rounded",
      title: "Search · ↑/↓ select · Enter open · Esc close",
      style: frame.styles.style(inkOn(pal.blue, pal.panel)),
      titleStyle: frame.styles.style(inkOn(pal.white, pal.panel, { bold: true })),
    });

    const inner = inset(box, 1);
    const [inputRect, listRect] = split2(inner, "rows", [1, -1], 1);

    // Search prompt line with live query + cursor + match count
    paint(frame, inputRect, inkOn(pal.white, pal.raised));
    const countLabel = `${matched.length} match${matched.length === 1 ? "" : "es"}`;
    const queryMaxW = Math.max(4, inputRect.columns - widthOf(countLabel) - 5);
    text(frame, inputRect.x + 1, inputRect.y, "> ", inkOn(pal.blue, pal.raised, { bold: true }));
    if (state.paletteQuery.length > 0) {
      const shownQuery =
        state.paletteQuery.length > queryMaxW - 1
          ? state.paletteQuery.slice(-(queryMaxW - 1))
          : state.paletteQuery;
      text(frame, inputRect.x + 3, inputRect.y, `${shownQuery}█`, inkOn(pal.white, pal.raised, { bold: true }));
    } else {
      text(
        frame,
        inputRect.x + 3,
        inputRect.y,
        truncate("Type to filter agents, tasks, PRs, hosts, themes…", queryMaxW),
        inkOn(pal.muted, pal.raised),
      );
    }
    text(
      frame,
      inputRect.x + Math.max(3, inputRect.columns - widthOf(countLabel) - 1),
      inputRect.y,
      countLabel,
      inkOn(pal.faint, pal.raised),
    );

    const visibleRows = Math.max(1, listRect.rows);
    const scrollOffset = scrollIntoView(0, state.paletteIndex, visibleRows, matched.length);

    for (let i = 0; i < visibleRows && scrollOffset + i < matched.length; i++) {
      const idx = scrollOffset + i;
      const item = matched[idx]!;
      const y = listRect.y + i;
      const isSelected = idx === state.paletteIndex;
      const rowBg = isSelected ? pal.raised : pal.panel;
      const rowRect: Rect = { x: listRect.x, y, columns: listRect.columns, rows: 1 };

      if (isSelected) {
        paint(frame, rowRect, inkOn(pal.white, rowBg));
        text(frame, listRect.x, y, "▸", inkOn(pal.blue, rowBg, { bold: true }));
      }
      drawMatches(
        frame,
        listRect.x + 2,
        y,
        truncate(item.label, Math.max(1, listRect.columns - 2)),
        state.paletteQuery,
        inkOn(isSelected ? pal.white : pal.text, rowBg, { bold: isSelected }),
        rowRect,
        tuiThemeFor(pal).match,
      );

      clickRegions.push({
        rect: rowRect,
        onClick: () => {
          state.paletteIndex = idx;
          item.onSelect();
        },
      });
    }
    if (matched.length === 0) {
      text(frame, listRect.x + 2, listRect.y, "No matches.", inkOn(pal.muted, pal.panel));
    }
  }

  function wrapTextLines(raw: string, maxCols: number): string[] {
    const out: string[] = [];
    const width = Math.max(12, maxCols);
    for (const para of raw.split(/\r?\n/)) {
      if (para.length === 0) {
        out.push("");
        continue;
      }
      let rest = para;
      while (rest.length > width) {
        let cut = rest.lastIndexOf(" ", width);
        if (cut < Math.floor(width * 0.4)) cut = width;
        out.push(rest.slice(0, cut).trimEnd());
        rest = rest.slice(cut).trimStart();
      }
      out.push(rest);
    }
    return out;
  }

  function drawRowInspector(frame: Frame, pal: SurfacePalette): void {
    const row = state.inspectedRow;
    const detail = row?.detail;
    if (!row || !detail) return;

    const w = Math.min(96, Math.max(50, frame.rect.columns - 8));
    const h = Math.min(28, Math.max(12, frame.rect.rows - 4));
    const box = center(frame.rect, w, h);

    // Click outside dismisses modal; click inside absorbs background
    clickRegions.push({
      rect: frame.rect,
      onClick: () => {
        state.inspectedRow = null;
        state.inspectedRowScroll = 0;
      },
    });
    clickRegions.push({ rect: box, onClick: () => {} });

    paint(frame, box, inkOn(pal.text, pal.panel));
    drawBox(frame.cells, box, {
      border: "rounded",
      title: truncate(detail.title, Math.max(10, box.columns - 6)),
      style: frame.styles.style(inkOn(pal.blue, pal.panel)),
      titleStyle: frame.styles.style(inkOn(pal.white, pal.panel, { bold: true })),
    });

    const inner = inset(box, 1);
    const ix = inner.x + 1;
    const iw = Math.max(10, inner.columns - 2);
    let y = inner.y;
    const footerY = inner.y + inner.rows - 1;

    if (detail.subtitle && y < footerY - 2) {
      text(frame, ix, y++, truncate(detail.subtitle, iw), inkOn(pal.teal, pal.panel, { bold: true }));
    }

    if (detail.meta && detail.meta.length > 0 && y < footerY - 2) {
      const metaLine = detail.meta.map((m) => `${m.label}: ${m.value}`).join("  ·  ");
      text(frame, ix, y++, truncate(metaLine, iw), inkOn(pal.muted, pal.panel));
    }

    if (y > inner.y && y < footerY - 1) {
      text(frame, ix, y++, "─".repeat(iw), inkOn(pal.grid, pal.panel));
    }

    const bodyRows = Math.max(1, footerY - y - 1);
    const wrapped = wrapTextLines(detail.body || "(empty)", iw);
    const maxScroll = Math.max(0, wrapped.length - bodyRows);
    state.inspectedRowScroll = Math.max(0, Math.min(state.inspectedRowScroll, maxScroll));

    for (let i = 0; i < bodyRows && state.inspectedRowScroll + i < wrapped.length; i++) {
      const line = wrapped[state.inspectedRowScroll + i]!;
      text(frame, ix, y + i, truncate(line, iw), inkOn(pal.text, pal.panel));
    }

    // Bottom action bar inside modal
    text(frame, ix, footerY - 1, "─".repeat(iw), inkOn(pal.grid, pal.panel));
    let bx = ix;
    const addModalBtn = (label: string, fgColor: number, onClick: () => void) => {
      const pill = ` ${label} `;
      const bw = widthOf(pill);
      if (bx + bw > ix + iw) return;
      text(frame, bx, footerY, pill, inkOn(fgColor, pal.raised, { bold: true }));
      clickRegions.push({
        rect: { x: bx, y: footerY, columns: bw, rows: 1 },
        onClick,
      });
      bx += bw + 1;
    };

    const primaryAction = row.actions?.[0];
    if (primaryAction || detail.url) {
      addModalBtn("o Open", pal.teal, () => {
        if (primaryAction) {
          actions.runAction(primaryAction);
        } else if (detail.url) {
          actions.runAction({
            id: "open_url",
            pluginId: "core",
            label: "Open URL",
            args: { url: detail.url },
          });
        }
      });
    }
    addModalBtn("c Copy", pal.blue, () => {
      const textToCopy = detail.copyText ?? `${detail.title}\n\n${detail.body}`;
      frame.copy(textToCopy);
      setToast(`Copied · ${truncate(detail.title, 36)}`);
    });
    addModalBtn("Esc Close", pal.muted, () => {
      state.inspectedRow = null;
      state.inspectedRowScroll = 0;
    });

    if (maxScroll > 0) {
      const pos = `↑/↓ ${state.inspectedRowScroll + 1}/${maxScroll + 1}`;
      const px = ix + Math.max(0, iw - widthOf(pos));
      if (px > bx) {
        text(frame, px, footerY, pos, inkOn(pal.faint, pal.panel));
      }
    }
  }

  function drawHelpDialog(frame: Frame, pal: SurfacePalette): void {
    const w = Math.min(70, Math.max(44, frame.rect.columns - 6));
    const h = Math.min(16, Math.max(12, frame.rect.rows - 4));
    const box = center(frame.rect, w, h);

    Dialog.Root(
      frame,
      {
        id: "help-dialog",
        label: "Keyboard Shortcuts",
        open: true,
        title: "Shortcuts (Esc or ? to close)",
        onOpenChange: (open) => {
          actions.toggleHelp(open);
        },
      },
      (root) => {
        Dialog.Content(root, box);
        const inner = inset(box, 2);
        const lines = [
          ["1-4 / click", "Switch tabs (CMD / BOARD / WORK / DESK / PLUGINS)"],
          ["Click / Enter", "Inspect agent, open PR/task, click [ ] to complete Todoist"],
          ["/ or Ctrl+K", "Global fuzzy search (agents, work, board, hosts, tabs)"],
          ["f (on BOARD)", "Filter Board (#chan from: to: by: status: kind: k=v)"],
          ["v", "Cycle CMD view: Lanes -> Split -> Cards"],
          ["l / s / c / g / e", "CMD mode: Lanes / Split / Cards / Graph / Recent"],
          ["w / click", "WORK Usage range: 24H / 7D / 30D / 90D"],
          ["[ / ]", "Focus previous / next Work lane"],
          ["m", "Cycle machine filter"],
          ["t", "Cycle theme (Omarchy / Obsidian / Midnight / Daylight)"],
          ["r", "Refresh all plugins"],
          ["q / Ctrl+C", "Quit"],
        ];
        lines.forEach(([k, desc], idx) => {
          if (idx < inner.rows) {
            writeSplitOnPanel(frame, inner.x, inner.y + idx, inner.columns, k!, desc!, pal.blue, pal.text, pal.bg, { leftBold: true });
          }
        });
      },
    );
  }

  const boardLoadedTimestamps = new Map<string, number>();
  let boardSearchSeq = 0;

  function clearBoardSearch(close = true): void {
    boardSearchSeq += 1;
    state.boardSearchQuery = "";
    state.boardSearchResults = null;
    state.boardSearchTotal = null;
    state.boardSearchLoading = false;
    if (close) state.boardSearchOpen = false;
  }

  function buildBoardSearchArgs(raw: string): Record<string, unknown> {
    const parsed = parseBoardFilterQuery(raw);
    const args: Record<string, unknown> = { limit: 80 };
    if (parsed.q) args["q"] = parsed.q;
    if (parsed.author) args["author"] = parsed.author;
    if (parsed.assignee) args["assignee"] = parsed.assignee;
    if (parsed.claimedBy) args["claimedBy"] = parsed.claimedBy;
    if (parsed.participant) args["participant"] = parsed.participant;
    if (parsed.labels && Object.keys(parsed.labels).length > 0) args["labels"] = parsed.labels;

    // Combine sidebar filter unless overridden by explicit qualifiers in the query
    const f = state.boardFilter;
    if (parsed.channel) {
      args["channel"] = parsed.channel;
    } else if (f !== "all" && f !== "proposals" && f !== "held" && f !== "claimed" && f !== "ready") {
      args["channel"] = f;
    }

    if (parsed.kind) {
      args["kind"] = parsed.kind;
    } else if (f === "proposals") {
      args["kind"] = "proposal";
    } else if (f === "ready") {
      args["kind"] = "task";
    }

    if (parsed.status) {
      args["status"] = parsed.status;
    } else if (f === "proposals") {
      args["status"] = "open";
    } else if (f === "held" || f === "claimed" || f === "ready") {
      args["status"] = f;
    }

    return args;
  }

  function matchesLocalBoardQuery(t: BoardThread, raw: string): boolean {
    const parsed = parseBoardFilterQuery(raw);
    if (parsed.channel) {
      const ch = parsed.channel.toLowerCase();
      const tc = t.channel.toLowerCase();
      if (ch.endsWith("/") ? !tc.startsWith(ch) : tc !== ch) return false;
    }
    if (parsed.kind && t.kind !== parsed.kind) return false;
    if (parsed.status) {
      if (parsed.status === "active") {
        if (!["open", "ready", "claimed", "verifying", "blocked", "held"].includes(t.status)) return false;
      } else if (t.status !== parsed.status) {
        return false;
      }
    }
    if (parsed.author && t.author.toLowerCase() !== parsed.author.toLowerCase()) return false;
    if (parsed.assignee && (t.assignee ?? "").toLowerCase() !== parsed.assignee.toLowerCase()) return false;
    if (parsed.claimedBy && (t.claimedBy ?? "").toLowerCase() !== parsed.claimedBy.toLowerCase()) return false;
    if (parsed.participant) {
      const p = parsed.participant.toLowerCase();
      const hit =
        t.author.toLowerCase() === p ||
        (t.assignee ?? "").toLowerCase() === p ||
        (t.claimedBy ?? "").toLowerCase() === p ||
        (t.latestMessage?.author.toLowerCase() === p);
      if (!hit) return false;
    }
    if (parsed.labels) {
      for (const [k, rawWanted] of Object.entries(parsed.labels)) {
        const actual = t.labels[k];
        if (actual === undefined) return false;
        if (rawWanted !== "*") {
          const alts = rawWanted.split("|").map((s) => s.trim()).filter(Boolean);
          if (alts.length > 0 && !alts.includes(actual)) return false;
        }
      }
    }
    if (parsed.q) {
      const hay = [
        t.id,
        t.title,
        t.channel,
        t.author,
        t.assignee ?? "",
        t.claimedBy ?? "",
        t.resultSummary ?? "",
        t.latestMessage?.body ?? "",
        Object.entries(t.labels)
          .map(([k, v]) => `${k}=${v}`)
          .join(" "),
      ]
        .join(" ")
        .toLowerCase();
      const terms = parsed.q.toLowerCase().split(/\s+/).filter(Boolean);
      for (const term of terms) {
        if (!hay.includes(term)) return false;
      }
    }
    return true;
  }

  function triggerBoardSearch(snap: BridgeSnapshot): void {
    const raw = state.boardSearchQuery.trim();
    if (!raw) {
      clearBoardSearch(false);
      return;
    }
    const seq = ++boardSearchSeq;
    state.boardSearchResults = null;
    state.boardSearchTotal = null;
    if (!callbacks.onAction) {
      state.boardSearchLoading = false;
      return;
    }
    state.boardSearchLoading = true;
    const args = buildBoardSearchArgs(raw);
    void Promise.resolve(
      callbacks.onAction({
        id: "search",
        pluginId: "board",
        label: "Search Board",
        args,
      }),
    ).then((res) => {
      if (seq !== boardSearchSeq) return;
      state.boardSearchLoading = false;
      if (res.ok && res.data && typeof res.data === "object") {
        const d = res.data as { threads?: BoardThread[]; total?: number };
        if (Array.isArray(d.threads)) {
          state.boardSearchResults = d.threads;
          state.boardSearchTotal = typeof d.total === "number" ? d.total : d.threads.length;
          if (
            d.threads.length > 0 &&
            (!state.boardSelectedThreadId || !d.threads.some((t) => t.id === state.boardSelectedThreadId))
          ) {
            state.boardSelectedThreadId = d.threads[0]!.id;
            state.boardDetailScroll = 0;
            hydrateBoardThread(d.threads[0]!.id, d.threads[0]!.updatedAt);
          }
          callbacks.onRedraw?.();
        }
      }
    });
    // Ensure selection updates immediately against local filter while Hub search is in flight
    const localList = getFilteredBoardThreads(snap);
    if (
      localList.length > 0 &&
      (!state.boardSelectedThreadId || !localList.some((t) => t.id === state.boardSelectedThreadId))
    ) {
      state.boardSelectedThreadId = localList[0]!.id;
      state.boardDetailScroll = 0;
    }
  }

  function getBoardFilterIds(snap: BridgeSnapshot): string[] {
    const channels = (snap.board?.channels ?? []).map((c) => c.name);
    return ["all", "proposals", "held", "claimed", "ready", ...channels];
  }

  function stepBoardFilter(snap: BridgeSnapshot, delta: number): boolean {
    const ids = getBoardFilterIds(snap);
    if (ids.length === 0) return false;
    const curIdx = Math.max(0, ids.indexOf(state.boardFilter));
    const nextId = ids[(curIdx + delta + ids.length) % ids.length]!;
    state.boardFilter = nextId;
    state.boardListScroll = 0;
    state.boardDetailScroll = 0;
    if (state.boardSearchQuery.trim()) {
      triggerBoardSearch(snap);
    }
    const list = getFilteredBoardThreads(snap);
    state.boardSelectedThreadId = list[0]?.id ?? null;
    if (list[0]) hydrateBoardThread(list[0].id, list[0].updatedAt, true);
    setToast(`Board · ${["all", "proposals", "held", "claimed", "ready"].includes(nextId) ? nextId.toUpperCase() : `#${nextId}`}`);
    return true;
  }

  function stepBoardThread(snap: BridgeSnapshot, delta: number, wrap = true): boolean {
    const list = getFilteredBoardThreads(snap);
    if (list.length === 0) return false;
    const curIdx = list.findIndex((t) => t.id === state.boardSelectedThreadId);
    const start = curIdx < 0 ? 0 : curIdx;
    const nextIdx = wrap
      ? (start + delta + list.length) % list.length
      : Math.max(0, Math.min(list.length - 1, start + delta));
    const next = list[nextIdx]!;
    state.boardSelectedThreadId = next.id;
    state.boardDetailScroll = 0;
    hydrateBoardThread(next.id, next.updatedAt, true);
    return true;
  }

  function getFilteredBoardThreads(snap: BridgeSnapshot): BoardThread[] {
    const rawQuery = state.boardSearchQuery.trim();
    if (rawQuery && state.boardSearchResults !== null) {
      return state.boardSearchResults;
    }
    const all = snap.board?.threads ?? [];
    const parsed = rawQuery ? parseBoardFilterQuery(rawQuery) : null;
    const f = state.boardFilter;
    let list: BoardThread[];
    if (f === "all") {
      list = all;
    } else if (f === "proposals") {
      list = all.filter((t) => (parsed?.kind ? true : t.kind === "proposal") && (parsed?.status ? true : t.status === "open"));
    } else if (f === "held") {
      list = parsed?.status ? all : all.filter((t) => t.status === "held");
    } else if (f === "claimed") {
      list = parsed?.status ? all : all.filter((t) => t.status === "claimed");
    } else if (f === "ready") {
      list = all.filter((t) => (parsed?.kind ? true : t.kind === "task") && (parsed?.status ? true : t.status === "ready"));
    } else {
      list = parsed?.channel ? all : all.filter((t) => t.channel === f);
    }
    if (rawQuery) {
      list = list.filter((t) => matchesLocalBoardQuery(t, rawQuery));
    }
    const statusOrder = (t: BoardThread): number => {
      if (t.status === "held") return 0;
      if (t.kind === "proposal" && t.status === "open") return 1;
      if (t.status === "claimed") return 2;
      if (t.status === "ready") return 3;
      if (t.status === "open") return 4;
      if (t.status === "blocked") return 5;
      return 6;
    };
    return [...list].sort((a, b) => statusOrder(a) - statusOrder(b) || b.updatedAt - a.updatedAt);
  }

  function hydrateBoardThread(threadId: string, updatedAt: number, force = false): void {
    if (!callbacks.onAction) return;
    const lastLoaded = boardLoadedTimestamps.get(threadId) ?? 0;
    if (!force && lastLoaded >= updatedAt && state.boardThreadMessages[threadId]) return;
    boardLoadedTimestamps.set(threadId, Math.max(updatedAt, Date.now()));
    void Promise.resolve(
      callbacks.onAction({
        id: "read_thread",
        pluginId: "board",
        label: "Load Thread",
        args: { threadId },
      }),
    ).then((res) => {
      if (res.ok && res.data && typeof res.data === "object") {
        const msgs = (res.data as { messages?: BoardMessage[] }).messages;
        if (Array.isArray(msgs)) {
          state.boardThreadMessages[threadId] = msgs;
          callbacks.onRedraw?.();
        }
      }
    });
  }

  function runBoardUiAction(actionId: string, args: Record<string, unknown>, afterRefreshThreadId?: string): void {
    if (!callbacks.onAction) return;
    void Promise.resolve(
      callbacks.onAction({ id: actionId, pluginId: "board", label: actionId, args }),
    ).then((res) => {
      setToast(res.ok ? `✓ ${res.message}` : `✕ ${res.message}`);
      const createdId =
        res.ok && res.data && typeof res.data === "object"
          ? ((res.data as { thread?: { id?: string } }).thread?.id ?? undefined)
          : undefined;
      if (createdId) {
        state.boardSelectedThreadId = createdId;
        state.boardDetailScroll = 0;
        hydrateBoardThread(createdId, Date.now(), true);
      } else if (afterRefreshThreadId) {
        hydrateBoardThread(afterRefreshThreadId, Date.now(), true);
      }
      callbacks.onRedraw?.();
    });
  }

  function drawBoardText(
    frame: Frame,
    rect: Rect,
    snap: BridgeSnapshot,
    tier: LayoutTier,
    pal: SurfacePalette,
  ): void {
    const board = snap.board;
    if (!board || !board.enabled) {
      writeOnPanel(frame, rect.x + 2, rect.y + 1, Math.max(10, rect.columns - 4), "Coordination Board is disabled in config.toml ([board] enabled = false).", pal.muted, pal.panel);
      return;
    }

    const filtered = getFilteredBoardThreads(snap);
    if (
      filtered.length > 0 &&
      (!state.boardSelectedThreadId || !filtered.some((t) => t.id === state.boardSelectedThreadId))
    ) {
      state.boardSelectedThreadId = filtered[0]!.id;
      state.boardDetailScroll = 0;
    }
    const selected = filtered.find((t) => t.id === state.boardSelectedThreadId) ?? null;
    if (selected) {
      hydrateBoardThread(selected.id, selected.updatedAt);
    }

    let chRect: Rect | null = null;
    let listRect: Rect;
    let detailRect: Rect | null = null;
    if (tier === "compact") {
      listRect = rect;
    } else if (tier === "standard") {
      [listRect, detailRect] = split2(rect, "columns", [38, -1], 1);
    } else {
      [chRect, listRect, detailRect] = split3(rect, "columns", [25, 48, -1], 1);
    }

    // ── COL 1: CHANNELS & QUEUE FILTERS ──
    if (chRect) {
      scrollRegions.push({
        rect: chRect,
        onScroll: (delta) => {
          stepBoardFilter(snap, delta > 0 ? 1 : -1);
        },
      });
      const ix = chRect.x + 2;
      const iw = Math.max(8, chRect.columns - 4);
      const maxY = chRect.y + chRect.rows - 1;
      const backendTag = board.backendActive === "xor" ? "XOR sync" : "SQLite";
      writeSplitOnPanel(frame, ix, chRect.y + 1, iw, "BOARD", backendTag, pal.white, board.backendActive === "xor" ? pal.teal : pal.muted, pal.panel, { leftBold: true });

      let y = chRect.y + 3;
      const allThreads = board.threads;
      const propCnt = allThreads.filter((t) => t.kind === "proposal" && t.status === "open").length;
      const heldCnt = allThreads.filter((t) => t.status === "held").length;
      const claimedCnt = allThreads.filter((t) => t.status === "claimed").length;
      const readyCnt = allThreads.filter((t) => t.kind === "task" && t.status === "ready").length;

      const filters: Array<{ id: string; label: string; count: number; tone: number }> = [
        { id: "all", label: "● All Activity", count: allThreads.length, tone: pal.text },
        { id: "proposals", label: "★ Proposals", count: propCnt, tone: propCnt > 0 ? pal.amber : pal.muted },
        { id: "held", label: "⚑ Held · You", count: heldCnt, tone: heldCnt > 0 ? pal.red : pal.muted },
        { id: "claimed", label: "● Claimed", count: claimedCnt, tone: claimedCnt > 0 ? pal.blue : pal.muted },
        { id: "ready", label: "○ Ready Queue", count: readyCnt, tone: readyCnt > 0 ? pal.green : pal.muted },
      ];

      for (const flt of filters) {
        if (y >= maxY - 2) break;
        const active = state.boardFilter === flt.id;
        const rowBg = active ? pal.raised : pal.panel;
        const rowRect: Rect = { x: chRect.x + 1, y, columns: Math.max(4, chRect.columns - 2), rows: 1 };
        if (active) paint(frame, rowRect, inkOn(pal.white, rowBg));
        writeSplitOnPanel(
          frame,
          ix,
          y,
          iw,
          flt.label,
          flt.count > 0 ? String(flt.count) : "",
          active ? pal.white : flt.tone,
          active ? pal.white : pal.muted,
          rowBg,
          { leftBold: active },
        );
        clickRegions.push({
          rect: rowRect,
          onClick: () => {
            state.boardFilter = flt.id;
            state.boardListScroll = 0;
            state.boardDetailScroll = 0;
            if (state.boardSearchQuery.trim()) triggerBoardSearch(snap);
          },
        });
        y++;
      }

      if (y + 2 < maxY) {
        writeOnPanel(frame, ix, y++, iw, "─".repeat(iw), pal.grid, pal.panel);
        writeSplitOnPanel(frame, ix, y++, iw, "CHANNELS", String(board.channels.length), pal.muted, pal.faint, pal.panel);
      }

      for (const ch of board.channels) {
        if (y >= maxY - 2) break;
        const active = state.boardFilter === ch.name;
        const rowBg = active ? pal.raised : pal.panel;
        const rowRect: Rect = { x: chRect.x + 1, y, columns: Math.max(4, chRect.columns - 2), rows: 1 };
        if (active) paint(frame, rowRect, inkOn(pal.white, rowBg));
        const badge =
          ch.heldCount
            ? `⚑${ch.heldCount}`
            : ch.proposalCount
              ? `★${ch.proposalCount}`
              : ch.readyCount
                ? `${ch.readyCount} rdy`
                : ch.threadCount
                  ? String(ch.threadCount)
                  : "";
        writeSplitOnPanel(
          frame,
          ix,
          y,
          iw,
          `# ${ch.name}`,
          badge,
          active ? pal.white : pal.text,
          ch.heldCount ? pal.red : ch.proposalCount ? pal.amber : pal.muted,
          rowBg,
          { leftBold: active },
        );
        clickRegions.push({
          rect: rowRect,
          onClick: () => {
            state.boardFilter = ch.name;
            state.boardListScroll = 0;
            state.boardDetailScroll = 0;
            if (state.boardSearchQuery.trim()) triggerBoardSearch(snap);
          },
        });
        y++;
      }

      // Bottom quick action pills in Channels column
      if (maxY - 1 > y) {
        const btnY = maxY - 1;
        let bx = ix;
        const addChBtn = (pill: string, fg: number, onClick: () => void) => {
          const pw = widthOf(pill);
          if (bx + pw > ix + iw) return;
          text(frame, bx, btnY, pill, inkOn(fg, pal.raised, { bold: true }));
          clickRegions.push({ rect: { x: bx, y: btnY, columns: pw, rows: 1 }, onClick });
          bx += pw + 1;
        };
        addChBtn(" +Task ", pal.teal, () => {
          state.boardComposerMode = "new_task";
          state.boardComposerText = "";
        });
        addChBtn(" +Chan ", pal.blue, () => {
          state.boardComposerMode = "new_channel";
          state.boardComposerText = "";
        });
      }
    }

    // ── COL 2: THREADS, TASKS & PROPOSALS LIST ──
    {
      scrollRegions.push({
        rect: listRect,
        onScroll: (delta) => {
          stepBoardThread(snap, delta > 0 ? 1 : -1, false);
        },
      });
      const ix = listRect.x + 2;
      const iw = Math.max(8, listRect.columns - 4);
      const maxY = listRect.y + listRect.rows - 1;
      const listTopY = listRect.y + 4;
      const availListRows = Math.max(2, maxY - listTopY);
      const visibleSlots = Math.max(1, Math.floor((availListRows + 1) / 3));
      const maxListScroll = Math.max(0, filtered.length - visibleSlots);
      const selIdx = selected ? filtered.findIndex((t) => t.id === selected.id) : -1;
      if (selIdx >= 0) {
        if (selIdx < state.boardListScroll) {
          state.boardListScroll = selIdx;
        } else if (selIdx >= state.boardListScroll + visibleSlots) {
          state.boardListScroll = selIdx - visibleSlots + 1;
        }
      }
      state.boardListScroll = Math.max(0, Math.min(state.boardListScroll, maxListScroll));

      const heading =
        state.boardFilter === "all"
          ? "THREADS & TASKS"
          : state.boardFilter === "proposals"
            ? "PROPOSALS · NEEDS REVIEW"
            : state.boardFilter === "held"
              ? "HELD · NEEDS YOU"
              : state.boardFilter === "claimed"
                ? "CLAIMED · IN PROGRESS"
                : state.boardFilter === "ready"
                ? "READY TASK QUEUE"
                : `#${state.boardFilter.toUpperCase()}`;
      const searchActive = state.boardSearchOpen || state.boardSearchQuery.trim().length > 0;
      const rangeSuffix =
        maxListScroll > 0 && filtered.length > 0
          ? `${state.boardListScroll + 1}-${Math.min(filtered.length, state.boardListScroll + visibleSlots)}/${filtered.length}`
          : `${filtered.length}`;
      const countText =
        state.boardSearchQuery.trim().length > 0
          ? state.boardSearchLoading
            ? "searching…"
            : state.boardSearchTotal !== null && state.boardSearchTotal > filtered.length
              ? `${rangeSuffix} of ${state.boardSearchTotal}`
              : `${rangeSuffix} hit${filtered.length === 1 ? "" : "s"}`
          : `${rangeSuffix} · c${board.cursor}`;
      writeSplitOnPanel(
        frame,
        ix,
        listRect.y + 1,
        iw,
        heading,
        countText,
        pal.white,
        searchActive ? pal.teal : pal.muted,
        pal.panel,
        { leftBold: true },
      );

      // Inline FTS5 filter bar (click or press [f])
      const filterY = listRect.y + 2;
      const filterBarRect: Rect = { x: ix, y: filterY, columns: iw, rows: 1 };
      paint(frame, filterBarRect, inkOn(searchActive ? pal.white : pal.faint, pal.raised));
      const clearPill = state.boardSearchQuery.length > 0 ? " × " : "";
      const clearW = widthOf(clearPill);
      const prefix = state.boardSearchOpen ? "f> " : "f: ";
      const prefixW = widthOf(prefix);
      text(
        frame,
        ix,
        filterY,
        prefix,
        inkOn(state.boardSearchOpen ? pal.teal : searchActive ? pal.blue : pal.muted, pal.raised, {
          bold: state.boardSearchOpen,
        }),
      );
      const queryW = Math.max(4, iw - prefixW - clearW - (state.boardSearchOpen ? 1 : 0));
      if (state.boardSearchQuery.length > 0) {
        const shown =
          state.boardSearchQuery.length > queryW
            ? state.boardSearchQuery.slice(-queryW)
            : state.boardSearchQuery;
        text(
          frame,
          ix + prefixW,
          filterY,
          state.boardSearchOpen ? `${shown}█` : shown,
          inkOn(pal.white, pal.raised, { bold: state.boardSearchOpen }),
        );
      } else if (state.boardSearchOpen) {
        text(frame, ix + prefixW, filterY, "█", inkOn(pal.teal, pal.raised, { bold: true }));
        if (queryW > 4) {
          text(
            frame,
            ix + prefixW + 2,
            filterY,
            truncate("#chan from: status: k=v (Enter/Esc)", queryW - 2),
            inkOn(pal.faint, pal.raised),
          );
        }
      } else {
        text(
          frame,
          ix + prefixW,
          filterY,
          truncate("filter · #chan by: status: k=v", queryW),
          inkOn(pal.faint, pal.raised),
        );
      }
      clickRegions.push({
        rect: { x: ix, y: filterY, columns: Math.max(1, iw - clearW), rows: 1 },
        onClick: () => {
          state.boardSearchOpen = true;
        },
      });
      if (clearW > 0) {
        const clearX = ix + iw - clearW;
        text(frame, clearX, filterY, clearPill, inkOn(pal.red, pal.raised, { bold: true }));
        clickRegions.push({
          rect: { x: clearX, y: filterY, columns: clearW, rows: 1 },
          onClick: () => {
            clearBoardSearch(true);
          },
        });
      }

      let y = listTopY;
      if (filtered.length === 0) {
        if (state.boardSearchQuery.trim()) {
          writeOnPanel(frame, ix, y++, iw, "No threads match this filter.", pal.muted, pal.panel);
          writeOnPanel(frame, ix, y + 1, iw, "Press [Esc] to clear or edit your query.", pal.faint, pal.panel);
        } else {
          writeOnPanel(frame, ix, y++, iw, "No threads in this view yet.", pal.muted, pal.panel);
          writeOnPanel(frame, ix, y + 1, iw, "Press [n] for a task or [p] to post in #lounge.", pal.faint, pal.panel);
        }
      } else {
        const hasScrollbar = maxListScroll > 0 && listRect.columns >= 12;
        const cardW = hasScrollbar ? Math.max(8, iw - 2) : iw;
        const visibleThreads = filtered.slice(state.boardListScroll, state.boardListScroll + visibleSlots);
        for (const t of visibleThreads) {
          if (y + 2 > maxY) break;
          const isSel = selected?.id === t.id;
          const rowBg = isSel ? pal.raised : pal.panel;
          const rowRect: Rect = {
            x: listRect.x + 1,
            y,
            columns: Math.max(4, listRect.columns - (hasScrollbar ? 4 : 2)),
            rows: 2,
          };
          if (isSel) paint(frame, rowRect, inkOn(pal.white, rowBg));

          const glyph =
            t.status === "held"
              ? "⚑"
              : t.kind === "proposal" && t.status === "open"
                ? "★"
                : t.status === "claimed"
                  ? "●"
                  : t.status === "ready"
                    ? "○"
                    : t.status === "completed"
                      ? "✓"
                      : t.status === "failed"
                        ? "✕"
                        : t.status === "blocked"
                          ? "◌"
                          : "·";
          const glyphTone =
            t.status === "held" || t.status === "failed"
              ? pal.red
              : t.kind === "proposal" && t.status === "open"
                ? pal.amber
                : t.status === "claimed"
                  ? pal.blue
                  : t.status === "ready"
                    ? pal.green
                    : t.status === "completed"
                      ? pal.teal
                      : pal.muted;

          writeSplitOnPanel(
            frame,
            ix,
            y,
            cardW,
            `${glyph} ${t.title}`,
            formatAge(t.updatedAt),
            isSel ? pal.white : glyphTone,
            pal.muted,
            rowBg,
            { leftBold: isSel || t.status === "held" || (t.kind === "proposal" && t.status === "open") },
          );

          const leaseMin =
            t.status === "claimed" && t.leaseUntilMs
              ? Math.max(0, Math.round((t.leaseUntilMs - Date.now()) / 60_000))
              : null;
          const who = t.claimedBy
            ? `claimed:${t.claimedBy}${leaseMin !== null ? ` (${leaseMin}m)` : ""}`
            : t.assignee
              ? `→${t.assignee}`
              : t.author;
          const labelBits = Object.entries(t.labels)
            .slice(0, 2)
            .map(([k, v]) => `${k}=${v}`)
            .join(" ");
          const metaLeft = `#${t.channel} · ${who}${labelBits ? ` · ${labelBits}` : ""}`;
          const metaRight = `${t.status.toUpperCase()}${t.messageCount && t.messageCount > 1 ? ` · ${t.messageCount}m` : ""}`;
          writeSplitOnPanel(frame, ix + 2, y + 1, Math.max(4, cardW - 2), metaLeft, metaRight, pal.muted, glyphTone, rowBg);

          clickRegions.push({
            rect: rowRect,
            onClick: () => {
              state.boardSelectedThreadId = t.id;
              state.boardDetailScroll = 0;
              hydrateBoardThread(t.id, t.updatedAt, true);
            },
            onRightClick: () => {
              state.boardSelectedThreadId = t.id;
              state.boardDetailScroll = 0;
              hydrateBoardThread(t.id, t.updatedAt, true);
              frame.copy(t.id);
              setToast(`Copied thread ID · ${t.id}`);
            },
          });
          y += 3;
        }

        if (hasScrollbar) {
          const barX = listRect.x + listRect.columns - 2;
          const barRows = Math.max(1, maxY - listTopY);
          const thumb = Math.max(1, Math.round((visibleSlots / filtered.length) * barRows));
          const top = Math.round(((barRows - thumb) * state.boardListScroll) / maxListScroll);
          for (let row = 0; row < barRows; row++) {
            const inThumb = row >= top && row < top + thumb;
            text(
              frame,
              barX,
              listTopY + row,
              inThumb ? "┃" : "│",
              inkOn(inThumb ? pal.teal : pal.grid, pal.panel),
            );
            const targetOffset =
              barRows <= 1 ? 0 : Math.round((row / (barRows - 1)) * maxListScroll);
            clickRegions.push({
              rect: { x: barX, y: listTopY + row, columns: 1, rows: 1 },
              onClick: () => {
                state.boardListScroll = targetOffset;
                const targetThread = filtered[targetOffset];
                if (targetThread) {
                  state.boardSelectedThreadId = targetThread.id;
                  state.boardDetailScroll = 0;
                  hydrateBoardThread(targetThread.id, targetThread.updatedAt, true);
                }
              },
            });
          }
        }
      }
    }

    // ── COL 3: THREAD INSPECTOR, MESSAGES & COMPOSER ──
    if (detailRect) {
      scrollRegions.push({
        rect: detailRect,
        onScroll: (delta) => {
          state.boardDetailScroll = Math.max(0, state.boardDetailScroll + delta * 3);
        },
      });
      const ix = detailRect.x + 2;
      const iw = Math.max(10, detailRect.columns - 4);
      const maxY = detailRect.y + detailRect.rows - 1;
      const footerY = maxY - 1;

      if (!selected && !state.boardComposerMode) {
        writeOnPanel(frame, ix, detailRect.y + 1, iw, "AGENT COORDINATION BOARD", pal.white, pal.panel, { bold: true });
        let y = detailRect.y + 3;
        const intro = [
          "Shared message board & atomic task queue for all your agents",
          "(Claude Code, Codex, Devin, T3, Rex, Cursor, and XOR bots).",
          "",
          "Quick actions right here:",
          "  [n]  Create a new ready task in #tasks",
          "  [p]  Post an idea or proposal in #lounge",
          "  [a]  Approve an agent proposal into an actionable task",
          "  [r]  Reply inline to any thread",
          "",
          "Or from any agent / terminal:",
          "  tui-bridge board post lounge \"Idea...\" --kind proposal",
          "  tui-bridge board tasks claim --ready tasks --as claude",
          `  Backend: ${board.backendActive.toUpperCase()}${board.xorError ? ` (${board.xorError})` : ""}`,
        ];
        for (const line of intro) {
          if (y >= footerY) break;
          writeOnPanel(frame, ix, y++, iw, line, line.startsWith("  ") ? pal.teal : pal.muted, pal.panel);
        }
      } else {
        let y = detailRect.y + 1;
        let activePlanBlock: BoardPlanBlock | null = null;
        let activeChoiceBlock: BoardChoiceBlock | null = null;
        let activeReviewBlock: BoardReviewBlock | null = null;
        if (selected) {
          const headerY = y++;
          const idPill = ` ${selected.id} `;
          const idW = widthOf(idPill);
          const titleW = Math.max(4, iw - idW - 1);
          writeOnPanel(frame, ix, headerY, titleW, selected.title, pal.white, pal.panel, { bold: true });
          if (idW <= iw) {
            const idX = ix + iw - idW;
            text(frame, idX, headerY, idPill, inkOn(pal.teal, pal.raised));
            const copySelectedId = () => {
              frame.copy(selected.id);
              setToast(`Copied thread ID · ${selected.id}`);
            };
            clickRegions.push({
              rect: { x: idX, y: headerY, columns: idW, rows: 1 },
              onClick: copySelectedId,
              onRightClick: copySelectedId,
            });
          }
          const leaseTxt =
            selected.status === "claimed" && selected.leaseUntilMs
              ? ` · lease ${Math.max(0, Math.round((selected.leaseUntilMs - Date.now()) / 60_000))}m`
              : "";
          const sub = [
            `#${selected.channel}`,
            selected.kind.toUpperCase(),
            selected.status.toUpperCase(),
            selected.claimedBy ? `by ${selected.claimedBy}${leaseTxt}` : `by ${selected.author}`,
          ].join("  ·  ");
          writeOnPanel(frame, ix, y++, iw, sub, pal.teal, pal.panel);

          const labelPairs = Object.entries(selected.labels).map(([k, v]) => `${k}=${v}`);
          if (labelPairs.length > 0 || selected.dependsOn.length > 0 || selected.externalRef) {
            const extras = [
              labelPairs.length > 0 ? labelPairs.join("  ") : "",
              selected.dependsOn.length > 0 ? `needs: ${selected.dependsOn.join(", ")}` : "",
              selected.externalRef ? `ref: ${selected.externalRef}` : "",
            ]
              .filter(Boolean)
              .join("  ·  ");
            writeOnPanel(frame, ix, y++, iw, extras, pal.muted, pal.panel);
          }
          const dividerY = y++;
          const composerRows = state.boardComposerMode ? 3 : 0;
          const bodyMaxY = footerY - 1 - composerRows;
          const availRows = Math.max(1, bodyMaxY - y);
          const textW = Math.max(8, iw - 2);
          const msgs = state.boardThreadMessages[selected.id] ?? (selected.latestMessage ? [selected.latestMessage] : []);
          const renderedLines: Array<{ text: string; tone: number; bold?: boolean }> = [];
          const cardInnerW = Math.max(8, textW - 3);

          for (const m of msgs) {
            const ts = new Date(m.createdAt).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
            renderedLines.push({
              text: `${m.author}${m.noSync ? " · internal" : ""}  (${ts})`,
              tone: m.author === "scheduler" ? pal.amber : pal.blue,
              bold: true,
            });
            const resp = m.data?.["blockResponse"] as { kind?: string } | undefined;
            if (resp?.kind === "plan") activePlanBlock = null;
            if (resp?.kind === "choice") activeChoiceBlock = null;

            const parsed = parseBoardBlocks(m.body);
            if (parsed.prose) {
              for (const wl of wrapTextLines(parsed.prose, textW)) {
                renderedLines.push({ text: wl, tone: pal.text });
              }
            }
            for (const blk of parsed.blocks) {
              if (blk.kind === "plan") {
                activePlanBlock = blk;
                renderedLines.push({
                  text: `┌ PLAN v${blk.version} · ${blk.title}`,
                  tone: pal.amber,
                  bold: true,
                });
                if (blk.items.length > 0) {
                  for (const item of blk.items) {
                    const mark = item.checked ? "☑" : "☐";
                    for (const wl of wrapTextLines(`${mark} ${item.text}`, cardInnerW)) {
                      renderedLines.push({ text: `│ ${wl}`, tone: item.checked ? pal.green : pal.text });
                    }
                  }
                } else if (blk.rawBody) {
                  for (const wl of wrapTextLines(blk.rawBody, cardInnerW)) {
                    renderedLines.push({ text: `│ ${wl}`, tone: pal.text });
                  }
                }
                renderedLines.push({
                  text: `└ [a] Approve & Start   [r] Reply with changes`,
                  tone: pal.muted,
                });
              } else if (blk.kind === "choice") {
                activeChoiceBlock = blk;
                renderedLines.push({
                  text: `┌ CHOICE · ${blk.prompt}`,
                  tone: pal.teal,
                  bold: true,
                });
                blk.options.forEach((opt, idx) => {
                  const imgTag = opt.image ? " [img]" : "";
                  for (const wl of wrapTextLines(`[${opt.id || idx + 1}] ${opt.label}${imgTag}`, cardInnerW)) {
                    renderedLines.push({ text: `│ ${wl}`, tone: pal.white });
                  }
                  if (opt.description) {
                    for (const wl of wrapTextLines(`    ${opt.description}`, cardInnerW)) {
                      renderedLines.push({ text: `│ ${wl}`, tone: pal.muted });
                    }
                  }
                });
                renderedLines.push({
                  text: `└ Click an option below (or [r] reply)`,
                  tone: pal.muted,
                });
              } else if (blk.kind === "review") {
                activeReviewBlock = blk;
                const refSpan = blk.base && blk.head ? ` (${blk.base}..${blk.head})` : "";
                renderedLines.push({
                  text: `┌ GUIDED REVIEW · ${blk.title}${refSpan}`,
                  tone: pal.blue,
                  bold: true,
                });
                for (const sec of blk.sections) {
                  for (const wl of wrapTextLines(`• ${sec}`, cardInnerW)) {
                    renderedLines.push({ text: `│ ${wl}`, tone: pal.text });
                  }
                }
                if (blk.url) {
                  renderedLines.push({ text: `└ [o] ${blk.url}`, tone: pal.teal });
                } else {
                  renderedLines.push({ text: `└ [r] Send review feedback`, tone: pal.muted });
                }
              } else if (blk.kind === "run") {
                const secTxt = blk.uses.length > 0 ? ` · uses: ${blk.uses.join(", ")}` : "";
                renderedLines.push({
                  text: `┌ RUN · ${blk.title}${secTxt}`,
                  tone: pal.amber,
                  bold: true,
                });
                if (blk.folder) renderedLines.push({ text: `│ cwd: ${blk.folder}`, tone: pal.muted });
                for (const wl of wrapTextLines(`$ ${blk.command}`, cardInnerW)) {
                  renderedLines.push({ text: `│ ${wl}`, tone: pal.teal });
                }
                renderedLines.push({ text: `└ Local command block`, tone: pal.muted });
              } else if (blk.kind === "secret") {
                renderedLines.push({
                  text: `┌ SECRET · ${blk.name}${blk.where ? ` (${blk.where})` : ""}`,
                  tone: pal.amber,
                  bold: true,
                });
                if (blk.why) {
                  for (const wl of wrapTextLines(blk.why, cardInnerW)) {
                    renderedLines.push({ text: `│ ${wl}`, tone: pal.muted });
                  }
                }
                renderedLines.push({ text: `└ Store in OS keychain (never paste in chat)`, tone: pal.muted });
              }
            }
            renderedLines.push({ text: "", tone: pal.muted });
          }

          const maxScroll = Math.max(0, renderedLines.length - availRows);
          state.boardDetailScroll = Math.max(0, Math.min(state.boardDetailScroll, maxScroll));

          if (maxScroll > 0) {
            const scrollLabel = ` ↑/↓ ${state.boardDetailScroll + 1}/${maxScroll + 1} `;
            const lineW = Math.max(0, iw - widthOf(scrollLabel));
            writeOnPanel(frame, ix, dividerY, iw, "─".repeat(lineW) + scrollLabel, pal.grid, pal.panel);
            text(frame, ix + lineW, dividerY, scrollLabel, inkOn(pal.muted, pal.panel));
          } else {
            writeOnPanel(frame, ix, dividerY, iw, "─".repeat(iw), pal.grid, pal.panel);
          }

          for (let i = 0; i < availRows && state.boardDetailScroll + i < renderedLines.length; i++) {
            const ln = renderedLines[state.boardDetailScroll + i]!;
            writeOnPanel(frame, ix, y + i, maxScroll > 0 ? textW : iw, ln.text, ln.tone, pal.panel, { bold: ln.bold });
          }

          if (maxScroll > 0 && detailRect.columns >= 8) {
            const barX = detailRect.x + detailRect.columns - 2;
            const thumb = Math.max(1, Math.round((availRows * availRows) / renderedLines.length));
            const top = Math.round(((availRows - thumb) * state.boardDetailScroll) / maxScroll);
            for (let row = 0; row < availRows; row++) {
              const inThumb = row >= top && row < top + thumb;
              text(
                frame,
                barX,
                y + row,
                inThumb ? "┃" : "│",
                inkOn(inThumb ? pal.teal : pal.grid, pal.panel),
              );
              const targetOffset =
                availRows <= 1 ? 0 : Math.round((row / (availRows - 1)) * maxScroll);
              clickRegions.push({
                rect: { x: barX, y: y + row, columns: 1, rows: 1 },
                onClick: () => {
                  state.boardDetailScroll = targetOffset;
                },
              });
            }
          }
        }

        if (state.boardComposerMode) {
          const cy = footerY - 3;
          const targetChan =
            state.boardFilter !== "all" &&
            state.boardFilter !== "proposals" &&
            state.boardFilter !== "held" &&
            state.boardFilter !== "claimed" &&
            state.boardFilter !== "ready"
              ? state.boardFilter
              : state.boardComposerMode === "new_task"
                ? "tasks"
                : "lounge";
          const promptLabel =
            state.boardComposerMode === "reply"
              ? `Reply to ${selected?.id ?? "thread"} (Enter send · Esc cancel)`
              : state.boardComposerMode === "new_channel"
                ? `New channel name e.g. dev/api (Enter create · Esc cancel)`
                : state.boardComposerMode === "new_task"
                  ? `New task in #${targetChan} (Enter create · Esc cancel)`
                  : `New post in #${targetChan} (Enter post · Esc cancel)`;
          writeOnPanel(frame, ix, cy, iw, promptLabel, pal.amber, pal.panel, { bold: true });
          const inputRect: Rect = { x: ix, y: cy + 1, columns: iw, rows: 1 };
          paint(frame, inputRect, inkOn(pal.white, pal.raised));
          const maxChars = Math.max(8, iw - 3);
          const shown =
            state.boardComposerText.length > maxChars
              ? state.boardComposerText.slice(-maxChars)
              : state.boardComposerText;
          text(frame, ix + 1, cy + 1, `${shown}█`, inkOn(pal.white, pal.raised, { bold: true }));
        }

        writeOnPanel(frame, ix, footerY - 1, iw, "─".repeat(iw), pal.grid, pal.panel);
        let bx = ix;
        const addBtn = (label: string, fg: number, onClick: () => void) => {
          const pill = ` ${label} `;
          const bw = widthOf(pill);
          if (bx + bw > ix + iw) return;
          text(frame, bx, footerY, pill, inkOn(fg, pal.raised, { bold: true }));
          clickRegions.push({ rect: { x: bx, y: footerY, columns: bw, rows: 1 }, onClick });
          bx += bw + 1;
        };

        if (selected) {
          addBtn("r Reply", pal.teal, () => {
            state.boardComposerMode = "reply";
            state.boardComposerText = "";
          });
          if (activePlanBlock) {
            const planToApprove = activePlanBlock;
            addBtn("a Approve Plan", pal.green, () => {
              const payload = buildPlanReplyPayload(planToApprove, "approve");
              runBoardUiAction("reply", { threadId: selected.id, body: payload.body, data: payload.data }, selected.id);
            });
          }
          if (activeChoiceBlock && activeChoiceBlock.options.length > 0) {
            const choiceBlock = activeChoiceBlock;
            for (const opt of choiceBlock.options.slice(0, 4)) {
              addBtn(`Pick ${opt.id}`, pal.amber, () => {
                const payload = buildChoiceReplyPayload(choiceBlock, [opt]);
                runBoardUiAction("reply", { threadId: selected.id, body: payload.body, data: payload.data }, selected.id);
              });
            }
          }
          const openableUrl = activeReviewBlock?.url || selected.externalRef;
          if (openableUrl) {
            addBtn(activeReviewBlock?.url ? "o Open Review" : "o Open Ref", pal.blue, () => {
              actions.runAction({
                id: "open_url",
                pluginId: "core",
                label: activeReviewBlock?.url ? "Open Guided Review" : "Open Reference",
                args: { url: openableUrl },
              });
            });
          }
          addBtn("y Copy ID", pal.blue, () => {
            frame.copy(selected.id);
            setToast(`Copied thread ID · ${selected.id}`);
          });
          if (selected.kind === "proposal" && selected.status === "open") {
            addBtn("a Approve→Task", pal.green, () => {
              runBoardUiAction("approve", { threadId: selected.id, targetChannel: "tasks" }, selected.id);
            });
          } else if (selected.status !== "completed") {
            addBtn("x Done", pal.green, () => {
              runBoardUiAction("complete", { threadId: selected.id, summary: "Completed from TUI" }, selected.id);
            });
            if (selected.status !== "held") {
              addBtn("H Hold", pal.amber, () => {
                runBoardUiAction("hold", { threadId: selected.id }, selected.id);
              });
            } else {
              addBtn("R Reopen", pal.blue, () => {
                runBoardUiAction("reopen", { threadId: selected.id }, selected.id);
              });
            }
          }
        }
        addBtn("n +Task", pal.blue, () => {
          state.boardComposerMode = "new_task";
          state.boardComposerText = "";
        });
        addBtn("p +Post", pal.muted, () => {
          state.boardComposerMode = "new_post";
          state.boardComposerText = "";
        });
        if (board.backendActive === "xor") {
          addBtn("s Sync XOR", pal.teal, () => {
            runBoardUiAction("sync", {});
          });
        }
      }
    }
  }

  function drawFooter(
    frame: Frame,
    rect: Rect,
    tier: LayoutTier,
    pal: SurfacePalette,
    tabPlan: ResolvedTabLayout | null = null,
    deskPlan: DeskDeepDivePlan | null = null,
  ): void {
    const paged = tabPlan?.paged ?? false;
    const isHostPaged = paged && (tabPlan?.hostHeaders.length ?? 0) > 0;
    const tabCount = activeTabs().length;
    const tabSpan = tabCount > 1 ? `1-${Math.min(9, tabCount)} tabs` : "1 tab";
    const toastFresh = state.toast && Date.now() - state.toastAt < 6000;
    const left = toastFresh
      ? state.toast
      : tier === "compact"
        ? deskPlan
          ? `${tabSpan} · ↑↓ host · / search · q quit`
          : paged
            ? `${tabSpan} · [/] scroll · / search · q quit`
            : `${tabSpan} · v view · / search · ? help · q quit`
        : state.tab === "cmd"
          ? `${tabSpan}   v lanes/split/cards   / search   t theme   m host   r sync   ? help   q quit`
          : state.tab === "board"
            ? `${tabSpan}   [/] chan   f filter   j/k thread   r reply   y copy id   a approve   n task   p post   x done   q quit`
            : deskPlan
              ? `${tabSpan}   ↑↓ or j/k host   / search   t theme   r sync   ? help   q quit`
              : paged
                ? `${tabSpan}   [/] or h/l scroll ${isHostPaged ? "hosts" : "lanes"}   / search   t theme   m host   r sync   ? help   q quit`
                : `${tabSpan}   / search   t theme   m host   r sync   ? help   q quit`;

    let rightReserved = 0;
    if (deskPlan && deskPlan.machines.length > 0 && rect.columns >= 36) {
      const rightLabel = ` ${deskPlan.selectedIndex + 1}/${deskPlan.machines.length} hosts · ${deskPlan.selectedHost} `;
      const rw = Math.min(Math.floor(rect.columns * 0.45), widthOf(rightLabel));
      rightReserved = rw + 2;
      writeOnPanel(frame, rect.x + rect.columns - rw - 1, rect.y, rw, rightLabel, pal.muted, pal.bg);
    } else if (paged && tabPlan && rect.columns >= 36) {
      const startNum = tabPlan.visibleStart + 1;
      const endNum = Math.min(tabPlan.totalSlots, tabPlan.visibleStart + tabPlan.visibleCount);
      const unit = isHostPaged ? "hosts" : "lanes";
      const canPrev = tabPlan.visibleStart > 0;
      const canNext = endNum < tabPlan.totalSlots;
      const midText = ` ${startNum}–${endNum}/${tabPlan.totalSlots} ${unit} `;
      const prevBtn = " ◀ ";
      const nextBtn = " ▶ ";
      const totalW = widthOf(prevBtn) + widthOf(midText) + widthOf(nextBtn);
      rightReserved = totalW + 2;
      const startX = rect.x + rect.columns - totalW - 1;
      const prevRect: Rect = { x: startX, y: rect.y, columns: widthOf(prevBtn), rows: 1 };
      const midX = startX + widthOf(prevBtn);
      const nextRect: Rect = { x: midX + widthOf(midText), y: rect.y, columns: widthOf(nextBtn), rows: 1 };

      text(
        frame,
        prevRect.x,
        prevRect.y,
        prevBtn,
        inkOn(canPrev ? pal.white : pal.grid, canPrev ? pal.raised : pal.bg, { bold: canPrev }),
      );
      text(frame, midX, rect.y, midText, inkOn(pal.muted, pal.bg));
      text(
        frame,
        nextRect.x,
        nextRect.y,
        nextBtn,
        inkOn(canNext ? pal.white : pal.grid, canNext ? pal.raised : pal.bg, { bold: canNext }),
      );

      if (canPrev) {
        clickRegions.push({
          rect: prevRect,
          onClick: () => actions.selectWorkLane(Math.max(0, state.activeWorkLaneIndex - 1)),
        });
      }
      if (canNext) {
        clickRegions.push({
          rect: nextRect,
          onClick: () => actions.selectWorkLane(state.activeWorkLaneIndex + 1),
        });
      }
    }

    writeOnPanel(
      frame,
      rect.x + 1,
      rect.y,
      Math.max(4, rect.columns - 2 - rightReserved),
      left,
      toastFresh ? pal.amber : pal.faint,
      pal.bg,
    );
  }

  function keys(key: Key, frame: Frame): boolean {
    const snap = getSnapshot();

    // Trackpad / mouse wheel horizontal scroll on paged host/widget tabs (DESK, WORK, custom)
    if (
      (key.mouse?.action === "scroll-left" || key.mouse?.action === "scroll-right") &&
      currentTabSpec().kind !== "cmd" &&
      currentTabSpec().kind !== "plugins"
    ) {
      if (key.mouse.action === "scroll-left") {
        actions.selectWorkLane(Math.max(0, state.activeWorkLaneIndex - 1));
      } else {
        actions.selectWorkLane(state.activeWorkLaneIndex + 1);
      }
      return true;
    }

    // Handle vertical mouse wheel / trackpad scroll on custom ScrollRegions (top-most wins!)
    if (!state.inspectedRow && (key.mouse?.action === "scroll-down" || key.mouse?.action === "scroll-up")) {
      const delta = key.mouse.action === "scroll-down" ? 1 : -1;
      for (let i = scrollRegions.length - 1; i >= 0; i--) {
        const region = scrollRegions[i]!;
        const r = region.rect;
        if (
          key.mouse.x >= r.x &&
          key.mouse.x < r.x + r.columns &&
          key.mouse.y >= r.y &&
          key.mouse.y < r.y + r.rows
        ) {
          region.onScroll(delta);
          return true;
        }
      }
      if (currentTabSpec().kind === "board") {
        state.boardDetailScroll = Math.max(0, state.boardDetailScroll + delta * 3);
        return true;
      }
      return false;
    }

    // Handle left-click and right-click on custom interactive regions (top-most drawn region wins!)
    if (key.mouse?.action === "press" && (key.mouse.button === "left" || key.mouse.button === "right")) {
      const isRight = key.mouse.button === "right";
      for (let i = clickRegions.length - 1; i >= 0; i--) {
        const region = clickRegions[i]!;
        const r = region.rect;
        if (
          key.mouse.x >= r.x &&
          key.mouse.x < r.x + r.columns &&
          key.mouse.y >= r.y &&
          key.mouse.y < r.y + r.rows
        ) {
          if (isRight) {
            if (!region.onRightClick) continue;
            region.onRightClick();
            return true;
          }
          region.onClick();
          return true;
        }
      }
      return false;
    }

    if (matchesShortcut(key, "ctrl+c")) {
      callbacks.onQuit?.();
      return true;
    }

    if (matchesShortcut(key, "ctrl+k")) {
      if (state.paletteOpen) actions.closePalette();
      else actions.openPalette();
      return true;
    }

    if (state.inspectedRow) {
      const row = state.inspectedRow;
      const detail = row.detail;
      if (key.name === "escape" || (key.name === "char" && key.text === "q")) {
        state.inspectedRow = null;
        state.inspectedRowScroll = 0;
        return true;
      }
      if (key.name === "down" || (key.name === "char" && key.text === "j") || key.mouse?.action === "scroll-down") {
        state.inspectedRowScroll += 2;
        return true;
      }
      if (key.name === "up" || (key.name === "char" && key.text === "k") || key.mouse?.action === "scroll-up") {
        state.inspectedRowScroll = Math.max(0, state.inspectedRowScroll - 2);
        return true;
      }
      if (key.name === "pagedown") {
        state.inspectedRowScroll += 10;
        return true;
      }
      if (key.name === "pageup") {
        state.inspectedRowScroll = Math.max(0, state.inspectedRowScroll - 10);
        return true;
      }
      if (key.name === "char" && key.text === "c" && detail) {
        const textToCopy = detail.copyText ?? `${detail.title}\n\n${detail.body}`;
        frame.copy(textToCopy);
        setToast(`Copied · ${truncate(detail.title, 36)}`);
        return true;
      }
      if (key.name === "char" && key.text === "o" && detail) {
        const act = row.actions?.[0];
        if (act) actions.runAction(act);
        else if (detail.url) {
          actions.runAction({ id: "open_url", pluginId: "core", label: "Open URL", args: { url: detail.url } });
        }
        return true;
      }
      return true;
    }

    if (state.boardComposerMode && currentTabSpec().kind === "board") {
      if (key.name === "escape") {
        state.boardComposerMode = null;
        state.boardComposerText = "";
        return true;
      }
      if (key.name === "enter") {
        const textVal = state.boardComposerText.trim();
        const mode = state.boardComposerMode;
        state.boardComposerMode = null;
        state.boardComposerText = "";
        if (!textVal) return true;
        const targetChan =
          state.boardFilter !== "all" &&
          state.boardFilter !== "proposals" &&
          state.boardFilter !== "held" &&
          state.boardFilter !== "ready"
            ? state.boardFilter
            : mode === "new_task"
              ? "tasks"
              : "lounge";
        if (mode === "reply" && state.boardSelectedThreadId) {
          runBoardUiAction("reply", { threadId: state.boardSelectedThreadId, body: textVal }, state.boardSelectedThreadId);
        } else if (mode === "new_channel") {
          const clean = textVal.toLowerCase().replace(/^#+/, "").replace(/\s+/g, "-");
          runBoardUiAction("ensure_channel", { channel: clean });
          if (clean) state.boardFilter = clean;
        } else if (mode === "new_task") {
          runBoardUiAction("post", { channel: targetChan, title: textVal, body: textVal, kind: "task" });
        } else {
          runBoardUiAction("post", { channel: targetChan, title: textVal, body: textVal, kind: "discussion" });
        }
        return true;
      }
      if (key.name === "backspace") {
        state.boardComposerText = state.boardComposerText.slice(0, -1);
        return true;
      }
      if (matchesShortcut(key, "ctrl+u")) {
        state.boardComposerText = "";
        return true;
      }
      if ((key.name === "char" || key.name === "paste") && key.text && !key.ctrl && !key.alt) {
        state.boardComposerText += key.text;
        return true;
      }
      return true;
    }

    if (state.boardSearchOpen && currentTabSpec().kind === "board") {
      if (key.name === "escape") {
        clearBoardSearch(true);
        return true;
      }
      if (key.name === "enter") {
        state.boardSearchOpen = false;
        return true;
      }
      if (key.name === "down") {
        return stepBoardThread(snap, 1);
      }
      if (key.name === "up") {
        return stepBoardThread(snap, -1);
      }
      if (key.name === "backspace") {
        state.boardSearchQuery = state.boardSearchQuery.slice(0, -1);
        triggerBoardSearch(snap);
        return true;
      }
      if (matchesShortcut(key, "ctrl+u")) {
        clearBoardSearch(false);
        return true;
      }
      if ((key.name === "char" || key.name === "paste") && key.text && !key.ctrl && !key.alt) {
        state.boardSearchQuery += key.text;
        triggerBoardSearch(snap);
        return true;
      }
      return true;
    }

    if (state.paletteOpen) {
      if (key.name === "escape") {
        actions.closePalette();
        return true;
      }
      const matched = getPaletteMatches(snap);
      if (key.name === "down" || matchesShortcut(key, "ctrl+n")) {
        if (matched.length > 0) {
          state.paletteIndex = (state.paletteIndex + 1) % matched.length;
        }
        return true;
      }
      if (key.name === "up" || matchesShortcut(key, "ctrl+p")) {
        if (matched.length > 0) {
          state.paletteIndex = (state.paletteIndex - 1 + matched.length) % matched.length;
        }
        return true;
      }
      if (key.name === "enter") {
        const picked = matched[state.paletteIndex] ?? matched[0];
        if (picked) picked.onSelect();
        return true;
      }
      if (key.name === "backspace") {
        state.paletteQuery = state.paletteQuery.slice(0, -1);
        state.paletteIndex = 0;
        return true;
      }
      if (matchesShortcut(key, "ctrl+u")) {
        state.paletteQuery = "";
        state.paletteIndex = 0;
        return true;
      }
      if ((key.name === "char" || key.name === "paste") && key.text && !key.ctrl && !key.alt) {
        state.paletteQuery += key.text;
        state.paletteIndex = 0;
        return true;
      }
      return true;
    }

    if (state.helpOpen) {
      if (key.name === "escape" || (key.name === "char" && key.text === "?")) {
        actions.toggleHelp(false);
        return true;
      }
      return true;
    }

    if (state.inspectorAgent) {
      const ag = state.inspectorAgent;
      if (key.name === "escape") {
        actions.closeInspector();
        return true;
      }
      if (key.name === "char" && key.text === "c") {
        const textToCopy =
          ag.jump?.resumeCommand ||
          ag.jump?.url ||
          (ag.host !== snap.localHostname ? `ssh ${ag.host}` : ag.name);
        frame.copy(textToCopy);
        setToast(`Copied · ${textToCopy}`);
        return true;
      }
      if (key.name === "char" && key.text === "o") {
        const act = ag.actions?.[0];
        if (act) actions.runAction(act);
        else setToast("No direct open action; press [c] to copy");
        return true;
      }
      return false;
    }

    if (key.name === "char") {
      switch (key.text) {
        case "q":
          callbacks.onQuit?.();
          return true;
        case "?":
          actions.toggleHelp(true);
          return true;
        case "/":
          actions.openPalette("");
          return true;
        case "t":
          actions.cycleTheme();
          return true;
        case "1":
        case "2":
        case "3":
        case "4":
        case "5":
        case "6":
        case "7":
        case "8":
        case "9": {
          const pickedTab = activeTabs(snap)[Number(key.text) - 1];
          return pickedTab ? actions.setTab(pickedTab.id) : false;
        }
        case "f":
          if (currentTabSpec().kind === "board") {
            state.boardSearchOpen = true;
            return true;
          }
          return false;
        case "r":
          if (currentTabSpec().kind === "board" && state.boardSelectedThreadId) {
            state.boardComposerMode = "reply";
            state.boardComposerText = "";
            return true;
          }
          actions.refresh();
          return true;
        case "n":
          if (currentTabSpec().kind === "board") {
            state.boardComposerMode = "new_task";
            state.boardComposerText = "";
            return true;
          }
          return false;
        case "p":
          if (currentTabSpec().kind === "board") {
            state.boardComposerMode = "new_post";
            state.boardComposerText = "";
            return true;
          }
          return false;
        case "a":
          if (currentTabSpec().kind === "board" && state.boardSelectedThreadId) {
            const cur = getFilteredBoardThreads(snap).find((t) => t.id === state.boardSelectedThreadId);
            if (cur && cur.kind === "proposal" && cur.status === "open") {
              runBoardUiAction("approve", { threadId: cur.id, targetChannel: "tasks" }, cur.id);
              return true;
            }
            if (cur) {
              const msgs = state.boardThreadMessages[cur.id] ?? (cur.latestMessage ? [cur.latestMessage] : []);
              let pendingPlan: BoardPlanBlock | null = null;
              for (const m of msgs) {
                const resp = m.data?.["blockResponse"] as { kind?: string } | undefined;
                if (resp?.kind === "plan") pendingPlan = null;
                for (const blk of parseBoardBlocks(m.body).blocks) {
                  if (blk.kind === "plan") pendingPlan = blk;
                }
              }
              if (pendingPlan) {
                const payload = buildPlanReplyPayload(pendingPlan, "approve");
                runBoardUiAction("reply", { threadId: cur.id, body: payload.body, data: payload.data }, cur.id);
                return true;
              }
            }
          }
          return false;
        case "o":
          if (currentTabSpec().kind === "board" && state.boardSelectedThreadId) {
            const cur = getFilteredBoardThreads(snap).find((t) => t.id === state.boardSelectedThreadId);
            if (cur) {
              const msgs = state.boardThreadMessages[cur.id] ?? (cur.latestMessage ? [cur.latestMessage] : []);
              let reviewUrl = "";
              for (const m of msgs) {
                for (const blk of parseBoardBlocks(m.body).blocks) {
                  if (blk.kind === "review" && blk.url) reviewUrl = blk.url;
                }
              }
              const targetUrl = reviewUrl || cur.externalRef || "";
              if (targetUrl) {
                actions.runAction({
                  id: "open_url",
                  pluginId: "core",
                  label: reviewUrl ? "Open Guided Review" : "Open Reference",
                  args: { url: targetUrl },
                });
                return true;
              }
            }
          }
          return false;
        case "H":
          if (currentTabSpec().kind === "board" && state.boardSelectedThreadId) {
            runBoardUiAction("hold", { threadId: state.boardSelectedThreadId }, state.boardSelectedThreadId);
            return true;
          }
          return false;
        case "R":
          if (currentTabSpec().kind === "board" && state.boardSelectedThreadId) {
            runBoardUiAction("reopen", { threadId: state.boardSelectedThreadId }, state.boardSelectedThreadId);
            return true;
          }
          return false;
        case "j":
          if (currentTabSpec().kind === "board") {
            return stepBoardThread(snap, 1);
          }
          if (isDeskFleetMode(currentTabSpec())) {
            return stepDeskHost(snap, 1);
          }
          return false;
        case "k":
          if (currentTabSpec().kind === "board") {
            return stepBoardThread(snap, -1);
          }
          if (isDeskFleetMode(currentTabSpec())) {
            return stepDeskHost(snap, -1);
          }
          return false;
        case "J":
          if (currentTabSpec().kind === "board") {
            state.boardDetailScroll += 5;
            return true;
          }
          return false;
        case "K":
          if (currentTabSpec().kind === "board") {
            state.boardDetailScroll = Math.max(0, state.boardDetailScroll - 5);
            return true;
          }
          return false;
        case "m":
          actions.cycleHostFilter();
          return true;
        case "w":
          actions.cycleUsageWindow();
          return true;
        case "v":
          if (state.tab === "cmd") {
            const cycle: CmdMode[] = ["lanes", "split", "cards"];
            const idx = cycle.indexOf(state.cmdMode);
            const next = cycle[(idx + 1) % cycle.length] ?? "lanes";
            actions.setCmdMode(next);
            setToast(`CMD · ${next.toUpperCase()}`);
            return true;
          }
          return false;
        case "b":
          return state.tab === "cmd" ? actions.setCmdMode("lanes") : false;
        case "h":
          if (currentTabSpec().kind === "board") {
            return stepBoardFilter(snap, -1);
          }
          if (isDeskFleetMode(currentTabSpec())) {
            return stepDeskHost(snap, -1);
          }
          if (currentTabSpec().kind !== "cmd" && currentTabSpec().kind !== "plugins") {
            actions.selectWorkLane(Math.max(0, state.activeWorkLaneIndex - 1));
            return true;
          }
          return false;
        case "l":
          if (state.tab === "cmd") return actions.setCmdMode("lanes");
          if (currentTabSpec().kind === "board") {
            return stepBoardFilter(snap, 1);
          }
          if (isDeskFleetMode(currentTabSpec())) {
            return stepDeskHost(snap, 1);
          }
          if (currentTabSpec().kind !== "plugins") {
            actions.selectWorkLane(state.activeWorkLaneIndex + 1);
            return true;
          }
          return false;
        case "s":
          if (currentTabSpec().kind === "board" && snap.board?.backendActive === "xor") {
            runBoardUiAction("sync", {});
            return true;
          }
          return state.tab === "cmd" ? actions.setCmdMode("split") : false;
        case "c":
          if (currentTabSpec().kind === "board") {
            state.boardComposerMode = "new_channel";
            state.boardComposerText = "";
            return true;
          }
          return state.tab === "cmd" ? actions.setCmdMode("cards") : false;
        case "u":
          if (state.tab === "cmd") {
            state.showSubAgents = !state.showSubAgents;
            setToast(state.showSubAgents ? "Sub-agents · FLAT" : "Sub-agents · NESTED");
            return true;
          }
          return false;
        case "z":
          if (state.tab === "cmd" && state.cmdMode === "graph") {
            const order: Array<"auto" | "compact" | "detailed"> = ["auto", "compact", "detailed"];
            state.graphZoom = order[(order.indexOf(state.graphZoom) + 1) % order.length]!;
            state.graphPage = 0;
            setToast(`Graph zoom · ${state.graphZoom.toUpperCase()}`);
            return true;
          }
          return false;
        case "g":
          return state.tab === "cmd" ? actions.setCmdMode("graph") : false;
        case "e":
          return state.tab === "cmd" ? actions.setCmdMode("recent") : false;
        case "o":
          if (currentTabSpec().kind === "board" && state.boardSelectedThreadId) {
            const cur = getFilteredBoardThreads(snap).find((t) => t.id === state.boardSelectedThreadId);
            if (cur?.externalRef) {
              actions.runAction({
                id: "open_url",
                pluginId: "core",
                label: "Open Reference",
                args: { url: cur.externalRef },
              });
              return true;
            }
          }
          if (state.tab === "cmd" && state.cmdMode === "split") {
            const ag = filteredAgents(snap)[state.selectedAgentIndex];
            if (ag) {
              const act = ag.actions?.[0];
              if (act) actions.runAction(act);
              else actions.inspectAgent(ag.id);
              return true;
            }
          }
          return false;
        case "y":
          if (currentTabSpec().kind === "board" && state.boardSelectedThreadId) {
            frame.copy(state.boardSelectedThreadId);
            setToast(`Copied thread ID · ${state.boardSelectedThreadId}`);
            return true;
          }
          if (state.tab === "cmd" && state.cmdMode === "split") {
            const ag = filteredAgents(snap)[state.selectedAgentIndex];
            if (ag) {
              const textToCopy =
                ag.jump?.resumeCommand ||
                ag.jump?.url ||
                (ag.host !== snap.localHostname ? `ssh ${ag.host}` : ag.name);
              frame.copy(textToCopy);
              setToast(`Copied · ${textToCopy}`);
              return true;
            }
          }
          return false;
        case "x":
          if (currentTabSpec().kind === "board" && state.boardSelectedThreadId) {
            runBoardUiAction("complete", { threadId: state.boardSelectedThreadId, summary: "Completed from TUI" }, state.boardSelectedThreadId);
            return true;
          }
          if (state.tab === "cmd" && state.cmdMode === "split") {
            const ag = filteredAgents(snap)[state.selectedAgentIndex];
            const stopAct = ag?.actions?.find((a) => a.id === "interrupt");
            if (stopAct) {
              actions.runAction(stopAct);
              return true;
            }
          }
          return false;
        case "[":
          if (currentTabSpec().kind === "board") {
            return stepBoardFilter(snap, -1);
          }
          if (isDeskFleetMode(currentTabSpec())) {
            return stepDeskHost(snap, -1);
          }
          if (currentTabSpec().kind !== "cmd" && currentTabSpec().kind !== "plugins") {
            actions.selectWorkLane(Math.max(0, state.activeWorkLaneIndex - 1));
            return true;
          }
          return false;
        case "]":
          if (currentTabSpec().kind === "board") {
            return stepBoardFilter(snap, 1);
          }
          if (isDeskFleetMode(currentTabSpec())) {
            return stepDeskHost(snap, 1);
          }
          if (currentTabSpec().kind !== "cmd" && currentTabSpec().kind !== "plugins") {
            actions.selectWorkLane(state.activeWorkLaneIndex + 1);
            return true;
          }
          return false;
      }
    }

    if (state.tab === "cmd" && state.cmdMode === "graph") {
      if (key.name === "pagedown") {
        state.graphPage += 1;
        return true;
      }
      if (key.name === "pageup") {
        state.graphPage = Math.max(0, state.graphPage - 1);
        return true;
      }
    }

    if (state.tab === "cmd" && (state.cmdMode === "lanes" || state.cmdMode === "split" || state.cmdMode === "cards" || state.cmdMode === "graph")) {
      const agents = filteredAgents(snap);
      if (agents.length > 0) {
        if (key.name === "right" || key.name === "down" || (key.name === "char" && key.text === "j")) {
          state.selectedAgentIndex = (state.selectedAgentIndex + 1) % agents.length;
          return true;
        }
        if (key.name === "left" || key.name === "up" || (key.name === "char" && key.text === "k")) {
          state.selectedAgentIndex = (state.selectedAgentIndex - 1 + agents.length) % agents.length;
          return true;
        }
        if (key.name === "enter") {
          const ag = agents[state.selectedAgentIndex];
          if (ag) actions.inspectAgent(ag.id);
          return true;
        }
      }
    }

    if (currentTabSpec().kind === "board") {
      if (key.name === "escape" && state.boardSearchQuery.length > 0) {
        clearBoardSearch(true);
        return true;
      }
      if (key.name === "down") return stepBoardThread(snap, 1);
      if (key.name === "up") return stepBoardThread(snap, -1);
      if (key.name === "left") return stepBoardFilter(snap, -1);
      if (key.name === "right") return stepBoardFilter(snap, 1);
      if (key.name === "pagedown") {
        state.boardDetailScroll += 6;
        return true;
      }
      if (key.name === "pageup") {
        state.boardDetailScroll = Math.max(0, state.boardDetailScroll - 6);
        return true;
      }
    }

    if (isDeskFleetMode(currentTabSpec())) {
      if (key.name === "down" || key.name === "right" || key.name === "pagedown") {
        return stepDeskHost(snap, 1);
      }
      if (key.name === "up" || key.name === "left" || key.name === "pageup") {
        return stepDeskHost(snap, -1);
      }
    }

    if (currentTabSpec().kind !== "cmd" && currentTabSpec().kind !== "plugins" && currentTabSpec().kind !== "board") {
      if (key.name === "left" || key.name === "pageup") {
        actions.selectWorkLane(Math.max(0, state.activeWorkLaneIndex - 1));
        return true;
      }
      if (key.name === "right" || key.name === "pagedown") {
        actions.selectWorkLane(state.activeWorkLaneIndex + 1);
        return true;
      }
    }

    return false;
  }

  return { view, keys, actions, setToast, setLiveOmarchyPalette, getActivePalette: activePalette };
}

function formatOscHex(color: number): string {
  return `#${(color & 0xffffff).toString(16).padStart(6, "0")}`;
}

export function launchBridgeTui(options: {
  getSnapshot: () => BridgeSnapshot;
  state: BridgeUiState;
  callbacks: BridgeUiCallbacks;
  uiConfig?: UiConfig;
  enableAgentMcp?: boolean;
  allowActions?: string[];
}) {
  let stopOmarchyWatch: (() => void) | null = null;
  let lastSyncedBg: number | null = null;
  const syncTerminalBg = (bg: number) => {
    if (!process.stdout.isTTY || lastSyncedBg === bg) return;
    lastSyncedBg = bg;
    try {
      process.stdout.write(`\x1b]11;${formatOscHex(bg)}\x07`);
    } catch {
      // ignore closed stdout
    }
  };
  const resetTerminalBg = () => {
    if (!process.stdout.isTTY || lastSyncedBg === null) return;
    lastSyncedBg = null;
    try {
      process.stdout.write("\x1b]111\x07");
    } catch {
      // ignore closed stdout
    }
  };

  const { view: baseView, keys, setLiveOmarchyPalette, getActivePalette } = createBridgeView(
    options.getSnapshot,
    options.state,
    {
      ...options.callbacks,
      onRedraw: () => {
        options.callbacks.onRedraw?.();
        app?.redraw();
      },
      onQuit: () => {
        stopOmarchyWatch?.();
        resetTerminalBg();
        options.callbacks.onQuit?.();
        app.stop();
        process.exit(0);
      },
    },
    options.uiConfig,
  );

  const view = (frame: Frame) => {
    syncTerminalBg(getActivePalette().bg);
    baseView(frame);
  };

  syncTerminalBg(getActivePalette().bg);
  process.once("exit", resetTerminalBg);

  const READ_ONLY_UI_ACTIONS = new Set([
    "setTab",
    "setCmdMode",
    "setWindow",
    "cycleWindow",
    "setTheme",
    "setHostFilter",
    "openPalette",
    "closePalette",
    "setQuery",
    "toggleHelp",
    "inspectAgent",
    "closeInspector",
    "selectWorkLane",
    "select",
    "inspect",
    "next",
    "prev",
    "copy",
    "close",
    "refresh",
    "focus",
  ]);
  const allowSet = new Set(options.allowActions ?? []);

  // Event-driven rendering (no idle polling FPS) — 0% CPU when quiet, instant redraw on click/key/update.
  const app = runApp({
    view,
    keys,
    theme: bridgeTheme,
    mouse: true,
    agent:
      options.enableAgentMcp !== false
        ? agentServer({
            name: "tui-bridge",
            allow: (action) => {
              if (READ_ONLY_UI_ACTIONS.has(action.action)) return true;
              if (allowSet.has("*")) return true;
              // For mutating UI actions (reply/interrupt/open), require matching allow_actions policy when configured
              if (allowSet.size === 0) return true;
              if (action.action === "reply") {
                return [...allowSet].some((k) => k.endsWith(":send"));
              }
              if (action.action === "interrupt") {
                return [...allowSet].some((k) => k.endsWith(":interrupt"));
              }
              return true;
            },
          })
        : undefined,
  });

  stopOmarchyWatch = watchOmarchyTheme((pal) => {
    setLiveOmarchyPalette(pal);
    app.redraw();
  });

  return app;
}
