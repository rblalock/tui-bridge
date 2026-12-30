import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  parseBoardBlocks,
  parseBoardFilterQuery,
  type AgentItem,
  type BoardAutopilotScorecard,
  type BoardChannel,
  type BoardDeliveryReceipt,
  type BoardFileOverlap,
  type BoardMessage,
  type BoardPlanBlock,
  type BoardThread,
  type MachineInfo,
} from "@tui-bridge/sdk/browser";
import {
  deleteDraft,
  fetchBoardActors,
  fetchBoardThread,
  fetchDraft,
  previewWake,
  runBoardAction,
  runPluginAction,
  saveDraft,
  searchBoardThreads,
  type BoardActorEntry,
  type WakePreviewResponse,
} from "../lib/api.ts";
import {
  cleanPreviewSnippet,
  formatClockTime,
  formatLeaseRemaining,
  formatRelativeAge,
  getThreadNeedsYouReason,
  isThreadNeedsYou,
} from "../lib/format.ts";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../ui/primitives.tsx";
import { BoardComposer, type ParsedSlashCommand } from "./BoardComposer.tsx";
import {
  ActorAvatar,
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CopyIcon,
  ExternalIcon,
  FilterIcon,
  PlusIcon,
  SearchIcon,
  SpinnerIcon,
} from "./Icons.tsx";
import { InteractiveBlockRenderer } from "./InteractiveBlocks.tsx";
import { MarkdownProse } from "./MarkdownProse.tsx";

interface Props {
  channelFilter: string | null;
  onClearChannelFilter: () => void;
  threads: BoardThread[];
  channels: BoardChannel[];
  agents: AgentItem[];
  machines: MachineInfo[];
  hasT3Plugin: boolean;
  snapshotGeneratedAt?: number;
  boardHalted?: boolean;
  boardHaltedBy?: string;
  boardHaltReason?: string;
  scorecard?: BoardAutopilotScorecard;
  activeOverlaps?: BoardFileOverlap[];
  humanActor: string;
  readOnly: boolean;
  selectedThreadId: string | null;
  onSelectThread: (id: string | null) => void;
  onJumpToAgent: (agentId: string) => void;
  onOpenLightbox: (src: string, alt: string) => void;
  onActivity: (kind: "busy" | "done" | "error", label: string) => void;
  newDialogOpen: boolean;
  onNewDialogOpenChange: (open: boolean) => void;
}

type StatusPreset = "active" | "all" | "held" | "ready" | "completed";
type KindPreset = "all" | "task" | "proposal" | "discussion";
type InboxLens = "briefing" | "all";

const STORAGE_LENS_KEY = "tui_bridge_board_lens";
const STORAGE_COLLAPSED_KEY = "tui_bridge_board_collapsed";
const STORAGE_RECAP_OPEN_KEY = "tui_bridge_board_recap_open";

function readStoredLens(): InboxLens {
  try {
    const saved = localStorage.getItem(STORAGE_LENS_KEY);
    if (saved === "briefing" || saved === "all") return saved;
  } catch {
    // ignore storage errors
  }
  return "briefing";
}

function readStoredCollapsedGroups(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(STORAGE_COLLAPSED_KEY);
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
    // ignore storage errors
  }
  return {};
}

function readStoredRecapOpen(): boolean | null {
  try {
    const saved = localStorage.getItem(STORAGE_RECAP_OPEN_KEY);
    if (saved === "true") return true;
    if (saved === "false") return false;
  } catch {
    // ignore storage errors
  }
  return null;
}

export function BoardView({
  channelFilter,
  onClearChannelFilter,
  threads: snapshotThreads,
  channels,
  agents,
  machines,
  hasT3Plugin,
  snapshotGeneratedAt = 0,
  boardHalted = false,
  boardHaltedBy,
  boardHaltReason,
  scorecard,
  activeOverlaps = [],
  humanActor,
  readOnly,
  selectedThreadId,
  onSelectThread,
  onJumpToAgent,
  onOpenLightbox,
  onActivity,
  newDialogOpen,
  onNewDialogOpenChange,
}: Props) {
  const [lens, setLens] = useState<InboxLens>(readStoredLens);
  const [filterText, setFilterText] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);
  const [statusPreset, setStatusPreset] = useState<StatusPreset>(() =>
    readStoredLens() === "all" ? "all" : "active",
  );
  const [kindPreset, setKindPreset] = useState<KindPreset>("all");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(readStoredCollapsedGroups);
  const [recapExpandedOverride, setRecapExpandedOverride] = useState<boolean | null>(readStoredRecapOpen);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_LENS_KEY, lens);
    } catch {
      // ignore
    }
  }, [lens]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_COLLAPSED_KEY, JSON.stringify(collapsedGroups));
    } catch {
      // ignore
    }
  }, [collapsedGroups]);

  useEffect(() => {
    try {
      if (recapExpandedOverride === null) localStorage.removeItem(STORAGE_RECAP_OPEN_KEY);
      else localStorage.setItem(STORAGE_RECAP_OPEN_KEY, String(recapExpandedOverride));
    } catch {
      // ignore
    }
  }, [recapExpandedOverride]);

  const [searchResults, setSearchResults] = useState<BoardThread[] | null>(null);
  const [searchTotal, setSearchTotal] = useState<number | null>(null);

  const [detailThread, setDetailThread] = useState<BoardThread | null>(null);
  const [messages, setMessages] = useState<BoardMessage[]>([]);
  const [receipts, setReceipts] = useState<BoardDeliveryReceipt[]>([]);
  const [pendingOutboxIds, setPendingOutboxIds] = useState<string[]>([]);
  const [backendActive, setBackendActive] = useState<"sqlite" | "xor">("sqlite");
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  const [replyBody, setReplyBody] = useState("");
  const [sendingReply, setSendingReply] = useState(false);
  const [wakeInfo, setWakeInfo] = useState<WakePreviewResponse | null>(null);
  const [knownActors, setKnownActors] = useState<BoardActorEntry[]>([]);

  const [startT3Open, setStartT3Open] = useState(false);
  const [startHost, setStartHost] = useState("");
  const [startProject, setStartProject] = useState("");
  const [startingT3, setStartingT3] = useState(false);

  const [newChannel, setNewChannel] = useState("tasks");
  const [newKind, setNewKind] = useState<"task" | "proposal" | "discussion">("task");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newAssignee, setNewAssignee] = useState("");
  const [creatingThread, setCreatingThread] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const replyInputRef = useRef<HTMLTextAreaElement>(null);
  const newBodyInputRef = useRef<HTMLTextAreaElement>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevThreadRef = useRef<string | null>(null);
  const prevMessageCountRef = useRef<number>(0);
  const forceScrollBottomRef = useRef<boolean>(false);
  const isNearBottomRef = useRef<boolean>(true);

  // Compact Board-only change signature so server-backed views (All / Completed / Search) stay live on WebSocket updates
  const boardSnapshotSignature = useMemo(() => {
    let maxUpdated = 0;
    let msgTotal = 0;
    let statusHash = 0;
    for (const t of snapshotThreads) {
      if (t.updatedAt > maxUpdated) maxUpdated = t.updatedAt;
      msgTotal += t.messageCount ?? 0;
      statusHash = (statusHash * 31 + t.status.charCodeAt(0) + (t.status.charCodeAt(1) || 0)) >>> 0;
    }
    return `${snapshotThreads.length}:${maxUpdated}:${msgTotal}:${statusHash}:${detailThread?.id ?? ""}:${detailThread?.status ?? ""}:${detailThread?.updatedAt ?? 0}`;
  }, [snapshotThreads, detailThread?.id, detailThread?.status, detailThread?.updatedAt]);

  // Server-side FTS5 search whenever query or non-default filters are active
  useEffect(() => {
    const raw = filterText.trim();
    const needsServer = Boolean(raw) || statusPreset === "completed" || statusPreset === "all";
    if (!needsServer) {
      setSearchResults(null);
      setSearchTotal(null);
      return;
    }
    const parsed = parseBoardFilterQuery(raw);
    const effectiveStatus =
      parsed.status ??
      (statusPreset === "all" ? undefined : statusPreset === "active" ? "active" : statusPreset);
    const effectiveKind = parsed.kind ?? (kindPreset === "all" ? undefined : kindPreset);
    const effectiveChan = parsed.channel ?? channelFilter ?? undefined;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchBoardThreads({
        q: parsed.q,
        channel: effectiveChan,
        kind: effectiveKind,
        status: effectiveStatus,
        assignee: parsed.assignee,
        author: parsed.author,
        participant: parsed.participant,
        product: parsed.labels?.["product"],
        limit: 80,
      })
        .then((res) => {
          if (cancelled) return;
          setSearchResults(res.threads);
          setSearchTotal(res.total);
        })
        .catch(() => {
          if (!cancelled) setSearchResults(null);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [filterText, statusPreset, kindPreset, channelFilter, boardSnapshotSignature]);

  const hasExplicitFilter = Boolean(
    filterText.trim() || channelFilter || statusPreset !== "active" || kindPreset !== "all",
  );
  const effectiveLens: InboxLens = hasExplicitFilter ? "all" : lens;

  const filteredThreads = useMemo(() => {
    let base: BoardThread[];
    if (searchResults) {
      // Overlay fresher live snapshot / detail state immediately so settled or newly-replied threads never look stale
      const freshById = new Map<string, BoardThread>();
      for (const t of snapshotThreads) freshById.set(t.id, t);
      if (detailThread) {
        const cur = freshById.get(detailThread.id);
        if (!cur || detailThread.updatedAt >= cur.updatedAt) {
          freshById.set(detailThread.id, detailThread);
        }
      }
      base = searchResults.map((t) => {
        const fresh = freshById.get(t.id);
        return fresh && (fresh.updatedAt > t.updatedAt || fresh.status !== t.status) ? fresh : t;
      });
    } else {
      base = snapshotThreads;
    }
    return base
      .filter((t) => {
        if (channelFilter && t.channel.toLowerCase() !== channelFilter.toLowerCase()) return false;
        if (kindPreset !== "all" && t.kind !== kindPreset) return false;
        if (statusPreset === "active" && (t.status === "completed" || t.status === "canceled")) return false;
        if (statusPreset === "held" && t.status !== "held") return false;
        if (statusPreset === "ready" && t.status !== "ready") return false;
        if (statusPreset === "completed" && t.status !== "completed") return false;
        return true;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [searchResults, snapshotThreads, detailThread, channelFilter, kindPreset, statusPreset]);

  const recentVerified = useMemo(() => {
    return snapshotThreads
      .filter((t) => t.status === "completed")
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 12);
  }, [snapshotThreads]);

  const groupedInbox = useMemo(() => {
    const needs: BoardThread[] = [];
    const active: BoardThread[] = [];
    const completed: BoardThread[] = [];
    for (const t of filteredThreads) {
      if (t.status === "completed" || t.status === "canceled") completed.push(t);
      else if (isThreadNeedsYou(t, humanActor)) needs.push(t);
      else active.push(t);
    }
    return { needs, active, completed };
  }, [filteredThreads, humanActor]);

  const recapOpen = recapExpandedOverride ?? groupedInbox.needs.length === 0;

  const isGroupCollapsed = useCallback(
    (key: string): boolean => {
      const explicit = collapsedGroups[key];
      if (typeof explicit === "boolean") return explicit;
      if (key === "completed") {
        return groupedInbox.needs.length > 0 || groupedInbox.active.length > 0;
      }
      return false;
    },
    [collapsedGroups, groupedInbox.needs.length, groupedInbox.active.length],
  );

  const flatOrder = useMemo(() => {
    if (effectiveLens === "briefing") {
      return [...groupedInbox.needs, ...(recapOpen ? recentVerified : [])];
    }
    return [
      ...(isGroupCollapsed("needs") ? [] : groupedInbox.needs),
      ...(isGroupCollapsed("active") ? [] : groupedInbox.active),
      ...(isGroupCollapsed("completed") ? [] : groupedInbox.completed),
    ];
  }, [effectiveLens, groupedInbox, recapOpen, recentVerified, isGroupCollapsed]);

  const effectiveId =
    selectedThreadId && flatOrder.some((t) => t.id === selectedThreadId)
      ? selectedThreadId
      : flatOrder[0]?.id || null;

  const snapshotThreadVersion = useMemo(() => {
    if (!effectiveId) return 0;
    const found = snapshotThreads.find((t) => t.id === effectiveId);
    return found ? found.updatedAt + (found.messageCount ?? 0) : 0;
  }, [effectiveId, snapshotThreads]);

  const applyDetailResponse = useCallback(
    (res: Awaited<ReturnType<typeof fetchBoardThread>>) => {
      setDetailThread(res.thread);
      setMessages(res.messages);
      setReceipts(res.receipts ?? []);
      setPendingOutboxIds(res.pendingOutboxMessageIds ?? []);
      if (res.backendActive) setBackendActive(res.backendActive);
    },
    [],
  );

  useEffect(() => {
    if (!effectiveId) {
      setDetailThread(null);
      setMessages([]);
      setReceipts([]);
      setPendingOutboxIds([]);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    void fetchBoardThread(effectiveId)
      .then((res) => {
        if (cancelled) return;
        applyDetailResponse(res);
      })
      .catch(() => {
        if (!cancelled) {
          setDetailThread(snapshotThreads.find((t) => t.id === effectiveId) || null);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveId, snapshotThreadVersion, applyDetailResponse]);

  // Refresh receipts live while any watcher delivery or XOR outbox write is in flight
  const hasInFlightDelivery = useMemo(
    () => pendingOutboxIds.length > 0 || receipts.some((r) => r.status === "queued"),
    [pendingOutboxIds, receipts],
  );

  useEffect(() => {
    if (!effectiveId || !hasInFlightDelivery) return;
    let cancelled = false;
    const refresh = () => {
      void fetchBoardThread(effectiveId)
        .then((res) => {
          if (!cancelled) applyDetailResponse(res);
        })
        .catch(() => {});
    };
    const timer = window.setTimeout(refresh, 750);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [effectiveId, hasInFlightDelivery, snapshotGeneratedAt, applyDetailResponse]);

  // Auto-scroll conversation to bottom on thread switch, reply send, or new arrival when near bottom
  const scrollMessagesToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = messagesScrollRef.current;
    if (!el) return;
    isNearBottomRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setHasUnreadBelow(false);
  }, []);

  useLayoutEffect(() => {
    const el = messagesScrollRef.current;
    if (!el || !detailThread) return;
    const threadChanged = prevThreadRef.current !== detailThread.id;
    const msgAdded = messages.length > prevMessageCountRef.current;

    if (threadChanged) {
      prevThreadRef.current = detailThread.id;
      prevMessageCountRef.current = messages.length;
      forceScrollBottomRef.current = false;
      isNearBottomRef.current = true;
      el.scrollTop = el.scrollHeight;
      setHasUnreadBelow(false);
      return;
    }

    if (forceScrollBottomRef.current) {
      prevMessageCountRef.current = messages.length;
      forceScrollBottomRef.current = false;
      isNearBottomRef.current = true;
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      setHasUnreadBelow(false);
      return;
    }

    if (msgAdded) {
      prevMessageCountRef.current = messages.length;
      // Check whether the user WAS near the bottom BEFORE React inserted the new message
      if (isNearBottomRef.current) {
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
        setHasUnreadBelow(false);
      } else {
        setHasUnreadBelow(true);
      }
    } else {
      prevMessageCountRef.current = messages.length;
    }
  }, [detailThread?.id, messages.length]);

  // Keep keyboard-selected row visible in the Inbox list
  useEffect(() => {
    if (!effectiveId) return;
    const btn = rowRefs.current.get(effectiveId);
    btn?.scrollIntoView({ block: "nearest" });
  }, [effectiveId]);

  const copyThreadId = useCallback(
    async (tid?: string | null) => {
      const target = tid || detailThread?.id;
      if (!target) return;
      try {
        await navigator.clipboard.writeText(target);
        setCopiedId(true);
        onActivity("done", `Copied ${target}`);
        window.setTimeout(() => setCopiedId(false), 1600);
      } catch {
        onActivity("error", "Clipboard unavailable");
      }
    },
    [detailThread?.id, onActivity],
  );

  useEffect(() => {
    if (!effectiveId) {
      setReplyBody("");
      return;
    }
    let cancelled = false;
    void fetchDraft(effectiveId)
      .then((res) => {
        if (!cancelled) setReplyBody(res.draft?.body || "");
      })
      .catch(() => {
        if (!cancelled) setReplyBody("");
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveId]);

  useEffect(() => {
    if (!effectiveId || readOnly) return;
    const timer = window.setTimeout(() => {
      if (replyBody.trim()) void saveDraft(effectiveId, replyBody).catch(() => {});
      else void deleteDraft(effectiveId).catch(() => {});
    }, 600);
    return () => window.clearTimeout(timer);
  }, [effectiveId, replyBody, readOnly]);

  useEffect(() => {
    if (!effectiveId) {
      setWakeInfo(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void previewWake(effectiveId, replyBody)
        .then(setWakeInfo)
        .catch(() => setWakeInfo(null));
    }, 220);
    return () => window.clearTimeout(timer);
  }, [effectiveId, replyBody, snapshotThreadVersion]);

  const receiptsByMsgId = useMemo(() => {
    const map = new Map<string, BoardDeliveryReceipt[]>();
    for (const r of receipts) {
      const list = map.get(r.messageId) ?? [];
      list.push(r);
      map.set(r.messageId, list);
    }
    return map;
  }, [receipts]);

  useEffect(() => {
    let cancelled = false;
    void fetchBoardActors()
      .then((res) => {
        if (!cancelled && Array.isArray(res.actors)) setKnownActors(res.actors);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [snapshotThreads.length]);

  const mentionActors = useMemo(() => {
    const byLower = new Map<string, BoardActorEntry>();
    for (const a of knownActors) {
      byLower.set(a.handle.toLowerCase(), a);
    }
    const threadHandles = new Set<string>();
    if (detailThread) {
      for (const h of [detailThread.author, detailThread.assignee, detailThread.claimedBy]) {
        const clean = h.trim();
        if (clean) {
          threadHandles.add(clean.toLowerCase());
          if (!byLower.has(clean.toLowerCase())) {
            byLower.set(clean.toLowerCase(), { handle: clean, hasWatcher: false, role: "in thread" });
          }
        }
      }
    }
    for (const m of messages) {
      const clean = m.author.trim();
      if (clean && clean !== "system" && clean !== "scheduler") {
        threadHandles.add(clean.toLowerCase());
        if (!byLower.has(clean.toLowerCase())) {
          byLower.set(clean.toLowerCase(), { handle: clean, hasWatcher: false, role: "in thread" });
        }
      }
    }
    return [...byLower.values()]
      .filter((a) => a.handle.toLowerCase() !== humanActor.toLowerCase())
      .sort((a, b) => {
        if (a.hasWatcher !== b.hasWatcher) return a.hasWatcher ? -1 : 1;
        const aIn = threadHandles.has(a.handle.toLowerCase()) ? 1 : 0;
        const bIn = threadHandles.has(b.handle.toLowerCase()) ? 1 : 0;
        if (aIn !== bIn) return bIn - aIn;
        return a.handle.localeCompare(b.handle);
      });
  }, [knownActors, detailThread, messages, humanActor]);

  const pendingOutboxSet = useMemo(() => new Set(pendingOutboxIds), [pendingOutboxIds]);

  const linkedAgent = useMemo(() => {
    if (!detailThread) return null;
    const sid = detailThread.labels["capy_thread"] || detailThread.labels["t3_thread"] || detailThread.labels["session_id"];
    if (!sid) return null;
    return agents.find((a) => a.jump?.sessionId === sid || a.id.endsWith(`:${sid}`)) ?? null;
  }, [detailThread, agents]);

  const planHistory = useMemo(() => {
    const plans: Array<{ messageId: string; blockIndex: number; block: BoardPlanBlock }> = [];
    for (const msg of messages) {
      const parsed = parseBoardBlocks(msg.body);
      parsed.blocks.forEach((b, idx) => {
        if (b.kind === "plan") plans.push({ messageId: msg.id, blockIndex: idx, block: b });
      });
    }
    return plans;
  }, [messages]);

  const reloadDetail = useCallback(
    async (tid: string) => {
      try {
        const res = await fetchBoardThread(tid);
        applyDetailResponse(res);
      } catch {
        // ignore transient reload failure
      }
    },
    [applyDetailResponse],
  );

  const sendReply = async (body: string, data?: Record<string, unknown>, opts?: { noSync?: boolean }) => {
    if (!effectiveId || !body.trim()) return;
    setSendingReply(true);
    onActivity("busy", opts?.noSync ? "Saving local note…" : "Posting reply…");
    try {
      const res = await runBoardAction("reply", {
        threadId: effectiveId,
        actor: humanActor,
        body: body.trim(),
        ...(data ? { data } : {}),
        ...(opts?.noSync ? { noSync: true } : {}),
      });
      if (!res.ok) throw new Error(res.message);
      if (!data) {
        setReplyBody("");
        void deleteDraft(effectiveId).catch(() => {});
      }
      forceScrollBottomRef.current = true;
      onActivity("done", opts?.noSync ? "Local note saved" : "Reply posted");
      await reloadDetail(effectiveId);
      scrollMessagesToBottom("smooth");
      window.setTimeout(() => {
        void reloadDetail(effectiveId);
      }, 650);
    } catch (err) {
      onActivity("error", err instanceof Error ? err.message : "Failed to post reply");
    } finally {
      setSendingReply(false);
    }
  };

  const settleThread = async (
    action: "complete" | "hold" | "reopen" | "release" | "cancel" | "request_verification",
    tid = effectiveId,
    summary?: string,
  ): Promise<boolean> => {
    if (!tid) return false;
    onActivity("busy", `Updating thread (${action})…`);
    try {
      const res = await runBoardAction(action, {
        threadId: tid,
        actor: humanActor,
        ...(summary ? { summary } : {}),
      });
      if (!res.ok) throw new Error(res.message);
      onActivity("done", res.message || `Thread ${action}d`);
      if (tid === effectiveId) await reloadDetail(tid);
      return true;
    } catch (err) {
      onActivity("error", err instanceof Error ? err.message : "Action failed");
      return false;
    }
  };

  const toggleHalt = async (nextHalt: boolean, reason?: string): Promise<boolean> => {
    onActivity("busy", nextHalt ? "Halting Board dispatch…" : "Resuming Board…");
    try {
      const res = await runBoardAction(nextHalt ? "halt" : "resume", {
        actor: humanActor,
        ...(reason ? { reason } : {}),
      });
      if (!res.ok) throw new Error(res.message);
      onActivity("done", res.message);
      return true;
    } catch (err) {
      onActivity("error", err instanceof Error ? err.message : "Halt toggle failed");
      return false;
    }
  };

  const handleSlashCommand = async (cmd: ParsedSlashCommand): Promise<boolean> => {
    if (cmd.kind === "halt") {
      return toggleHalt(true, cmd.reason || undefined);
    }
    if (cmd.kind === "resume") {
      return toggleHalt(false);
    }
    if (!effectiveId) return false;
    if (cmd.kind === "settle") {
      return settleThread(cmd.action, effectiveId, cmd.summary || undefined);
    }
    if (cmd.kind === "claim") {
      return claimThread(effectiveId);
    }
    if (cmd.kind === "assign") {
      onActivity("busy", cmd.assignee ? `Assigning to @${cmd.assignee}…` : "Clearing assignee…");
      try {
        const res = await runBoardAction("assign", {
          threadId: effectiveId,
          actor: humanActor,
          assignee: cmd.assignee,
        });
        if (!res.ok) throw new Error(res.message);
        onActivity("done", res.message);
        await reloadDetail(effectiveId);
        return true;
      } catch (err) {
        onActivity("error", err instanceof Error ? err.message : "Assign failed");
        return false;
      }
    }
    if (cmd.kind === "schedule") {
      onActivity("busy", "Scheduling follow-up…");
      try {
        const res = await runBoardAction("schedule", {
          threadId: effectiveId,
          actor: humanActor,
          inSec: cmd.inSec,
          prompt: cmd.prompt,
        });
        if (!res.ok) throw new Error(res.message);
        onActivity("done", res.message);
        await reloadDetail(effectiveId);
        return true;
      } catch (err) {
        onActivity("error", err instanceof Error ? err.message : "Schedule failed");
        return false;
      }
    }
    if (cmd.kind === "steer") {
      onActivity("busy", "Queueing steer directive…");
      try {
        const res = await runBoardAction("steer", {
          threadId: effectiveId,
          actor: humanActor,
          directive: cmd.directive,
        });
        if (!res.ok) throw new Error(res.message);
        onActivity("done", res.message);
        await reloadDetail(effectiveId);
        return true;
      } catch (err) {
        onActivity("error", err instanceof Error ? err.message : "Steer failed");
        return false;
      }
    }
    if (cmd.kind === "label") {
      onActivity("busy", "Updating labels…");
      try {
        const res = await runBoardAction("labels", {
          threadId: effectiveId,
          actor: humanActor,
          set: cmd.set,
        });
        if (!res.ok) throw new Error(res.message);
        onActivity("done", res.message);
        await reloadDetail(effectiveId);
        return true;
      } catch (err) {
        onActivity("error", err instanceof Error ? err.message : "Label update failed");
        return false;
      }
    }
    return false;
  };

  const claimThread = async (tid: string): Promise<boolean> => {
    onActivity("busy", "Claiming task…");
    try {
      const res = await runBoardAction("claim", { threadId: tid, actor: humanActor });
      if (!res.ok) throw new Error(res.message);
      onActivity("done", "Task claimed");
      if (tid === effectiveId) await reloadDetail(tid);
      return true;
    } catch (err) {
      onActivity("error", err instanceof Error ? err.message : "Claim failed");
      return false;
    }
  };

  const handleStartInT3 = async () => {
    if (!detailThread || !startProject.trim()) return;
    setStartingT3(true);
    const targetHost = startHost || machines.find((m) => m.online)?.hostname;
    onActivity("busy", `Starting T3 on ${targetHost || "hub"}…`);
    try {
      const rootMsg = messages[0]?.body || detailThread.title;
      const prompt = `Board thread ${detailThread.id} (#${detailThread.channel}): ${detailThread.title}\n\n${rootMsg}`;
      const res = await runPluginAction(
        "agents-t3",
        "start",
        { project: startProject.trim(), title: detailThread.title, message: prompt },
        targetHost,
      );
      if (!res.ok) throw new Error(res.message);
      const data = (res.data ?? {}) as { threadId?: string; host?: string };
      if (data.threadId) {
        await runBoardAction("labels", {
          threadId: detailThread.id,
          actor: humanActor,
          set: {
            t3_thread: data.threadId,
            session_id: data.threadId,
            session_kind: "t3",
            ...(data.host ? { session_host: data.host } : {}),
          },
        });
      }
      setStartT3Open(false);
      onActivity("done", res.message);
      await reloadDetail(detailThread.id);
    } catch (err) {
      onActivity("error", err instanceof Error ? err.message : "Could not start T3 thread");
    } finally {
      setStartingT3(false);
    }
  };

  const handleCreateThread = async () => {
    if (!newTitle.trim()) return;
    setCreatingThread(true);
    onActivity("busy", "Creating Board item…");
    try {
      const res = await runBoardAction("post", {
        channel: newChannel.trim() || "tasks",
        kind: newKind,
        title: newTitle.trim(),
        body: newBody.trim() || newTitle.trim(),
        actor: humanActor,
        ...(newAssignee.trim() ? { assignee: newAssignee.trim().replace(/^@/, "") } : {}),
      });
      if (!res.ok) throw new Error(res.message);
      const createdId = ((res.data as { thread?: { id?: string } } | undefined)?.thread?.id) || null;
      setNewTitle("");
      setNewBody("");
      setNewAssignee("");
      onNewDialogOpenChange(false);
      onActivity("done", "Posted to Board");
      if (createdId) onSelectThread(createdId);
    } catch (err) {
      onActivity("error", err instanceof Error ? err.message : "Failed to create thread");
    } finally {
      setCreatingThread(false);
    }
  };

  const wakeSummary = useMemo(() => {
    if (!wakeInfo) return "Posts to Board";
    const parts: string[] = [];
    if (wakeInfo.linkedSession) {
      const host = wakeInfo.linkedSession.host ? ` on ${wakeInfo.linkedSession.host}` : "";
      parts.push(`Delivers to ${wakeInfo.linkedSession.kind.toUpperCase()}${host}`);
    }
    if (wakeInfo.mentions.length > 0) parts.push(`mentions ${wakeInfo.mentions.join(" ")}`);
    if (wakeInfo.watchers.length > 0) parts.push(`wakes ${wakeInfo.watchers.map((w) => w.name).join(", ")}`);
    return parts.length > 0 ? parts.join(" · ") : "Posts to Board";
  }, [wakeInfo]);

  const defaultStatusForLens: StatusPreset = lens === "all" ? "all" : "active";
  const activeFilterCount =
    (statusPreset !== defaultStatusForLens ? 1 : 0) +
    (kindPreset !== "all" ? 1 : 0) +
    (channelFilter ? 1 : 0);

  const onlineMachines = machines.filter((m) => m.online);
  const needsYouReason = detailThread ? getThreadNeedsYouReason(detailThread, humanActor) : null;
  const detailLease = detailThread ? formatLeaseRemaining(detailThread.leaseUntilMs) : null;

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
      if (e.key === "/") {
        e.preventDefault();
        setFilterOpen(true);
        window.setTimeout(() => searchInputRef.current?.focus(), 40);
      } else if (e.key === "b") {
        e.preventDefault();
        if (effectiveLens === "briefing") {
          setLens("all");
          if (statusPreset === "active") setStatusPreset("all");
        } else {
          setLens("briefing");
          if (channelFilter) onClearChannelFilter();
          if (filterText) setFilterText("");
          if (statusPreset !== "active") setStatusPreset("active");
          if (kindPreset !== "all") setKindPreset("all");
          onSelectThread(null);
        }
      } else if (e.key === "r" && effectiveId) {
        e.preventDefault();
        scrollMessagesToBottom("smooth");
        replyInputRef.current?.focus();
      } else if (e.key === "n" || e.key === "c") {
        e.preventDefault();
        onNewDialogOpenChange(true);
      } else if (e.key === "y" && detailThread) {
        e.preventDefault();
        void copyThreadId(detailThread.id);
      } else if (
        e.key === "e" &&
        detailThread &&
        detailThread.id === effectiveId &&
        !readOnly &&
        detailThread.status !== "completed"
      ) {
        e.preventDefault();
        void settleThread("complete", detailThread.id);
      } else if (e.key === "s" && detailThread && detailThread.id === effectiveId && !readOnly) {
        e.preventDefault();
        const nextAction = detailThread.status === "held" || detailThread.status === "completed" ? "reopen" : "hold";
        void settleThread(nextAction, detailThread.id);
      } else if (e.key === "o" && detailThread) {
        if (linkedAgent?.jump?.url) {
          e.preventDefault();
          window.open(linkedAgent.jump.url, "_self");
        } else if (linkedAgent) {
          e.preventDefault();
          onJumpToAgent(linkedAgent.id);
        }
      } else if ((e.key === "J" || e.key === "d") && messagesScrollRef.current) {
        e.preventDefault();
        messagesScrollRef.current.scrollBy({ top: 240, behavior: "smooth" });
      } else if ((e.key === "K" || e.key === "u") && messagesScrollRef.current) {
        e.preventDefault();
        messagesScrollRef.current.scrollBy({ top: -240, behavior: "smooth" });
      } else if (e.key === "h" && selectedThreadId && window.innerWidth < 1024) {
        e.preventDefault();
        onSelectThread(null);
      } else if (
        (e.key === "j" || e.key === "k" || e.key === "ArrowDown" || e.key === "ArrowUp") &&
        flatOrder.length > 0
      ) {
        e.preventDefault();
        const down = e.key === "j" || e.key === "ArrowDown";
        const curIdx = flatOrder.findIndex((t) => t.id === effectiveId);
        const nextIdx = down ? Math.min(flatOrder.length - 1, curIdx + 1) : Math.max(0, curIdx - 1);
        const next = flatOrder[nextIdx];
        if (next) onSelectThread(next.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    flatOrder,
    effectiveId,
    effectiveLens,
    statusPreset,
    kindPreset,
    channelFilter,
    filterText,
    selectedThreadId,
    detailThread,
    linkedAgent,
    readOnly,
    onSelectThread,
    onClearChannelFilter,
    onJumpToAgent,
    onNewDialogOpenChange,
    copyThreadId,
    scrollMessagesToBottom,
  ]);

  const renderInboxRow = (t: BoardThread) => {
    const active = t.id === effectiveId;
    const needs = isThreadNeedsYou(t, humanActor);
    const preview =
      (t.status === "completed" && t.resultSummary?.trim()) || cleanPreviewSnippet(t.latestMessage?.body);
    const sender = t.latestMessage?.author || t.author;
    const isSelfSender = sender.toLowerCase() === humanActor.toLowerCase();
    const rowSessionId = t.labels["t3_thread"] || t.labels["session_id"];
    const rowAgent =
      !isSelfSender && rowSessionId
        ? agents.find((a) => a.jump?.sessionId === rowSessionId || a.id.endsWith(`:${rowSessionId}`))
        : undefined;
    const senderHint =
      !isSelfSender && (sender.toLowerCase() === "t3" || sender.toLowerCase().startsWith("t3-")) && rowAgent
        ? { model: rowAgent.usageModel, kind: rowAgent.kind, kindLabel: rowAgent.kindLabel }
        : t.labels["provider"]
          ? { detail: t.labels["provider"] }
          : undefined;

    return (
      <button
        key={t.id}
        ref={(el) => {
          if (el) rowRefs.current.set(t.id, el);
          else rowRefs.current.delete(t.id);
        }}
        type="button"
        onClick={() => onSelectThread(t.id)}
        className={`flex w-full items-start gap-3 border-b border-[var(--border)] px-4 py-3 text-left transition ${
          active ? "bg-[var(--surface-hover)]" : "hover:bg-[var(--surface-2)]"
        }`}
      >
        <div className="mt-0.5">
          <ActorAvatar name={sender} isSelf={isSelfSender} size={28} hint={senderHint} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[13px] font-semibold text-[var(--fg)]">{sender}</span>
              {needs && <span className="tb-dot tb-dot-warn" />}
            </div>
            <span className="mono shrink-0 text-[11px] text-[var(--fg-subtle)]">
              {formatRelativeAge(t.updatedAt)}
            </span>
          </div>
          <div className="mt-0.5 truncate text-[13px] font-medium text-[var(--fg)]">{t.title}</div>
          {preview && (
            <div className="mt-0.5 truncate text-[12px] text-[var(--fg-muted)]">{preview}</div>
          )}
        </div>
      </button>
    );
  };

  const renderGroup = (key: string, label: string, items: BoardThread[], tone: "warn" | "default" = "default") => {
    if (items.length === 0) return null;
    const isCollapsed = isGroupCollapsed(key);
    return (
      <div key={key}>
        <button
          type="button"
          aria-expanded={!isCollapsed}
          onClick={() => setCollapsedGroups((prev) => ({ ...prev, [key]: !isCollapsed }))}
          className="flex w-full items-center justify-between border-b border-[var(--border)] bg-[var(--surface-2)]/70 px-3.5 py-2 text-left text-[12px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
        >
          <span className="inline-flex items-center gap-2">
            <ChevronDownIcon
              size={12}
              className={`transition-transform ${isCollapsed ? "-rotate-90" : ""}`}
            />
            {tone === "warn" && <span className="tb-dot tb-dot-warn" />}
            <span className={tone === "warn" ? "text-[var(--fg)]" : ""}>{label}</span>
            <span className="tb-badge mono h-[18px] px-1.5 text-[10.5px]">{items.length}</span>
          </span>
        </button>
        {!isCollapsed && items.map(renderInboxRow)}
      </div>
    );
  };

  /* INBOX + CONVERSATION TWO-PANEL WORKSPACE (Chat-first + Calm Briefing lens) */
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {boardHalted && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--danger)]/40 bg-[var(--danger-soft)] px-3.5 py-2 text-[12.5px]">
          <div className="flex items-center gap-2 text-[var(--fg)]">
            <AlertIcon size={14} className="shrink-0 text-[var(--danger)]" />
            <span className="font-semibold">Board halted</span>
            <span className="text-[var(--fg-muted)]">
              {boardHaltReason
                ? `— ${boardHaltReason}`
                : "— automated claims, watchers, and schedules are frozen"}
              {boardHaltedBy ? ` (by ${boardHaltedBy})` : ""}
            </span>
          </div>
          {!readOnly && (
            <button
              type="button"
              className="tb-btn tb-btn-sm tb-btn-primary"
              onClick={() => void toggleHalt(false)}
            >
              Resume
            </button>
          )}
        </div>
      )}

      {activeOverlaps.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3.5 py-2 text-[12px]">
          <div className="flex flex-wrap items-center gap-2 text-[var(--fg)]">
            <AlertIcon size={14} className="shrink-0 text-[var(--warn)]" />
            <span className="font-semibold">
              Active file overlap ({activeOverlaps.length})
            </span>
            <span className="mono text-[11.5px] text-[var(--fg-muted)]">
              {activeOverlaps
                .slice(0, 2)
                .map((o) => `${o.file} (${o.actors.join(" vs ")})`)
                .join(" · ")}
            </span>
          </div>
          {activeOverlaps[0]?.threadIds[0] && (
            <button
              type="button"
              className="tb-btn tb-btn-sm"
              onClick={() => onSelectThread(activeOverlaps[0]!.threadIds[0]!)}
            >
              Inspect collision
            </button>
          )}
        </div>
      )}

    <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 lg:grid-cols-[360px_minmax(0,1fr)]">
      {/* Center Inbox Panel */}
      <section
        className={`tb-panel min-h-0 flex-col ${selectedThreadId ? "hidden lg:flex" : "flex"}`}
      >
        <header className="flex flex-col gap-2.5 border-b border-[var(--border)] px-3.5 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[13px]">
              <span className="text-[var(--fg-muted)]">Board</span>
              <span className="text-[var(--fg-subtle)]">/</span>
              <span className="font-semibold text-[var(--fg)]">
                {channelFilter ? `#${channelFilter}` : effectiveLens === "briefing" ? "Briefing" : "All Threads"}
              </span>
              {channelFilter && (
                <button
                  type="button"
                  onClick={onClearChannelFilter}
                  className="tb-btn-ghost h-5 px-1.5 text-[11px]"
                >
                  Clear
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {!readOnly && !boardHalted && (
                <button
                  type="button"
                  className="tb-btn tb-btn-sm"
                  title="Emergency kill switch: freeze claims & watchers (/halt)"
                  onClick={() => void toggleHalt(true)}
                >
                  <span className="mono text-[11px]">/halt</span>
                </button>
              )}
              <button
                type="button"
                className="tb-btn tb-btn-sm"
                disabled={readOnly}
                onClick={() => onNewDialogOpenChange(true)}
              >
                <PlusIcon size={13} />
                <span>New</span>
              </button>
            </div>
          </div>

          {/* Briefing vs All (Audit Trail) lens + Filter popover */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <div className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--bg)] p-0.5 text-[11.5px]">
                <button
                  type="button"
                  aria-pressed={effectiveLens === "briefing"}
                  onClick={() => {
                    setLens("briefing");
                    if (channelFilter) onClearChannelFilter();
                    if (filterText) setFilterText("");
                    if (statusPreset !== "active") setStatusPreset("active");
                    if (kindPreset !== "all") setKindPreset("all");
                    onSelectThread(null);
                  }}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                    effectiveLens === "briefing"
                      ? "bg-[var(--surface-hover)] text-[var(--fg)]"
                      : "text-[var(--fg-muted)] hover:text-[var(--fg)]"
                  }`}
                >
                  Briefing
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveLens === "all"}
                  onClick={() => {
                    setLens("all");
                    if (statusPreset === "active") setStatusPreset("all");
                  }}
                  className={`rounded-md px-2 py-0.5 font-medium transition ${
                    effectiveLens === "all"
                      ? "bg-[var(--surface-hover)] text-[var(--fg)]"
                      : "text-[var(--fg-muted)] hover:text-[var(--fg)]"
                  }`}
                >
                  All
                </button>
              </div>

              <Popover open={filterOpen} onOpenChange={setFilterOpen}>
                <PopoverTrigger className="tb-btn tb-btn-sm">
                  <FilterIcon size={13} />
                  <span>Filter</span>
                  {(activeFilterCount > 0 || filterText.trim()) && (
                    <span className="mono rounded bg-[var(--accent-soft)] px-1 text-[10.5px] text-[var(--accent)]">
                      {activeFilterCount + (filterText.trim() ? 1 : 0)}
                    </span>
                  )}
                  <ChevronDownIcon size={12} />
                </PopoverTrigger>
                <PopoverContent sideOffset={6} align="start" className="tb-popover flex w-72 flex-col gap-3">
                  <div className="relative">
                    <SearchIcon
                      size={13}
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--fg-subtle)]"
                    />
                    <input
                      ref={searchInputRef}
                      type="search"
                      value={filterText}
                      onChange={(e) => setFilterText(e.target.value)}
                      placeholder="#chan, product:slug, by:actor, or text…"
                      className="tb-input h-8 pl-8 text-[12.5px]"
                    />
                  </div>
                  <div>
                    <div className="mb-1.5 text-[11px] font-semibold text-[var(--fg-muted)]">Status</div>
                    <div className="flex flex-wrap gap-1.5">
                      {(["active", "held", "ready", "completed", "all"] as const).map((st) => (
                        <button
                          key={st}
                          type="button"
                          onClick={() => {
                            setStatusPreset(st);
                            if (st === "completed") {
                              setCollapsedGroups((prev) => ({ ...prev, completed: false }));
                            }
                          }}
                          className={`tb-btn tb-btn-sm ${statusPreset === st ? "tb-btn-tonal" : ""}`}
                        >
                          {st}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="mb-1.5 text-[11px] font-semibold text-[var(--fg-muted)]">Kind</div>
                    <div className="flex flex-wrap gap-1.5">
                      {(["all", "task", "proposal", "discussion"] as const).map((k) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => setKindPreset(k)}
                          className={`tb-btn tb-btn-sm ${kindPreset === k ? "tb-btn-tonal" : ""}`}
                        >
                          {k}
                        </button>
                      ))}
                    </div>
                  </div>
                </PopoverContent>
              </Popover>
            </div>

            <span className="mono text-[11px] text-[var(--fg-subtle)]">
              {effectiveLens === "briefing"
                ? `${groupedInbox.needs.length} decision${groupedInbox.needs.length === 1 ? "" : "s"}`
                : `${filteredThreads.length} ${filteredThreads.length === 1 ? "thread" : "threads"}`}
            </span>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {effectiveLens === "briefing" ? (
            <>
              {scorecard?.downgradedToPropose && (
                <div className="border-b border-[var(--warn-border)] bg-[var(--warn-soft)] px-4 py-2.5 text-[12px] text-[var(--fg)]">
                  <div className="font-semibold text-[var(--warn)]">Autopilot paused (propose-only)</div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">
                    {scorecard.downgradeReason || "Rework rate exceeded threshold."}
                  </div>
                </div>
              )}

              {groupedInbox.needs.length === 0 ? (
                <div className="border-b border-[var(--border)] px-4 py-6 text-center">
                  <div className="inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--fg)]">
                    <span className="tb-dot tb-dot-ok" />
                    <span>No decisions waiting</span>
                  </div>
                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={() => {
                        setLens("all");
                        setStatusPreset("all");
                      }}
                      className="text-[12px] font-medium text-[var(--accent)] hover:underline"
                    >
                      View all threads →
                    </button>
                  </div>
                </div>
              ) : (
                renderGroup("needs", "Needs decision", groupedInbox.needs, "warn")
              )}

              {recentVerified.length > 0 && (
                <div>
                  <button
                    type="button"
                    aria-expanded={recapOpen}
                    onClick={() => setRecapExpandedOverride(!recapOpen)}
                    className="flex w-full items-center justify-between border-b border-[var(--border)] bg-[var(--surface-2)]/70 px-3.5 py-2 text-left text-[12px] font-medium text-[var(--fg-muted)] hover:text-[var(--fg)]"
                  >
                    <span className="inline-flex items-center gap-2">
                      <ChevronDownIcon
                        size={12}
                        className={`transition-transform ${recapOpen ? "" : "-rotate-90"}`}
                      />
                      <span className="tb-dot tb-dot-ok" />
                      <span>Recently completed</span>
                      <span className="tb-badge mono h-[18px] px-1.5 text-[10.5px]">
                        {recentVerified.length}
                      </span>
                    </span>
                    <span className="text-[11px] text-[var(--fg-subtle)]">Recap</span>
                  </button>
                  {recapOpen && recentVerified.map(renderInboxRow)}
                </div>
              )}

              {groupedInbox.needs.length > 0 && groupedInbox.active.length > 0 && (
                <div className="flex items-center justify-between gap-2 px-4 py-3 text-[12px] text-[var(--fg-muted)]">
                  <span>
                    {groupedInbox.active.length} other active{" "}
                    {groupedInbox.active.length === 1 ? "thread" : "threads"}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setLens("all");
                      setStatusPreset("all");
                    }}
                    className="font-medium text-[var(--accent)] hover:underline"
                  >
                    View all →
                  </button>
                </div>
              )}
            </>
          ) : filteredThreads.length === 0 ? (
            <div className="px-4 py-10 text-center text-[13px] text-[var(--fg-muted)]">
              No matching threads.
            </div>
          ) : (
            <>
              {renderGroup("needs", "Needs decision", groupedInbox.needs, "warn")}
              {renderGroup("active", "Active", groupedInbox.active)}
              {renderGroup("completed", "Completed", groupedInbox.completed)}
            </>
          )}
          {effectiveLens === "all" && searchTotal !== null && searchTotal > filteredThreads.length && (
            <div className="mono px-4 py-2.5 text-[11px] text-[var(--fg-subtle)]">
              Showing {filteredThreads.length} of {searchTotal} matches
            </div>
          )}
        </div>
      </section>

      {/* Right Conversation Detail Panel (AffectUI Mail Thread aesthetic) */}
      <section
        className={`tb-panel min-h-0 flex-col ${selectedThreadId ? "flex" : "hidden lg:flex"}`}
      >
        {!detailThread ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <div className="text-[14px] font-medium text-[var(--fg)]">Select a conversation</div>
            <div className="text-[12.5px] text-[var(--fg-muted)]">
              Pick a thread from the Inbox or press <span className="mono">N</span> to create a task.
            </div>
          </div>
        ) : (
          <>
            {/* Top action toolbar with real buttons */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-2.5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="tb-btn tb-btn-sm lg:hidden"
                  onClick={() => onSelectThread(null)}
                >
                  ← Inbox
                </button>
                <div className="mono flex items-center gap-1.5 text-[11.5px] text-[var(--fg-muted)]">
                  <span>#{detailThread.channel}</span>
                  <span className="text-[var(--fg-subtle)]">·</span>
                  <button
                    type="button"
                    onClick={() => void copyThreadId(detailThread.id)}
                    title={`Click to copy full ID (${detailThread.id}) · Shortcut: Y`}
                    className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[var(--fg-muted)] transition hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                  >
                    <span>{detailThread.id.slice(0, 12)}</span>
                    {copiedId ? (
                      <CheckIcon size={11} className="text-[var(--ok)]" />
                    ) : (
                      <CopyIcon size={11} className="opacity-65" />
                    )}
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {linkedAgent && (
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm"
                    onClick={() => onJumpToAgent(linkedAgent.id)}
                  >
                    Inspect in Flows
                  </button>
                )}
                {linkedAgent?.jump?.url && (
                  <a href={linkedAgent.jump.url} className="tb-btn tb-btn-sm">
                    <span>
                      Open in {linkedAgent.kind === "t3" ? "T3" : linkedAgent.kind === "grok" ? "Grok Bot" : linkedAgent.kindLabel.split(" · ")[0] || "app"}
                    </span>
                    <ExternalIcon size={12} />
                  </a>
                )}
                {!linkedAgent && !readOnly && hasT3Plugin && (
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm"
                    title="Launch a new T3 Code session on one of your machines linked two-way to this Board thread"
                    onClick={() => {
                      setStartHost(onlineMachines[0]?.hostname || "");
                      setStartT3Open(true);
                    }}
                  >
                    Start in T3
                  </button>
                )}
                {!readOnly && detailThread.kind === "task" && detailThread.status === "ready" && (
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm tb-btn-tonal"
                    onClick={() => void claimThread(detailThread.id)}
                  >
                    Claim
                  </button>
                )}
                {!readOnly && detailThread.status === "claimed" && (
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm"
                    onClick={() => void settleThread("release")}
                  >
                    Release
                  </button>
                )}
                {!readOnly &&
                  detailThread.status === "verifying" &&
                  Boolean(detailThread.labels["verify_url"]) && (
                    <button
                      type="button"
                      className="tb-btn tb-btn-sm"
                      title={`Run live verification probe against ${detailThread.labels["verify_url"]}`}
                      onClick={async () => {
                        onActivity("busy", "Running verification probe…");
                        try {
                          const res = await runBoardAction("verify_probe", {
                            threadId: detailThread.id,
                            actor: humanActor,
                          });
                          if (!res.ok) throw new Error(res.message);
                          onActivity("done", res.message);
                          await reloadDetail(detailThread.id);
                        } catch (err) {
                          onActivity("error", err instanceof Error ? err.message : "Probe failed");
                        }
                      }}
                    >
                      {(detailThread.labels["blast"] || "").toLowerCase() === "prod"
                        ? "Verify probe"
                        : "Verify & complete"}
                    </button>
                  )}
                {!readOnly && detailThread.status !== "completed" && detailThread.status !== "held" && (
                  <button type="button" className="tb-btn tb-btn-sm" onClick={() => void settleThread("hold")}>
                    Hold
                  </button>
                )}
                {!readOnly && detailThread.status !== "completed" && (
                  <button
                    type="button"
                    className={`tb-btn tb-btn-sm ${detailThread.status === "verifying" ? "tb-btn-primary" : ""}`}
                    onClick={() => void settleThread("complete")}
                  >
                    {detailThread.status === "verifying" ? "Approve & complete" : "Complete"}
                  </button>
                )}
                {!readOnly && (detailThread.status === "completed" || detailThread.status === "held") && (
                  <button type="button" className="tb-btn tb-btn-sm" onClick={() => void settleThread("reopen")}>
                    Reopen
                  </button>
                )}
              </div>
            </div>

            {/* Scrollable conversation stream (auto-scrolls to latest message like chat apps) */}
            <div className="relative min-h-0 flex-1">
              <div
                ref={messagesScrollRef}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
                  isNearBottomRef.current = nearBottom;
                  if (nearBottom) {
                    setHasUnreadBelow(false);
                  }
                }}
                className="h-full overflow-y-auto px-6 py-5"
              >
                {/* Strong Thread Title + max 2 quiet tags (AffectUI Mail rhythm) */}
                <div className="mb-6">
                  <h1 className="text-[21px] font-semibold leading-tight tracking-[-0.02em] text-[var(--fg)]">
                    {detailThread.title}
                  </h1>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    {needsYouReason ? (
                      <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--callout-fg)]">
                        <AlertIcon size={13} />
                        Needs you
                      </span>
                    ) : (
                      <span className="tb-badge capitalize">{detailThread.status}</span>
                    )}
                    <span className="tb-badge tb-badge-accent">
                      {detailThread.product || detailThread.labels["project"] || `#${detailThread.channel}`}
                    </span>
                    {detailThread.status === "verifying" && (
                      <span className="tb-badge tb-badge-warn">Verifying proof</span>
                    )}
                    {detailThread.status === "claimed" && detailThread.claimedBy && (
                      <span className="tb-badge mono">
                        claimed by {detailThread.claimedBy}
                        {detailLease ? ` · ${detailLease}` : ""}
                      </span>
                    )}
                  </div>
                </div>

                {loadingDetail && messages.length === 0 ? (
                  <div className="flex items-center gap-2 text-[13px] text-[var(--fg-muted)]">
                    <SpinnerIcon size={14} />
                    <span>Loading conversation…</span>
                  </div>
                ) : messages.length === 0 ? (
                  <div className="text-[13px] text-[var(--fg-muted)]">No messages yet.</div>
                ) : (
                  <div className="flex flex-col gap-5">
                    {messages.map((msg, msgIdx) => {
                      const parsed = parseBoardBlocks(msg.body);
                      const isSelf = msg.author.toLowerCase() === humanActor.toLowerCase();
                      const isLatest = msgIdx === messages.length - 1;
                      const msgReceipts = receiptsByMsgId.get(msg.id) ?? [];
                      const isSyncingXor = pendingOutboxSet.has(msg.id);
                      const showReceiptRow =
                        isSelf && (msgReceipts.length > 0 || isSyncingXor || (isLatest && backendActive === "xor"));

                      return (
                        <article
                          key={msg.id}
                          className={
                            isSelf
                              ? "ml-6 rounded-xl border border-[var(--border)] bg-[var(--card-elevated)] px-4 py-3.5 sm:ml-12"
                              : "flex flex-col gap-2"
                          }
                        >
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <ActorAvatar
                                name={isSelf ? humanActor : msg.author}
                                isSelf={isSelf}
                                size={28}
                                hint={
                                  !isSelf &&
                                  linkedAgent &&
                                  (msg.author.toLowerCase() === "t3" || msg.author.toLowerCase().startsWith("t3-"))
                                    ? {
                                        model: linkedAgent.usageModel,
                                        kind: linkedAgent.kind,
                                        kindLabel: linkedAgent.kindLabel,
                                      }
                                    : undefined
                                }
                              />
                              <div className="min-w-0 leading-tight">
                                <div className="truncate text-[13px] font-semibold text-[var(--fg)]">
                                  {isSelf ? "You" : msg.author}
                                </div>
                                <div className="truncate text-[11.5px] text-[var(--fg-subtle)]">
                                  {isSelf ? `to #${detailThread.channel}` : `in #${detailThread.channel}`}
                                </div>
                              </div>
                            </div>
                            <span className="mono shrink-0 text-[11.5px] text-[var(--fg-subtle)]">
                              {formatClockTime(msg.createdAt)}
                            </span>
                          </div>

                          <div className={isSelf ? "mt-2.5 pl-[38px]" : "pl-[38px]"}>
                            {parsed.prose && (
                              <MarkdownProse text={parsed.prose} onOpenLightbox={onOpenLightbox} />
                            )}
                            {parsed.blocks.map((block, bIdx) => {
                              let previousPlan: BoardPlanBlock | undefined;
                              let supersededByVersion: number | undefined;
                              if (block.kind === "plan") {
                                const myIdx = planHistory.findIndex(
                                  (p) => p.messageId === msg.id && p.blockIndex === bIdx,
                                );
                                if (myIdx > 0) previousPlan = planHistory[myIdx - 1]?.block;
                                const newer = planHistory
                                  .slice(myIdx + 1)
                                  .find((p) => p.block.version > block.version);
                                if (newer) supersededByVersion = newer.block.version;
                              }
                              return (
                                <InteractiveBlockRenderer
                                  key={`${msg.id}-${bIdx}`}
                                  block={block}
                                  disabled={readOnly || sendingReply}
                                  previousPlan={previousPlan}
                                  supersededByVersion={supersededByVersion}
                                  onReplyPayload={async (payload) => sendReply(payload.body, payload.data)}
                                  onOpenLightbox={onOpenLightbox}
                                  onToast={(m) => onActivity("done", m)}
                                />
                              );
                            })}

                            {/* Delivery & received receipts for sent messages */}
                            {showReceiptRow && (
                              <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--border)]/70 pt-2 text-[11px] text-[var(--fg-subtle)]">
                                {isSyncingXor ? (
                                  <span className="inline-flex items-center gap-1 text-[var(--fg-muted)]">
                                    <SpinnerIcon size={10} />
                                    <span>Syncing to XOR…</span>
                                  </span>
                                ) : (
                                  backendActive === "xor" && (
                                    <span className="inline-flex items-center gap-1 text-[var(--fg-subtle)]">
                                      <CheckIcon size={10} className="text-[var(--ok)]" />
                                      <span>Synced to XOR</span>
                                    </span>
                                  )
                                )}

                                {msgReceipts.map((r) => {
                                  const isSession = r.targetKind === "session";
                                  if (r.status === "delivered") {
                                    return (
                                      <span
                                        key={r.id}
                                        title={r.detail || undefined}
                                        className="inline-flex items-center gap-1 text-[var(--fg-muted)]"
                                      >
                                        <CheckIcon size={10} className="text-[var(--ok)]" />
                                        <span>
                                          {isSession ? `Delivered to ${r.targetName}` : `Received by ${r.targetName}`}
                                        </span>
                                      </span>
                                    );
                                  }
                                  if (r.status === "queued") {
                                    return (
                                      <span
                                        key={r.id}
                                        className="inline-flex items-center gap-1 text-[var(--accent)]"
                                      >
                                        <SpinnerIcon size={10} />
                                        <span>Delivering to {r.targetName}…</span>
                                      </span>
                                    );
                                  }
                                  if (r.status === "deferred") {
                                    return (
                                      <span
                                        key={r.id}
                                        title={r.detail || undefined}
                                        className="inline-flex items-center gap-1 text-[var(--warn)]"
                                      >
                                        <ClockIcon size={10} />
                                        <span>Deferred ({r.targetName} busy)</span>
                                      </span>
                                    );
                                  }
                                  return (
                                    <span
                                      key={r.id}
                                      title={r.detail || undefined}
                                      className="inline-flex items-center gap-1 text-[var(--danger)]"
                                    >
                                      <AlertIcon size={10} />
                                      <span>
                                        Delivery failed ({r.targetName}
                                        {r.detail ? `: ${r.detail}` : ""})
                                      </span>
                                    </span>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>

              {hasUnreadBelow && (
                <button
                  type="button"
                  onClick={() => scrollMessagesToBottom("smooth")}
                  className="tb-btn tb-btn-sm tb-btn-primary absolute bottom-3 left-1/2 -translate-x-1/2 shadow-lg"
                >
                  ↓ Latest messages
                </button>
              )}
            </div>

            {/* Calm "Why it needs you" callout + Rich Composer dock */}
            <footer className="flex flex-col gap-3 border-t border-[var(--border)] bg-[var(--surface)] px-6 py-4">
              {needsYouReason && (
                <div className="rounded-xl border border-[var(--callout-border)] bg-[var(--callout-bg)] px-4 py-3 text-[12.5px]">
                  <div className="flex items-center gap-1.5 font-medium text-[var(--callout-fg)]">
                    <AlertIcon size={13} />
                    <span>Why it needs you</span>
                  </div>
                  <div className="mt-1 text-[var(--fg)]/85">{needsYouReason}</div>
                </div>
              )}

              <BoardComposer
                inputRef={replyInputRef}
                value={replyBody}
                onChange={setReplyBody}
                placeholder={`Reply to ${detailThread.author}… (@ to mention, / for commands)`}
                wakeSummary={wakeSummary}
                actors={mentionActors}
                disabled={readOnly}
                sending={sendingReply}
                onSubmit={async (body, opts) => {
                  await sendReply(body, undefined, opts);
                }}
                onRunSlashCommand={handleSlashCommand}
              />
            </footer>
          </>
        )}
      </section>

      {/* Start in T3 Dialog */}
      <Dialog open={startT3Open} onOpenChange={setStartT3Open}>
        <DialogBackdrop className="tb-backdrop" />
        <DialogContent className="tb-dialog p-5">
          <DialogTitle className="text-[15px] font-semibold text-[var(--fg)]">
            Start a linked T3 Code session
          </DialogTitle>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--fg-muted)]">
            Spawns a new T3 Code thread on the chosen machine seeded with this Board thread&apos;s context and links them two-way so replies mirror automatically.
          </p>
          <div className="mt-4 flex flex-col gap-3">
            <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--fg-muted)]">
              Target machine
              <select value={startHost} onChange={(e) => setStartHost(e.target.value)} className="tb-input">
                {onlineMachines.map((m) => (
                  <option key={m.id} value={m.hostname}>
                    {m.hostname} ({m.role})
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--fg-muted)]">
              Workspace path or T3 project ID
              <input
                type="text"
                value={startProject}
                onChange={(e) => setStartProject(e.target.value)}
                placeholder="/path/to/repo or project id"
                className="tb-input mono"
              />
            </label>
          </div>
          <div className="mt-5 flex justify-end gap-2">
            <DialogClose className="tb-btn">Cancel</DialogClose>
            <button
              type="button"
              className="tb-btn tb-btn-primary"
              disabled={startingT3 || !startProject.trim()}
              onClick={() => void handleStartInT3()}
            >
              {startingT3 ? "Starting…" : "Start & link"}
            </button>
          </div>
        </DialogContent>
      </Dialog>

      {/* New Task / Thread Dialog — unified with AffectUI BoardComposer (Ctrl/⌘+Enter, @mentions, /templates) */}
      <Dialog open={newDialogOpen} onOpenChange={onNewDialogOpenChange}>
        <DialogBackdrop className="tb-backdrop" />
        <DialogContent
          className="tb-dialog w-[min(94vw,560px)] overflow-visible p-5"
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              if (!creatingThread && newTitle.trim() && !readOnly) {
                void handleCreateThread();
              }
            }
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <DialogTitle className="text-[15px] font-semibold text-[var(--fg)]">
              New Board post
            </DialogTitle>
            <DialogClose className="tb-btn tb-btn-sm">Cancel</DialogClose>
          </div>

          <div className="mt-3.5 flex flex-col gap-3">
            {/* Compact metadata bar: channel, kind, optional assignee */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="flex flex-col gap-1 text-[11.5px] font-medium text-[var(--fg-muted)]">
                Channel
                <select value={newChannel} onChange={(e) => setNewChannel(e.target.value)} className="tb-input h-8 text-[12.5px]">
                  {(channels.length > 0 ? channels.map((c) => c.name) : ["tasks", "general", "ops"]).map((ch) => (
                    <option key={ch} value={ch}>
                      #{ch}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-[11.5px] font-medium text-[var(--fg-muted)]">
                Kind
                <select
                  value={newKind}
                  onChange={(e) => setNewKind(e.target.value as "task" | "proposal" | "discussion")}
                  className="tb-input h-8 text-[12.5px]"
                >
                  <option value="task">Task</option>
                  <option value="proposal">Proposal</option>
                  <option value="discussion">Discussion</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 text-[11.5px] font-medium text-[var(--fg-muted)]">
                Assignee
                <input
                  type="text"
                  list="tb-known-actors"
                  value={newAssignee}
                  onChange={(e) => setNewAssignee(e.target.value)}
                  placeholder="optional (@actor)"
                  className="tb-input h-8 text-[12.5px]"
                />
                <datalist id="tb-known-actors">
                  {mentionActors.map((a) => (
                    <option key={a.handle} value={a.handle} />
                  ))}
                </datalist>
              </label>
            </div>

            {/* Auto-focused Title */}
            <input
              type="text"
              autoFocus
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="Title — concise task, proposal, or discussion"
              className="tb-input text-[14px] font-medium"
            />

            {/* Shared AffectUI Composer for details (@mentions, /templates, Ctrl/⌘+Enter, ↑ Post) */}
            <BoardComposer
              mode="create"
              inputRef={newBodyInputRef}
              value={newBody}
              onChange={setNewBody}
              placeholder="Details (optional)… type @ to mention an agent or / for :::plan / :::choice blocks"
              wakeSummary={
                newAssignee.trim()
                  ? `Posts ${newKind} to #${newChannel} · assigned to @${newAssignee.trim().replace(/^@+/, "")}`
                  : `Posts ${newKind} to #${newChannel}`
              }
              actors={mentionActors}
              disabled={readOnly}
              sending={creatingThread}
              canSubmit={Boolean(newTitle.trim())}
              onSubmit={async () => {
                await handleCreateThread();
              }}
            />
          </div>
        </DialogContent>
      </Dialog>
    </div>
    </div>
  );
}
