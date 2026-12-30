import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentItem, BoardThread, MachineInfo } from "@tui-bridge/sdk/browser";
import { runBoardAction, runPluginAction, type T3TraceData } from "../lib/api.ts";
import { formatRelativeAge, isThreadNeedsYou, modKeyParts } from "../lib/format.ts";
import {
  computeFlowsLayout,
  type FlowGroupBy,
  type FlowScope,
} from "../lib/flowsLayout.ts";
import {
  AlertIcon,
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  ExternalIcon,
  FlowIcon,
  SearchIcon,
  SendIcon,
  SpinnerIcon,
} from "./Icons.tsx";
import { PROVIDER_META, ProviderBadge, ProviderGlyph, resolveProviderId } from "./ProviderIcon.tsx";
import { MarkdownProse } from "./MarkdownProse.tsx";

interface Props {
  mode: "fleet" | "flows";
  onSwitchMode: (mode: "fleet" | "flows") => void;
  hubHost: string;
  humanActor: string;
  agents: AgentItem[];
  recentAgents: AgentItem[];
  machines: MachineInfo[];
  threads: BoardThread[];
  readOnly: boolean;
  selectedAgentId: string | null;
  onSelectAgent: (id: string | null) => void;
  onOpenThread: (threadId: string) => void;
  onActivity: (kind: "busy" | "done" | "error", label: string) => void;
}

function sendPluginForAgent(agent: AgentItem): { pluginId: string; actionId: string; readAction?: string } | null {
  if (agent.kind === "t3") return { pluginId: "agents-t3", actionId: "send", readAction: "read_output" };
  if (agent.kind === "herdr") return { pluginId: "agents-herdr", actionId: "send", readAction: "read_terminal" };
  if (agent.kind === "rex") return { pluginId: "agents-rex", actionId: "send", readAction: "capture" };
  if (agent.kind === "devin") return { pluginId: "agents-devin", actionId: "send" };
  if (agent.kind === "capy") return { pluginId: "agents-capy", actionId: "send", readAction: "read_output" };
  return null;
}

function webFallbackUrlForAgent(agent: AgentItem): string | null {
  const webAct = agent.actions?.find((a) => a.id === "open_web");
  const u = webAct?.args?.["url"];
  return typeof u === "string" && u.startsWith("https://") ? u : null;
}

function openLabelForAgent(agent: AgentItem, short = false): string {
  const byKind: Record<string, string> = {
    t3: "T3",
    grok: "Grok Bot",
    herdr: "Herdr",
    rex: "Rex",
    devin: "Devin",
    capy: "Capy",
    "cursor-cloud": "Cursor",
  };
  const target = byKind[agent.kind] || agent.kindLabel.split(" · ")[0] || "app";
  return short ? `Open ${target}` : `Open in ${target}`;
}

function traceTypeLabel(type: string): { label: string; tone: string } {
  if (type === "file_change") return { label: "Edit", tone: "tb-badge-accent" };
  if (type === "command_execution") return { label: "Shell", tone: "" };
  if (type === "reasoning") return { label: "Thinking", tone: "" };
  if (type === "subagent") return { label: "Sub-agent", tone: "tb-badge-accent" };
  if (type === "web_search" || type === "file_search") return { label: "Search", tone: "" };
  if (type === "error") return { label: "Error", tone: "tb-badge-warn" };
  return { label: "Tool", tone: "" };
}

function statusMeta(agent: AgentItem): {
  label: string;
  badgeClass: string;
  edgeColor: string;
  dashed: boolean;
} {
  if (agent.status === "blocked") {
    return {
      label: "Approval needed",
      badgeClass: "tb-badge tb-badge-warn",
      edgeColor: "var(--warn)",
      dashed: true,
    };
  }
  if (agent.status === "working") {
    return {
      label: "Working",
      badgeClass: "tb-badge tb-badge-accent",
      edgeColor: "var(--accent)",
      dashed: false,
    };
  }
  if (agent.status === "review") {
    return {
      label: "Ready",
      badgeClass: "tb-badge",
      edgeColor: "var(--border-strong)",
      dashed: false,
    };
  }
  if (agent.status === "done") {
    return {
      label: "Done",
      badgeClass: "tb-badge tb-badge-ok",
      edgeColor: "var(--ok)",
      dashed: false,
    };
  }
  return {
    label: agent.statusLabel || "Idle",
    badgeClass: "tb-badge",
    edgeColor: "var(--border-strong)",
    dashed: false,
  };
}

export function FleetView({
  mode,
  onSwitchMode,
  hubHost,
  humanActor,
  agents,
  recentAgents,
  machines,
  threads,
  readOnly,
  selectedAgentId,
  onSelectAgent,
  onOpenThread,
  onActivity,
}: Props) {
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [fleetSearch, setFleetSearch] = useState<string>("");
  const [collapsedDevices, setCollapsedDevices] = useState<Record<string, boolean>>(() => {
    try {
      const raw = localStorage.getItem("tui_bridge_fleet_collapsed_devices");
      if (!raw) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "boolean") out[k] = v;
        }
        return out;
      }
    } catch {
      // ignore
    }
    return {};
  });
  const [expandedDeviceList, setExpandedDeviceList] = useState<Record<string, boolean>>({});
  const [expandedId, setExpandedId] = useState<string | null>(selectedAgentId);
  const [expandedFlowSubs, setExpandedFlowSubs] = useState<Record<string, boolean>>({});
  const [expandedFlowGroups, setExpandedFlowGroups] = useState<Record<string, boolean>>({});
  const [showAllFlowGroups, setShowAllFlowGroups] = useState(false);
  const [flowGroupBy, setFlowGroupBy] = useState<FlowGroupBy>(() => {
    try {
      const saved = localStorage.getItem("tui_bridge_flows_group_by");
      if (saved === "flat" || saved === "project") return saved;
    } catch {
      // ignore
    }
    return "flat";
  });
  const [flowScopeOverride, setFlowScopeOverride] = useState<FlowScope | null>(() => {
    try {
      const saved = localStorage.getItem("tui_bridge_flows_scope");
      if (saved === "active" || saved === "needs" || saved === "all") return saved;
    } catch {
      // ignore
    }
    return null;
  });
  const [showRecent, setShowRecent] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem("tui_bridge_fleet_collapsed_devices", JSON.stringify(collapsedDevices));
    } catch {
      // ignore
    }
  }, [collapsedDevices]);

  useEffect(() => {
    try {
      localStorage.setItem("tui_bridge_flows_group_by", flowGroupBy);
    } catch {
      // ignore
    }
  }, [flowGroupBy]);

  useEffect(() => {
    try {
      if (flowScopeOverride) localStorage.setItem("tui_bridge_flows_scope", flowScopeOverride);
      else localStorage.removeItem("tui_bridge_flows_scope");
    } catch {
      // ignore
    }
  }, [flowScopeOverride]);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 24, y: 20 });
  const [isPanning, setIsPanning] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const promptInputRef = useRef<HTMLTextAreaElement>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const suppressNextClickRef = useRef(false);
  const hasAutoFittedRef = useRef(false);
  const sendKeyParts = useMemo(() => modKeyParts("Enter"), []);

  const [peekText, setPeekText] = useState<string>("");
  const [loadingPeek, setLoadingPeek] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<"reply" | "activity" | "checkpoints">("reply");
  const [traceData, setTraceData] = useState<T3TraceData | null>(null);
  const [loadingTrace, setLoadingTrace] = useState(false);
  const [rewindOrdinal, setRewindOrdinal] = useState<number | null>(null);
  const [rewindSteerText, setRewindSteerText] = useState("");
  const [sendingRewind, setSendingRewind] = useState(false);
  const [expandedCpFiles, setExpandedCpFiles] = useState<Record<string, boolean>>({});
  const rewindInputRef = useRef<HTMLInputElement>(null);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);

  const childMap = useMemo(() => {
    const map = new Map<string, AgentItem[]>();
    for (const a of agents) {
      if (a.parentId) {
        const list = map.get(a.parentId) ?? [];
        list.push(a);
        map.set(a.parentId, list);
      }
    }
    return map;
  }, [agents]);

  const threadBySessionId = useMemo(() => {
    const map = new Map<string, BoardThread>();
    for (const t of threads) {
      if (t.status === "completed" || t.status === "canceled") continue;
      const sid = t.labels["t3_thread"] || t.labels["session_id"];
      if (sid) map.set(sid, t);
    }
    return map;
  }, [threads]);

  const allLeadAgents = useMemo(() => agents.filter((a) => !a.parentId), [agents]);

  const leadAgents = useMemo(() => {
    const q = fleetSearch.trim().toLowerCase();
    return allLeadAgents
      .filter((a) => hostFilter === "all" || a.host.toLowerCase() === hostFilter.toLowerCase())
      .filter((a) => {
        if (!q || mode !== "fleet") return true;
        return (
          a.name.toLowerCase().includes(q) ||
          a.host.toLowerCase().includes(q) ||
          a.kindLabel.toLowerCase().includes(q) ||
          (a.workspace || "").toLowerCase().includes(q) ||
          (a.usageModel || "").toLowerCase().includes(q) ||
          (a.activity || "").toLowerCase().includes(q)
        );
      });
  }, [allLeadAgents, hostFilter, fleetSearch, mode]);

  const agentNeedsAction = useCallback(
    (a: AgentItem) => {
      if (a.status === "blocked") return true;
      const linked = a.jump?.sessionId ? threadBySessionId.get(a.jump.sessionId) : null;
      return Boolean(linked && isThreadNeedsYou(linked, humanActor));
    },
    [threadBySessionId, humanActor],
  );

  const waiting = leadAgents.filter(agentNeedsAction);
  const running = leadAgents.filter((a) => !agentNeedsAction(a) && a.status === "working");
  const readyIdle = leadAgents.filter((a) => !agentNeedsAction(a) && a.status !== "working");
  const filteredRecent = recentAgents.filter((a) => hostFilter === "all" || a.host === hostFilter);

  const selected = useMemo(() => {
    const all = [...agents, ...recentAgents];
    return all.find((a) => a.id === selectedAgentId) ?? leadAgents[0] ?? filteredRecent[0] ?? null;
  }, [agents, recentAgents, selectedAgentId, leadAgents, filteredRecent]);

  const linkedThread = useMemo(() => {
    if (!selected?.jump?.sessionId) return null;
    return threadBySessionId.get(selected.jump.sessionId) ?? null;
  }, [selected, threadBySessionId]);

  const fetchPeek = useCallback(
    async (agent: AgentItem) => {
      const spec = sendPluginForAgent(agent);
      if (!spec?.readAction || !agent.jump?.sessionId) {
        setPeekText(agent.lastTurnSummary || agent.latest || agent.activity || "");
        return;
      }
      setLoadingPeek(true);
      onActivity("busy", `Reading output from ${agent.host}…`);
      try {
        const res = await runPluginAction(
          spec.pluginId,
          spec.readAction,
          { sessionId: agent.jump.sessionId, target: agent.jump.sessionId, lines: 12 },
          agent.host,
        );
        const data = (res.data ?? {}) as { output?: string };
        setPeekText(data.output || agent.lastTurnSummary || res.message || "");
        onActivity("done", "Output updated");
      } catch {
        setPeekText(agent.lastTurnSummary || agent.latest || "");
        onActivity("error", "Could not fetch output");
      } finally {
        setLoadingPeek(false);
      }
    },
    [onActivity],
  );

  // Adaptive multi-scale Flows geometry: Hub -> Machines/Projects -> Sessions (horizontal or vertical spine) -> Sub-agents
  const flowCardW = 256;
  const flowGapX = 18;
  const flowGroupGapX = 36;
  const flowMachineW = 236;
  const flowRowYStart = 254;

  const flowLayout = useMemo(
    () =>
      computeFlowsLayout({
        leadAgents: allLeadAgents,
        machines,
        hubHost,
        groupBy: flowGroupBy,
        scopeOverride: flowScopeOverride,
        agentNeedsAction,
        threadBySessionId,
        childMap,
        expandedGroups: expandedFlowGroups,
        expandedSubAgents: expandedFlowSubs,
        showAllGroups: showAllFlowGroups,
        cardW: flowCardW,
        gapX: flowGapX,
        groupGapX: flowGroupGapX,
        rowYStart: flowRowYStart,
      }),
    [
      allLeadAgents,
      machines,
      hubHost,
      flowGroupBy,
      flowScopeOverride,
      agentNeedsAction,
      threadBySessionId,
      childMap,
      expandedFlowGroups,
      expandedFlowSubs,
      showAllFlowGroups,
    ],
  );

  const flowAgents = flowLayout.orderedVisibleAgents;
  const flowCanvasW = flowLayout.canvasW;
  const flowCanvasH = flowLayout.canvasH;

  const fitCanvasToView = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    if (vw <= 0 || vh <= 0) return;
    const padX = 36;
    const padY = 48;
    const fitZoom = Math.min(1, Math.max(0.45, Math.min((vw - padX * 2) / flowCanvasW, (vh - padY * 2) / flowCanvasH)));
    const roundedZoom = Number(fitZoom.toFixed(2));
    const centeredX = Math.round((vw - flowCanvasW * roundedZoom) / 2);
    const centeredY = Math.max(20, Math.round((vh - flowCanvasH * roundedZoom) / 2) - 12);
    setZoom(roundedZoom);
    setPan({ x: centeredX, y: centeredY });
  }, [flowCanvasW, flowCanvasH]);

  useEffect(() => {
    if (mode !== "flows") {
      hasAutoFittedRef.current = false;
      return;
    }
    if (!hasAutoFittedRef.current && flowAgents.length > 0) {
      hasAutoFittedRef.current = true;
      const frame = window.requestAnimationFrame(() => fitCanvasToView());
      return () => window.cancelAnimationFrame(frame);
    }
  }, [mode, flowAgents.length, fitCanvasToView]);

  // Re-fit smoothly when switching By Machine / By Project or Active / Needs / All scope
  const prevFlowViewKeyRef = useRef(`${flowGroupBy}:${flowLayout.effectiveScope}`);
  useEffect(() => {
    const key = `${flowGroupBy}:${flowLayout.effectiveScope}`;
    if (mode === "flows" && prevFlowViewKeyRef.current !== key) {
      prevFlowViewKeyRef.current = key;
      const frame = window.requestAnimationFrame(() => fitCanvasToView());
      return () => window.cancelAnimationFrame(frame);
    }
    prevFlowViewKeyRef.current = key;
  }, [mode, flowGroupBy, flowLayout.effectiveScope, fitCanvasToView]);

  // Native non-passive wheel listener on Flows viewport for smooth wheel-pan + Ctrl/pinch zoom
  useEffect(() => {
    if (mode !== "flows") return;
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      const scrollable = target?.closest("[data-flow-scroll='true']") as HTMLElement | null;
      if (scrollable && scrollable.scrollHeight > scrollable.clientHeight && !e.ctrlKey && !e.metaKey) {
        return;
      }
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const rect = vp.getBoundingClientRect();
        const cursorX = e.clientX - rect.left;
        const cursorY = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.09 : 1 / 1.09;
        setZoom((prevZoom) => {
          const nextZoom = Math.min(1.5, Math.max(0.4, Number((prevZoom * factor).toFixed(3))));
          const ratio = nextZoom / prevZoom;
          setPan((prevPan) => ({
            x: Math.round(cursorX - (cursorX - prevPan.x) * ratio),
            y: Math.round(cursorY - (cursorY - prevPan.y) * ratio),
          }));
          return nextZoom;
        });
      } else {
        setPan((prev) => ({
          x: prev.x - e.deltaX,
          y: prev.y - e.deltaY,
        }));
      }
    };
    vp.addEventListener("wheel", onWheel, { passive: false });
    return () => vp.removeEventListener("wheel", onWheel);
  }, [mode]);

  // Superhuman / hjkl keyboard shortcuts for Fleet & Flows
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable;
      if (e.key === "Escape" && inInput) {
        target?.blur();
        return;
      }
      if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;

      const list = mode === "flows" ? flowAgents : [...waiting, ...running, ...readyIdle];
      if ((e.key === "j" || e.key === "ArrowDown" || (mode === "flows" && (e.key === "l" || e.key === "ArrowRight"))) && list.length > 0) {
        e.preventDefault();
        const curIdx = list.findIndex((a) => a.id === selected?.id);
        const next = list[Math.min(list.length - 1, curIdx + 1)];
        if (next) onSelectAgent(next.id);
      } else if ((e.key === "k" || e.key === "ArrowUp" || (mode === "flows" && (e.key === "h" || e.key === "ArrowLeft"))) && list.length > 0) {
        e.preventDefault();
        const curIdx = list.findIndex((a) => a.id === selected?.id);
        const prev = list[Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)];
        if (prev) onSelectAgent(prev.id);
      } else if (e.key === "p" && selected) {
        e.preventDefault();
        void fetchPeek(selected);
      } else if (e.key === "r" && selected) {
        e.preventDefault();
        promptInputRef.current?.focus();
      } else if (mode === "flows" && (e.key === "+" || e.key === "=")) {
        e.preventDefault();
        setZoom((z) => Math.min(1.5, Number((z + 0.1).toFixed(2))));
      } else if (mode === "flows" && e.key === "-") {
        e.preventDefault();
        setZoom((z) => Math.max(0.4, Number((z - 0.1).toFixed(2))));
      } else if (mode === "flows" && (e.key === "0" || e.key === "f")) {
        e.preventDefault();
        fitCanvasToView();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, flowAgents, waiting, running, readyIdle, selected, onSelectAgent, fetchPeek, fitCanvasToView]);

  const fetchTrace = useCallback(async (agent: AgentItem) => {
    if (agent.kind !== "t3" || !agent.jump?.sessionId) {
      setTraceData(null);
      return;
    }
    setLoadingTrace(true);
    try {
      const res = await runPluginAction(
        "agents-t3",
        "read_trace",
        { sessionId: agent.jump.sessionId, limit: 30 },
        agent.host,
      );
      if (res.ok && res.data && typeof res.data === "object") {
        setTraceData(res.data as T3TraceData);
      }
    } catch {
      // keep previous trace on transient error
    } finally {
      setLoadingTrace(false);
    }
  }, []);

  useEffect(() => {
    setRewindOrdinal(null);
    setRewindSteerText("");
    setExpandedCpFiles({});
    setTraceData(null);
    if (!selected) {
      setPeekText("");
      return;
    }
    setPeekText(selected.lastTurnSummary || selected.latest || selected.activity || "");
    if (selected.kind !== "t3") {
      setInspectorTab("reply");
    } else if (inspectorTab !== "reply") {
      void fetchTrace(selected);
    }
  }, [selected?.id]);

  useEffect(() => {
    if (selected?.kind === "t3" && inspectorTab !== "reply") {
      void fetchTrace(selected);
    }
  }, [inspectorTab, selected?.id, fetchTrace]);

  const handleSend = async () => {
    if (!selected || !prompt.trim()) return;
    const spec = sendPluginForAgent(selected);
    if (!spec || !selected.jump?.sessionId) {
      onActivity("error", "Direct send is unavailable for this agent");
      return;
    }
    setSending(true);
    onActivity("busy", `Sending prompt to ${selected.name}…`);
    try {
      const sendAction = selected.actions?.find((a) => a.id === spec.actionId);
      const extraArgs = (sendAction?.args ?? {}) as Record<string, unknown>;
      const targetHost = selected.host === "cloud" ? undefined : selected.host;
      const res = await runPluginAction(
        spec.pluginId,
        spec.actionId,
        { ...extraArgs, sessionId: selected.jump.sessionId, text: prompt.trim() },
        targetHost,
      );
      if (!res.ok) throw new Error(res.message);
      setPrompt("");
      onActivity("done", `Sent to ${selected.name}`);
      await fetchPeek(selected);
    } catch (err) {
      onActivity("error", err instanceof Error ? err.message : "Failed to send prompt");
    } finally {
      setSending(false);
    }
  };

  const renderInspector = () => (
    <aside className="tb-panel flex min-h-0 flex-col">
      {!selected ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-[13px] text-[var(--fg-muted)]">
          Select an agent to inspect live output or send a prompt.
        </div>
      ) : (
        <>
          <div className="border-b border-[var(--border)] px-4 py-3">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-2.5">
                {(() => {
                  const p = resolveProviderId({
                    model: selected.usageModel,
                    kind: selected.kind,
                    kindLabel: selected.kindLabel,
                    actor: selected.name,
                  });
                  return p ? <ProviderBadge provider={p} size={28} /> : null;
                })()}
                <div className="min-w-0">
                  <div className="truncate text-[14px] font-semibold text-[var(--fg)]">
                    {selected.name}
                  </div>
                  <div className="mono mt-0.5 truncate text-[11.5px] text-[var(--fg-muted)]">
                    {selected.kindLabel} · {selected.host}
                    {selected.usageModel ? ` · ${selected.usageModel}` : ""}
                  </div>
                </div>
              </div>
              <span className={statusMeta(selected).badgeClass}>{statusMeta(selected).label}</span>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="tb-btn tb-btn-sm"
                disabled={loadingPeek || loadingTrace}
                onClick={() => {
                  if (selected.kind === "t3" && inspectorTab !== "reply") {
                    void fetchTrace(selected);
                  } else {
                    void fetchPeek(selected);
                  }
                }}
              >
                {loadingPeek || loadingTrace ? "Reading…" : selected.kind === "t3" && inspectorTab !== "reply" ? "Refresh trace" : "Peek output"}
              </button>
              {linkedThread && (
                <button
                  type="button"
                  className="tb-btn tb-btn-sm"
                  onClick={() => onOpenThread(linkedThread.id)}
                >
                  Board thread
                </button>
              )}
              {selected.jump?.url && (
                <a href={selected.jump.url} className="tb-btn tb-btn-sm">
                  <span>{openLabelForAgent(selected)}</span>
                  <ExternalIcon size={12} />
                </a>
              )}
              {webFallbackUrlForAgent(selected) && (
                <a
                  href={webFallbackUrlForAgent(selected)!}
                  target="_blank"
                  rel="noreferrer"
                  className="tb-btn tb-btn-sm"
                >
                  <span>Web</span>
                  <ExternalIcon size={12} />
                </a>
              )}
            </div>

            {selected.kind === "t3" && (
              <div className="mt-3 inline-flex w-full items-center rounded-lg border border-[var(--border)] bg-[var(--bg)] p-0.5">
                {(
                  [
                    ["reply", "Reply"],
                    ["activity", "Activity"],
                    ["checkpoints", "Checkpoints"],
                  ] as const
                ).map(([tabId, label]) => (
                  <button
                    key={tabId}
                    type="button"
                    onClick={() => setInspectorTab(tabId)}
                    className={`flex-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition ${
                      inspectorTab === tabId
                        ? "bg-[var(--surface-hover)] text-[var(--fg)]"
                        : "text-[var(--fg-muted)] hover:text-[var(--fg)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
            {selected.kind === "t3" && inspectorTab === "activity" ? (
              loadingTrace && !traceData ? (
                <div className="flex items-center gap-2 py-6 text-[12.5px] text-[var(--fg-muted)]">
                  <SpinnerIcon size={13} />
                  <span>Loading T3 tasks &amp; ledger…</span>
                </div>
              ) : (
                <>
                  {/* AffectUI Plan / Tasks checklist */}
                  {traceData?.plan && traceData.plan.steps.length > 0 && (
                    <div className="rounded-xl border border-[var(--border)] bg-[var(--card-elevated)] p-3">
                      <div className="mb-2 flex items-center justify-between text-[11.5px] font-semibold text-[var(--fg)]">
                        <span>Tasks</span>
                        <span className="mono text-[11px] text-[var(--fg-muted)]">
                          {traceData.plan.steps.filter((s) => s.status === "completed" || s.status === "done").length}/
                          {traceData.plan.steps.length}
                        </span>
                      </div>
                      <div className="flex flex-col gap-1.5">
                        {traceData.plan.steps.map((step) => {
                          const done = step.status === "completed" || step.status === "done";
                          const runningStep = step.status === "running" || step.status === "in_progress";
                          return (
                            <div key={step.id} className="flex items-start gap-2 text-[12px]">
                              <span className="mt-0.5 shrink-0">
                                {done ? (
                                  <CheckIcon size={12} className="text-[var(--ok)]" />
                                ) : runningStep ? (
                                  <SpinnerIcon size={12} className="text-[var(--accent)]" />
                                ) : (
                                  <span className="tb-dot tb-dot-muted mt-1 inline-block" />
                                )}
                              </span>
                              <span
                                className={
                                  done
                                    ? "text-[var(--fg-muted)] line-through"
                                    : runningStep
                                      ? "font-medium text-[var(--fg)]"
                                      : "text-[var(--fg-muted)]"
                                }
                              >
                                {step.text}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* AffectUI Activity Ledger (tool calls, edits, commands, reasoning) */}
                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-[var(--fg-muted)]">
                      <span>Activity ledger</span>
                      <span className="mono">{traceData?.items.length ?? 0} recent</span>
                    </div>
                    {!traceData || traceData.items.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-[var(--border)] p-3 text-[12px] text-[var(--fg-subtle)]">
                        No recent tool calls or traces recorded for this session.
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface-2)]">
                        {traceData.items.map((item) => {
                          const meta = traceTypeLabel(item.type);
                          const isRun = item.status === "running" || item.status === "pending";
                          return (
                            <div key={item.id} className="flex flex-col gap-1 px-3 py-2.5 text-[12px]">
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  {isRun ? (
                                    <SpinnerIcon size={11} className="shrink-0 text-[var(--accent)]" />
                                  ) : item.status === "failed" ? (
                                    <AlertIcon size={11} className="shrink-0 text-[var(--danger)]" />
                                  ) : (
                                    <CheckIcon size={11} className="shrink-0 text-[var(--ok)]" />
                                  )}
                                  <span className={`tb-badge ${meta.tone} h-[18px] px-1.5 text-[10px]`}>
                                    {meta.label}
                                  </span>
                                  <span className="truncate font-medium text-[var(--fg)]">{item.title}</span>
                                </div>
                                <span className="mono shrink-0 text-[10.5px] text-[var(--fg-subtle)]">
                                  {formatRelativeAge(item.updatedAt)}
                                </span>
                              </div>
                              {item.detail && item.detail !== item.title && (
                                <div className="mono line-clamp-2 pl-4 text-[11px] text-[var(--fg-muted)]">
                                  {item.detail}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              )
            ) : selected.kind === "t3" && inspectorTab === "checkpoints" ? (
              loadingTrace && !traceData ? (
                <div className="flex items-center gap-2 py-6 text-[12.5px] text-[var(--fg-muted)]">
                  <SpinnerIcon size={13} />
                  <span>Loading checkpoints &amp; sub-agents…</span>
                </div>
              ) : (
                <>
                  {/* Checkpoints timeline */}
                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-[var(--fg-muted)]">
                      <span>Checkpoints</span>
                      <span className="mono">{traceData?.checkpoints.length ?? 0}</span>
                    </div>
                    {!traceData || traceData.checkpoints.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-[var(--border)] p-3 text-[12px] text-[var(--fg-subtle)]">
                        No checkpoints captured yet.
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface-2)]">
                        {traceData.checkpoints.map((cp) => {
                          const showAllFiles = Boolean(expandedCpFiles[cp.id]);
                          const visibleFiles = showAllFiles ? cp.files : cp.files.slice(0, 8);
                          const submitRestore = async () => {
                            const note = rewindSteerText.trim();
                            if (!note || sendingRewind) return;
                            const directive = `Restore isolated worktree to checkpoint #${cp.ordinal} and continue: ${note}`;
                            setSendingRewind(true);
                            onActivity("busy", `Requesting restore to #${cp.ordinal}…`);
                            try {
                              const res = linkedThread
                                ? await runBoardAction("steer", {
                                    threadId: linkedThread.id,
                                    actor: humanActor,
                                    checkpoint: cp.ordinal,
                                    directive,
                                  })
                                : selected.jump?.sessionId
                                  ? await runPluginAction(
                                      "agents-t3",
                                      "send",
                                      { sessionId: selected.jump.sessionId, text: directive },
                                      selected.host === "cloud" ? undefined : selected.host,
                                    )
                                  : { ok: false, message: "No T3 sessionId available for direct restore" };
                              if (!res.ok) throw new Error(res.message);
                              setRewindOrdinal(null);
                              setRewindSteerText("");
                              onActivity("done", res.message);
                            } catch (err) {
                              onActivity("error", err instanceof Error ? err.message : "Restore request failed");
                            } finally {
                              setSendingRewind(false);
                            }
                          };
                          return (
                          <div key={cp.id} className="flex flex-col gap-1.5 px-3 py-2.5 text-[12px]">
                            <div className="flex items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-2">
                                <span
                                  className={`tb-dot ${cp.status === "ready" ? "tb-dot-ok" : "tb-dot-muted"}`}
                                />
                                <span className="mono font-medium text-[var(--fg)]">#{cp.ordinal}</span>
                                <span className="text-[11px] text-[var(--fg-muted)]">{cp.status}</span>
                              </span>
                              <div className="flex items-center gap-2">
                                {!readOnly && (
                                  <button
                                    type="button"
                                    className="tb-btn tb-btn-sm"
                                    aria-expanded={rewindOrdinal === cp.ordinal}
                                    onClick={() => {
                                      const opening = rewindOrdinal !== cp.ordinal;
                                      setRewindOrdinal(opening ? cp.ordinal : null);
                                      if (!opening) setRewindSteerText("");
                                      else window.requestAnimationFrame(() => rewindInputRef.current?.focus());
                                    }}
                                  >
                                    {rewindOrdinal === cp.ordinal ? "Cancel" : "Request restore"}
                                  </button>
                                )}
                                <span className="mono text-[10.5px] text-[var(--fg-subtle)]">
                                  {formatRelativeAge(cp.capturedAt)}
                                </span>
                              </div>
                            </div>
                            {cp.files.length > 0 && (
                              <div className="mono flex flex-wrap gap-1 pt-0.5 pl-4 text-[10.5px] text-[var(--fg-muted)]">
                                {visibleFiles.map((f) => (
                                  <span
                                    key={f}
                                    title={f}
                                    className="rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5"
                                  >
                                    {f.split("/").pop()}
                                  </span>
                                ))}
                                {cp.files.length > 8 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedCpFiles((prev) => ({ ...prev, [cp.id]: !prev[cp.id] }))
                                    }
                                    className="rounded border border-[var(--border)] bg-[var(--surface)] px-1.5 py-0.5 text-[var(--accent)] hover:underline"
                                  >
                                    {showAllFiles ? "Show fewer" : `+${cp.files.length - 8} more`}
                                  </button>
                                )}
                              </div>
                            )}
                            {rewindOrdinal === cp.ordinal && (
                              <div className="mt-1 flex items-center gap-1.5 pl-4">
                                <input
                                  ref={rewindInputRef}
                                  type="text"
                                  className="tb-input h-7 flex-1 text-[12px]"
                                  placeholder={`Ask agent to restore checkpoint #${cp.ordinal} (isolated worktree)…`}
                                  value={rewindSteerText}
                                  disabled={sendingRewind}
                                  onChange={(e) => setRewindSteerText(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Escape") {
                                      setRewindOrdinal(null);
                                      setRewindSteerText("");
                                    } else if (e.key === "Enter") {
                                      void submitRestore();
                                    }
                                  }}
                                />
                                <button
                                  type="button"
                                  className="tb-btn tb-btn-sm tb-btn-primary"
                                  disabled={!rewindSteerText.trim() || sendingRewind}
                                  onClick={() => void submitRestore()}
                                >
                                  {sendingRewind ? "Sending…" : "Send"}
                                </button>
                              </div>
                            )}
                          </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Sub-agents tree */}
                  {traceData && traceData.subagents.length > 0 && (
                    <div>
                      <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-[var(--fg-muted)]">
                        <span>Sub-agents</span>
                        <span className="mono">{traceData.subagents.length}</span>
                      </div>
                      <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--surface-2)]">
                        {traceData.subagents.map((sub) => (
                          <div key={sub.id} className="flex items-center justify-between gap-2 px-3 py-2 text-[12px]">
                            <span className="inline-flex min-w-0 items-center gap-2">
                              <span
                                className={`tb-dot ${sub.status === "running" ? "tb-dot-accent" : "tb-dot-ok"}`}
                              />
                              <span className="truncate font-medium text-[var(--fg)]">{sub.label}</span>
                            </span>
                            <span className="mono shrink-0 text-[10.5px] text-[var(--fg-subtle)]">
                              {sub.provider || sub.status}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )
            ) : (
              <>
                {agentNeedsAction(selected) && (
                  <div className="rounded-xl border border-[var(--warn-border)] bg-[var(--card-elevated)] p-3.5 text-[12.5px]">
                    <div className="flex items-center gap-1.5 font-semibold text-[var(--warn)]">
                      <AlertIcon size={13} />
                      <span>{selected.status === "blocked" ? "Approval needed" : "Board item needs you"}</span>
                    </div>
                    <div className="mt-1 text-[var(--fg-muted)]">
                      {selected.status === "blocked" ? selected.activity : linkedThread?.title}
                    </div>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      {linkedThread && (
                        <button
                          type="button"
                          className="tb-btn tb-btn-sm tb-btn-primary"
                          onClick={() => onOpenThread(linkedThread.id)}
                        >
                          Review in Board
                        </button>
                      )}
                      {selected.jump?.url && (
                        <a href={selected.jump.url} className="tb-btn tb-btn-sm">
                          <span>{openLabelForAgent(selected)}</span>
                          <ExternalIcon size={12} />
                        </a>
                      )}
                    </div>
                  </div>
                )}

                <div>
                  <div className="mb-1.5 flex items-center justify-between text-[11.5px] font-medium text-[var(--fg-muted)]">
                    <span>
                      {selected.kind === "t3" || selected.kind === "grok"
                        ? "Latest reply"
                        : "Live terminal output"}
                    </span>
                    <span className="mono">{formatRelativeAge(selected.sinceMs)}</span>
                  </div>
                  {selected.kind === "t3" || selected.kind === "grok" ? (
                    <div className="max-h-[340px] min-h-[120px] overflow-auto rounded-lg border border-[var(--border)] bg-[var(--surface-2)] p-3 text-[12.5px]">
                      {peekText ? (
                        <MarkdownProse text={peekText} onOpenLightbox={() => {}} />
                      ) : (
                        <span className="text-[var(--fg-subtle)]">
                          No recent reply captured yet. Click Peek output to fetch the latest turn.
                        </span>
                      )}
                    </div>
                  ) : (
                    <pre className="mono max-h-[320px] min-h-[140px] overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--border)] bg-[var(--code-bg)] p-3 text-[12px] leading-relaxed text-[var(--fg)]">
                      {peekText || "No recent output captured yet. Click Peek output to fetch live lines."}
                    </pre>
                  )}
                </div>
              </>
            )}
          </div>

          {sendPluginForAgent(selected) && (
            <div className="border-t border-[var(--border)] p-3.5">
              <div className="rounded-xl border border-[var(--border-strong)] bg-[var(--card-elevated)] p-2.5">
                <textarea
                  ref={promptInputRef}
                  rows={2}
                  disabled={readOnly || sending}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  placeholder={
                    readOnly
                      ? "Read-only session"
                      : `Send prompt to "${selected.name}" (${selected.kindLabel} on ${selected.host})…`
                  }
                  className="w-full resize-none bg-transparent text-[13px] text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)]"
                />
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="mono text-[11px] text-[var(--fg-subtle)]">{selected.host}</span>
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center gap-1 text-[10px] text-[var(--fg-subtle)]">
                      {sendKeyParts.map((part) => (
                        <kbd
                          key={part}
                          className="mono rounded border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 leading-none text-[var(--fg-muted)]"
                        >
                          {part}
                        </kbd>
                      ))}
                    </span>
                    <button
                      type="button"
                      className="tb-btn tb-btn-sm tb-btn-primary"
                      disabled={readOnly || sending || !prompt.trim()}
                      onClick={() => void handleSend()}
                    >
                      <span>{sending ? "Sending…" : "Send"}</span>
                      <SendIcon size={11} />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </aside>
  );

  if (mode === "flows") {
    const cardW = flowCardW;
    const canvasW = flowCanvasW;
    const rootW = 272;
    const rootX = (canvasW - rootW) / 2;
    const rootY = 20;
    const rootH = 88;
    const machineW = flowMachineW;
    const machineY = 152;
    const machineH = 54;
    const rowY = flowLayout.sessionRowY;
    const rootCenterX = rootX + rootW / 2;
    const rootBottomY = rootY + rootH;
    const bus1Y = rootBottomY + 24;
    const machineBottomY = machineY + machineH;
    const bus2Y = machineBottomY + 22;

    const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      // Allow left-click or middle-click drag anywhere on the canvas (except controls/links/inputs).
      // IMPORTANT: Do NOT call setPointerCapture on pointerdown — capturing early steals clicks from child <button>s!
      if (e.button !== 0 && e.button !== 1) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("a, input, textarea, select, [data-canvas-control]")) return;
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: pan.x,
        originY: pan.y,
        moved: false,
      };
    };

    const handleCanvasPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) > 5) {
        drag.moved = true;
        setIsPanning(true);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // ignore if pointer already released
        }
      }
      if (drag.moved) {
        setPan({ x: drag.originX + dx, y: drag.originY + dy });
      }
    };

    const handleCanvasPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      if (drag.moved) {
        suppressNextClickRef.current = true;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 0);
      }
      dragRef.current = null;
      setIsPanning(false);
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    };

    const renderFlowSessionContent = (agent: AgentItem) => {
      const meta = statusMeta(agent);
      const isSel = selected?.id === agent.id;
      const isNeeds = agentNeedsAction(agent);
      const isRecessed = agent.status === "done" || agent.status === "idle";
      const liveSubs = childMap.get(agent.id) ?? [];
      const liveSubNames = new Set(liveSubs.map((s) => s.name.trim().toLowerCase()));
      const extraGraphSubs = (agent.graph ?? []).filter(
        (g) => !liveSubNames.has(g.label.trim().toLowerCase()),
      );
      type SubEntry =
        | { kind: "live"; agent: AgentItem; active: boolean; grandchildren: AgentItem[] }
        | {
            kind: "graph";
            id: string;
            label: string;
            status: string;
            active: boolean;
            detail?: string;
            agentId?: string;
            jumpUrl?: string;
          };
      const mergedSubs: SubEntry[] = [
        ...liveSubs.map((sub) => ({
          kind: "live" as const,
          agent: sub,
          active: sub.status === "working" || sub.status === "blocked",
          grandchildren: childMap.get(sub.id) ?? [],
        })),
        ...extraGraphSubs.map((g) => ({
          kind: "graph" as const,
          id: g.id,
          label: g.label,
          status: g.status,
          active: g.status === "working" || g.status === "blocked",
          detail: g.detail,
          agentId: g.agentId,
          jumpUrl: g.jumpUrl,
        })),
      ].sort((a, b) => Number(b.active) - Number(a.active));

      const activeSubCount = mergedSubs.filter((s) => s.active).length;
      const collapsedLimit = Math.max(3, activeSubCount);
      const isSubsExpanded = Boolean(expandedFlowSubs[agent.id]);
      const visibleSubs = isSubsExpanded ? mergedSubs : mergedSubs.slice(0, collapsedLimit);
      const hiddenSubCount = Math.max(0, mergedSubs.length - visibleSubs.length);

      const linked = agent.jump?.sessionId ? threadBySessionId.get(agent.jump.sessionId) : null;
      const subtitleText =
        agent.status === "review" && agent.activity === "Waiting for your response"
          ? "Turn complete · ready for next prompt"
          : agent.activity;
      const footerLeft = `${agent.host} · ${agent.usageModel || agent.kind}`;
      const agentProvider = resolveProviderId({
        model: agent.usageModel,
        kind: agent.kind,
        kindLabel: agent.kindLabel,
        actor: agent.name,
      });

      return (
        <div
          className={`flex w-full flex-col gap-2.5 transition-opacity duration-150 ${
            isRecessed && !isSel ? "opacity-55 hover:opacity-100" : "opacity-100"
          }`}
        >
          <button
            type="button"
            onClick={() => onSelectAgent(agent.id)}
            onDoubleClick={() => {
              if (agent.jump?.url) window.open(agent.jump.url, "_self");
            }}
            title={
              agent.jump?.url
                ? "Click to inspect · Double-click to open natively"
                : "Click to inspect in right panel"
            }
            className={`tb-card w-full cursor-pointer rounded-[14px] px-4 py-4 text-left shadow-[0_8px_24px_rgba(0,0,0,0.28)] transition hover:border-[var(--border-strong)] ${
              isNeeds
                ? "border-[var(--warn-border)] shadow-[0_0_0_1px_rgba(245,158,11,0.18)]"
                : isSel
                  ? "border-[var(--border-strong)] bg-[var(--surface-hover)]"
                  : ""
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex min-w-0 items-center gap-2">
                {agentProvider && <ProviderBadge provider={agentProvider} size={22} />}
                <span className="truncate text-[14px] font-semibold text-[var(--fg)]">{agent.name}</span>
              </span>
              <span className={`${meta.badgeClass} shrink-0 text-[10.5px]`}>
                {agent.status === "working" && <SpinnerIcon size={10} />}
                {meta.label}
              </span>
            </div>

            <div className="mt-1.5 line-clamp-2 text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
              {subtitleText}
            </div>

            <div className="mono mt-3 flex items-center justify-between border-t border-[var(--border)] pt-2.5 text-[11px] text-[var(--fg-subtle)]">
              <span className="truncate">{footerLeft}</span>
              <span className="shrink-0 pl-2">{formatRelativeAge(agent.sinceMs)}</span>
            </div>
          </button>

          {/* Docked Actionable Decision Card beneath Needs-You nodes */}
          {isNeeds && (linked || agent.jump?.url) && (
            <div className="rounded-[10px] border border-[var(--warn-border)] bg-[var(--surface)] p-3">
              <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--warn)]">
                <AlertIcon size={12} />
                <span>Action required</span>
              </div>
              {linked && (
                <div className="mt-1 line-clamp-1 text-[12px] text-[var(--fg-muted)]">{linked.title}</div>
              )}
              <div className="mt-2.5 flex items-center gap-2">
                {linked && (
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm tb-btn-primary"
                    onClick={() => onOpenThread(linked.id)}
                  >
                    Review &amp; approve
                  </button>
                )}
                {agent.jump?.url && (
                  <a href={agent.jump.url} className="tb-btn tb-btn-sm">
                    {openLabelForAgent(agent, true)}
                  </a>
                )}
              </div>
            </div>
          )}

          {/* Non-blocking Linked Board Thread pill */}
          {!isNeeds && linked && (
            <button
              type="button"
              onClick={() => onOpenThread(linked.id)}
              className="rounded-[10px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-left transition hover:border-[var(--border-strong)]"
            >
              <div className="text-[11px] font-medium text-[var(--accent)]">Board thread</div>
              <div className="mt-0.5 truncate text-[12px] text-[var(--fg)]">{linked.title}</div>
            </button>
          )}

          {/* Expandable Sub-Agent & Child Session Tree */}
          {mergedSubs.length > 0 && (
            <div
              data-canvas-control="true"
              className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)]"
            >
              <div
                data-flow-scroll="true"
                className={`divide-y divide-[var(--border)] ${
                  isSubsExpanded ? "max-h-[260px] overflow-y-auto" : ""
                }`}
              >
                {visibleSubs.map((entry) => {
                  if (entry.kind === "live") {
                    const sub = entry.agent;
                    const crossHost =
                      sub.host && agent.host && sub.host.toLowerCase() !== agent.host.toLowerCase();
                    const subLiveProvider = resolveProviderId({
                      model: sub.usageModel,
                      kind: sub.kind,
                      kindLabel: sub.kindLabel,
                      actor: sub.name,
                    });
                    return (
                      <div key={sub.id}>
                        <button
                          type="button"
                          onClick={() => onSelectAgent(sub.id)}
                          className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[12px] hover:bg-[var(--surface-hover)] ${
                            selected?.id === sub.id ? "bg-[var(--surface-hover)]" : ""
                          }`}
                        >
                          <span className="inline-flex min-w-0 items-center gap-2">
                            <span
                              className={`tb-dot shrink-0 ${
                                sub.status === "blocked"
                                  ? "tb-dot-warn"
                                  : sub.status === "working"
                                    ? "tb-dot-accent"
                                    : "tb-dot-ok"
                              }`}
                            />
                            {subLiveProvider && (
                              <span style={{ color: PROVIDER_META[subLiveProvider].fg }} className="shrink-0">
                                <ProviderGlyph provider={subLiveProvider} size={12} />
                              </span>
                            )}
                            <span className="truncate font-medium text-[var(--fg)]">{sub.name}</span>
                          </span>
                          <span className="mono flex shrink-0 items-center gap-1.5 text-[10.5px] text-[var(--fg-muted)]">
                            {crossHost && (
                              <span className="rounded border border-[var(--border)] bg-[var(--surface-2)] px-1 text-[9.5px] text-[var(--fg-subtle)]">
                                {sub.host}
                              </span>
                            )}
                            <span>{sub.statusLabel}</span>
                          </span>
                        </button>
                        {entry.grandchildren.length > 0 && (
                          <div className="border-t border-[var(--border)]/60 bg-[var(--surface-2)]/40 pl-4">
                            {entry.grandchildren.map((gc) => (
                              <button
                                key={gc.id}
                                type="button"
                                onClick={() => onSelectAgent(gc.id)}
                                className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[11.5px] hover:bg-[var(--surface-hover)]"
                              >
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                  <span className="text-[var(--fg-subtle)]">↳</span>
                                  <span
                                    className={`tb-dot shrink-0 ${
                                      gc.status === "working" ? "tb-dot-accent" : "tb-dot-ok"
                                    }`}
                                  />
                                  <span className="truncate text-[var(--fg-muted)]">{gc.name}</span>
                                </span>
                                <span className="mono shrink-0 text-[10px] text-[var(--fg-subtle)]">
                                  {gc.statusLabel}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  }
                  const knownSubAgent = entry.agentId
                    ? [...agents, ...recentAgents].find((a) => a.id === entry.agentId)
                    : undefined;
                  const canSelectSub = Boolean(knownSubAgent);
                  const canJumpSub = Boolean(entry.jumpUrl);
                  const subGraphProvider = resolveProviderId({
                    model: knownSubAgent?.usageModel,
                    kind: knownSubAgent?.kind,
                    detail: entry.detail,
                    actor: entry.label,
                  });
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => {
                        if (knownSubAgent) {
                          onSelectAgent(knownSubAgent.id);
                        } else if (entry.jumpUrl) {
                          window.open(entry.jumpUrl, "_self");
                        } else {
                          onSelectAgent(agent.id);
                          if (agent.kind === "t3") setInspectorTab("activity");
                        }
                      }}
                      title={
                        canSelectSub
                          ? "Inspect sub-agent in right panel"
                          : canJumpSub
                            ? "Open sub-agent thread"
                            : "Inspect parent activity trace"
                      }
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[12px] transition hover:bg-[var(--surface-hover)] ${
                        knownSubAgent && selected?.id === knownSubAgent.id ? "bg-[var(--surface-hover)]" : ""
                      }`}
                    >
                      <span className="inline-flex min-w-0 items-center gap-2">
                        <span
                          className={`tb-dot shrink-0 ${
                            entry.status === "blocked"
                              ? "tb-dot-warn"
                              : entry.status === "working"
                                ? "tb-dot-accent"
                                : "tb-dot-ok"
                          }`}
                        />
                        {subGraphProvider && (
                          <span style={{ color: PROVIDER_META[subGraphProvider].fg }} className="shrink-0">
                            <ProviderGlyph provider={subGraphProvider} size={12} />
                          </span>
                        )}
                        <span className="truncate text-[var(--fg)]">{entry.label}</span>
                      </span>
                      <span className="mono inline-flex shrink-0 items-center gap-1 text-[10.5px] text-[var(--fg-subtle)]">
                        <span>{entry.status}</span>
                        {canJumpSub && !canSelectSub && <ExternalIcon size={10} />}
                      </span>
                    </button>
                  );
                })}
              </div>
              {mergedSubs.length > collapsedLimit && (
                <button
                  type="button"
                  onClick={() => setExpandedFlowSubs((prev) => ({ ...prev, [agent.id]: !isSubsExpanded }))}
                  className="flex w-full items-center justify-between border-t border-[var(--border)] bg-[var(--surface-2)]/70 px-3 py-1.5 text-[11px] font-medium text-[var(--fg-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                >
                  <span>
                    {isSubsExpanded ? "Show fewer" : `+${hiddenSubCount} more (${mergedSubs.length} total)`}
                  </span>
                  <span>{isSubsExpanded ? "▴" : "▾"}</span>
                </button>
              )}
            </div>
          )}
        </div>
      );
    };

    return (
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1fr)_360px]">
        {/* Primary Interactive Pan/Zoom Dot-Grid Flow Canvas */}
        <section className="tb-panel relative flex min-h-0 flex-col">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <FlowIcon size={15} className="text-[var(--fg-muted)]" />
              <span className="text-[13.5px] font-semibold text-[var(--fg)]">Agent Flows</span>
              <span className="tb-badge mono">
                {allLeadAgents.length} {allLeadAgents.length === 1 ? "flow" : "flows"}
              </span>
              {flowLayout.autoScopedToActive && (
                <span className="text-[11px] text-[var(--fg-subtle)]">showing active</span>
              )}
              {flowLayout.autoGroupedByProject && (
                <span className="text-[11px] text-[var(--fg-subtle)]">grouped by project</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Focus scope selector: Active / Needs you / All */}
              <div className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--bg)] p-0.5 text-[11.5px]">
                {(
                  [
                    { id: "active" as const, label: "Active" },
                    { id: "needs" as const, label: waiting.length > 0 ? `Needs you (${waiting.length})` : "Needs you" },
                    { id: "all" as const, label: "All" },
                  ] as const
                ).map((item) => {
                  const active = flowLayout.effectiveScope === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFlowScopeOverride(item.id)}
                      className={`rounded-md px-2 py-0.5 font-medium transition ${
                        active
                          ? "bg-[var(--surface-hover)] text-[var(--fg)]"
                          : "text-[var(--fg-muted)] hover:text-[var(--fg)]"
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>

              {/* Group-by selector: All flows (direct) / By project */}
              <div className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--bg)] p-0.5 text-[11.5px]">
                {(
                  [
                    { id: "flat" as const, label: "All flows" },
                    { id: "project" as const, label: "By project" },
                  ] as const
                ).map((item) => {
                  const active = flowGroupBy === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setFlowGroupBy(item.id)}
                      className={`rounded-md px-2 py-0.5 font-medium transition ${
                        active
                          ? "bg-[var(--surface-hover)] text-[var(--fg)]"
                          : "text-[var(--fg-muted)] hover:text-[var(--fg)]"
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </header>

          <div
            ref={viewportRef}
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={handleCanvasPointerUp}
            onPointerCancel={handleCanvasPointerUp}
            onClickCapture={(e) => {
              if (suppressNextClickRef.current) {
                e.preventDefault();
                e.stopPropagation();
              }
            }}
            style={{
              backgroundPosition: `${pan.x}px ${pan.y}px`,
              touchAction: "none",
            }}
            className={`tb-dot-grid relative min-h-0 flex-1 overflow-hidden select-none ${
              isPanning ? "cursor-grabbing" : "cursor-grab"
            }`}
          >
            {flowLayout.groups.length === 0 ? (
              <div className="flex h-full min-h-[360px] flex-col items-center justify-center gap-2 text-center">
                <div className="text-[14px] font-medium text-[var(--fg)]">
                  {leadAgents.length === 0
                    ? "No active agents running"
                    : flowLayout.effectiveScope === "needs"
                      ? "No sessions waiting on you"
                      : "No active sessions right now"}
                </div>
                <div className="text-[12.5px] text-[var(--fg-muted)]">
                  {leadAgents.length === 0
                    ? "Start a T3 thread from any Board task to watch live orchestration flows here."
                    : `${leadAgents.length} ready/idle ${leadAgents.length === 1 ? "session is" : "sessions are"} available in All.`}
                </div>
                {leadAgents.length > 0 && flowLayout.effectiveScope !== "all" && (
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm mt-1"
                    onClick={() => setFlowScopeOverride("all")}
                  >
                    Show all {leadAgents.length} sessions
                  </button>
                )}
              </div>
            ) : (
              <div
                style={{
                  width: canvasW,
                  minHeight: flowCanvasH,
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                  transformOrigin: "0 0",
                }}
                className="relative will-change-transform"
              >
                {/* SVG Orthogonal Connector Layer: Direct Hub -> Flows, OR Hub -> Projects -> Flows */}
                <svg
                  width={canvasW}
                  height={rowY + 24}
                  className="pointer-events-none absolute left-0 top-0"
                >
                  {flowLayout.directSessionsMode ? (
                    flowLayout.groups.flatMap((group) =>
                      [...group.sessions]
                        .sort((a, b) => {
                          const rank = (ag: AgentItem) =>
                            agentNeedsAction(ag) ? 2 : ag.status === "working" ? 1 : 0;
                          return rank(a.agent) - rank(b.agent);
                        })
                        .map(({ agent, centerX }) => {
                          const meta = statusMeta(agent);
                          const isNeeds = agentNeedsAction(agent);
                          const isWorking = agent.status === "working";
                          const strokeColor = isNeeds
                            ? "var(--warn)"
                            : isWorking
                              ? meta.edgeColor
                              : "var(--border-strong)";
                          const strokeOpacity = isNeeds || isWorking ? 0.85 : 0.45;
                          const strokeWidth = isNeeds || isWorking ? 1.6 : 1.2;
                          const d = `M ${rootCenterX} ${rootBottomY} L ${rootCenterX} ${bus1Y} L ${centerX} ${bus1Y} L ${centerX} ${rowY}`;
                          return (
                            <g key={`direct-${agent.id}`}>
                              <path
                                d={d}
                                fill="none"
                                stroke={strokeColor}
                                strokeOpacity={strokeOpacity}
                                strokeWidth={strokeWidth}
                                strokeDasharray={isNeeds ? "5 4" : undefined}
                              />
                              <circle
                                cx={centerX}
                                cy={rowY}
                                r={3.5}
                                fill={isNeeds ? "var(--warn)" : isWorking ? meta.edgeColor : "var(--fg-subtle)"}
                              />
                            </g>
                          );
                        }),
                    )
                  ) : (
                    <>
                      {/* Tier 0 -> Tier 1: Hub to each Project group (+ optional collapsed summary group) */}
                      {[...flowLayout.groups]
                        .sort((a, b) => {
                          const rank = (g: (typeof flowLayout.groups)[number]) =>
                            g.needsCount > 0 ? 2 : g.workingCount > 0 ? 1 : 0;
                          return rank(a) - rank(b);
                        })
                        .map((group) => {
                          const hasNeeds = group.needsCount > 0;
                          const hasWorking = group.workingCount > 0;
                          const strokeColor = hasNeeds
                            ? "var(--warn)"
                            : hasWorking
                              ? "var(--accent)"
                              : "var(--border-strong)";
                          const strokeOpacity = hasNeeds || hasWorking ? 0.85 : 0.45;
                          const strokeWidth = hasNeeds || hasWorking ? 1.6 : 1.2;
                          const d = `M ${rootCenterX} ${rootBottomY} L ${rootCenterX} ${bus1Y} L ${group.machineCenterX} ${bus1Y} L ${group.machineCenterX} ${machineY}`;
                          return (
                            <g key={`hub-${group.key}`}>
                              <path
                                d={d}
                                fill="none"
                                stroke={strokeColor}
                                strokeOpacity={strokeOpacity}
                                strokeWidth={strokeWidth}
                                strokeDasharray={hasNeeds ? "5 4" : undefined}
                              />
                              <circle
                                cx={group.machineCenterX}
                                cy={machineY}
                                r={3.5}
                                fill={hasNeeds ? "var(--warn)" : hasWorking ? "var(--accent)" : "var(--fg-subtle)"}
                              />
                            </g>
                          );
                        })}

                      {flowLayout.collapsedGroupsSummary && (
                        <g key="hub-collapsed-groups">
                          <path
                            d={`M ${rootCenterX} ${rootBottomY} L ${rootCenterX} ${bus1Y} L ${flowLayout.collapsedGroupsSummary.machineCenterX} ${bus1Y} L ${flowLayout.collapsedGroupsSummary.machineCenterX} ${machineY}`}
                            fill="none"
                            stroke="var(--border-strong)"
                            strokeOpacity={0.45}
                            strokeWidth={1.2}
                          />
                          <circle
                            cx={flowLayout.collapsedGroupsSummary.machineCenterX}
                            cy={machineY}
                            r={3.5}
                            fill="var(--fg-subtle)"
                          />
                        </g>
                      )}

                      {/* Tier 1 -> Tier 2: Horizontal fan-out OR single clean elbow into vertical left spine */}
                      {flowLayout.groups.flatMap((group) => {
                        if (group.layoutMode === "vertical") {
                          const spineX = group.groupLeft + 10;
                          const hasNeeds = group.needsCount > 0;
                          const hasWorking = group.workingCount > 0;
                          const strokeColor = hasNeeds
                            ? "var(--warn)"
                            : hasWorking
                              ? "var(--accent)"
                              : "var(--border-strong)";
                          const strokeOpacity = hasNeeds || hasWorking ? 0.8 : 0.45;
                          const elbowY = machineBottomY + 18;
                          return [
                            <path
                              key={`v-elbow-${group.key}`}
                              d={`M ${group.machineCenterX} ${machineBottomY} L ${group.machineCenterX} ${elbowY} L ${spineX} ${elbowY} L ${spineX} ${rowY}`}
                              fill="none"
                              stroke={strokeColor}
                              strokeOpacity={strokeOpacity}
                              strokeWidth={1.4}
                            />,
                          ];
                        }
                        return [...group.sessions]
                          .sort((a, b) => {
                            const rank = (ag: AgentItem) =>
                              agentNeedsAction(ag) ? 2 : ag.status === "working" ? 1 : 0;
                            return rank(a.agent) - rank(b.agent);
                          })
                          .map(({ agent, centerX }) => {
                            const meta = statusMeta(agent);
                            const isNeeds = agentNeedsAction(agent);
                            const isWorking = agent.status === "working";
                            const strokeColor = isNeeds
                              ? "var(--warn)"
                              : isWorking
                                ? meta.edgeColor
                                : "var(--border-strong)";
                            const strokeOpacity = isNeeds || isWorking ? 0.85 : 0.45;
                            const strokeWidth = isNeeds || isWorking ? 1.6 : 1.2;
                            const d = `M ${group.machineCenterX} ${machineBottomY} L ${group.machineCenterX} ${bus2Y} L ${centerX} ${bus2Y} L ${centerX} ${rowY}`;
                            return (
                              <g key={`sess-${agent.id}`}>
                                <path
                                  d={d}
                                  fill="none"
                                  stroke={strokeColor}
                                  strokeOpacity={strokeOpacity}
                                  strokeWidth={strokeWidth}
                                  strokeDasharray={isNeeds ? "5 4" : undefined}
                                />
                                <circle
                                  cx={centerX}
                                  cy={rowY}
                                  r={3.5}
                                  fill={isNeeds ? "var(--warn)" : isWorking ? meta.edgeColor : "var(--fg-subtle)"}
                                />
                              </g>
                            );
                          });
                      })}
                    </>
                  )}
                </svg>

                {/* Root Hub Orchestrator Card */}
                <div
                  style={{ left: rootX, top: rootY, width: rootW }}
                  className="tb-card absolute rounded-[14px] px-4 py-3 shadow-[0_8px_24px_rgba(0,0,0,0.3)]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13.5px] font-semibold text-[var(--fg)]">Hub · {hubHost}</span>
                    <span className="tb-badge tb-badge-ok">
                      <span className="tb-dot tb-dot-ok" />
                      Live
                    </span>
                  </div>
                  <div className="mt-1 text-[12px] text-[var(--fg-muted)]">
                    Orchestrating {allLeadAgents.length} {allLeadAgents.length === 1 ? "flow" : "flows"}
                    {agents.length > allLeadAgents.length
                      ? ` · ${agents.length - allLeadAgents.length} live sub-agents`
                      : ""}
                  </div>
                  <div className="mono mt-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--fg-subtle)]">
                    <span>{allLeadAgents.filter((a) => a.status === "working").length} working</span>
                    <span>·</span>
                    <span>{allLeadAgents.filter(agentNeedsAction).length} waiting</span>
                  </div>
                </div>

                {/* Tier 1: Project Group Cards (only in Project / large-swarm mode) */}
                {!flowLayout.directSessionsMode &&
                  flowLayout.groups.map((group) => (
                    <button
                      key={`group-${group.key}`}
                      type="button"
                      onClick={() => {
                        const first = group.sessions[0]?.agent;
                        if (first) onSelectAgent(first.id);
                      }}
                      title={`Focus ${group.label}`}
                      style={{
                        left: group.machineCenterX - machineW / 2,
                        top: machineY,
                        width: machineW,
                        height: machineH,
                      }}
                      className={`tb-card absolute flex cursor-pointer items-center justify-between gap-2 rounded-[12px] px-3.5 py-2.5 text-left shadow-[0_6px_18px_rgba(0,0,0,0.22)] transition hover:border-[var(--border-strong)] ${
                        group.needsCount > 0 ? "border-[var(--warn-border)]" : ""
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`tb-dot shrink-0 ${
                              group.needsCount > 0
                                ? "tb-dot-warn"
                                : group.workingCount > 0
                                  ? "tb-dot-accent"
                                  : group.online
                                    ? "tb-dot-ok"
                                    : "tb-dot-muted"
                            }`}
                          />
                          <span className="mono truncate text-[12.5px] font-semibold text-[var(--fg)]">
                            {group.label}
                          </span>
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-[var(--fg-muted)]">{group.subtitle}</div>
                      </div>
                      {group.needsCount > 0 ? (
                        <span className="tb-badge tb-badge-warn shrink-0 text-[10px]">
                          {group.needsCount} waiting
                        </span>
                      ) : group.workingCount > 0 ? (
                        <span className="tb-badge tb-badge-accent shrink-0 text-[10px]">
                          {group.workingCount} active
                        </span>
                      ) : (
                        <span className="tb-badge shrink-0 text-[10px]">Ready</span>
                      )}
                    </button>
                  ))}

                {/* Optional Collapsed Groups Summary Card (when >6 projects exist) */}
                {!flowLayout.directSessionsMode && flowLayout.collapsedGroupsSummary && (
                  <div
                    data-canvas-control="true"
                    style={{
                      left: flowLayout.collapsedGroupsSummary.groupLeft,
                      top: machineY,
                      width: flowLayout.collapsedGroupsSummary.groupW,
                    }}
                    className="tb-card absolute rounded-[12px] border-dashed px-3.5 py-3 shadow-[0_6px_18px_rgba(0,0,0,0.2)]"
                  >
                    <div className="text-[12.5px] font-semibold text-[var(--fg)]">
                      +{flowLayout.collapsedGroupsSummary.hiddenGroupCount} more projects
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                      {flowLayout.collapsedGroupsSummary.hiddenSessionCount} sessions
                      {flowLayout.collapsedGroupsSummary.hiddenWorkingCount > 0
                        ? ` · ${flowLayout.collapsedGroupsSummary.hiddenWorkingCount} working`
                        : ""}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1">
                      {flowLayout.collapsedGroupsSummary.topGroups.map((tg) => (
                        <span key={tg.label} className="tb-badge mono text-[10px]">
                          {tg.label} ({tg.count})
                        </span>
                      ))}
                    </div>
                    <div className="mt-2.5 flex items-center gap-1.5">
                      <button
                        type="button"
                        className="tb-btn tb-btn-sm"
                        onClick={() => setShowAllFlowGroups(true)}
                      >
                        Show all
                      </button>
                      <button
                        type="button"
                        className="tb-btn tb-btn-sm"
                        onClick={() => {
                          setHostFilter("all");
                          onSwitchMode("fleet");
                        }}
                      >
                        Fleet →
                      </button>
                    </div>
                  </div>
                )}

                {/* Tier 2 & 3: Horizontal Sessions OR Vertical Spine Columns + Overflow Cluster Cards */}
                {flowLayout.groups.map((group) => {
                  if (group.layoutMode === "horizontal") {
                    return group.sessions.map(({ agent, left }) => (
                      <div
                        key={agent.id}
                        style={{ left, top: rowY, width: cardW }}
                        className="absolute"
                      >
                        {renderFlowSessionContent(agent)}
                      </div>
                    ));
                  }

                  // Vertical Spine Column: CSS flex stack guarantees 0px overlap even when sub-agents expand
                  const isGroupExpanded = Boolean(expandedFlowGroups[group.key]);
                  const hasOverflow = Boolean(group.overflow);
                  const totalRows = group.sessions.length + (hasOverflow || isGroupExpanded ? 1 : 0);
                  const spineTone =
                    group.needsCount > 0
                      ? "bg-[var(--warn)]/65"
                      : group.workingCount > 0
                        ? "bg-[var(--accent)]/65"
                        : "bg-[var(--border-strong)]/60";

                  return (
                    <div
                      key={`vcol-${group.key}`}
                      style={{ left: group.groupLeft, top: rowY, width: group.groupW }}
                      className="absolute flex flex-col gap-3 pl-[24px]"
                    >
                      {group.sessions.map(({ agent }, idx) => {
                        const isLast = idx === totalRows - 1;
                        const isNeeds = agentNeedsAction(agent);
                        const isWorking = agent.status === "working";
                        const dotTone = isNeeds
                          ? "bg-[var(--warn)]"
                          : isWorking
                            ? "bg-[var(--accent)]"
                            : "bg-[var(--fg-subtle)]";
                        return (
                          <div key={agent.id} className="relative">
                            {/* Vertical spine segment aligned to exact spineX (groupLeft + 10) */}
                            <span
                              aria-hidden="true"
                              className={`pointer-events-none absolute -left-[14px] w-[1.5px] ${spineTone} ${
                                idx === 0 ? "top-0" : "-top-3"
                              } ${isLast ? "h-[29px]" : "bottom-0"}`}
                            />
                            {/* Horizontal branch tick + terminal dot */}
                            <span
                              aria-hidden="true"
                              className={`pointer-events-none absolute -left-[14px] top-[28px] h-[1.5px] w-[14px] ${spineTone}`}
                            />
                            <span
                              aria-hidden="true"
                              className={`pointer-events-none absolute -left-[3.5px] top-[25px] h-[7px] w-[7px] rounded-full ${dotTone}`}
                            />
                            {renderFlowSessionContent(agent)}
                          </div>
                        );
                      })}

                      {(group.overflow || isGroupExpanded) && (
                        <div className="relative" data-canvas-control="true">
                          <span
                            aria-hidden="true"
                            className={`pointer-events-none absolute -left-[14px] -top-3 h-[41px] w-[1.5px] ${spineTone}`}
                          />
                          <span
                            aria-hidden="true"
                            className={`pointer-events-none absolute -left-[14px] top-[28px] h-[1.5px] w-[14px] ${spineTone}`}
                          />
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute -left-[3.5px] top-[25px] h-[7px] w-[7px] rounded-full bg-[var(--fg-subtle)]"
                          />
                          <div className="tb-card rounded-[12px] border-dashed px-3.5 py-3">
                            {group.overflow ? (
                              <>
                                <div className="text-[12.5px] font-semibold text-[var(--fg)]">
                                  +{group.overflow.totalHidden} more{" "}
                                  {group.overflow.totalHidden === 1 ? "session" : "sessions"}
                                </div>
                                <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                                  {[
                                    group.overflow.needsHidden > 0
                                      ? `${group.overflow.needsHidden} waiting`
                                      : null,
                                    group.overflow.workingHidden > 0
                                      ? `${group.overflow.workingHidden} working`
                                      : null,
                                    group.overflow.readyHidden > 0
                                      ? `${group.overflow.readyHidden} ready`
                                      : null,
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </div>
                                {group.overflow.breakdown.length > 0 && (
                                  <div className="mt-2 flex flex-wrap gap-1">
                                    {group.overflow.breakdown.map((b) => (
                                      <span key={b.label} className="tb-badge mono text-[10px]">
                                        {b.label} · {b.count}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </>
                            ) : (
                              <div className="text-[12px] text-[var(--fg-muted)]">
                                Showing all {group.sessions.length} sessions in {group.label}
                              </div>
                            )}

                            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                              {group.canExpandMore && (
                                <button
                                  type="button"
                                  className="tb-btn tb-btn-sm"
                                  onClick={() =>
                                    setExpandedFlowGroups((prev) => ({ ...prev, [group.key]: true }))
                                  }
                                >
                                  Expand
                                </button>
                              )}
                              {isGroupExpanded && (
                                <button
                                  type="button"
                                  className="tb-btn tb-btn-sm"
                                  onClick={() =>
                                    setExpandedFlowGroups((prev) => ({ ...prev, [group.key]: false }))
                                  }
                                >
                                  Collapse
                                </button>
                              )}
                              <button
                                type="button"
                                className="tb-btn tb-btn-sm"
                                onClick={() => {
                                  if (group.hostFilterValue) setHostFilter(group.hostFilterValue);
                                  else setHostFilter("all");
                                  onSwitchMode("fleet");
                                }}
                              >
                                Inspect in Fleet →
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Bottom-left Viewport Zoom & Fit Controls */}
          <div
            data-canvas-control="true"
            className="absolute bottom-4 left-4 inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--surface)]/95 p-1 shadow-lg backdrop-blur"
          >
            <button
              type="button"
              aria-label="Zoom out"
              className="tb-btn-ghost h-6 px-2 text-[12px]"
              onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.1).toFixed(2))))}
            >
              −
            </button>
            <span className="mono px-1.5 text-[11px] text-[var(--fg-muted)]">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              aria-label="Zoom in"
              className="tb-btn-ghost h-6 px-2 text-[12px]"
              onClick={() => setZoom((z) => Math.min(1.5, Number((z + 0.1).toFixed(2))))}
            >
              +
            </button>
            <button
              type="button"
              className="tb-btn-ghost h-6 px-2 text-[11.5px]"
              onClick={() => fitCanvasToView()}
            >
              Fit
            </button>
            <button
              type="button"
              className="tb-btn-ghost h-6 px-2 text-[11.5px]"
              onClick={() => {
                setZoom(1);
                setPan({ x: 24, y: 20 });
              }}
            >
              100%
            </button>
          </div>
          <div className="pointer-events-none absolute right-4 bottom-4 hidden rounded-md border border-[var(--border)] bg-[var(--surface)]/80 px-2.5 py-1 text-[11px] text-[var(--fg-subtle)] backdrop-blur sm:block">
            Drag to pan · Scroll to move · {sendKeyParts[0]} + scroll to zoom
          </div>
        </section>

        {/* Inspector permanently locked on the right across both Flows & Fleet */}
        {renderInspector()}
      </div>
    );
  }

  /* FLEET = DEVICES & INVENTORY (grouped by device, showing what's running on each machine) */
  const renderAgentCard = (agent: AgentItem, showHostBadge = false) => {
    const isSel = selected?.id === agent.id;
    const subAgents = childMap.get(agent.id) ?? [];
    const graphSubs = agent.graph ?? [];
    const subCount = subAgents.length + (subAgents.length === 0 ? graphSubs.length : 0);
    const isExpanded = expandedId === agent.id && subCount > 0;
    const meta = statusMeta(agent);
    const linked = agent.jump?.sessionId ? threadBySessionId.get(agent.jump.sessionId) : null;

    return (
      <div
        key={agent.id}
        className={`tb-card overflow-hidden ${
          isSel ? "border-[var(--accent)]" : agentNeedsAction(agent) ? "border-[var(--warn-border)]" : ""
        }`}
      >
        <button
          type="button"
          onClick={() => {
            onSelectAgent(agent.id);
            setExpandedId((prev) => (prev === agent.id ? null : agent.id));
          }}
          className="flex w-full cursor-pointer flex-col gap-2 p-3.5 text-left"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-2.5">
              {(() => {
                const p = resolveProviderId({
                  model: agent.usageModel,
                  kind: agent.kind,
                  kindLabel: agent.kindLabel,
                  actor: agent.name,
                });
                return p ? <ProviderBadge provider={p} size={26} /> : null;
              })()}
              <div className="min-w-0">
                <div className="truncate text-[13.5px] font-semibold text-[var(--fg)]">{agent.name}</div>
                <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">{agent.activity}</div>
              </div>
            </div>
            <span className={`${meta.badgeClass} shrink-0`}>
              {agent.status === "working" && <SpinnerIcon size={11} />}
              {meta.label}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] pt-2 text-[11.5px] text-[var(--fg-muted)]">
            <div className="flex flex-wrap items-center gap-1.5">
              {showHostBadge && <span className="tb-badge mono">{agent.host}</span>}
              <span className="tb-badge">{agent.kindLabel}</span>
              {agent.workspace && <span className="tb-badge mono">{agent.workspace}</span>}
              {agent.usageModel && <span className="mono text-[11px]">{agent.usageModel}</span>}
              {linked && <span className="tb-badge tb-badge-accent">Linked thread</span>}
            </div>
            <div className="mono flex items-center gap-3">
              {subCount > 0 && <span>{subCount} sub {isExpanded ? "▾" : "▸"}</span>}
              <span className="inline-flex items-center gap-1">
                <ClockIcon size={12} />
                {formatRelativeAge(agent.sinceMs)}
              </span>
            </div>
          </div>
        </button>

        {isExpanded && (
          <div className="flex flex-col gap-1.5 border-t border-[var(--border)] bg-[var(--bg)] p-3">
            {subAgents.map((sub) => (
              <button
                key={sub.id}
                type="button"
                onClick={() => onSelectAgent(sub.id)}
                className="flex cursor-pointer items-center justify-between rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-left text-[12px] hover:border-[var(--border-strong)]"
              >
                <span className="inline-flex min-w-0 items-center gap-2">
                  <span className={`tb-dot shrink-0 ${sub.status === "working" ? "tb-dot-accent" : "tb-dot-ok"}`} />
                  <span className="truncate font-medium text-[var(--fg)]">{sub.name}</span>
                </span>
                <span className="mono shrink-0 text-[11px] text-[var(--fg-muted)]">{sub.statusLabel}</span>
              </button>
            ))}
            {subAgents.length === 0 &&
              graphSubs.map((g) => {
                const knownSub = g.agentId ? [...agents, ...recentAgents].find((a) => a.id === g.agentId) : undefined;
                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => {
                      if (knownSub) onSelectAgent(knownSub.id);
                      else if (g.jumpUrl) window.open(g.jumpUrl, "_self");
                      else {
                        onSelectAgent(agent.id);
                        if (agent.kind === "t3") setInspectorTab("activity");
                      }
                    }}
                    className="flex cursor-pointer items-center justify-between rounded-md border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-left text-[12px] hover:border-[var(--border-strong)]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <CheckCircleIcon
                        size={13}
                        className={g.status === "working" ? "shrink-0 text-[var(--accent)]" : "shrink-0 text-[var(--ok)]"}
                      />
                      <span className="truncate font-medium text-[var(--fg)]">{g.label}</span>
                    </span>
                    <span className="mono inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--fg-muted)]">
                      <span>{g.detail || g.status}</span>
                      {g.jumpUrl && !knownSub && <ExternalIcon size={10} />}
                    </span>
                  </button>
                );
              })}
          </div>
        )}
      </div>
    );
  };

  // Build ordered Device Inventory list (configured machines + cloud/extra hosts that have agents)
  const hasCloudAgents =
    allLeadAgents.some((a) => a.host.toLowerCase() === "cloud") ||
    recentAgents.some((a) => a.host.toLowerCase() === "cloud");

  const deviceBuckets = (() => {
    const knownHosts = new Map<
      string,
      {
        host: string;
        role: string;
        platform: string;
        online: boolean;
        isCloud: boolean;
        agents: AgentItem[];
      }
    >();

    for (const m of machines) {
      knownHosts.set(m.hostname.toLowerCase(), {
        host: m.hostname,
        role: m.hostname.toLowerCase() === hubHost.toLowerCase() ? "Hub" : "Spoke",
        platform: [m.os, m.arch].filter(Boolean).join("/") || "",
        online: m.online,
        isCloud: false,
        agents: [],
      });
    }

    for (const a of leadAgents) {
      const h = (a.host || "local").trim() || "local";
      const key = h.toLowerCase();
      if (!knownHosts.has(key)) {
        knownHosts.set(key, {
          host: h,
          role: key === "cloud" ? "Cloud" : "Device",
          platform: key === "cloud" ? "remote" : "",
          online: true,
          isCloud: key === "cloud",
          agents: [],
        });
      }
      knownHosts.get(key)!.agents.push(a);
    }

    const rankAgent = (a: AgentItem) => (agentNeedsAction(a) ? 3 : a.status === "working" ? 2 : a.status === "review" ? 1 : 0);

    return [...knownHosts.values()]
      .filter((d) => hostFilter === "all" || d.host.toLowerCase() === hostFilter.toLowerCase())
      .filter((d) => !fleetSearch.trim() || d.agents.length > 0 || d.host.toLowerCase().includes(fleetSearch.trim().toLowerCase()))
      .map((d) => ({
        ...d,
        agents: [...d.agents].sort((a, b) => rankAgent(b) - rankAgent(a) || b.sinceMs - a.sinceMs),
        waitingCount: d.agents.filter(agentNeedsAction).length,
        workingCount: d.agents.filter((a) => !agentNeedsAction(a) && a.status === "working").length,
      }))
      .sort((a, b) => {
        if (a.isCloud !== b.isCloud) return a.isCloud ? 1 : -1;
        const aHub = a.host.toLowerCase() === hubHost.toLowerCase();
        const bHub = b.host.toLowerCase() === hubHost.toLowerCase();
        if (aHub !== bHub) return aHub ? -1 : 1;
        return a.host.localeCompare(b.host);
      });
  })();

  const fleetSearchQ = fleetSearch.trim().toLowerCase();
  const visibleRecent = filteredRecent.filter((a) => {
    if (!fleetSearchQ) return true;
    return (
      a.name.toLowerCase().includes(fleetSearchQ) ||
      a.host.toLowerCase().includes(fleetSearchQ) ||
      a.kindLabel.toLowerCase().includes(fleetSearchQ) ||
      (a.workspace || "").toLowerCase().includes(fleetSearchQ)
    );
  });

  return (
    <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1fr)_360px]">
      <section className="tb-panel flex min-h-0 flex-col">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setHostFilter("all")}
              className={`tb-btn tb-btn-sm ${hostFilter === "all" ? "tb-btn-primary" : ""}`}
            >
              All devices ({machines.length + (hasCloudAgents ? 1 : 0)})
            </button>
            {machines.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setHostFilter(m.hostname)}
                className={`tb-btn tb-btn-sm ${hostFilter === m.hostname ? "tb-btn-primary" : ""}`}
              >
                <span className={`tb-dot ${m.online ? "tb-dot-ok" : "tb-dot-muted"}`} />
                <span className="mono">{m.hostname}</span>
              </button>
            ))}
            {hasCloudAgents && (
              <button
                type="button"
                onClick={() => setHostFilter("cloud")}
                className={`tb-btn tb-btn-sm ${hostFilter === "cloud" ? "tb-btn-primary" : ""}`}
              >
                <span className="tb-dot tb-dot-ok" />
                <span className="mono">cloud</span>
              </button>
            )}
          </div>

          <div className="relative w-full sm:w-56">
            <SearchIcon
              size={13}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--fg-subtle)]"
            />
            <input
              type="search"
              value={fleetSearch}
              onChange={(e) => setFleetSearch(e.target.value)}
              placeholder="Filter devices & sessions…"
              className="tb-input h-7 pl-8 text-[12px]"
            />
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-5">
          <div className="flex flex-col gap-4">
            {waiting.length > 0 && (
              <div className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between text-[12px] font-semibold text-[var(--fg)]">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="tb-dot tb-dot-warn" />
                    Approval needed
                  </span>
                  <span className="tb-badge tb-badge-warn mono">{waiting.length}</span>
                </div>
                {waiting.map((a) => renderAgentCard(a, true))}
              </div>
            )}

            {deviceBuckets.map((device) => {
              const explicit = collapsedDevices[device.host];
              const isCollapsed =
                typeof explicit === "boolean"
                  ? explicit
                  : device.agents.length === 0 && hostFilter === "all" && !fleetSearchQ;
              const showAllOnDevice = Boolean(expandedDeviceList[device.host]) || Boolean(fleetSearchQ);
              const deviceVisibleAgents = showAllOnDevice ? device.agents : device.agents.slice(0, 12);
              const deviceHiddenCount = Math.max(0, device.agents.length - deviceVisibleAgents.length);

              return (
                <div
                  key={device.host}
                  className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface)]/60"
                >
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() =>
                      setCollapsedDevices((prev) => ({ ...prev, [device.host]: !isCollapsed }))
                    }
                    className="flex w-full cursor-pointer items-center justify-between gap-2 bg-[var(--surface-2)]/70 px-4 py-2.5 text-left transition hover:bg-[var(--surface-hover)]"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <ChevronDownIcon
                        size={13}
                        className={`shrink-0 text-[var(--fg-muted)] transition-transform ${
                          isCollapsed ? "-rotate-90" : ""
                        }`}
                      />
                      <span
                        className={`tb-dot shrink-0 ${
                          device.waitingCount > 0
                            ? "tb-dot-warn"
                            : device.workingCount > 0
                              ? "tb-dot-accent"
                              : device.online
                                ? "tb-dot-ok"
                                : "tb-dot-muted"
                        }`}
                      />
                      <span className="mono truncate text-[13px] font-semibold text-[var(--fg)]">
                        {device.host}
                      </span>
                      <span className="tb-badge text-[10.5px]">{device.role}</span>
                      {device.platform && (
                        <span className="mono hidden text-[11px] text-[var(--fg-subtle)] sm:inline">
                          {device.platform}
                        </span>
                      )}
                    </span>

                    <span className="flex shrink-0 items-center gap-1.5">
                      {device.waitingCount > 0 && (
                        <span className="tb-badge tb-badge-warn mono text-[10.5px]">
                          {device.waitingCount} waiting
                        </span>
                      )}
                      {device.workingCount > 0 && (
                        <span className="tb-badge tb-badge-accent mono text-[10.5px]">
                          {device.workingCount} working
                        </span>
                      )}
                      <span className="tb-badge mono text-[10.5px]">
                        {device.agents.length} {device.agents.length === 1 ? "session" : "sessions"}
                      </span>
                    </span>
                  </button>

                  {!isCollapsed && (
                    <div className="border-t border-[var(--border)] p-3">
                      {device.agents.length === 0 ? (
                        <div className="px-2 py-2 text-[12px] text-[var(--fg-subtle)]">
                          {device.online ? "Online · no active sessions" : "Offline"}
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2.5">
                          {deviceVisibleAgents.map((a) => renderAgentCard(a, false))}
                          {deviceHiddenCount > 0 && (
                            <button
                              type="button"
                              className="tb-btn tb-btn-sm self-start"
                              onClick={() =>
                                setExpandedDeviceList((prev) => ({ ...prev, [device.host]: true }))
                              }
                            >
                              Show all {device.agents.length} sessions on {device.host} (+{deviceHiddenCount})
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {deviceBuckets.length === 0 && (
              <div className="tb-card p-8 text-center text-[13px] text-[var(--fg-muted)]">
                No matching devices or sessions.
              </div>
            )}

            {visibleRecent.length > 0 && (
              <div className="border-t border-[var(--border)] pt-3">
                <button
                  type="button"
                  onClick={() => setShowRecent((v) => !v)}
                  className="tb-btn tb-btn-sm"
                >
                  Recent sessions ({visibleRecent.length}) {showRecent ? "▾" : "▸"}
                </button>
                {showRecent && (
                  <div className="mt-3 flex flex-col gap-2.5">
                    {visibleRecent.slice(0, 15).map((a) => renderAgentCard(a, true))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      {renderInspector()}
    </div>
  );
}
