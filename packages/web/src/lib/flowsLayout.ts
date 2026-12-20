import type { AgentItem, BoardThread, MachineInfo } from "@tui-bridge/sdk/browser";

export type FlowScope = "active" | "needs" | "all";
export type FlowGroupBy = "flat" | "project";

export interface FlowOverflowSummary {
  totalHidden: number;
  workingHidden: number;
  needsHidden: number;
  readyHidden: number;
  breakdown: Array<{ label: string; count: number }>;
}

export interface FlowSessionNode {
  agent: AgentItem;
  /** Horizontal mode X position relative to canvas; ignored in vertical flex column. */
  left: number;
  centerX: number;
  needsAction: boolean;
}

export interface FlowGroupLayout {
  key: string;
  label: string;
  subtitle: string;
  role: string;
  isCloud: boolean;
  online: boolean;
  hostFilterValue: string | null;
  /** When true, no intermediate Tier-1 group card is rendered — sessions connect directly from Hub. */
  directFromHub: boolean;
  layoutMode: "horizontal" | "vertical";
  totalCount: number;
  workingCount: number;
  needsCount: number;
  readyCount: number;
  groupLeft: number;
  groupW: number;
  machineCenterX: number;
  sessions: FlowSessionNode[];
  overflow: FlowOverflowSummary | null;
  canExpandMore: boolean;
}

export interface FlowCollapsedGroupsSummary {
  hiddenGroupCount: number;
  hiddenSessionCount: number;
  hiddenWorkingCount: number;
  hiddenNeedsCount: number;
  topGroups: Array<{ label: string; count: number }>;
  groupLeft: number;
  groupW: number;
  machineCenterX: number;
}

export interface ComputeFlowsLayoutInput {
  leadAgents: AgentItem[];
  machines: MachineInfo[];
  hubHost: string;
  groupBy: FlowGroupBy;
  scopeOverride: FlowScope | null;
  agentNeedsAction: (a: AgentItem) => boolean;
  threadBySessionId: Map<string, BoardThread>;
  childMap: Map<string, AgentItem[]>;
  expandedGroups: Record<string, boolean>;
  expandedSubAgents: Record<string, boolean>;
  showAllGroups: boolean;
  cardW?: number;
  gapX?: number;
  groupGapX?: number;
  rowYStart?: number;
}

export interface ComputeFlowsLayoutResult {
  effectiveScope: FlowScope;
  effectiveGroupBy: FlowGroupBy;
  autoScopedToActive: boolean;
  autoGroupedByProject: boolean;
  directSessionsMode: boolean;
  sessionRowY: number;
  totalLeadCount: number;
  visibleLeadCount: number;
  groups: FlowGroupLayout[];
  collapsedGroupsSummary: FlowCollapsedGroupsSummary | null;
  orderedVisibleAgents: AgentItem[];
  canvasW: number;
  canvasH: number;
}

const DEFAULT_MAX_GROUPS = 6;
const AUTO_ACTIVE_THRESHOLD = 8;
const DIRECT_FLAT_MAX_SESSIONS = 6;
const HORIZONTAL_MAX_PER_GROUP = 3;
const HORIZONTAL_MAX_TOTAL = 8;
const COLLAPSED_MAX_NEEDS = 6;
const COLLAPSED_MAX_WORKING = 5;
const COLLAPSED_MAX_TOTAL = 5;
const EXPANDED_MAX_PER_GROUP = 24;

export function resolveAgentProjectLabel(
  agent: AgentItem,
  threadBySessionId: Map<string, BoardThread>,
): string {
  const linked = agent.jump?.sessionId ? threadBySessionId.get(agent.jump.sessionId) : null;
  const fromLabel = linked?.labels?.["project"]?.trim();
  if (fromLabel) return fromLabel;
  const fromWorkspace = (agent.workspace || agent.jump?.workspace || "").trim();
  if (fromWorkspace && fromWorkspace !== "~" && fromWorkspace !== "/") {
    return fromWorkspace.replace(/\/+$/, "").split("/").pop() || fromWorkspace;
  }
  const fromCwd = (agent.jump?.cwd || "").trim();
  if (fromCwd && fromCwd !== "~" && fromCwd !== "/") {
    return fromCwd.replace(/\/+$/, "").split("/").pop() || fromCwd;
  }
  return agent.kindLabel.split(" · ")[0]?.trim() || agent.kind || "General";
}

function signalPriority(agent: AgentItem, needs: boolean): number {
  if (needs) return 3;
  if (agent.status === "working") return 2;
  if (agent.status === "review") return 1;
  return 0;
}

function sortBySignal(agents: AgentItem[], agentNeedsAction: (a: AgentItem) => boolean): AgentItem[] {
  return [...agents].sort((a, b) => {
    const pa = signalPriority(a, agentNeedsAction(a));
    const pb = signalPriority(b, agentNeedsAction(b));
    if (pa !== pb) return pb - pa;
    return b.sinceMs - a.sinceMs;
  });
}

function buildHostBreakdown(hidden: AgentItem[]): Array<{ label: string; count: number }> {
  const counts = new Map<string, number>();
  for (const a of hidden) {
    const key = (a.host || "local").trim() || "local";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([label, count]) => ({ label, count }));
}

export function computeFlowsLayout(input: ComputeFlowsLayoutInput): ComputeFlowsLayoutResult {
  const {
    leadAgents,
    groupBy,
    scopeOverride,
    agentNeedsAction,
    threadBySessionId,
    childMap,
    expandedGroups,
    expandedSubAgents,
    showAllGroups,
    cardW = 256,
    gapX = 18,
    groupGapX = 36,
    rowYStart = 254,
  } = input;

  const totalLeadCount = leadAgents.length;
  const activeAgents = leadAgents.filter((a) => agentNeedsAction(a) || a.status === "working");
  const needsAgents = leadAgents.filter(agentNeedsAction);

  let effectiveScope: FlowScope;
  let autoScopedToActive = false;
  if (scopeOverride) {
    effectiveScope = scopeOverride;
  } else if (totalLeadCount > AUTO_ACTIVE_THRESHOLD && activeAgents.length > 0) {
    effectiveScope = "active";
    autoScopedToActive = true;
  } else {
    effectiveScope = "all";
  }

  const scopedAgents =
    effectiveScope === "needs"
      ? needsAgents
      : effectiveScope === "active"
        ? activeAgents
        : leadAgents;

  const estimateCardH = (agent: AgentItem): number => {
    const isNeeds = agentNeedsAction(agent);
    const linked = agent.jump?.sessionId ? threadBySessionId.get(agent.jump.sessionId) : null;
    const subs = childMap.get(agent.id) ?? [];
    const totalSubs = subs.length + (agent.graph?.length ?? 0);
    const isExp = Boolean(expandedSubAgents[agent.id]);
    const visibleSubs = isExp ? Math.min(totalSubs, 7) : Math.min(totalSubs, 3);
    let h = 136;
    if (isNeeds && (linked || agent.jump?.url)) h += 108;
    else if (!isNeeds && linked) h += 64;
    if (visibleSubs > 0) h += 16 + visibleSubs * 36 + (totalSubs > 3 ? 34 : 0);
    return h;
  };

  // Direct Flat Flow Mode: Hub -> Parent Sessions -> Sub-agents (no intermediate tier) for <= 6 sessions
  if (groupBy === "flat" && scopedAgents.length <= DIRECT_FLAT_MAX_SESSIONS) {
    const sorted = sortBySignal(scopedAgents, agentNeedsAction);
    const directRowY = 166;
    const totalW = Math.max(cardW, sorted.length * cardW + Math.max(0, sorted.length - 1) * gapX);
    const canvasW = Math.max(680, totalW + 56);
    const startX = (canvasW - totalW) / 2;

    const sessions: FlowSessionNode[] = sorted.map((agent, idx) => {
      const left = startX + idx * (cardW + gapX);
      return {
        agent,
        left,
        centerX: left + cardW / 2,
        needsAction: agentNeedsAction(agent),
      };
    });

    let maxH = 180;
    for (const a of sorted) maxH = Math.max(maxH, estimateCardH(a));

    const needsCount = sorted.filter(agentNeedsAction).length;
    const workingCount = sorted.filter((a) => !agentNeedsAction(a) && a.status === "working").length;
    const groups: FlowGroupLayout[] =
      sorted.length > 0
        ? [
            {
              key: "__direct__",
              label: "Flows",
              subtitle: `${sorted.length} ${sorted.length === 1 ? "session" : "sessions"}`,
              role: "Flows",
              isCloud: false,
              online: true,
              hostFilterValue: null,
              directFromHub: true,
              layoutMode: "horizontal",
              totalCount: sorted.length,
              workingCount,
              needsCount,
              readyCount: sorted.length - needsCount - workingCount,
              groupLeft: startX,
              groupW: totalW,
              machineCenterX: canvasW / 2,
              sessions,
              overflow: null,
              canExpandMore: false,
            },
          ]
        : [];

    return {
      effectiveScope,
      effectiveGroupBy: "flat",
      autoScopedToActive,
      autoGroupedByProject: false,
      directSessionsMode: true,
      sessionRowY: directRowY,
      totalLeadCount,
      visibleLeadCount: scopedAgents.length,
      groups,
      collapsedGroupsSummary: null,
      orderedVisibleAgents: sorted,
      canvasW,
      canvasH: Math.max(440, directRowY + maxH + 64),
    };
  }

  // Project / Swarm Grouping (explicit By Project, or auto-engaged once >6 sessions are visible in Flows)
  const autoGroupedByProject = groupBy === "flat" && scopedAgents.length > DIRECT_FLAT_MAX_SESSIONS;

  const rawMap = new Map<string, AgentItem[]>();
  for (const a of scopedAgents) {
    const key = resolveAgentProjectLabel(a, threadBySessionId);
    const list = rawMap.get(key) ?? [];
    list.push(a);
    rawMap.set(key, list);
  }

  const rawGroups = [...rawMap.entries()].map(([key, items]) => {
    const sorted = sortBySignal(items, agentNeedsAction);
    const needsCount = sorted.filter(agentNeedsAction).length;
    const workingCount = sorted.filter((a) => !agentNeedsAction(a) && a.status === "working").length;
    const readyCount = sorted.length - needsCount - workingCount;
    const hostsInProject = [...new Set(sorted.map((a) => (a.host || "local").trim()).filter(Boolean))];
    const role = hostsInProject.length === 1 ? hostsInProject[0]! : `${hostsInProject.length} devices`;
    return {
      key,
      label: key,
      subtitle: `${role} · ${sorted.length} ${sorted.length === 1 ? "flow" : "flows"}`,
      role,
      isCloud: hostsInProject.length === 1 && hostsInProject[0]!.toLowerCase() === "cloud",
      online: true,
      hostFilterValue: hostsInProject.length === 1 ? hostsInProject[0]! : null,
      items: sorted,
      totalCount: sorted.length,
      workingCount,
      needsCount,
      readyCount,
    };
  });

  rawGroups.sort((a, b) => {
    if (a.needsCount !== b.needsCount) return b.needsCount - a.needsCount;
    if (a.workingCount !== b.workingCount) return b.workingCount - a.workingCount;
    if (a.totalCount !== b.totalCount) return b.totalCount - a.totalCount;
    return a.label.localeCompare(b.label);
  });

  const visibleRawGroups =
    showAllGroups || rawGroups.length <= DEFAULT_MAX_GROUPS
      ? rawGroups
      : rawGroups.slice(0, DEFAULT_MAX_GROUPS);
  const trailingRawGroups =
    showAllGroups || rawGroups.length <= DEFAULT_MAX_GROUPS
      ? []
      : rawGroups.slice(DEFAULT_MAX_GROUPS);

  const foldedGroups = visibleRawGroups.map((g) => {
    const isExpanded = Boolean(expandedGroups[g.key]);
    const cap = isExpanded ? EXPANDED_MAX_PER_GROUP : COLLAPSED_MAX_TOTAL;
    let visibleItems: AgentItem[];
    if (g.items.length <= cap) {
      visibleItems = g.items;
    } else if (isExpanded) {
      visibleItems = g.items.slice(0, EXPANDED_MAX_PER_GROUP);
    } else {
      const needs = g.items.filter(agentNeedsAction).slice(0, COLLAPSED_MAX_NEEDS);
      const remainingSlots = Math.max(0, Math.max(COLLAPSED_MAX_TOTAL, needs.length + 2) - needs.length);
      const working = g.items
        .filter((a) => !agentNeedsAction(a) && a.status === "working")
        .slice(0, Math.min(COLLAPSED_MAX_WORKING, Math.max(remainingSlots, 3)));
      visibleItems = [...needs, ...working];
      if (visibleItems.length < COLLAPSED_MAX_TOTAL) {
        const picked = new Set(visibleItems.map((a) => a.id));
        for (const a of g.items) {
          if (visibleItems.length >= COLLAPSED_MAX_TOTAL) break;
          if (!picked.has(a.id)) visibleItems.push(a);
        }
      }
    }
    const visibleIds = new Set(visibleItems.map((a) => a.id));
    const hiddenItems = g.items.filter((a) => !visibleIds.has(a.id));
    const overflow: FlowOverflowSummary | null =
      hiddenItems.length > 0
        ? {
            totalHidden: hiddenItems.length,
            needsHidden: hiddenItems.filter(agentNeedsAction).length,
            workingHidden: hiddenItems.filter((a) => !agentNeedsAction(a) && a.status === "working").length,
            readyHidden: hiddenItems.filter((a) => !agentNeedsAction(a) && a.status !== "working").length,
            breakdown: buildHostBreakdown(hiddenItems),
          }
        : null;
    const canExpandMore = !isExpanded && hiddenItems.length > 0;
    return { ...g, visibleItems, overflow, canExpandMore };
  });

  const totalVisibleCards = foldedGroups.reduce(
    (sum, g) => sum + g.visibleItems.length + (g.overflow ? 1 : 0),
    0,
  );
  const preferVerticalCanvas =
    totalVisibleCards > HORIZONTAL_MAX_TOTAL ||
    visibleRawGroups.length >= 4 ||
    trailingRawGroups.length > 0;

  const verticalGroupW = cardW + 24;
  const summaryGroupW = 244;

  const groupSpecs = foldedGroups.map((g) => {
    const useVertical =
      preferVerticalCanvas ||
      g.visibleItems.length > HORIZONTAL_MAX_PER_GROUP ||
      Boolean(g.overflow);
    const groupW = useVertical
      ? verticalGroupW
      : Math.max(cardW, g.visibleItems.length * cardW + Math.max(0, g.visibleItems.length - 1) * gapX);
    return { ...g, layoutMode: useVertical ? ("vertical" as const) : ("horizontal" as const), groupW };
  });

  const totalGroupsW =
    groupSpecs.reduce((sum, g) => sum + g.groupW, 0) +
    (trailingRawGroups.length > 0 ? summaryGroupW : 0) +
    Math.max(0, groupSpecs.length + (trailingRawGroups.length > 0 ? 1 : 0) - 1) * groupGapX;

  const canvasW = Math.max(680, totalGroupsW + 56);
  let cursorX = (canvasW - totalGroupsW) / 2;

  const groups: FlowGroupLayout[] = groupSpecs.map((g) => {
    const groupLeft = cursorX;
    const machineCenterX = groupLeft + g.groupW / 2;
    const sessions: FlowSessionNode[] = g.visibleItems.map((agent, si) => {
      const left = g.layoutMode === "horizontal" ? groupLeft + si * (cardW + gapX) : groupLeft + 24;
      return {
        agent,
        left,
        centerX: left + cardW / 2,
        needsAction: agentNeedsAction(agent),
      };
    });
    cursorX += g.groupW + groupGapX;
    return {
      key: g.key,
      label: g.label,
      subtitle: g.subtitle,
      role: g.role,
      isCloud: g.isCloud,
      online: g.online,
      hostFilterValue: g.hostFilterValue,
      directFromHub: false,
      layoutMode: g.layoutMode,
      totalCount: g.totalCount,
      workingCount: g.workingCount,
      needsCount: g.needsCount,
      readyCount: g.readyCount,
      groupLeft,
      groupW: g.groupW,
      machineCenterX,
      sessions,
      overflow: g.overflow,
      canExpandMore: g.canExpandMore,
    };
  });

  const collapsedGroupsSummary: FlowCollapsedGroupsSummary | null =
    trailingRawGroups.length > 0
      ? {
          hiddenGroupCount: trailingRawGroups.length,
          hiddenSessionCount: trailingRawGroups.reduce((s, g) => s + g.totalCount, 0),
          hiddenWorkingCount: trailingRawGroups.reduce((s, g) => s + g.workingCount, 0),
          hiddenNeedsCount: trailingRawGroups.reduce((s, g) => s + g.needsCount, 0),
          topGroups: trailingRawGroups.slice(0, 4).map((g) => ({ label: g.label, count: g.totalCount })),
          groupLeft: cursorX,
          groupW: summaryGroupW,
          machineCenterX: cursorX + summaryGroupW / 2,
        }
      : null;

  let maxColH = 180;
  for (const g of groups) {
    if (g.layoutMode === "horizontal") {
      for (const s of g.sessions) {
        maxColH = Math.max(maxColH, estimateCardH(s.agent));
      }
    } else {
      let colH = 0;
      for (const s of g.sessions) {
        colH += estimateCardH(s.agent) + 12;
      }
      if (g.overflow) colH += 116;
      maxColH = Math.max(maxColH, colH);
    }
  }

  const canvasH = Math.max(460, rowYStart + maxColH + 64);
  const orderedVisibleAgents = groups.flatMap((g) => g.sessions.map((s) => s.agent));

  return {
    effectiveScope,
    effectiveGroupBy: "project",
    autoScopedToActive,
    autoGroupedByProject,
    directSessionsMode: false,
    sessionRowY: rowYStart,
    totalLeadCount,
    visibleLeadCount: scopedAgents.length,
    groups,
    collapsedGroupsSummary,
    orderedVisibleAgents,
    canvasW,
    canvasH,
  };
}
