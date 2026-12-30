import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { arch, platform } from "node:os";
import {
  cacheDir,
  stableMachineId,
  stateDir,
  type AgentItem,
  type AgentStatus,
  type AttentionItem,
  type BoardEvent,
  type BotItem,
  type BridgeConfig,
  type BridgeEvent,
  type BridgeSnapshot,
  type BridgeVersionInfo,
  type CustomWidget,
  type HostSection,
  type MachineInfo,
  type NodeSnapshot,
  type PluginActionResult,
  type PluginCollectResult,
  type PluginContext,
  type PluginHealth,
  type UsageSnapshot,
  type WebOmarchyTheme,
  type WorkLane,
} from "@tui-bridge/sdk";
import type { LoadedPlugin } from "./loader.ts";
import { BoardEngine, type SettleAction } from "./board.ts";
import { BoardProgressMirror, extractSessionRefs, matchActorToLiveAgent } from "./mirror.ts";
import { collectBridgeVersionInfo } from "./build-info.ts";
import { loadOmarchyWebTheme, watchOmarchyWebTheme } from "./omarchy-theme.ts";

const STATUS_RANK: Record<string, number> = {
  blocked: 0,
  review: 1,
  working: 2,
  idle: 3,
  done: 4,
  offline: 5,
};

/**
 * Generates Standard Webhooks signature headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`)
 * compatible with Grok Bot Automations (`whsec_...`), Svix, and other Standard Webhooks receivers.
 */
export function signStandardWebhook(
  secret: string,
  rawBody: string,
  id = `msg_${randomUUID().replace(/-/g, "")}`,
  timestampSec = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const cleanSecret = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const key = Buffer.from(cleanSecret, "base64");
  const timestamp = String(timestampSec);
  const signedPayload = `${id}.${timestamp}.${rawBody}`;
  const digest = createHmac("sha256", key).update(signedPayload, "utf8").digest("base64");
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${digest}`,
  };
}

const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  high: 1,
  normal: 2,
};

interface PluginState {
  loaded: LoadedPlugin;
  enabled: boolean;
  detected: boolean;
  status: PluginHealth["status"];
  inFlight: boolean;
  lastRunMs: number;
  durationMs: number;
  error?: string;
  result: PluginCollectResult | null;
  timer?: NodeJS.Timeout;
}

export type RemoteActionDispatcher = (
  targetHost: string,
  pluginId: string,
  actionId: string,
  args: Record<string, unknown>,
) => Promise<PluginActionResult>;

export class BridgeStore {
  readonly config: BridgeConfig;
  readonly machineId: string;
  readonly hostname: string;
  readonly board?: BoardEngine;
  readonly boardMirror?: BoardProgressMirror;
  private readonly pluginStates = new Map<string, PluginState>();
  private readonly remoteNodes = new Map<string, { snapshot: NodeSnapshot; online: boolean; lastSeenMs: number }>();
  private readonly prevAgentStatuses = new Map<string, AgentStatus>();
  private readonly prevAgentLastTurnAt = new Map<string, number>();
  private readonly events: BridgeEvent[] = [];
  private readonly watcherAttention: Array<AttentionItem & { expiresAt: number }> = [];
  private readonly listeners = new Set<(snap: BridgeSnapshot) => void>();
  private hubConnected = false;
  private remoteDispatcher?: RemoteActionDispatcher;
  private machineMeta: Partial<Pick<MachineInfo, "cpuPct" | "memPct" | "batteryPct" | "tailscaleIp" | "tailscaleName">> = {};
  private readonly resolvedCacheDir: string;
  private readonly resolvedStateDir: string;
  private cachedBridgeVersion?: { info: BridgeVersionInfo; fetchedAt: number };
  private omarchyTheme?: WebOmarchyTheme;
  private stopOmarchyWatch?: () => void;
  private stopped = false;

  constructor(
    config: BridgeConfig,
    plugins: LoadedPlugin[],
    opts: { strictBoardWriterLock?: boolean } = {},
  ) {
    this.config = config;
    this.hostname = config.machineName;
    this.machineId = stableMachineId(this.hostname);
    this.resolvedCacheDir = cacheDir();
    this.resolvedStateDir = stateDir();
    mkdirSync(this.resolvedCacheDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.resolvedStateDir, { recursive: true, mode: 0o700 });

    const disabledSet = new Set(config.plugins.disabled);
    for (const loaded of plugins) {
      const enabled = !disabledSet.has(loaded.manifest.id);
      this.pluginStates.set(loaded.manifest.id, {
        loaded,
        enabled,
        detected: true,
        status: enabled ? "idle" : "disabled",
        inFlight: false,
        lastRunMs: 0,
        durationMs: 0,
        result: null,
      });
    }

    if (config.role !== "spoke" && config.board?.enabled !== false) {
      this.board = new BoardEngine({
        config: config.board,
        strictWriterLock: opts.strictBoardWriterLock,
        onChange: (ev) => {
          if (ev) {
            this.pushEvent(
              this.hostname,
              ev.type === "task.held" || ev.type === "task.failed" ? "high" : "normal",
              `board.${ev.type}`,
              `[#${ev.channel}] ${ev.type} by ${ev.actor}`,
            );
            this.dispatchBoardWatchers(ev);
            this.deliverBoardReplyToLinkedSession(ev);
          }
          this.emitChange();
        },
        onScheduleFired: (sch, ch) => {
          this.pushEvent(
            this.hostname,
            "high",
            "board.schedule.fired",
            `[#${sch.channel}] Follow-up due: ${sch.prompt.slice(0, 80)}`,
          );
          // Phase 4: Perpetual outcome health check when thread declares verify_url
          if (sch.intervalSec && sch.intervalSec > 0 && this.board) {
            const full = this.board.getThread(sch.threadId);
            if (full?.thread.labels["verify_url"]) {
              void this.board
                .runDeterministicVerify(sch.threadId, { actor: "outcome-monitor" })
                .then(() => {
                  this.emitChange();
                })
                .catch((err) => {
                  this.pushEvent(
                    this.hostname,
                    "high",
                    "board.verify.error",
                    `Outcome monitor probe error on ${sch.threadId}`,
                    err instanceof Error ? err.message : String(err),
                  );
                });
            }
          }
          if (ch?.autoDispatch && sch.wakeTarget) {
            void this.runAction("agents-rex", "send", {
              target: sch.wakeTarget,
              text: `[Board #${sch.channel} ${sch.threadId}] Scheduled follow-up: ${sch.prompt}`,
            });
          }
        },
      });
      this.boardMirror = new BoardProgressMirror(this.board, config.board?.mirror);
    }
  }

  /** Lightweight machine count for /health without triggering a full Board/SQLite snapshot. */
  getMachineCount(): number {
    return 1 + this.remoteNodes.size;
  }

  setRemoteActionDispatcher(fn: RemoteActionDispatcher): void {
    this.remoteDispatcher = fn;
  }

  setHubConnected(connected: boolean): void {
    if (this.hubConnected !== connected) {
      this.hubConnected = connected;
      this.emitChange();
    }
  }

  subscribe(listener: (snap: BridgeSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitChange(): void {
    if (this.stopped) return;
    const snap = this.getBridgeSnapshot();
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        // never let a subscriber crash the daemon
      }
    }
  }

  private pushEvent(host: string, severity: BridgeEvent["severity"], kind: string, title: string, detail?: string): void {
    this.events.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: Date.now(),
      host,
      severity,
      kind,
      title,
      detail,
    });
    if (this.events.length > 80) this.events.length = 80;
  }

  createContext(pluginId: string): PluginContext {
    return {
      host: this.hostname,
      machineId: this.machineId,
      config: this.config.plugins.config[pluginId] ?? {},
      globalConfig: this.config,
      cacheDir: this.resolvedCacheDir,
      stateDir: this.resolvedStateDir,
      nowMs: () => Date.now(),
      log: (_level, _msg) => {
        // Keep stdout clean for stdio MCP mode
      },
    };
  }

  getOmarchyTheme(): WebOmarchyTheme | undefined {
    return this.omarchyTheme;
  }

  async start(): Promise<void> {
    this.omarchyTheme = loadOmarchyWebTheme();
    this.stopOmarchyWatch?.();
    this.stopOmarchyWatch = watchOmarchyWebTheme((next) => {
      this.omarchyTheme = next;
      this.emitChange();
    });
    const initJobs: Promise<void>[] = [];
    if (this.board) {
      initJobs.push(this.board.start());
    }
    for (const [id, st] of this.pluginStates) {
      if (!st.enabled) continue;
      // Spoke nodes skip account-scoped plugins if connected to a hub? No—run them if configured locally,
      // hub deduplicates lanes by pluginId preferring hub's own account lanes.
      initJobs.push(this.initPlugin(id, st));
    }
    await Promise.allSettled(initJobs);
    this.emitChange();
  }

  stop(): void {
    this.stopped = true;
    this.stopOmarchyWatch?.();
    this.stopOmarchyWatch = undefined;
    this.boardMirror?.stop();
    this.board?.stop();
    for (const st of this.pluginStates.values()) {
      if (st.timer) {
        clearInterval(st.timer);
        st.timer = undefined;
      }
    }
  }

  private async initPlugin(id: string, st: PluginState): Promise<void> {
    const ctx = this.createContext(id);
    if (st.loaded.manifest.detect) {
      try {
        st.detected = Boolean(await st.loaded.manifest.detect(ctx));
      } catch {
        st.detected = false;
      }
    }
    if (!st.detected) {
      st.status = "undetected";
      return;
    }
    await this.runPlugin(id);
    const interval = Math.max(2000, st.loaded.manifest.pollIntervalMs || 15_000);
    st.timer = setInterval(() => {
      void this.runPlugin(id);
    }, interval);
  }

  async runPlugin(id: string): Promise<void> {
    const st = this.pluginStates.get(id);
    if (!st || !st.enabled || !st.detected || st.inFlight) return;
    st.inFlight = true;
    const started = Date.now();
    try {
      const ctx = this.createContext(id);
      const res = await st.loaded.manifest.collect(ctx);
      st.result = res;
      st.status = "ok";
      st.error = undefined;
      st.lastRunMs = Date.now();
      st.durationMs = st.lastRunMs - started;
      if (res.machineMeta) {
        this.machineMeta = { ...this.machineMeta, ...res.machineMeta };
      }
      if (res.agents) {
        this.trackAgentTransitions(res.agents);
      }
      this.emitChange();
    } catch (err) {
      st.status = "error";
      st.error = err instanceof Error ? err.message : String(err);
      st.lastRunMs = Date.now();
      st.durationMs = st.lastRunMs - started;
      this.emitChange();
    } finally {
      st.inFlight = false;
    }
  }

  async refreshAll(): Promise<void> {
    const jobs: Promise<void>[] = [];
    for (const id of this.pluginStates.keys()) {
      jobs.push(this.runPlugin(id));
    }
    await Promise.allSettled(jobs);
  }

  getUsageByHost(windowKey: "24h" | "7d" | "30d" | "90d"): Array<{
    host: string;
    online: boolean;
    totalTokens: number;
    sessions: number;
    estimatedCostUsd: number;
    reportedCostUsd: number;
    providers: Array<{ id: string; label: string; tokens: number; estimatedCostUsd?: number | null }>;
  }> {
    const out: Array<{
      host: string;
      online: boolean;
      totalTokens: number;
      sessions: number;
      estimatedCostUsd: number;
      reportedCostUsd: number;
      providers: Array<{ id: string; label: string; tokens: number; estimatedCostUsd?: number | null }>;
    }> = [];
    const localSnap = this.getLocalNodeSnapshot();
    if (localSnap.usage) {
      const w = localSnap.usage.windows[windowKey];
      out.push({
        host: localSnap.machine.hostname,
        online: true,
        totalTokens: w.totalTokens,
        sessions: w.sessions,
        estimatedCostUsd: w.estimatedCostUsd,
        reportedCostUsd: w.reportedCostUsd,
        providers: w.providers.map((p) => ({
          id: p.id,
          label: p.label,
          tokens: p.tokens,
          estimatedCostUsd: p.estimatedCostUsd,
        })),
      });
    }
    for (const entry of this.remoteNodes.values()) {
      const u = entry.snapshot.usage;
      if (!u) continue;
      const w = u.windows[windowKey];
      out.push({
        host: entry.snapshot.machine.hostname,
        online: entry.online,
        totalTokens: w.totalTokens,
        sessions: w.sessions,
        estimatedCostUsd: w.estimatedCostUsd,
        reportedCostUsd: w.reportedCostUsd,
        providers: w.providers.map((p) => ({
          id: p.id,
          label: p.label,
          tokens: p.tokens,
          estimatedCostUsd: p.estimatedCostUsd,
        })),
      });
    }
    return out.sort((a, b) => b.totalTokens - a.totalTokens);
  }

  private getAllLiveAgents(): AgentItem[] {
    const out: AgentItem[] = [];
    for (const st of this.pluginStates.values()) {
      if (!st.enabled || !st.result) continue;
      if (st.result.agents) out.push(...st.result.agents);
    }
    for (const entry of this.remoteNodes.values()) {
      if (!entry.online) continue;
      out.push(...entry.snapshot.agents);
    }
    return out;
  }

  private linkSessionForBoardAction(
    canonicalThreadId: string,
    actor: string,
    explicit: { sessionId?: string; externalRef?: string; labels?: Record<string, string>; body?: string },
  ): string | undefined {
    if (!this.board) return undefined;
    const refs = new Set<string>(extractSessionRefs(explicit));
    const explicitSid = explicit.sessionId?.trim();
    if (explicitSid) refs.add(explicitSid);

    const liveAgents = this.getAllLiveAgents();
    const findLiveBySid = (sid: string) =>
      liveAgents.find((a) => a.jump?.sessionId?.trim() === sid || a.jump?.target?.trim() === sid);

    let linked: string | undefined;
    for (const sid of refs) {
      const live = findLiveBySid(sid);
      const kind =
        live?.kind ||
        (sid.startsWith("jam_") ? "capy" : sid.length === 36 && sid.includes("-") ? "t3" : undefined);
      const host = live?.host || (kind === "capy" ? "cloud" : this.hostname);
      this.board.setSessionLink(sid, canonicalThreadId, actor, {
        kind,
        host,
        target: live?.jump?.target,
      });
      this.board.syncSessionLabelsToThread(canonicalThreadId, {
        sessionId: sid,
        kind,
        host,
        actor,
      });
      if (!linked) linked = sid;
    }
    if (!linked) {
      const matched = matchActorToLiveAgent(actor, liveAgents);
      const liveSid = matched?.jump?.sessionId?.trim() || matched?.jump?.target?.trim();
      if (liveSid) {
        this.board.setSessionLink(liveSid, canonicalThreadId, actor, {
          kind: matched?.kind,
          host: matched?.host || this.hostname,
          target: matched?.jump?.target,
        });
        this.board.syncSessionLabelsToThread(canonicalThreadId, {
          sessionId: liveSid,
          kind: matched?.kind,
          host: matched?.host || this.hostname,
          actor,
        });
        linked = liveSid;
      }
    }
    return linked;
  }

  private trackAgentTransitions(agents: AgentItem[]): void {
    for (const a of agents) {
      const prev = this.prevAgentStatuses.get(a.id);
      const prevTurnAt = this.prevAgentLastTurnAt.get(a.id);
      if (prev && prev !== a.status) {
        if (a.status === "blocked") {
          this.pushEvent(a.host, "critical", "agent.blocked", `${a.name} needs approval`, a.workspace);
        } else if (a.status === "review" && prev === "working") {
          this.pushEvent(a.host, "high", "agent.review", `${a.name} is ready for review`, a.workspace);
        }
      }
      if (this.boardMirror) {
        this.boardMirror.observeAgent(a, prev, prevTurnAt);
      }
      this.prevAgentStatuses.set(a.id, a.status);
      if (typeof a.lastTurnAt === "number" && a.lastTurnAt > 0) {
        this.prevAgentLastTurnAt.set(a.id, a.lastTurnAt);
      }
    }
  }

  upsertRemoteNode(snapshot: NodeSnapshot): void {
    const key = snapshot.machine.id;
    const existing = this.remoteNodes.get(key);
    if (!existing || !existing.online) {
      this.pushEvent(
        snapshot.machine.hostname,
        "normal",
        "node.online",
        `${snapshot.machine.hostname} connected`,
        snapshot.machine.tailscaleIp || snapshot.machine.os,
      );
    }
    this.trackAgentTransitions(snapshot.agents);
    this.remoteNodes.set(key, {
      snapshot: { ...snapshot, machine: { ...snapshot.machine, online: true, lastSeenMs: Date.now() } },
      online: true,
      lastSeenMs: Date.now(),
    });
    this.emitChange();
  }

  markRemoteNodeOffline(machineId: string): void {
    const entry = this.remoteNodes.get(machineId);
    if (!entry) return;
    if (entry.online) {
      entry.online = false;
      entry.snapshot.machine.online = false;
      this.pushEvent(
        entry.snapshot.machine.hostname,
        "high",
        "node.offline",
        `${entry.snapshot.machine.hostname} went offline`,
      );
      this.emitChange();
    }
  }

  getPluginHealthList(): PluginHealth[] {
    const list: PluginHealth[] = [];
    for (const st of this.pluginStates.values()) {
      const m = st.loaded.manifest;
      list.push({
        id: m.id,
        name: m.name,
        description: m.description,
        kind: m.kind,
        scope: m.scope,
        source: st.loaded.source,
        enabled: st.enabled,
        detected: st.detected,
        status: st.status,
        lastRunMs: st.lastRunMs || undefined,
        durationMs: st.durationMs || undefined,
        error: st.error,
        pollIntervalMs: m.pollIntervalMs,
        actions: Object.keys(m.actions ?? {}),
        mcpTools: (m.mcpTools ?? []).map((t) => t.name),
      });
    }
    return list;
  }

  getLocalBridgeVersionInfo(force = false): BridgeVersionInfo {
    const now = Date.now();
    if (!force && this.cachedBridgeVersion && now - this.cachedBridgeVersion.fetchedAt < 60_000) {
      return this.cachedBridgeVersion.info;
    }
    const info = collectBridgeVersionInfo({ stateDirectory: this.resolvedStateDir });
    this.cachedBridgeVersion = { info, fetchedAt: now };
    return info;
  }

  getLocalNodeSnapshot(): NodeSnapshot {
    const agents: AgentItem[] = [];
    const recentAgents: AgentItem[] = [];
    const bots: BotItem[] = [];
    const workLanes: WorkLane[] = [];
    const hostSections: HostSection[] = [];
    const customWidgets: CustomWidget[] = [];
    const explicitAttention: AttentionItem[] = [];
    const localUsages: UsageSnapshot[] = [];

    for (const st of this.pluginStates.values()) {
      const r = st.result;
      if (!r) continue;
      if (r.agents) agents.push(...r.agents);
      if (r.recentAgents) recentAgents.push(...r.recentAgents);
      if (r.bots) bots.push(...r.bots);
      if (r.workLanes) workLanes.push(...r.workLanes);
      if (r.hostSections) hostSections.push(...r.hostSections);
      if (r.customWidgets) customWidgets.push(...r.customWidgets);
      if (r.attention) explicitAttention.push(...r.attention);
      if (r.usage && r.usage.windows) {
        localUsages.push(r.usage as UsageSnapshot);
      }
    }

    const usage =
      localUsages.length === 0
        ? null
        : localUsages.length === 1
          ? localUsages[0]!
          : mergeUsageSnapshots(localUsages[0]!, localUsages.slice(1), {
              scopeLabel: this.hostname,
              keepSourceLabels: true,
            });

    const attention = synthesizeAttention(
      agents,
      bots,
      workLanes,
      usage,
      explicitAttention,
      this.hostname,
    );

    const machine: MachineInfo = {
      id: this.machineId,
      hostname: this.hostname,
      os: platform(),
      arch: arch(),
      role: this.config.role,
      tailscaleIp: this.machineMeta.tailscaleIp,
      tailscaleName: this.machineMeta.tailscaleName,
      online: true,
      lastSeenMs: Date.now(),
      cpuPct: this.machineMeta.cpuPct,
      memPct: this.machineMeta.memPct,
      batteryPct: this.machineMeta.batteryPct,
      agentCount: agents.length,
      attentionCount: attention.length,
      bridge: this.getLocalBridgeVersionInfo(),
    };

    return {
      machine,
      generatedAt: Date.now(),
      agents,
      recentAgents,
      bots,
      workLanes,
      usage,
      hostSections,
      customWidgets,
      attention,
      plugins: this.getPluginHealthList(),
    };
  }

  getBridgeSnapshot(): BridgeSnapshot {
    const local = this.getLocalNodeSnapshot();
    const machines: MachineInfo[] = [local.machine];
    const agentsById = new Map<string, AgentItem>();
    const recentById = new Map<string, AgentItem>();
    const syncedAgentKey = (a: AgentItem): string => {
      // Cloud/synced chat bots (e.g. Grok Bot, Devin, Cursor Cloud) appear identically on every machine
      // where the desktop app or plugin runs; deduplicate them by kind + canonical session/name.
      if (a.kind === "grok" || a.kind === "devin" || a.kind === "cursor-cloud") {
        const sid = a.jump?.sessionId?.trim().toLowerCase() || a.name.trim().toLowerCase();
        return `synced:${a.kind}:${sid}`;
      }
      return a.id;
    };
    const upsertAgent = (map: Map<string, AgentItem>, a: AgentItem, preferRemoteHost?: string) => {
      const key = syncedAgentKey(a);
      const prev = map.get(key);
      if (!prev) {
        map.set(key, a);
        return;
      }
      const prevRank = STATUS_RANK[prev.status] ?? 9;
      const nextRank = STATUS_RANK[a.status] ?? 9;
      if (
        nextRank < prevRank ||
        (preferRemoteHost && a.host === preferRemoteHost && prev.host !== this.hostname) ||
        (a.sinceMs ?? 0) > (prev.sinceMs ?? 0)
      ) {
        map.set(key, a);
      }
    };
    for (const a of local.agents) upsertAgent(agentsById, a);
    for (const a of local.recentAgents) upsertAgent(recentById, a);
    const bots: BotItem[] = [...local.bots];
    const workLaneMap = new Map<string, WorkLane>();
    for (const l of local.workLanes) workLaneMap.set(l.id, l);
    const hostSections: HostSection[] = [...local.hostSections];
    const customWidgets: CustomWidget[] = [...local.customWidgets];
    const attention: AttentionItem[] = [...local.attention];

    const remoteEntries = [...this.remoteNodes.values()].sort((a, b) =>
      a.snapshot.machine.hostname.localeCompare(b.snapshot.machine.hostname),
    );
    const remoteUsages: UsageSnapshot[] = [];
    for (const entry of remoteEntries) {
      const r = entry.snapshot;
      machines.push({ ...r.machine, online: entry.online, lastSeenMs: entry.lastSeenMs });
      if (entry.online) {
        for (const a of r.agents) {
          upsertAgent(agentsById, a, r.machine.hostname);
        }
        for (const a of r.recentAgents) {
          upsertAgent(recentById, a, r.machine.hostname);
        }
        bots.push(...r.bots);
        for (const l of r.workLanes) {
          if (!workLaneMap.has(l.id)) workLaneMap.set(l.id, l);
        }
        if (r.usage) remoteUsages.push(r.usage);
        hostSections.push(...r.hostSections);
        customWidgets.push(...r.customWidgets);
        attention.push(...r.attention);
      } else {
        attention.push({
          id: `node-offline:${r.machine.id}`,
          severity: "high",
          category: "host",
          title: `${r.machine.hostname} is offline`,
          subtitle: `Last seen ${new Date(entry.lastSeenMs).toLocaleTimeString()}`,
          host: r.machine.hostname,
          pluginId: "core",
          sinceMs: entry.lastSeenMs,
        });
      }
    }

    if (this.board) {
      attention.push(...this.board.getAttentionItems(this.hostname));
      const now = Date.now();
      for (let i = this.watcherAttention.length - 1; i >= 0; i--) {
        if (this.watcherAttention[i]!.expiresAt <= now) {
          this.watcherAttention.splice(i, 1);
        }
      }
      for (const item of this.watcherAttention) {
        const { expiresAt: _exp, ...attn } = item;
        attention.push(attn);
      }
    }

    const mergedUsage = mergeUsageSnapshots(local.usage, remoteUsages);

    const agents = [...agentsById.values()];
    const recentAgents = [...recentById.values()];

    agents.sort(
      (a, b) =>
        (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) || b.sinceMs - a.sinceMs,
    );
    recentAgents.sort((a, b) => b.sinceMs - a.sinceMs);
    const workLanes = [...workLaneMap.values()].sort((a, b) => a.priority - b.priority);
    hostSections.sort((a, b) => a.priority - b.priority || a.host.localeCompare(b.host));
    customWidgets.sort((a, b) => a.priority - b.priority);
    attention.sort(
      (a, b) =>
        (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) ||
        (b.sinceMs ?? 0) - (a.sinceMs ?? 0),
    );

    return {
      generatedAt: Date.now(),
      localMachineId: this.machineId,
      localHostname: this.hostname,
      role: this.config.role,
      hubConnected: this.hubConnected,
      machines,
      agents,
      recentAgents: recentAgents.slice(0, 40),
      bots,
      workLanes,
      usage: mergedUsage,
      hostSections,
      customWidgets,
      attention,
      events: [...this.events],
      plugins: local.plugins,
      board: this.board?.getSnapshot(),
      ...(this.omarchyTheme ? { omarchyTheme: this.omarchyTheme } : {}),
    };
  }

  getPlugin(pluginId: string): LoadedPlugin | undefined {
    return this.pluginStates.get(pluginId)?.loaded;
  }

  getAllLoadedPlugins(): LoadedPlugin[] {
    return [...this.pluginStates.values()].map((s) => s.loaded);
  }

  async runAction(
    pluginId: string,
    actionId: string,
    args: Record<string, unknown> = {},
    targetHost?: string,
  ): Promise<PluginActionResult> {
    if (targetHost && targetHost !== this.hostname && this.remoteDispatcher) {
      return this.remoteDispatcher(targetHost, pluginId, actionId, args);
    }

    if (pluginId === "board") {
      return this.runBoardAction(actionId, args);
    }

    const st = this.pluginStates.get(pluginId);
    if (!st) return { ok: false, message: `Unknown plugin "${pluginId}"` };
    const action = st.loaded.manifest.actions?.[actionId];
    if (!action) return { ok: false, message: `Plugin "${pluginId}" has no action "${actionId}"` };

    try {
      const result = await action.run(this.createContext(pluginId), args);
      if (result.ok) {
        this.pushEvent(this.hostname, "normal", `action.${pluginId}.${actionId}`, result.message);
        if (result.refresh) {
          void this.runPlugin(pluginId);
        }
      }
      return result;
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  private async runBoardAction(actionId: string, args: Record<string, unknown>): Promise<PluginActionResult> {
    if (!this.board) {
      return { ok: false, message: "Coordination Board is disabled on this node" };
    }
    const trustedHuman = args["__trustedHuman"] === false ? false : undefined;
    const rawActor = typeof args["actor"] === "string" ? args["actor"].trim() : "";
    const actor = rawActor || (trustedHuman === false ? "agent" : this.board.config.humanActor || "human");
    const str = (k: string, fb = "") => (typeof args[k] === "string" ? String(args[k]) : fb);
    const rec = (k: string) =>
      args[k] && typeof args[k] === "object" && !Array.isArray(args[k])
        ? (args[k] as Record<string, string>)
        : undefined;

    try {
      switch (actionId) {
        case "channels": {
          return {
            ok: true,
            message: "Board channels",
            data: { channels: this.board.listChannels(), sync: this.board.getSyncStatus() },
          };
        }
        case "status": {
          const sync = this.board.getSyncStatus();
          return {
            ok: true,
            message: `Board ${sync.backendActive} · stream=${sync.xorStreamConnected ? "ws" : "poll"} · xor_cursor=${sync.xorLastCursor} · outbox=${sync.outboxPending} · diff=${sync.reconcileDiffCount ?? "pending"}`,
            data: sync,
          };
        }
        case "owners_list": {
          const owners = args["refresh"] ? await this.board.refreshOwnersFromXor() : this.board.getOwners();
          return {
            ok: true,
            message: `Board owners (${Object.keys(owners).length})`,
            data: { owners },
          };
        }
        case "owners_set": {
          const res = await this.board.setOwners({
            owners: rec("owners"),
            set: rec("set"),
            unset: Array.isArray(args["unset"]) ? args["unset"].map(String).filter(Boolean) : undefined,
            actor,
          });
          return {
            ok: res.ok,
            message: res.ok
              ? `Updated Board owners (${Object.keys(res.owners).length})`
              : res.error || "Failed to update Board owners",
            data: { owners: res.owners, ...(res.error ? { error: res.error } : {}) },
          };
        }
        case "reconcile": {
          const res = await this.board.reconcileWithXor();
          return {
            ok: res.ok,
            message: res.ok
              ? `Reconciled XOR: repaired ${res.repairedThreads} threads, ${res.repairedMessages} messages, diff=${res.diffCount}`
              : `Reconcile failed: ${res.error || "unknown error"}`,
            data: { ...res, sync: this.board.getSyncStatus() },
          };
        }
        case "inbox": {
          const channels = Array.isArray(args["channels"])
            ? args["channels"].map(String).filter(Boolean)
            : typeof args["channel"] === "string" && args["channel"].trim()
              ? [args["channel"].trim()]
              : undefined;
          const products = Array.isArray(args["products"]) ? args["products"].map(String).filter(Boolean) : undefined;
          const inbox = this.board.getInbox({
            actor,
            channels,
            product: str("product") || undefined,
            products,
            labels: rec("labels"),
            sinceCursor: typeof args["sinceCursor"] === "number" ? args["sinceCursor"] : undefined,
            limit: typeof args["limit"] === "number" ? args["limit"] : undefined,
          });
          return {
            ok: true,
            message: inbox.hasWork
              ? `Inbox for ${inbox.actor}: ${inbox.counts.assigned} assigned, ${inbox.counts.mentions} mentions, ${inbox.counts.ready} ready`
              : `Inbox for ${inbox.actor}: nothing actionable`,
            data: inbox,
          };
        }
        case "ensure_channel": {
          const ch = this.board.ensureChannel(str("channel", "general"), {
            description: typeof args["description"] === "string" ? args["description"] : undefined,
            mode:
              args["mode"] === "queue" || args["mode"] === "lounge" || args["mode"] === "log"
                ? args["mode"]
                : undefined,
            autoDispatch: typeof args["autoDispatch"] === "boolean" ? args["autoDispatch"] : undefined,
            actor,
          });
          return { ok: true, message: `Channel #${ch.name} ready`, data: { channel: ch } };
        }
        case "list_threads":
        case "search": {
          const products = Array.isArray(args["products"]) ? args["products"].map(String).filter(Boolean) : undefined;
          const result = this.board.searchThreads({
            q: str("q") || str("query") || undefined,
            channel: str("channel") || undefined,
            kind:
              args["kind"] === "task" || args["kind"] === "proposal" || args["kind"] === "discussion"
                ? args["kind"]
                : undefined,
            status: typeof args["status"] === "string" ? (args["status"] as never) : undefined,
            author: str("author") || undefined,
            assignee: str("assignee") || undefined,
            claimedBy: str("claimedBy") || str("claimed_by") || undefined,
            participant: str("participant") || undefined,
            product: str("product") || undefined,
            products,
            label: rec("labels"),
            limit: typeof args["limit"] === "number" ? args["limit"] : 50,
            offset: typeof args["offset"] === "number" ? args["offset"] : 0,
          });
          return {
            ok: true,
            message: `${result.threads.length} of ${result.total} threads`,
            data: {
              cursor: this.board.getLatestCursor(),
              threads: result.threads,
              total: result.total,
              offset: result.offset,
              hasMore: result.hasMore,
            },
          };
        }
        case "read_thread": {
          const threadId = str("threadId");
          const full = this.board.getThread(threadId);
          if (!full) return { ok: false, message: `Thread ${threadId} not found` };
          const { thread, messages } = full;
          const formattedBody = messages
            .map((m) => {
              const ts = new Date(m.createdAt).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
              return `[${ts}] ${m.author}${m.noSync ? " (internal)" : ""}:\n${m.body}`;
            })
            .join("\n\n────────────────────────────────────────\n\n");
          const leaseTxt =
            thread.status === "claimed" && thread.leaseUntilMs
              ? ` · lease ${Math.max(0, Math.round((thread.leaseUntilMs - Date.now()) / 60_000))}m`
              : "";
          return {
            ok: true,
            message: `Loaded thread ${thread.id}`,
            data: {
              thread,
              messages,
              cursor: this.board.getLatestCursor(),
              subtitle: `#${thread.channel} · ${thread.kind} · ${thread.status.toUpperCase()}${thread.claimedBy ? ` by ${thread.claimedBy}` : ""}${leaseTxt}`,
              body: formattedBody || "(No messages yet)",
              copyText: formattedBody,
              externalRef: thread.externalRef,
            },
          };
        }
        case "events": {
          const sinceCursor = typeof args["sinceCursor"] === "number" ? args["sinceCursor"] : 0;
          const events = this.board.readEvents({
            sinceCursor,
            channel: str("channel") || undefined,
            limit: typeof args["limit"] === "number" ? args["limit"] : 50,
          });
          return {
            ok: true,
            message: `${events.length} events`,
            data: { cursor: this.board.getLatestCursor(), events },
          };
        }
        case "post": {
          const channel = str("channel", "lounge");
          const title = str("title") || str("body").split("\n")[0]?.slice(0, 80) || "Untitled";
          const body = str("body") || title;
          const kind =
            args["kind"] === "task" || args["kind"] === "proposal" || args["kind"] === "discussion"
              ? args["kind"]
              : "discussion";
          const labels = rec("labels");
          const externalRef = str("externalRef");
          const created = this.board.createThread({
            channel,
            title,
            body,
            kind,
            author: actor,
            assignee: str("assignee"),
            priority: typeof args["priority"] === "number" ? args["priority"] : 50,
            product: str("product") || undefined,
            labels,
            dependsOn: Array.isArray(args["dependsOn"]) ? args["dependsOn"].map(String) : undefined,
            externalRef,
          });
          // When XOR is active, briefly await outbox flush so callers immediately get the canonical `thr_...` ID.
          if (this.board.isXorActive()) {
            await Promise.race([
              this.board.flushXor(),
              new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 2500);
                t.unref?.();
              }),
            ]);
          }
          const canonicalId = this.board.resolveThreadId(created.thread.id);
          const aliasId = canonicalId !== created.thread.id ? created.thread.id : undefined;
          const refreshed = aliasId ? this.board.getThread(canonicalId) : null;
          const thread = refreshed?.thread ?? (aliasId ? { ...created.thread, id: canonicalId } : created.thread);
          const message =
            refreshed?.messages[0] ?? (aliasId ? { ...created.message, threadId: canonicalId } : created.message);
          const linkedSessionId = this.linkSessionForBoardAction(thread.id, actor, {
            sessionId: str("sessionId") || str("t3ThreadId"),
            externalRef,
            labels,
            body,
          });
          return {
            ok: true,
            message: `Posted ${thread.kind} ${thread.id} in #${thread.channel}`,
            data: {
              thread,
              message,
              cursor: created.event.cursor,
              ...(aliasId ? { aliasId } : {}),
              ...(linkedSessionId ? { linkedSessionId } : {}),
            },
          };
        }
        case "reply": {
          const body = str("body");
          const dataObj =
            args["data"] && typeof args["data"] === "object" && !Array.isArray(args["data"])
              ? (args["data"] as Record<string, unknown>)
              : undefined;
          const res = this.board.reply(str("threadId"), {
            author: actor,
            body,
            ...(dataObj ? { data: dataObj } : {}),
            noSync: Boolean(args["noSync"]),
          });
          if (!res.ok) return { ok: false, message: res.error || "Reply failed" };
          const canonicalId = res.message!.threadId;
          const explicitReplySid = str("sessionId") || str("t3ThreadId");
          this.linkSessionForBoardAction(canonicalId, actor, {
            sessionId: explicitReplySid || undefined,
            body,
          });
          return {
            ok: true,
            message: `Replied to ${canonicalId}`,
            data: { threadId: canonicalId, message: res.message, cursor: res.event?.cursor },
          };
        }
        case "claim": {
          const products = Array.isArray(args["products"]) ? args["products"].map(String).filter(Boolean) : undefined;
          const res = this.board.claimTask({
            threadId: str("threadId") || undefined,
            channel: str("channel") || undefined,
            product: str("product") || undefined,
            products,
            labels: rec("labels"),
            actor,
            leaseSec: typeof args["leaseSec"] === "number" ? args["leaseSec"] : undefined,
          });
          if (!res.ok) {
            return {
              ok: false,
              message:
                res.reason === "board_halted"
                  ? "Board is halted — new task claims are frozen until /resume"
                  : res.reason === "task_claimed"
                    ? `Already claimed by ${res.claimedBy}`
                    : res.reason === "nothing_ready"
                      ? "No ready tasks match filter"
                      : `Claim failed (${res.reason})`,
              data: { reason: res.reason, claimedBy: res.claimedBy },
            };
          }
          const linkedSessionId = this.linkSessionForBoardAction(res.thread!.id, actor, {
            sessionId: str("sessionId") || str("t3ThreadId"),
            externalRef: res.thread!.externalRef,
            labels: res.thread!.labels,
          });
          return {
            ok: true,
            message: `Claimed ${res.thread!.id} (${res.thread!.title})`,
            data: {
              thread: res.thread,
              claimEpoch: res.claimEpoch,
              ...(linkedSessionId ? { linkedSessionId } : {}),
            },
          };
        }
        case "renew": {
          const res = this.board.renewLease(
            str("threadId"),
            actor,
            typeof args["leaseSec"] === "number" ? args["leaseSec"] : undefined,
            typeof args["claimEpoch"] === "number" ? args["claimEpoch"] : undefined,
          );
          return res.ok
            ? {
                ok: true,
                message: `Lease renewed for ${res.threadId}`,
                data: { threadId: res.threadId, leaseUntilMs: res.leaseUntilMs, claimEpoch: res.claimEpoch },
              }
            : { ok: false, message: res.error || "Renew failed", data: { reason: res.reason } };
        }
        case "complete":
        case "fail":
        case "release":
        case "hold":
        case "cancel":
        case "reopen":
        case "request_verification": {
          // Never trust caller-supplied `force` over RPC; human privilege comes strictly from transport
          const res = this.board.settleTask(str("threadId"), {
            action: actionId as SettleAction,
            actor,
            summary: str("summary") || str("reason") || str("body"),
            claimEpoch: typeof args["claimEpoch"] === "number" ? args["claimEpoch"] : undefined,
            trustedHuman,
          });
          return res.ok
            ? { ok: true, message: `Task ${res.thread!.id} → ${res.thread!.status}`, data: { thread: res.thread } }
            : { ok: false, message: res.error || "Settle failed", data: { reason: res.reason } };
        }
        case "verify_probe": {
          if (trustedHuman === false) {
            return { ok: false, message: "verify_probe is restricted to trusted operator/daemon callers" };
          }
          const res = await this.board.runDeterministicVerify(str("threadId"), { actor });
          return res.ok
            ? {
                ok: true,
                message: res.verified
                  ? `Probe verified (${res.status || "done"})`
                  : `Probe failed (${res.status || "ready"})`,
                data: res,
              }
            : { ok: false, message: res.error || "Probe failed", data: res };
        }
        case "halt": {
          if (trustedHuman === false) {
            return { ok: false, message: "halt is restricted to trusted operator callers" };
          }
          const haltState = this.board.halt(actor, str("reason") || str("summary"));
          return {
            ok: true,
            message: haltState.reason
              ? `Board halted by ${actor}: ${haltState.reason}`
              : `Board halted by ${actor} — dispatch and agent claims frozen`,
            data: haltState,
          };
        }
        case "resume": {
          if (trustedHuman === false) {
            return { ok: false, message: "resume is restricted to trusted operator callers" };
          }
          const haltState = this.board.resume(actor);
          return {
            ok: true,
            message: `Board resumed by ${actor}`,
            data: haltState,
          };
        }
        case "approve": {
          const res = this.board.approveProposal(str("threadId"), {
            actor,
            targetChannel: str("targetChannel") || undefined,
            assignee: typeof args["assignee"] === "string" ? args["assignee"] : undefined,
            priority: typeof args["priority"] === "number" ? args["priority"] : undefined,
          });
          return res.ok
            ? { ok: true, message: `Approved proposal ${res.thread!.id} → ready task`, data: { thread: res.thread } }
            : { ok: false, message: res.error || "Approve failed" };
        }
        case "labels": {
          const res = this.board.updateLabels(str("threadId"), {
            set: rec("set"),
            unset: Array.isArray(args["unset"]) ? args["unset"].map(String) : undefined,
            ifMatch: rec("ifMatch"),
            actor,
            trustedHuman,
          });
          return res.ok
            ? {
                ok: true,
                message: `Updated labels on ${res.threadId}`,
                data: { threadId: res.threadId, labels: res.labels },
              }
            : {
                ok: false,
                message: res.error || "Labels update failed",
                data: { reason: res.reason, threadId: res.threadId, labels: res.labels },
              };
        }
        case "assign": {
          const res = this.board.assignThread(str("threadId"), {
            assignee: str("assignee"),
            actor,
          });
          return res.ok
            ? {
                ok: true,
                message: res.thread?.assignee
                  ? `Assigned ${res.thread.id} to @${res.thread.assignee}`
                  : `Cleared assignee on ${res.thread?.id}`,
                data: { thread: res.thread },
              }
            : { ok: false, message: res.error || "Assign failed" };
        }
        case "schedule": {
          const res = this.board.scheduleFollowUp({
            threadId: str("threadId"),
            actor,
            prompt: str("prompt"),
            wakeTarget: str("wakeTarget"),
            inSec: typeof args["inSec"] === "number" ? args["inSec"] : undefined,
            runAtMs: typeof args["runAtMs"] === "number" ? args["runAtMs"] : undefined,
            intervalSec: typeof args["intervalSec"] === "number" ? args["intervalSec"] : undefined,
          });
          return res.ok
            ? { ok: true, message: `Scheduled follow-up ${res.schedule!.id}`, data: { schedule: res.schedule } }
            : { ok: false, message: res.error || "Schedule failed" };
        }
        case "steer": {
          const tid = str("threadId");
          const directive = (str("directive") || str("body") || str("message")).trim();
          if (!directive) return { ok: false, message: "Missing steering directive" };
          const checkpoint = typeof args["checkpoint"] === "number" ? args["checkpoint"] : undefined;
          const budgetMin = typeof args["budgetMin"] === "number" ? args["budgetMin"] : undefined;
          const blockLines = [
            `Steering update:`,
            "",
            ":::steer",
            `directive: ${directive}`,
            ...(checkpoint !== undefined ? [`checkpoint: ${checkpoint}`] : []),
            ...(budgetMin !== undefined ? [`budget_min: ${budgetMin}`] : []),
            ":::",
          ];
          const rep = this.board.reply(tid, {
            author: actor,
            body: blockLines.join("\n"),
            data: { steer: { directive, checkpoint, budgetMin } },
          });
          if (!rep.ok) return { ok: false, message: rep.error || "Steer failed" };
          return {
            ok: true,
            message: checkpoint !== undefined ? `Steered from checkpoint #${checkpoint}` : "Steer directive queued",
            data: { threadId: this.board.resolveThreadId(tid), message: rep.message },
          };
        }
        case "sync": {
          const res = await this.board.syncFromXor();
          return {
            ok: !res.error,
            message: res.error ? `XOR sync error: ${res.error}` : `Synced ${res.merged} remote thread(s) from XOR`,
            data: res,
          };
        }
        case "spawn_herdr": {
          const threadId = str("threadId");
          const full = threadId ? this.board.getThread(threadId) : null;
          if (!full) return { ok: false, message: `Thread ${threadId} not found` };
          const command = str("command", "claude");
          const machine = str("machine");
          const taskPrompt =
            str("task") ||
            `Work on Coordination Board thread ${full.thread.id} (#${full.thread.channel}): ${full.thread.title}\n\n${full.messages[0]?.body ?? ""}`;
          const spawnRes = await this.runAction("agents-herdr", "spawn", {
            command,
            machine: machine || undefined,
            task: taskPrompt,
            keep: true,
            labels: {
              "board.thread": full.thread.id,
              ...(full.thread.labels["product"] ? { product: full.thread.labels["product"] } : {}),
            },
          });
          if (spawnRes.ok) {
            const outLine = String((spawnRes.data as { output?: string } | undefined)?.output ?? "").trim();
            const addrMatch = outLine.match(/\b((?:[a-z0-9_.-]+\/)?t\d+[a-z]?)\b/i);
            if (addrMatch?.[1]) {
              this.board.updateLabels(full.thread.id, {
                set: { herdr_terminal: addrMatch[1] },
                actor,
              });
            }
          }
          return spawnRes;
        }
        default:
          return { ok: false, message: `Unknown board action "${actionId}"` };
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  private dispatchBoardWatchers(ev: BoardEvent): void {
    if (!this.board || !this.board.hasWriterLock()) return;
    const matches = this.board.matchWatchers(ev);
    if (matches.length === 0) return;

    for (const { watcher, thread } of matches) {
      const title = thread?.title || String(ev.payload["title"] ?? ev.type);
      const preview =
        typeof ev.payload["preview"] === "string"
          ? ev.payload["preview"]
          : thread?.latestMessage?.body.slice(0, 120) || title;
      const text = watcher.promptTemplate
        ? watcher.promptTemplate
            .replaceAll("{channel}", ev.channel)
            .replaceAll("{threadId}", ev.threadId)
            .replaceAll("{title}", title)
            .replaceAll("{actor}", ev.actor)
            .replaceAll("{type}", ev.type)
            .replaceAll("{preview}", preview)
        : `[Board #${ev.channel}${ev.threadId ? ` ${ev.threadId}` : ""}] ${ev.type} by ${ev.actor}: ${title}`;

      this.pushEvent(
        this.hostname,
        "normal",
        "board.watcher.fired",
        `Watcher "${watcher.name}" → ${watcher.targetKind}:${watcher.target}`,
        text.slice(0, 140),
      );

      const receiptId =
        ev.threadId && ev.messageId && watcher.targetKind !== "attention"
          ? this.board.recordDeliveryReceipt({
              threadId: ev.threadId,
              messageId: ev.messageId,
              targetName: watcher.name,
              targetKind: watcher.targetKind,
              status: "queued",
              detail: `Dispatching to ${watcher.targetKind}`,
            })
          : null;

      if (watcher.targetKind === "spawn") {
        if (!thread || thread.kind !== "task" || thread.status !== "ready") continue;
        const ap = this.board.config.autopilot ?? { enabled: false, mode: "propose" as const };
        const scorecard = this.board.getAutopilotScorecard();
        if (!ap.enabled || ap.mode === "propose") {
          this.board.recordDispatchDecision({
            threadId: thread.id,
            title: thread.title,
            action: "proposed",
            reason: `Autopilot in ${ap.enabled ? ap.mode : "disabled"} mode — ready for ${watcher.target}`,
            target: watcher.target,
          });
          this.board.updateDeliveryReceipt(receiptId, "deferred", "Autopilot in propose/disabled mode");
          continue;
        }
        if (scorecard.downgradedToPropose) {
          this.board.recordDispatchDecision({
            threadId: thread.id,
            title: thread.title,
            action: "downgraded",
            reason: scorecard.downgradeReason || "Auto-downgraded due to rework rate",
            target: watcher.target,
          });
          this.board.updateDeliveryReceipt(receiptId, "deferred", scorecard.downgradeReason || "Downgraded");
          continue;
        }
        if (!this.board.hasAcceptanceCriteria(thread.id)) {
          this.board.recordDispatchDecision({
            threadId: thread.id,
            title: thread.title,
            action: "held_no_criteria",
            reason: "Missing checkable acceptance criteria (add :::plan items or verify_url/verify_cmd)",
            target: watcher.target,
          });
          this.board.settleTask(thread.id, {
            action: "hold",
            actor: "system",
            force: true,
            summary:
              "Held before auto-dispatch: add checkable acceptance criteria (:::plan items, verify_cmd, or verify_url) so autopilot can verify the outcome.",
          });
          this.board.updateDeliveryReceipt(receiptId, "deferred", "Missing acceptance criteria");
          continue;
        }
        if ((thread.labels["blast"] || "").toLowerCase() === "prod") {
          this.board.recordDispatchDecision({
            threadId: thread.id,
            title: thread.title,
            action: "held_blast_prod",
            reason: "blast=prod requires human approval before autonomous execution",
            target: watcher.target,
          });
          this.board.settleTask(thread.id, {
            action: "hold",
            actor: "system",
            force: true,
            summary: "Held before auto-dispatch: blast=prod requires your approval before execution.",
          });
          this.board.updateDeliveryReceipt(receiptId, "deferred", "blast=prod requires human decision");
          continue;
        }

        const claimed = this.board.claimTask({ threadId: thread.id, actor: watcher.name });
        if (!claimed.ok) {
          this.board.updateDeliveryReceipt(receiptId, "deferred", `Not claimed (${claimed.reason})`);
          continue;
        }
        this.board.recordDispatchDecision({
          threadId: thread.id,
          title: thread.title,
          action: "dispatched",
          reason: `Claimed (epoch ${claimed.claimEpoch}) & spawned via ${watcher.target}`,
          target: watcher.target,
        });

        const spawnTarget = watcher.target.trim();
        const isCapySpawn = spawnTarget.toLowerCase().startsWith("capy:");
        const isT3Spawn = spawnTarget.toLowerCase().startsWith("t3:");
        const spawnPrompt = `${text}\n\n(Board thread ${thread.id}, actor=${watcher.name}, claimEpoch=${claimed.claimEpoch}. Use actor="${watcher.name}" and claimEpoch=${claimed.claimEpoch} for board_task_renew / board_task_settle, and submit :::result proof with action="request_verification".)`;
        const launchPromise = isCapySpawn
          ? this.runAction("agents-capy", "start", {
              project: watcher.spawnProject || spawnTarget.slice(5).trim() || thread.labels["repo"] || "",
              title: thread.title,
              message: spawnPrompt,
              requestId: `board-${thread.id}`,
            })
          : isT3Spawn
            ? this.runAction(
                "agents-t3",
                "start",
                {
                  project: watcher.spawnProject || spawnTarget.slice(3).trim() || thread.labels["repo"] || "",
                  title: thread.title,
                  message: spawnPrompt,
                },
                watcher.spawnHost,
              )
            : this.runAction("agents-herdr", "spawn", {
                command: spawnTarget.replace(/^herdr:/i, "").trim() || "claude",
                machine: watcher.spawnHost,
                task: spawnPrompt,
                keep: true,
                labels: { "board.thread": thread.id },
              });
        void launchPromise
          .then((r) => {
            this.board?.updateDeliveryReceipt(receiptId, r.ok ? "delivered" : "failed", r.message);
            if (!r.ok) {
              // Release the claim immediately on launch failure so the task does not sit wedged for the full lease
              this.board?.settleTask(thread.id, {
                action: "release",
                actor: "system",
                force: true,
                summary: `Auto-spawn failed (${r.message}); returned task to ready.`,
              });
            } else {
              const data = (r.data ?? {}) as { threadId?: string; host?: string };
              if (data.threadId) {
                this.board?.updateLabels(thread.id, {
                  actor: watcher.name,
                  set: isCapySpawn
                    ? {
                        capy_thread: data.threadId,
                        session_id: data.threadId,
                        session_kind: "capy",
                        session_host: "cloud",
                      }
                    : {
                        t3_thread: data.threadId,
                        session_id: data.threadId,
                        session_kind: "t3",
                        ...(data.host ? { session_host: data.host } : {}),
                      },
                });
              }
            }
            this.emitChange();
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            this.board?.updateDeliveryReceipt(receiptId, "failed", msg);
            this.board?.settleTask(thread.id, {
              action: "release",
              actor: "system",
              force: true,
              summary: `Auto-spawn error (${msg}); returned task to ready.`,
            });
            this.emitChange();
          });
      } else if (watcher.targetKind === "capy") {
        const rawTarget = watcher.target.trim();
        const isSpawn = rawTarget.toLowerCase().startsWith("spawn:");
        const isCaptain = rawTarget.toLowerCase().startsWith("captain:");
        const capyPromise =
          isSpawn || isCaptain
            ? this.runAction("agents-capy", "start", {
                project: watcher.spawnProject || rawTarget.slice(isCaptain ? 8 : 6).trim() || thread?.labels["repo"] || "",
                title: title,
                message: text,
                captain: isCaptain,
                requestId: `board-${ev.threadId || ev.cursor}-${watcher.name}`,
              })
            : this.runAction("agents-capy", "send", {
                threadId: rawTarget,
                text,
                delivery: "steer",
              });
        void capyPromise
          .then((r) => {
            this.board?.updateDeliveryReceipt(receiptId, r.ok ? "delivered" : "failed", r.message);
            if (r.ok && (isSpawn || isCaptain) && ev.threadId) {
              const data = (r.data ?? {}) as { threadId?: string };
              if (data.threadId) {
                this.board?.updateLabels(ev.threadId, {
                  actor: watcher.name,
                  set: {
                    capy_thread: data.threadId,
                    session_id: data.threadId,
                    session_kind: "capy",
                    session_host: "cloud",
                  },
                });
              }
            }
            this.emitChange();
          })
          .catch((err) => {
            this.board?.updateDeliveryReceipt(receiptId, "failed", err instanceof Error ? err.message : String(err));
            this.emitChange();
          });
      } else if (watcher.targetKind === "rex") {
        void this.runAction("agents-rex", "send", { target: watcher.target, text })
          .then((r) => {
            this.board?.updateDeliveryReceipt(receiptId, r.ok ? "delivered" : "failed", r.message);
            this.emitChange();
          })
          .catch((err) => {
            this.board?.updateDeliveryReceipt(receiptId, "failed", err instanceof Error ? err.message : String(err));
            this.emitChange();
          });
      } else if (watcher.targetKind === "herdr") {
        const herdrPromise = watcher.target.toLowerCase().startsWith("spawn:")
          ? (() => {
              const spec = watcher.target.slice(6).trim();
              const atIdx = spec.indexOf("@");
              const command = (atIdx > 0 ? spec.slice(0, atIdx) : spec).trim() || "claude";
              const machine = atIdx > 0 ? spec.slice(atIdx + 1).trim() : undefined;
              return this.runAction("agents-herdr", "spawn", {
                command,
                machine,
                task: text,
                keep: true,
                labels: {
                  ...(ev.threadId ? { "board.thread": ev.threadId } : {}),
                  ...(thread?.labels["product"] ? { product: thread.labels["product"] } : {}),
                },
              });
            })()
          : this.runAction("agents-herdr", "send", { target: watcher.target, text });
        void herdrPromise
          .then((r) => {
            this.board?.updateDeliveryReceipt(receiptId, r.ok ? "delivered" : "failed", r.message);
            this.emitChange();
          })
          .catch((err) => {
            this.board?.updateDeliveryReceipt(receiptId, "failed", err instanceof Error ? err.message : String(err));
            this.emitChange();
          });
      } else if (watcher.targetKind === "xor_agent") {
        const apiKey = this.board.config.xorApiKey || process.env["XOR_API_KEY"] || "";
        if (apiKey) {
          const baseUrl = (this.board.config.xorBaseUrl || "https://systemofreason.com").replace(/\/$/, "");
          const slash = watcher.target.indexOf("/");
          const project = slash > 0 ? watcher.target.slice(0, slash) : this.board.config.xorProject || "board";
          const name = slash > 0 ? watcher.target.slice(slash + 1) : watcher.target;
          void fetch(`${baseUrl}/v1/automations_write`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ op: "run_now", project, name }),
            signal: AbortSignal.timeout(8000),
          })
            .then((resp) => {
              this.board?.updateDeliveryReceipt(
                receiptId,
                resp.ok ? "delivered" : "failed",
                resp.ok ? `Accepted (HTTP ${resp.status})` : `HTTP ${resp.status}`,
              );
              this.emitChange();
            })
            .catch((err) => {
              this.board?.updateDeliveryReceipt(receiptId, "failed", err instanceof Error ? err.message : String(err));
              this.emitChange();
            });
        } else {
          this.board?.updateDeliveryReceipt(receiptId, "failed", "Missing XOR API key");
        }
      } else if (watcher.targetKind === "webhook") {
        if (/^https?:\/\//i.test(watcher.target)) {
          if ((watcher.signing === "standard-webhooks" || watcher.authHeader) && !watcher.authToken) {
            this.board?.updateDeliveryReceipt(receiptId, "failed", "Missing webhook secret");
            this.pushEvent(
              this.hostname,
              "high",
              "board.watcher.skipped",
              `Watcher "${watcher.name}" skipped (missing webhook secret)`,
              `Set auth_token_env in ~/.config/tui-bridge/env and restart the daemon`,
            );
            continue;
          }
          const rawBody = JSON.stringify({
            watcher: watcher.name,
            event_type: ev.type,
            cursor: ev.cursor,
            thread_id: ev.threadId,
            channel: ev.channel,
            kind: thread?.kind ?? "",
            status: thread?.status ?? "",
            title,
            actor: ev.actor,
            author: thread?.author ?? ev.actor,
            assignee: thread?.assignee ?? "",
            claimed_by: thread?.claimedBy ?? "",
            claimedBy: thread?.claimedBy ?? "",
            body: thread?.latestMessage?.body ?? preview,
            product: thread?.labels["product"] ?? "",
            labels: thread?.labels ?? {},
            prompt: text,
            snippet: preview,
            event: ev,
            thread,
            text,
          });
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (watcher.authToken) {
            const useStandardWebhooks =
              watcher.signing === "standard-webhooks" ||
              (!watcher.authHeader && watcher.authToken.startsWith("whsec_"));
            if (useStandardWebhooks) {
              Object.assign(headers, signStandardWebhook(watcher.authToken, rawBody));
            } else if (watcher.authHeader && watcher.authHeader.toLowerCase() !== "authorization") {
              headers[watcher.authHeader] = watcher.authToken;
            } else {
              headers["Authorization"] = watcher.authToken.startsWith("Bearer ")
                ? watcher.authToken
                : `Bearer ${watcher.authToken}`;
            }
          }
          void fetch(watcher.target, {
            method: "POST",
            headers,
            body: rawBody,
            signal: AbortSignal.timeout(8000),
          })
            .then((resp) => {
              this.board?.updateDeliveryReceipt(
                receiptId,
                resp.ok ? "delivered" : "failed",
                resp.ok ? `Received (HTTP ${resp.status})` : `HTTP ${resp.status}`,
              );
              if (!resp.ok) {
                this.pushEvent(
                  this.hostname,
                  "high",
                  "board.watcher.error",
                  `Watcher "${watcher.name}" webhook HTTP ${resp.status}`,
                  watcher.target,
                );
              }
              this.emitChange();
            })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              this.board?.updateDeliveryReceipt(receiptId, "failed", msg);
              this.pushEvent(
                this.hostname,
                "high",
                "board.watcher.error",
                `Watcher "${watcher.name}" webhook failed`,
                msg,
              );
              this.emitChange();
            });
        }
      } else if (watcher.targetKind === "attention") {
        const id = `board-watcher:${watcher.name}:${ev.threadId || ev.cursor}`;
        const existingIdx = this.watcherAttention.findIndex((x) => x.id === id);
        const item = {
          id,
          severity: "high" as const,
          category: "custom" as const,
          title: `[${watcher.name}] ${title}`,
          subtitle: preview.slice(0, 100),
          host: this.hostname,
          pluginId: "board",
          sinceMs: ev.createdAt,
          expiresAt: Date.now() + 15 * 60_000,
        };
        if (existingIdx >= 0) {
          this.watcherAttention[existingIdx] = item;
        } else {
          this.watcherAttention.unshift(item);
          if (this.watcherAttention.length > 10) this.watcherAttention.length = 10;
        }
      }
    }
  }

  /**
   * Two-way local session delivery: when a human or coordinator posts a reply on a Board thread
   * linked to a local T3 / Herdr / Rex session, deliver that reply directly to the owning session
   * on its host (deduplicated per message ID, never echoing self/autoMirror messages, and guarding
   * active Herdr/Rex working panes).
   */
  private deliverBoardReplyToLinkedSession(ev: BoardEvent): void {
    if (!this.board || !this.board.hasWriterLock()) return;
    if (ev.type !== "message.posted" && ev.type !== "proposal.approved" && ev.type !== "task.reopened") return;
    if (!ev.threadId || !ev.messageId) return;

    const dedupeKey = `session_delivered:${ev.messageId}`;
    if (this.board.getSyncMeta(dedupeKey)) return;

    const full = this.board.getThread(ev.threadId);
    if (!full) return;
    const { thread, messages } = full;
    if (thread.status === "completed" || thread.status === "canceled" || thread.status === "failed") return;
    if ((thread.labels["auto_deliver"] || "").toLowerCase() === "false") return;

    const msg = messages.find((m) => m.id === ev.messageId) ?? messages[messages.length - 1];
    if (!msg || msg.noSync) return;
    if (msg.data?.["autoMirror"] === true || msg.body.startsWith("[auto] ")) return;

    const storedLink = this.board.getSessionLinkForThread(thread.id);
    const labelCapy = thread.labels["capy_thread"]?.trim() || "";
    const labelT3 = thread.labels["t3_thread"]?.trim() || "";
    const labelSid = thread.labels["session_id"]?.trim() || labelCapy || labelT3;
    const sessionId = storedLink?.sessionId || labelSid;
    if (!sessionId) return;

    const ownerActor = (storedLink?.actor || thread.claimedBy || thread.assignee || "").trim().toLowerCase();
    const senderActor = (ev.actor || msg.author || "").trim().toLowerCase();
    if (!senderActor || (ownerActor && senderActor === ownerActor)) return;

    const kind = (
      storedLink?.kind ||
      thread.labels["session_kind"] ||
      (labelCapy ? "capy" : labelT3 ? "t3" : "")
    )
      .trim()
      .toLowerCase();
    if (kind !== "t3" && kind !== "herdr" && kind !== "rex" && kind !== "capy") return;

    const targetHostRaw = (storedLink?.host || thread.labels["session_host"] || "").trim();
    const targetHost =
      kind === "capy"
        ? undefined
        : targetHostRaw && targetHostRaw !== this.hostname
          ? targetHostRaw
          : undefined;

    const pluginId =
      kind === "capy"
        ? "agents-capy"
        : kind === "t3"
          ? "agents-t3"
          : kind === "herdr"
            ? "agents-herdr"
            : "agents-rex";
    if (!targetHost && !this.pluginStates.has(pluginId)) return;

    const liveAgents = this.getAllLiveAgents();
    const liveMatch = liveAgents.find(
      (a) =>
        a.jump?.sessionId?.trim() === sessionId ||
        (storedLink?.target && a.jump?.target?.trim() === storedLink.target),
    );
    if ((kind === "herdr" || kind === "rex") && liveMatch?.status === "working") {
      this.board.recordDeliveryReceipt({
        threadId: thread.id,
        messageId: msg.id,
        targetName: `${kind.toUpperCase()} (${targetHostRaw || this.hostname})`,
        targetKind: "session",
        status: "deferred",
        detail: "Session is currently busy",
      });
      this.pushEvent(
        targetHostRaw || this.hostname,
        "normal",
        "board.session.deferred",
        `Deferred Board reply to busy ${kind} session ${sessionId.slice(0, 12)}`,
        `${ev.actor}: ${msg.body.slice(0, 100)}`,
      );
      return;
    }

    // Mark delivered before async dispatch so re-entrant pulls never double-deliver
    this.board.setSyncMeta(dedupeKey, String(Date.now()));
    const sessionReceiptId = this.board.recordDeliveryReceipt({
      threadId: thread.id,
      messageId: msg.id,
      targetName: `${kind.toUpperCase()} (${targetHostRaw || this.hostname})`,
      targetKind: "session",
      status: "queued",
      detail: `Delivering to ${sessionId.slice(0, 12)}`,
    });

    const text = `[Board #${ev.channel} ${thread.id}] ${ev.actor}: ${msg.body}`;
    const actionArgs: Record<string, unknown> =
      kind === "capy"
        ? { threadId: sessionId, text, delivery: "steer" }
        : kind === "t3"
          ? { sessionId, text }
          : { target: storedLink?.target || liveMatch?.jump?.target || sessionId, text };

    this.pushEvent(
      targetHostRaw || this.hostname,
      "normal",
      "board.session.delivered",
      `Board reply from ${ev.actor} → ${kind}:${sessionId.slice(0, 12)}`,
      msg.body.slice(0, 120),
    );
    void this.runAction(pluginId, "send", actionArgs, targetHost)
      .then((r) => {
        this.board?.updateDeliveryReceipt(sessionReceiptId, r.ok ? "delivered" : "failed", r.message);
        this.emitChange();
      })
      .catch((err) => {
        this.board?.updateDeliveryReceipt(
          sessionReceiptId,
          "failed",
          err instanceof Error ? err.message : String(err),
        );
        this.emitChange();
      });
  }
}

function synthesizeAttention(
  agents: AgentItem[],
  bots: BotItem[],
  workLanes: WorkLane[],
  usage: UsageSnapshot | null,
  explicit: AttentionItem[],
  host: string,
): AttentionItem[] {
  const out: AttentionItem[] = [...explicit];
  const seen = new Set(out.map((x) => x.id));

  for (const a of agents) {
    if (a.status !== "blocked" && a.status !== "review") continue;
    const id = `attn:agent:${a.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      severity: a.status === "blocked" ? "critical" : "high",
      category: "agent",
      title: `${a.statusLabel}: ${a.name}`,
      subtitle: [a.kindLabel, a.workspace, a.latest || a.activity].filter(Boolean).join(" · "),
      host: a.host,
      pluginId: "agents",
      sinceMs: a.sinceMs,
      action: a.actions?.[0],
    });
  }

  const activeAgentNames = new Set(agents.map((a) => a.name));
  for (const b of bots) {
    if (!b.attention || activeAgentNames.has(b.name)) continue;
    const id = `attn:bot:${b.id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      severity: "high",
      category: "bot",
      title: `Unread bot: ${b.name}`,
      subtitle: b.streaming ? "Streaming response" : "Waiting for reply",
      host: b.host,
      pluginId: "bots",
      action: b.jumpUrl
        ? {
            id: "open",
            pluginId: "bots",
            label: `Open ${b.name}`,
            host: b.host,
            args: { url: b.jumpUrl },
            mutating: true,
          }
        : undefined,
    });
  }

  for (const lane of workLanes) {
    for (const item of lane.items) {
      if (!item.attention) continue;
      const id = `attn:work:${lane.id}:${item.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const category: AttentionItem["category"] =
        lane.id === "github"
          ? "pr"
          : lane.id === "calendar"
            ? "meeting"
            : lane.id === "todoist"
              ? "task"
              : "custom";
      out.push({
        id,
        severity: item.tone === "danger" ? "critical" : item.badge === "NOW" ? "critical" : "high",
        category,
        title: item.badge ? `[${item.badge}] ${item.title}` : item.title,
        subtitle: item.meta,
        host,
        pluginId: lane.pluginId,
        action: item.actions?.[0],
      });
    }
  }

  if (usage) {
    const w7 = usage.windows["7d"];
    for (const p of w7.providers) {
      if (typeof p.quotaUsedPct === "number" && p.quotaUsedPct >= 85) {
        const id = `attn:quota:${p.id}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          severity: p.quotaUsedPct >= 95 ? "critical" : "high",
          category: "quota",
          title: `${p.label} quota at ${p.quotaUsedPct}%`,
          subtitle: [p.quotaLabel, p.resetLabel].filter(Boolean).join(" · "),
          host,
          pluginId: p.id === "capy" ? "agents-capy" : "usage-aggregator",
        });
      }
    }
  }

  return out;
}

function mergeUsageSnapshots(
  local: UsageSnapshot | null,
  remotes: UsageSnapshot[],
  opts?: { scopeLabel?: string; keepSourceLabels?: boolean },
): UsageSnapshot | null {
  if (!local && remotes.length === 0) return null;
  if (remotes.length === 0) return local;
  const all = [local, ...remotes].filter((x): x is UsageSnapshot => x !== null);
  const base = all[0]!;
  const keys = ["24h", "7d", "30d", "90d"] as const;
  const windows = {} as UsageSnapshot["windows"];

  for (const k of keys) {
    const bw = base.windows[k];
    const dailyMap = new Map<string, number>();
    bw.dailyLabels.forEach((lbl, idx) => dailyMap.set(lbl, bw.dailyTokens[idx] ?? 0));

    const provMap = new Map<string, (typeof bw.providers)[number]>();
    for (const p of bw.providers) {
      provMap.set(p.id, {
        ...p,
        models: p.models ? p.models.map((m) => ({ ...m })) : [],
      });
    }

    let totalTokens = bw.totalTokens;
    let sessions = bw.sessions;
    let estimatedCostUsd = bw.estimatedCostUsd;
    let reportedCostUsd = bw.reportedCostUsd;

    for (const other of all.slice(1)) {
      const ow = other.windows[k];
      totalTokens += ow.totalTokens;
      sessions += ow.sessions;
      estimatedCostUsd += ow.estimatedCostUsd;
      reportedCostUsd += ow.reportedCostUsd;
      ow.dailyLabels.forEach((lbl, idx) => {
        dailyMap.set(lbl, (dailyMap.get(lbl) ?? 0) + (ow.dailyTokens[idx] ?? 0));
      });
      for (const p of ow.providers) {
        const cur = provMap.get(p.id);
        if (!cur) {
          provMap.set(p.id, {
            ...p,
            models: p.models ? p.models.map((m) => ({ ...m })) : [],
          });
        } else {
          // Sum machine-local transcript tokens/costs/models; keep freshest account-wide quota pct (never sum quotas!)
          cur.tokens += p.tokens;
          cur.inputTokens = (cur.inputTokens ?? 0) + (p.inputTokens ?? 0);
          cur.outputTokens = (cur.outputTokens ?? 0) + (p.outputTokens ?? 0);
          cur.cacheReadTokens = (cur.cacheReadTokens ?? 0) + (p.cacheReadTokens ?? 0);
          cur.cacheWriteTokens = (cur.cacheWriteTokens ?? 0) + (p.cacheWriteTokens ?? 0);
          cur.sessions += p.sessions;
          cur.estimatedCostUsd = (cur.estimatedCostUsd ?? 0) + (p.estimatedCostUsd ?? 0) || null;
          cur.reportedCostUsd = (cur.reportedCostUsd ?? 0) + (p.reportedCostUsd ?? 0) || null;
          if (p.models && p.models.length > 0) {
            const mMap = new Map<string, { model: string; tokens: number; costUsd: number | null }>();
            for (const m of cur.models ?? []) {
              mMap.set(m.model, { model: m.model, tokens: m.tokens, costUsd: m.costUsd ?? null });
            }
            for (const m of p.models) {
              const ex = mMap.get(m.model);
              if (!ex) {
                mMap.set(m.model, { model: m.model, tokens: m.tokens, costUsd: m.costUsd ?? null });
              } else {
                ex.tokens += m.tokens;
                const sumCost = (ex.costUsd ?? 0) + (m.costUsd ?? 0);
                ex.costUsd = sumCost > 0 ? sumCost : null;
              }
            }
            cur.models = [...mMap.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 6);
          }
          if (cur.quotaUsedPct === null || cur.quotaUsedPct === undefined) {
            cur.quotaUsedPct = p.quotaUsedPct;
            cur.quotaLabel = p.quotaLabel;
            cur.resetLabel = p.resetLabel;
          }
        }
      }
    }

    const dailyLabels = [...dailyMap.keys()].sort();
    windows[k] = {
      key: k,
      totalTokens,
      sessions,
      estimatedCostUsd,
      reportedCostUsd,
      dailyLabels,
      dailyTokens: dailyLabels.map((l) => dailyMap.get(l) ?? 0),
      providers: [...provMap.values()].sort(
        (a, b) => b.tokens - a.tokens || (b.quotaUsedPct ?? -1) - (a.quotaUsedPct ?? -1),
      ),
    };
  }

  return {
    generatedAt: Math.max(...all.map((u) => u.generatedAt)),
    scopeLabel: opts?.scopeLabel ?? `${all.length} hosts`,
    windows,
    sources: all.flatMap((u) =>
      u.sources.map((s) => ({
        ...s,
        label:
          opts?.keepSourceLabels || !u.scopeLabel || s.label.includes(`(${u.scopeLabel})`)
            ? s.label
            : `${s.label} (${u.scopeLabel})`,
      })),
    ),
  };
}
