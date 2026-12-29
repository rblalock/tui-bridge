import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BridgeSnapshot, WebOmarchyTheme } from "@tui-bridge/sdk/browser";
import {
  connectSnapshotSocket,
  fetchMe,
  fetchSnapshot,
  fetchWebTheme,
  setStoredToken,
  triggerRefresh,
  type WebMeResponse,
} from "./lib/api.ts";
import { formatRelativeAge, isThreadNeedsYou, modKeyParts } from "./lib/format.ts";
import { AgentIsland, type IslandActivity } from "./components/AgentIsland.tsx";
import { BoardView } from "./components/BoardView.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { FleetView } from "./components/FleetView.tsx";
import {
  ActorAvatar,
  BrandMark,
  FleetIcon,
  FlowIcon,
  HashIcon,
  InboxIcon,
  KeyboardIcon,
  SearchIcon,
  SidebarIcon,
} from "./components/Icons.tsx";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./ui/primitives.tsx";

type ViewId = "inbox" | "fleet" | "flows";

function readInitialRoute(): { view: ViewId; threadId: string | null } {
  const path = window.location.pathname;
  if (path.startsWith("/flows")) return { view: "flows", threadId: null };
  if (path.startsWith("/fleet")) return { view: "fleet", threadId: null };
  const m = /^\/board\/([^/]+)$/.exec(path);
  return { view: "inbox", threadId: m ? decodeURIComponent(m[1]!) : null };
}

export function App() {
  const initial = useMemo(readInitialRoute, []);
  const [view, setView] = useState<ViewId>(initial.view);
  const [channelFilter, setChannelFilter] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(initial.threadId);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);

  const [me, setMe] = useState<WebMeResponse | null>(null);
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState("");

  const [snapshot, setSnapshot] = useState<BridgeSnapshot | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [newThreadOpen, setNewThreadOpen] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [islandActivity, setIslandActivity] = useState<IslandActivity | null>(null);
  const chordRef = useRef<{ key: string; at: number } | null>(null);
  const searchKeyParts = useMemo(() => modKeyParts("K"), []);
  const sendKeyParts = useMemo(() => modKeyParts("Enter"), []);

  type ThemePref = "omarchy" | "dark" | "light";
  const [themePref, setThemePref] = useState<ThemePref>(() => {
    try {
      const saved = localStorage.getItem("tui_bridge_theme");
      if (saved === "omarchy" || saved === "light" || saved === "dark") return saved;
    } catch {
      // ignore
    }
    return "omarchy";
  });
  const [initialOmarchyTheme, setInitialOmarchyTheme] = useState<WebOmarchyTheme | null>(null);
  const appliedOmarchyKeysRef = useRef<string[]>([]);

  useEffect(() => {
    void fetchWebTheme()
      .then((res) => {
        if (res.available && res.theme) setInitialOmarchyTheme(res.theme);
      })
      .catch(() => {});
  }, []);

  const omarchyTheme = snapshot?.omarchyTheme ?? initialOmarchyTheme;

  useEffect(() => {
    const root = document.documentElement;
    // Clear any previously applied dynamic Omarchy overrides first
    for (const k of appliedOmarchyKeysRef.current) {
      root.style.removeProperty(k);
    }
    appliedOmarchyKeysRef.current = [];

    if (themePref === "omarchy" && omarchyTheme) {
      root.dataset["theme"] = omarchyTheme.mode;
      root.dataset["omarchyTheme"] = omarchyTheme.name;
      const keys = Object.keys(omarchyTheme.tokens);
      for (const k of keys) {
        root.style.setProperty(k, omarchyTheme.tokens[k]!);
      }
      appliedOmarchyKeysRef.current = keys;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta && omarchyTheme.tokens["--shell"]) {
        meta.setAttribute("content", omarchyTheme.tokens["--shell"]!);
      }
    } else {
      delete root.dataset["omarchyTheme"];
      const resolved =
        themePref === "omarchy"
          ? window.matchMedia?.("(prefers-color-scheme: light)").matches
            ? "light"
            : "dark"
          : themePref;
      root.dataset["theme"] = resolved;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) {
        meta.setAttribute("content", resolved === "light" ? "#f4f4f6" : "#0b0b0c");
      }
    }

    try {
      localStorage.setItem("tui_bridge_theme", themePref);
    } catch {
      // ignore
    }
  }, [themePref, omarchyTheme]);

  const cycleTheme = useCallback(() => {
    setThemePref((cur) => {
      if (omarchyTheme) {
        return cur === "omarchy" ? "dark" : cur === "dark" ? "light" : "omarchy";
      }
      return cur === "dark" ? "light" : "dark";
    });
  }, [omarchyTheme]);

  const reportActivity = useCallback((kind: "busy" | "done" | "error", label: string) => {
    setIslandActivity({ kind, label });
  }, []);

  useEffect(() => {
    if (!islandActivity || islandActivity.kind === "busy") return;
    const t = window.setTimeout(() => setIslandActivity(null), 2600);
    return () => window.clearTimeout(t);
  }, [islandActivity]);

  useEffect(() => {
    const nextUrl =
      view === "flows"
        ? "/flows"
        : view === "fleet"
          ? "/fleet"
          : selectedThreadId
            ? `/board/${encodeURIComponent(selectedThreadId)}`
            : "/board";
    if (window.location.pathname !== nextUrl) {
      window.history.replaceState(null, "", nextUrl);
    }
  }, [view, selectedThreadId]);

  const bootstrap = useCallback(async () => {
    try {
      const info = await fetchMe();
      setMe(info);
      setAuthError("");
      if (info.authenticated) {
        const snap = await fetchSnapshot();
        setSnapshot(snap);
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Failed to reach TUI Bridge Hub");
    }
  }, []);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    if (!me?.authenticated) return;
    return connectSnapshotSocket(setSnapshot, setWsConnected);
  }, [me?.authenticated]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdkOpen((v) => !v);
        return;
      }
      const target = e.target as HTMLElement | null;
      const inInput =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.tagName === "SELECT" ||
        target?.isContentEditable;
      if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;

      const now = Date.now();
      const pendingChord = chordRef.current && now - chordRef.current.at < 800 ? chordRef.current.key : null;
      if (pendingChord === "g") {
        chordRef.current = null;
        const k = e.key.toLowerCase();
        if (k === "i") {
          e.preventDefault();
          setView("inbox");
          setChannelFilter(null);
          return;
        }
        if (k === "f") {
          e.preventDefault();
          setView("fleet");
          return;
        }
        if (k === "w") {
          e.preventDefault();
          setView("flows");
          return;
        }
      }

      if (e.key === "g") {
        chordRef.current = { key: "g", at: now };
        return;
      }
      chordRef.current = null;

      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
      } else if (e.key === "[") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if (e.key === "1") {
        setView("inbox");
      } else if (e.key === "2") {
        setView("fleet");
      } else if (e.key === "3") {
        setView("flows");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleTokenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setStoredToken(tokenInput);
    await bootstrap();
  };

  const handleRefresh = async () => {
    reportActivity("busy", "Syncing Hub…");
    try {
      const snap = await triggerRefresh();
      setSnapshot(snap);
      reportActivity("done", "Hub synced");
    } catch (err) {
      reportActivity("error", err instanceof Error ? err.message : "Refresh failed");
    }
  };

  if (me && !me.authenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--shell)] p-6">
        <form
          onSubmit={(e) => void handleTokenSubmit(e)}
          className="tb-panel w-full max-w-sm p-6"
        >
          <div className="flex items-center gap-2 text-[15px] font-semibold text-[var(--fg)]">
            <BrandMark size={16} />
            <span>Connect to TUI Bridge</span>
          </div>
          <p className="mt-1.5 text-[12.5px] text-[var(--fg-muted)]">
            Enter your Hub bearer token from <span className="mono">~/.config/tui-bridge/config.toml</span>.
          </p>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="Bearer token"
            className="tb-input mono mt-4"
            autoFocus
          />
          {authError && <p className="mt-2 text-[12px] text-[var(--danger)]">{authError}</p>}
          <div className="mt-4 flex justify-end">
            <button type="submit" className="tb-btn tb-btn-primary">
              Unlock
            </button>
          </div>
        </form>
      </div>
    );
  }

  const threads = snapshot?.board?.threads ?? [];
  const channels = snapshot?.board?.channels ?? [];
  const agents = snapshot?.agents ?? [];
  const recentAgents = snapshot?.recentAgents ?? [];
  const machines = snapshot?.machines ?? [];
  const humanActor = me?.actor || "human";
  const hubHost = snapshot?.localHostname || me?.hubHost || "hub";

  const activeThreads = threads.filter((t) => t.status !== "completed" && t.status !== "canceled");
  const needsCount = activeThreads.filter((t) => isThreadNeedsYou(t, humanActor)).length;
  const workingAgents = agents.filter((a) => !a.parentId && a.status === "working");
  // Only genuinely blocked sessions (pending approvals/permissions/questions) trigger the waiting alert
  const waitingAgents = agents.filter((a) => !a.parentId && a.status === "blocked");
  const hasT3Plugin = Boolean(
    snapshot?.plugins?.some((p) => p.id === "agents-t3" && p.detected && p.enabled) ||
      agents.some((a) => a.kind === "t3") ||
      recentAgents.some((a) => a.kind === "t3"),
  );
  const boardSyncOk =
    wsConnected &&
    (snapshot?.board?.outboxPending ?? 0) === 0 &&
    (snapshot?.board?.reconcileDiffCount ?? 0) === 0 &&
    !snapshot?.board?.xorError;

  const navItem = (id: ViewId, label: string, icon: React.ReactNode, count?: number, warn = false) => {
    const active = view === id && !channelFilter;
    return (
      <button
        type="button"
        onClick={() => {
          setView(id);
          setChannelFilter(null);
          setMobileMenuOpen(false);
        }}
        className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-[13px] font-medium transition ${
          active
            ? "bg-[var(--surface-hover)] text-[var(--fg)]"
            : "text-[var(--fg-muted)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
        }`}
      >
        <span className="inline-flex items-center gap-2.5">
          {icon}
          <span>{label}</span>
        </span>
        {count !== undefined && count > 0 && (
          <span
            className={`mono text-[11px] ${
              warn ? "font-semibold text-[var(--warn)]" : "text-[var(--fg-subtle)]"
            }`}
          >
            {count}
          </span>
        )}
      </button>
    );
  };

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between p-2.5">
      <div className="flex flex-col gap-3">
        {/* Workspace brand header */}
        <div className="flex items-center justify-between px-1.5 py-1">
          <div className="flex items-center gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--fg)]">
            <BrandMark size={15} />
            <span>tui-bridge</span>
          </div>
          <button
            type="button"
            aria-label="Toggle sidebar"
            onClick={() => setSidebarOpen((v) => !v)}
            className="tb-icon-btn hidden md:inline-flex"
          >
            <SidebarIcon size={15} />
          </button>
        </div>

        {/* Search trigger */}
        <button
          type="button"
          onClick={() => setCmdkOpen(true)}
          className="flex h-8 w-full items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12.5px] text-[var(--fg-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--fg)]"
        >
          <span className="inline-flex items-center gap-2">
            <SearchIcon size={13} />
            <span>Search…</span>
          </span>
          <span className="inline-flex items-center gap-1">
            {searchKeyParts.map((part) => (
              <kbd
                key={part}
                className="mono rounded border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10px] leading-none"
              >
                {part}
              </kbd>
            ))}
          </span>
        </button>

        {/* Primary nav */}
        <nav className="flex flex-col gap-0.5">
          {navItem("inbox", "Inbox", <InboxIcon />, needsCount, true)}
          {navItem("fleet", "Fleet", <FleetIcon />, agents.filter((a) => !a.parentId).length)}
          {navItem("flows", "Flows", <FlowIcon />, agents.filter((a) => !a.parentId).length)}
        </nav>

        {/* Channels section */}
        {channels.length > 0 && (
          <div className="mt-1 flex flex-col gap-0.5">
            <div className="px-2.5 py-1 text-[11px] font-semibold text-[var(--fg-subtle)]">
              Channels
            </div>
            {channels.slice(0, 8).map((ch) => {
              const active = view === "inbox" && channelFilter === ch.name;
              const chCount = activeThreads.filter((t) => t.channel === ch.name).length;
              return (
                <button
                  key={ch.name}
                  type="button"
                  onClick={() => {
                    setChannelFilter(active ? null : ch.name);
                    if (view === "fleet" || view === "flows") setView("inbox");
                    setMobileMenuOpen(false);
                  }}
                  className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12.5px] transition ${
                    active
                      ? "bg-[var(--surface-hover)] font-medium text-[var(--fg)]"
                      : "text-[var(--fg-muted)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
                  }`}
                >
                  <span className="inline-flex items-center gap-2 truncate">
                    <HashIcon size={13} className="text-[var(--fg-subtle)]" />
                    <span className="truncate">{ch.name}</span>
                  </span>
                  {chCount > 0 && <span className="mono text-[11px] text-[var(--fg-subtle)]">{chCount}</span>}
                </button>
              );
            })}
          </div>
        )}

        {/* Machines section */}
        {machines.length > 0 && (
          <div className="mt-1 flex flex-col gap-0.5">
            <div className="px-2.5 py-1 text-[11px] font-semibold text-[var(--fg-subtle)]">
              Machines
            </div>
            {machines.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => {
                  setView("fleet");
                  setMobileMenuOpen(false);
                }}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12px] text-[var(--fg-muted)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)]"
              >
                <span className="inline-flex items-center gap-2 truncate">
                  <span className={`tb-dot ${m.online ? "tb-dot-ok" : "tb-dot-muted"}`} />
                  <span className="mono truncate">{m.hostname}</span>
                </span>
                <span className="mono text-[11px] text-[var(--fg-subtle)]">{m.agentCount}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Bottom Agent Island + user & sync status card */}
      <div className="flex flex-col gap-2 pt-3">
        <AgentIsland
          activity={islandActivity}
          workingAgents={workingAgents}
          waitingAgents={waitingAgents}
          wsConnected={wsConnected}
          onJumpToFlows={(agentId) => {
            if (agentId) setSelectedAgentId(agentId);
            setView("flows");
          }}
        />
        <Popover>
          <PopoverTrigger className="flex w-full items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-left transition hover:border-[var(--border-strong)]">
            <span className="inline-flex min-w-0 items-center gap-2">
              <ActorAvatar name={humanActor} isSelf size={22} />
              <span className="min-w-0">
                <div className="truncate text-[12px] font-medium text-[var(--fg)]">{humanActor}</div>
                <div className="mono flex items-center gap-1.5 text-[10.5px] text-[var(--fg-muted)]">
                  <span className={`tb-dot ${boardSyncOk ? "tb-dot-ok" : "tb-dot-warn"}`} />
                  <span className="truncate">{hubHost} · {boardSyncOk ? "synced" : "syncing"}</span>
                </div>
              </span>
            </span>
          </PopoverTrigger>
          <PopoverContent side="top" align="start" sideOffset={8} className="tb-popover text-[12px]">
            <div className="font-semibold text-[var(--fg)]">Hub &amp; Board sync</div>
            <div className="mono mt-2 flex flex-col gap-1 text-[11.5px] text-[var(--fg-muted)]">
              <div>Socket: {wsConnected ? "connected" : "reconnecting"}</div>
              <div>Backend: {snapshot?.board?.backendActive ?? "—"}</div>
              {snapshot?.board?.backendActive === "xor" && (
                <div>XOR stream: {snapshot.board.xorStreamConnected ? "live" : "polling"}</div>
              )}
              <div>Outbox: {snapshot?.board?.outboxPending ?? 0}</div>
              <div>Reconcile diff: {snapshot?.board?.reconcileDiffCount ?? 0}</div>
              <div>Last sync: {formatRelativeAge(snapshot?.board?.xorSyncedAt) || "—"}</div>
              {snapshot?.board?.xorError && (
                <div className="text-[var(--danger)]">{snapshot.board.xorError}</div>
              )}
            </div>
            {omarchyTheme && (
              <div className="mt-2.5 border-t border-[var(--border)] pt-2">
                <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--fg-muted)]">
                  <span>Theme</span>
                  {themePref === "omarchy" && (
                    <span className="mono text-[10.5px] text-[var(--accent)]">{omarchyTheme.name}</span>
                  )}
                </div>
                <div className="inline-flex w-full items-center rounded-lg border border-[var(--border)] bg-[var(--bg)] p-0.5">
                  {(
                    [
                      ["omarchy", "Omarchy"],
                      ["dark", "Dark"],
                      ["light", "Light"],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setThemePref(id)}
                      className={`flex-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                        themePref === id
                          ? "bg-[var(--surface-hover)] text-[var(--fg)]"
                          : "text-[var(--fg-muted)] hover:text-[var(--fg)]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--border)] pt-2.5">
              <div className="flex items-center gap-1.5">
                {!omarchyTheme && (
                  <button
                    type="button"
                    className="tb-btn tb-btn-sm"
                    onClick={() => cycleTheme()}
                  >
                    {themePref === "dark" ? "Light" : "Dark"}
                  </button>
                )}
                <button
                  type="button"
                  className="tb-btn tb-btn-sm"
                  onClick={() => setShortcutsOpen(true)}
                  title="Keyboard shortcuts (?)"
                >
                  <KeyboardIcon size={13} />
                  <span>?</span>
                </button>
              </div>
              {!me?.readOnly && (
                <button type="button" className="tb-btn tb-btn-sm tb-btn-primary" onClick={() => void handleRefresh()}>
                  Refresh
                </button>
              )}
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  );

  return (
    <div className="flex h-full flex-col bg-[var(--shell)] md:flex-row">
      {/* Mobile top bar */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border)] bg-[var(--shell)] px-3 md:hidden">
        <button
          type="button"
          className="tb-btn tb-btn-sm"
          onClick={() => setMobileMenuOpen((v) => !v)}
        >
          <SidebarIcon size={14} />
          <span>Menu</span>
        </button>
        <div className="flex items-center gap-1.5 text-[13px] font-semibold">
          <BrandMark size={14} />
          <span>tui-bridge</span>
        </div>
        <button type="button" className="tb-btn tb-btn-sm" onClick={() => setCmdkOpen(true)}>
          <SearchIcon size={13} />
          <span className="mono text-[11px]">{searchKeyParts.join("+")}</span>
        </button>
      </div>

      {/* Mobile slide-down nav drawer */}
      {mobileMenuOpen && (
        <div className="border-b border-[var(--border)] bg-[var(--shell)] md:hidden">
          {sidebarContent}
        </div>
      )}

      {/* Desktop tasteful left sidebar (AffectUI shell) */}
      {sidebarOpen ? (
        <aside className="hidden w-[224px] shrink-0 md:block">{sidebarContent}</aside>
      ) : (
        <aside className="hidden w-12 shrink-0 flex-col items-center gap-2 py-3 md:flex">
          <button
            type="button"
            aria-label="Expand sidebar"
            onClick={() => setSidebarOpen(true)}
            className="tb-icon-btn"
          >
            <SidebarIcon size={16} />
          </button>
          <button
            type="button"
            aria-label="Inbox"
            onClick={() => setView("inbox")}
            className={`tb-icon-btn ${view === "inbox" ? "bg-[var(--surface-hover)] text-[var(--fg)]" : ""}`}
          >
            <InboxIcon size={16} />
          </button>
          <button
            type="button"
            aria-label="Fleet"
            onClick={() => setView("fleet")}
            className={`tb-icon-btn ${view === "fleet" ? "bg-[var(--surface-hover)] text-[var(--fg)]" : ""}`}
          >
            <FleetIcon size={16} />
          </button>
          <button
            type="button"
            aria-label="Flows"
            onClick={() => setView("flows")}
            className={`tb-icon-btn ${view === "flows" ? "bg-[var(--surface-hover)] text-[var(--fg)]" : ""}`}
          >
            <FlowIcon size={16} />
          </button>
        </aside>
      )}

      {/* Main nested rounded workspace container */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col p-2 md:pl-0">
        {view === "inbox" ? (
          <BoardView
            channelFilter={channelFilter}
            onClearChannelFilter={() => setChannelFilter(null)}
            threads={threads}
            channels={channels}
            agents={agents}
            machines={machines}
            hasT3Plugin={hasT3Plugin}
            snapshotGeneratedAt={snapshot?.generatedAt ?? 0}
            boardHalted={Boolean(snapshot?.board?.halted)}
            boardHaltedBy={snapshot?.board?.haltedBy}
            boardHaltReason={snapshot?.board?.haltReason}
            scorecard={snapshot?.board?.scorecard}
            activeOverlaps={snapshot?.board?.activeOverlaps}
            humanActor={humanActor}
            readOnly={Boolean(me?.readOnly)}
            selectedThreadId={selectedThreadId}
            onSelectThread={setSelectedThreadId}
            onJumpToAgent={(id) => {
              setSelectedAgentId(id);
              setView("flows");
            }}
            onOpenLightbox={(src, alt) => setLightbox({ src, alt })}
            onActivity={reportActivity}
            newDialogOpen={newThreadOpen}
            onNewDialogOpenChange={setNewThreadOpen}
          />
        ) : (
          <FleetView
            mode={view}
            onSwitchMode={(m) => setView(m)}
            hubHost={hubHost}
            humanActor={humanActor}
            agents={agents}
            recentAgents={recentAgents}
            machines={machines}
            threads={threads}
            readOnly={Boolean(me?.readOnly)}
            selectedAgentId={selectedAgentId}
            onSelectAgent={setSelectedAgentId}
            onOpenThread={(tid) => {
              setSelectedThreadId(tid);
              setView("inbox");
            }}
            onActivity={reportActivity}
          />
        )}
      </main>

      <CommandPalette
        open={cmdkOpen}
        onOpenChange={setCmdkOpen}
        threads={threads}
        agents={agents}
        onSelectThread={(tid) => {
          setSelectedThreadId(tid);
          setView("inbox");
        }}
        onSelectAgent={(aid) => {
          setSelectedAgentId(aid);
          setView("flows");
        }}
        onNewThread={() => {
          setView("inbox");
          setNewThreadOpen(true);
        }}
        onRefresh={() => void handleRefresh()}
        onToggleTheme={() => cycleTheme()}
        onOpenShortcuts={() => setShortcutsOpen(true)}
      />

      {/* Keyboard Shortcuts Cheat Sheet (?) */}
      <Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
        <DialogBackdrop className="tb-backdrop" />
        <DialogContent className="tb-dialog w-[min(92vw,520px)] p-5">
          <div className="flex items-center justify-between gap-2">
            <DialogTitle className="flex items-center gap-2 text-[15px] font-semibold text-[var(--fg)]">
              <KeyboardIcon size={15} />
              <span>Keyboard shortcuts</span>
            </DialogTitle>
            <DialogClose className="tb-btn tb-btn-sm">Close</DialogClose>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 text-[12.5px] sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <div className="mb-1 text-[11px] font-semibold text-[var(--fg-subtle)]">Navigation</div>
              {(
                [
                  ["Command palette", searchKeyParts],
                  ["Inbox", ["1", "or", "G", "I"]],
                  ["Fleet", ["2", "or", "G", "F"]],
                  ["Flows", ["3", "or", "G", "W"]],
                  ["Toggle sidebar", ["["]],
                  ["This cheat sheet", ["?"]],
                ] as Array<[string, string[]]>
              ).map(([label, keys]) => (
                <div key={label} className="flex items-center justify-between gap-2 py-0.5">
                  <span className="text-[var(--fg-muted)]">{label}</span>
                  <span className="inline-flex items-center gap-1">
                    {keys.map((k, i) =>
                      k === "or" ? (
                        <span key={i} className="text-[10.5px] text-[var(--fg-subtle)]">
                          /
                        </span>
                      ) : (
                        <kbd
                          key={i}
                          className="mono rounded border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] leading-none text-[var(--fg)]"
                        >
                          {k}
                        </kbd>
                      ),
                    )}
                  </span>
                </div>
              ))}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="mb-1 text-[11px] font-semibold text-[var(--fg-subtle)]">Inbox &amp; Flows</div>
              {(
                [
                  ["Next / prev item", ["J", "K"]],
                  ["Scroll thread", ["D", "U"]],
                  ["Reply / focus input", ["R"]],
                  ["Send message", sendKeyParts],
                  ["New task", ["C", "or", "N"]],
                  ["Complete thread", ["E"]],
                  ["Hold / reopen", ["S"]],
                  ["Copy thread ID", ["Y"]],
                  ["Toggle Briefing / All", ["B"]],
                  ["Open filter", ["/"]],
                  ["Flows pan / fit", ["H", "L", "or", "0"]],
                ] as Array<[string, string[]]>
              ).map(([label, keys]) => (
                <div key={label} className="flex items-center justify-between gap-2 py-0.5">
                  <span className="text-[var(--fg-muted)]">{label}</span>
                  <span className="inline-flex items-center gap-1">
                    {keys.map((k, i) =>
                      k === "or" ? (
                        <span key={i} className="text-[10.5px] text-[var(--fg-subtle)]">
                          /
                        </span>
                      ) : (
                        <kbd
                          key={i}
                          className="mono rounded border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[10.5px] leading-none text-[var(--fg)]"
                        >
                          {k}
                        </kbd>
                      ),
                    )}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(lightbox)} onOpenChange={(o) => !o && setLightbox(null)}>
        <DialogBackdrop className="tb-backdrop" />
        <DialogContent className="tb-dialog w-[min(92vw,960px)] p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <DialogTitle className="mono truncate text-[12px] text-[var(--fg-muted)]">
              {lightbox?.alt || "Preview"}
            </DialogTitle>
            <DialogClose className="tb-btn tb-btn-sm">Close</DialogClose>
          </div>
          {lightbox && (
            <img
              src={lightbox.src}
              alt={lightbox.alt}
              className="max-h-[78vh] w-full rounded-lg object-contain"
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
