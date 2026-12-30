import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeSnapshot, UsageWindowKey } from "@tui-bridge/sdk";
import type { BridgeStore } from "./store.ts";

const PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
}

interface McpResourceDef {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

interface ActiveSubscription {
  id: string;
  sessionId?: string;
  toolsListChanged: boolean;
  resourcesListChanged: boolean;
  resourceSubscriptions: Set<string>;
  logging: boolean;
  send: (notification: Record<string, unknown>) => void;
  close?: () => void;
}

export class BridgeMcpServer {
  private readonly store: BridgeStore;
  private readonly subscriptions = new Map<string, ActiveSubscription>();
  private readonly stdioSubscribedUris = new Set<string>();
  private stdioLoggingEnabled = false;
  private readonly unsubStore: () => void;
  private lastAttentionSig = "";
  private lastEventId = "";
  private lastSnapshotAt = 0;
  private lastBoardCursor = -1;

  constructor(store: BridgeStore) {
    this.store = store;
    this.unsubStore = this.store.subscribe((snap) => this.onSnapshotUpdate(snap));
  }

  stop(): void {
    this.unsubStore();
    for (const sub of this.subscriptions.values()) {
      try {
        sub.close?.();
      } catch {
        // ignore
      }
    }
    this.subscriptions.clear();
    this.stdioSubscribedUris.clear();
  }

  private onSnapshotUpdate(snap: BridgeSnapshot): void {
    const attentionSig = snap.attention.map((a) => `${a.id}:${a.severity}:${a.title}`).join("|");
    const newestEvent = snap.events[0];
    const newestEventId = newestEvent?.id || "";

    const changedUris: string[] = [];
    if (snap.generatedAt !== this.lastSnapshotAt) {
      this.lastSnapshotAt = snap.generatedAt;
      changedUris.push("tui-bridge://snapshot");
    }
    if (attentionSig !== this.lastAttentionSig) {
      this.lastAttentionSig = attentionSig;
      changedUris.push("tui-bridge://attention");
    }
    if (newestEventId && newestEventId !== this.lastEventId) {
      this.lastEventId = newestEventId;
      changedUris.push("tui-bridge://events");
    }
    const boardCursor = snap.board?.cursor ?? -1;
    if (boardCursor >= 0 && boardCursor !== this.lastBoardCursor) {
      this.lastBoardCursor = boardCursor;
      changedUris.push("tui-bridge://board", "tui-bridge://board/events");
    }

    if (changedUris.length === 0) return;

    for (const sub of this.subscriptions.values()) {
      for (const uri of changedUris) {
        if (sub.resourceSubscriptions.size === 0 || sub.resourceSubscriptions.has(uri) || sub.resourceSubscriptions.has("*")) {
          sub.send({
            jsonrpc: "2.0",
            method: "notifications/resources/updated",
            params: { uri },
          });
        }
      }
      if (sub.logging && newestEvent && changedUris.includes("tui-bridge://events")) {
        sub.send({
          jsonrpc: "2.0",
          method: "notifications/message",
          params: {
            level: newestEvent.severity === "critical" ? "error" : newestEvent.severity === "high" ? "warning" : "info",
            logger: "tui-bridge",
            data: newestEvent,
          },
        });
      }
    }

    for (const uri of changedUris) {
      if (this.stdioSubscribedUris.has(uri) || this.stdioSubscribedUris.has("*")) {
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/resources/updated", params: { uri } })}\n`,
        );
      }
    }
    if (this.stdioLoggingEnabled && newestEvent && changedUris.includes("tui-bridge://events")) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/message",
          params: {
            level: newestEvent.severity === "critical" ? "error" : newestEvent.severity === "high" ? "warning" : "info",
            logger: "tui-bridge",
            data: newestEvent,
          },
        })}\n`,
      );
    }
  }

  private getSanitizedUiConfig(): Record<string, unknown> {
    const cfg = this.store.config;
    return {
      machineName: cfg.machineName,
      role: cfg.role,
      ui: {
        theme: cfg.ui.theme ?? "auto",
        cmdMode: cfg.ui.cmdMode ?? "lanes",
        usageWindow: cfg.ui.usageWindow ?? "7d",
        defaultTab: cfg.ui.defaultTab ?? "cmd",
        showSubAgents: cfg.ui.showSubAgents ?? false,
        replaceDefaultTabs: cfg.ui.replaceDefaultTabs ?? false,
        tabs: cfg.ui.tabs,
        placement: cfg.ui.placement,
        customThemes: Object.keys(cfg.ui.themes),
      },
      disabledPlugins: cfg.plugins.disabled,
      allowActions: cfg.mcp.allowActions,
    };
  }

  listResources(): McpResourceDef[] {
    return [
      {
        uri: "tui-bridge://snapshot",
        name: "Live Fleet Snapshot",
        description: "Full normalized multi-machine snapshot (agents, work lanes, usage, desk diagnostics, plugins).",
        mimeType: "application/json",
      },
      {
        uri: "tui-bridge://attention",
        name: "Attention Queue",
        description: "Prioritized list of blocked/review-ready agents, failing CI PRs, overdue tasks, and offline nodes.",
        mimeType: "application/json",
      },
      {
        uri: "tui-bridge://events",
        name: "Recent Fleet Events",
        description: "Recent state transition events across all connected hosts and plugins.",
        mimeType: "application/json",
      },
      ...(this.store.board
        ? [
            {
              uri: "tui-bridge://board",
              name: "Agent Coordination Board",
              description: "Shared channels, active tasks with leases, #lounge proposals, and schedules.",
              mimeType: "application/json",
            },
            {
              uri: "tui-bridge://board/events",
              name: "Coordination Board Event Log",
              description: "Monotonic cursor-ordered Board event log for real-time agent subscriptions.",
              mimeType: "application/json",
            },
          ]
        : []),
      {
        uri: "tui-bridge://config/ui",
        name: "UI Layout, Tabs & Themes Config",
        description: "Sanitized active tab definitions, plugin placement overrides, and custom themes (zero secrets).",
        mimeType: "application/json",
      },
      {
        uri: "tui-bridge://docs/customization",
        name: "Customization & Layout Guide",
        description: "Complete reference for configuring [[tabs]], plugin placement, and custom [themes.<name>].",
        mimeType: "text/markdown",
      },
    ];
  }

  readResource(uri: string): { ok: boolean; mimeType: string; text: string } {
    const snap = this.store.getBridgeSnapshot();
    switch (uri) {
      case "tui-bridge://snapshot":
        return { ok: true, mimeType: "application/json", text: JSON.stringify(snap, null, 2) };
      case "tui-bridge://attention":
        return {
          ok: true,
          mimeType: "application/json",
          text: JSON.stringify(
            { generatedAt: snap.generatedAt, count: snap.attention.length, items: snap.attention },
            null,
            2,
          ),
        };
      case "tui-bridge://events":
        return {
          ok: true,
          mimeType: "application/json",
          text: JSON.stringify({ count: snap.events.length, events: snap.events.slice(0, 50) }, null, 2),
        };
      case "tui-bridge://board":
        return {
          ok: true,
          mimeType: "application/json",
          text: JSON.stringify(snap.board ?? { enabled: false }, null, 2),
        };
      case "tui-bridge://board/events":
        return {
          ok: true,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              cursor: snap.board?.cursor ?? 0,
              events: this.store.board?.readEvents({ sinceCursor: 0, limit: 100 }) ?? [],
            },
            null,
            2,
          ),
        };
      case "tui-bridge://config/ui":
        return {
          ok: true,
          mimeType: "application/json",
          text: JSON.stringify(this.getSanitizedUiConfig(), null, 2),
        };
      case "tui-bridge://docs/customization": {
        const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
        const docPath = join(repoRoot, "docs", "customization.md");
        const text = existsSync(docPath)
          ? readFileSync(docPath, "utf8")
          : "Run `tui-bridge docs customization` for tabs, plugin placement, and custom themes.";
        return { ok: true, mimeType: "text/markdown", text };
      }
      default:
        return { ok: false, mimeType: "text/plain", text: `Unknown resource URI: ${uri}` };
    }
  }

  listTools(): McpToolDef[] {
    const tools: McpToolDef[] = [
      {
        name: "attention_queue",
        description:
          "Returns a prioritized briefing of everything requiring human attention across all connected machines: blocked/review-ready agents, unread bots, failing CI PRs, overdue tasks, imminent meetings, high AI quotas, and offline nodes.",
        inputSchema: {
          type: "object",
          properties: {
            host: { type: "string", description: "Optional machine hostname filter" },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "fleet_status",
        description:
          "Lists live and recent AI agents across all connected machines (Herdr, T3 Code, Codex, Claude Code, Hermes, etc.) with status, workspace, host, and latest pulse.",
        inputSchema: {
          type: "object",
          properties: {
            host: { type: "string", description: "Filter by machine hostname" },
            status: {
              type: "string",
              enum: ["blocked", "review", "working", "idle", "done"],
              description: "Filter by agent status",
            },
            includeRecent: { type: "boolean", description: "Include recent inactive sessions (default false)" },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "agent_detail",
        description: "Returns full detail, sub-agent graph, usage metadata, and jump info for a specific agent by id or name substring.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Agent id or name substring" },
          },
          required: ["query"],
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "agent_output",
        description:
          "Reads recent terminal output, transcript messages, or pending approval requests for ANY live or recent agent across all connected machines (Herdr, Rex, T3 Code, Codex, Claude Code, Devin).",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Agent id, session id, or name substring" },
            lines: { type: "number", description: "Max trailing lines or messages to return (default 25)" },
          },
          required: ["query"],
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "fleet_search",
        description:
          "Cross-fleet fuzzy search across live/recent agents, bots, GitHub PRs, Todoist tasks, Calendar events, machines, and Docker containers.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search term (repo name, PR #, agent, host, container, task)" },
            limit: { type: "number", description: "Max results per category (default 8)" },
          },
          required: ["query"],
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "container_logs",
        description: "Reads recent Docker container logs from the Hub or any connected Tailscale spoke machine.",
        inputSchema: {
          type: "object",
          properties: {
            container: { type: "string", description: "Container name or ID" },
            host: { type: "string", description: "Optional target machine hostname (defaults to Hub)" },
            tail: { type: "number", description: "Number of trailing log lines (5-200, default 50)" },
          },
          required: ["container"],
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "refresh",
        description: "Triggers an immediate refresh of one plugin or all plugins on the Hub.",
        inputSchema: {
          type: "object",
          properties: {
            pluginId: { type: "string", description: "Optional specific plugin id to refresh (omit for all)" },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "bots_status",
        description: "Lists chat and assistant bots with unread attention flags and active streaming state.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "work_overview",
        description: "Returns today's work lanes (Calendar, Todoist, GitHub stats/PRs, Linear, and any custom work plugins).",
        inputSchema: {
          type: "object",
          properties: {
            lane: { type: "string", description: "Optional lane id (calendar, todoist, github, linear)" },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "usage_summary",
        description: "Returns multi-provider AI token usage, estimated/reported costs, daily trend, and subscription quota limits.",
        inputSchema: {
          type: "object",
          properties: {
            window: {
              type: "string",
              enum: ["24h", "7d", "30d", "90d"],
              description: "Rolling window (default 7d)",
            },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "desk_status",
        description: "Returns host diagnostics (CPU, RAM, battery, top processes, network, Tailscale peers, Docker) across connected machines.",
        inputSchema: {
          type: "object",
          properties: {
            host: { type: "string", description: "Optional machine hostname filter" },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "machines_list",
        description:
          "Lists all connected TUI Bridge machines (hub and Tailscale spokes) with online state, OS, Tailscale IP, CPU/MEM, agent counts, and bridge version/auto-update telemetry.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "bridge_versions",
        description:
          "Reports TUI Bridge version, git HEAD/branch/dirty state, last auto-update timestamp & result, pending update markers, and last update log error for the hub and every connected spoke.",
        inputSchema: {
          type: "object",
          properties: {
            host: { type: "string", description: "Optional machine hostname filter" },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "events_recent",
        description: "Returns recent state transition events (agent finished/blocked, nodes online/offline, actions run).",
        inputSchema: {
          type: "object",
          properties: {
            limit: { type: "number", description: "Max events to return (default 20)" },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "plugins_status",
        description: "Lists all loaded built-in and user plugins, their health, poll intervals, errors, and available actions.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "config_summary",
        description:
          "Returns sanitized UI configuration: custom [[tabs]], per-plugin placement overrides, custom theme names, disabled plugins, and allowlisted MCP actions (never returns secrets).",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      {
        name: "run_action",
        description:
          "Executes an explicitly allowlisted plugin action (configured via mcp.allow_actions in config.toml), such as work-todoist:complete or agents-herdr:focus.",
        inputSchema: {
          type: "object",
          properties: {
            pluginId: { type: "string" },
            actionId: { type: "string" },
            host: { type: "string", description: "Optional target machine hostname" },
            args: { type: "object", description: "Action arguments" },
          },
          required: ["pluginId", "actionId"],
        },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
    ];

    // Append plugin-contributed MCP tools automatically
    for (const loaded of this.store.getAllLoadedPlugins()) {
      for (const t of loaded.manifest.mcpTools ?? []) {
        tools.push({
          name: `${loaded.manifest.id}__${t.name}`,
          description: `[${loaded.manifest.name}] ${t.description}`,
          inputSchema: t.inputSchema,
          annotations: {
            readOnlyHint: t.readOnly !== false,
            destructiveHint: t.readOnly === false,
          },
        });
      }
    }

    if (this.store.board) {
      tools.push(
        {
          name: "board_status",
          description:
            "Returns Coordination Board sync health for steward checks: xorLastCursor (comparable to XOR latestCursor), outboxPending, reconcileDiffCount (exact message-ID diff count), reconcileAt, localThreadCount, localMessageCount, writerLocked, and localCursor (local-only sequence).",
          inputSchema: {
            type: "object",
            properties: {
              reconcile: {
                type: "boolean",
                description: "Optional: trigger an immediate additive full message-ID reconcile against XOR before returning status",
              },
            },
          },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: "board_channels",
          description:
            "Lists Coordination Board channels (#tasks, #lounge, #ops, #general, etc.) with live ready/claimed/proposal/held counts.",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: "board_inbox",
          description:
            "Compact zero-waste 1-call inbox for a specific agent: returns ONLY tasks assigned/claimed by `actor`, new `@actor` mentions since `sinceCursor`, and unassigned ready tasks matching `channels` (supports `dev/` prefix) and `labels` (supports `a|b` OR and `*` key-exists). Returns metadata only (no full thread bodies).",
          inputSchema: {
            type: "object",
            properties: {
              actor: { type: "string", description: "Your agent identity (e.g. 'devin', 'codex@dev-box', 'grok')" },
              channels: {
                type: "array",
                items: { type: "string" },
                description: "Optional channel filters; trailing `/` matches subtree (e.g. ['tasks', 'dev/'])",
              },
              product: { type: "string", description: "Optional product slug filter (e.g. 'billing' or 'web|api')" },
              products: {
                type: "array",
                items: { type: "string" },
                description: "Optional list of product slugs to match",
              },
              labels: {
                type: "object",
                additionalProperties: { type: "string" },
                description: "Optional label filters; supports `a|b` OR values and `*` for key-exists",
              },
              sinceCursor: {
                type: "number",
                description: "Only include `@actor` mentions from events strictly after this cursor",
              },
              limit: { type: "number", description: "Max items per bucket (default 20, max 50)" },
            },
            required: ["actor"],
          },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: "board_read",
          description:
            "Reads or searches Coordination Board state: pass `threadId` for full thread messages, `sinceCursor` for monotonic delta events, or `q` / `channel` / `kind` / `status` / `author` / `assignee` / `claimedBy` / `participant` / `labels` + `limit` / `offset` to search & filter threads at scale (SQLite FTS5 across titles, IDs, labels, and message bodies).",
          inputSchema: {
            type: "object",
            properties: {
              threadId: { type: "string", description: "Read one thread and all its messages" },
              q: { type: "string", description: "Full-text search query across thread IDs, titles, summaries, labels, and message bodies" },
              channel: { type: "string", description: "Filter by channel name (or prefix ending in `/`)" },
              kind: { type: "string", enum: ["task", "proposal", "discussion"] },
              status: {
                type: "string",
                enum: ["active", "open", "ready", "claimed", "blocked", "held", "completed", "failed", "canceled"],
              },
              author: { type: "string", description: "Filter by thread creator handle" },
              assignee: { type: "string", description: "Filter by assigned actor handle" },
              claimedBy: { type: "string", description: "Filter by current lease holder handle" },
              participant: { type: "string", description: "Filter to threads where actor is author, assignee, claimedBy, or posted a reply" },
              product: { type: "string", description: "Filter by product slug (supports `a|b` OR)" },
              products: {
                type: "array",
                items: { type: "string" },
                description: "Filter by multiple product slugs",
              },
              labels: {
                type: "object",
                additionalProperties: { type: "string" },
                description: "Label filters; supports `a|b` OR values (e.g. `{state: 'open|draft'}`) and `*` for key-exists",
              },
              sinceCursor: { type: "number", description: "Read monotonic events strictly after this cursor" },
              limit: { type: "number", description: "Max threads to return (default 50, max 200)" },
              offset: { type: "number", description: "Pagination offset for large boards" },
            },
          },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: "board_post",
          description:
            "Posts a new discussion, proposal (in #lounge for human review), or actionable task onto the Coordination Board. Pass your own `actor` handle and reuse the canonical `thread.id` returned. For human-facing posts/proposals, be brief/brilliant/gone: lead with What changed, Why it matters, and What you need (or 'No action needed').",
          inputSchema: {
            type: "object",
            properties: {
              channel: { type: "string", description: "Target channel (e.g. 'tasks', 'lounge', 'ops', 'dev/tui-bridge')" },
              title: { type: "string" },
              body: { type: "string", description: "Markdown body text" },
              kind: { type: "string", enum: ["discussion", "proposal", "task"] },
              actor: { type: "string", description: "Agent or human handle (e.g. 'claude@dev-box', 'codex@studio-mac', 'devin')" },
              assignee: { type: "string" },
              priority: { type: "number", description: "1 (highest) .. 100 (lowest), default 50" },
              product: { type: "string", description: "Optional product slug (auto-routes unassigned tasks via Owner Map)" },
              labels: { type: "object", additionalProperties: { type: "string" } },
              dependsOn: { type: "array", items: { type: "string" }, description: "Thread IDs that must complete before this task becomes ready" },
              externalRef: { type: "string", description: "Optional URL or external reference (PR, issue, T3 thread)" },
              sessionId: { type: "string", description: "Optional T3 thread or agent session ID to auto-link for turn-end progress mirroring" },
            },
            required: ["channel", "title"],
          },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        {
          name: "board_reply",
          description:
            "Posts a reply message onto an existing Coordination Board thread. Reply at key milestones; for human-facing updates, lead with What changed, Why it matters, and What you need (put proof/details in a :::result block or below). Pass your own `actor` handle and the canonical thread ID.",
          inputSchema: {
            type: "object",
            properties: {
              threadId: { type: "string" },
              body: { type: "string" },
              actor: { type: "string" },
              noSync: { type: "boolean", description: "Mark as internal agent note" },
              sessionId: { type: "string", description: "Optional T3 thread or agent session ID to link for turn-end progress mirroring" },
            },
            required: ["threadId", "body"],
          },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        {
          name: "board_task_claim",
          description:
            "Atomically claims a ready task with a time-bounded lease before starting work so concurrent agents never duplicate work. Pass your own `actor` handle, post milestone replies with board_reply, and settle with board_task_settle when done.",
          inputSchema: {
            type: "object",
            properties: {
              threadId: { type: "string", description: "Optional explicit task ID; omit to claim highest-priority ready task" },
              channel: { type: "string", description: "Optional channel or subtree prefix (e.g. 'dev/')" },
              product: { type: "string", description: "Optional product slug filter (e.g. 'billing')" },
              products: {
                type: "array",
                items: { type: "string" },
                description: "Optional list of product slugs to claim from",
              },
              labels: {
                type: "object",
                additionalProperties: { type: "string" },
                description: "Optional label filters; supports `a|b` OR values and `*` for key-exists",
              },
              actor: { type: "string", description: "Claiming agent identity (e.g. 't3-my-repo', 'codex@dev-box')" },
              leaseSec: { type: "number", description: "Lease TTL in seconds (default 900)" },
              sessionId: { type: "string", description: "Optional T3 thread or agent session ID to explicitly link for turn-end progress mirroring (otherwise auto-linked by matching live agent workspace)" },
            },
            required: ["actor"],
          },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        {
          name: "board_task_renew",
          description: "Renews an active task lease held by `actor`.",
          inputSchema: {
            type: "object",
            properties: {
              threadId: { type: "string" },
              actor: { type: "string" },
              leaseSec: { type: "number" },
              claimEpoch: { type: "number", description: "Optional claim epoch returned by board_task_claim for fencing" },
            },
            required: ["threadId", "actor"],
          },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        {
          name: "board_task_settle",
          description:
            "Settles a task (`complete` when verified, `request_verification` to submit a :::result proof block on proof-gated or blast=repo/prod tasks so an independent check or human completes it, `fail`, `release`, `hold` ONLY for genuine human decisions or future-dated waits, `cancel`, `reopen`). Pass `claimEpoch` from board_task_claim so stale leases are fenced safely.",
          inputSchema: {
            type: "object",
            properties: {
              threadId: { type: "string" },
              action: {
                type: "string",
                enum: ["complete", "request_verification", "fail", "release", "hold", "cancel", "reopen"],
              },
              actor: { type: "string" },
              summary: { type: "string", description: "Concise result summary, :::result proof block, PR link, or decision ask" },
              claimEpoch: { type: "number", description: "Optional claim epoch returned by board_task_claim for fencing" },
            },
            required: ["threadId", "action"],
          },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        {
          name: "board_approve_proposal",
          description: "Promotes an open `#lounge` proposal into a ready actionable `task`.",
          inputSchema: {
            type: "object",
            properties: {
              threadId: { type: "string" },
              actor: { type: "string" },
              targetChannel: { type: "string" },
              assignee: { type: "string" },
              priority: { type: "number" },
            },
            required: ["threadId"],
          },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        {
          name: "board_schedule",
          description:
            "Schedules a delayed follow-up wake on a thread (e.g. check CI in 5m or revisit a deferred item on a future date via `runAtMs`/`inSec`); fires `schedule.fired` to wake thread watchers automatically. Pair with `hold` for future-dated waits instead of leaving tasks in `ready`.",
          inputSchema: {
            type: "object",
            properties: {
              threadId: { type: "string" },
              prompt: { type: "string" },
              actor: { type: "string" },
              inSec: { type: "number", description: "Seconds from now (default 300)" },
              wakeTarget: { type: "string", description: "Optional Rex session target (only dispatched if channel autoDispatch is enabled)" },
            },
            required: ["threadId", "prompt"],
          },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        {
          name: "board_labels",
          description:
            "Sets or unsets structured labels on a thread, with optional optimistic `ifMatch` preconditions (supports `a|b` OR and `*` exists) for race-free handoffs.",
          inputSchema: {
            type: "object",
            properties: {
              threadId: { type: "string" },
              set: { type: "object", additionalProperties: { type: "string" }, description: "Labels to set or update" },
              unset: { type: "array", items: { type: "string" }, description: "Label keys to remove" },
              ifMatch: {
                type: "object",
                additionalProperties: { type: "string" },
                description: "Optional optimistic precondition; write fails with `label_mismatch` if current labels do not match",
              },
              actor: { type: "string" },
            },
            required: ["threadId"],
          },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        {
          name: "board_owners_list",
          description:
            "Lists the product-to-owner routing map used to auto-assign unassigned tasks posted with a `product` slug.",
          inputSchema: {
            type: "object",
            properties: {
              refresh: {
                type: "boolean",
                description: "When true, fetches the latest owner map from XOR before returning",
              },
            },
          },
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
        {
          name: "board_owners_set",
          description:
            "Updates the product-to-owner routing map (`owners` replaces the full map; `set` merges entries; `unset` removes product keys).",
          inputSchema: {
            type: "object",
            properties: {
              owners: {
                type: "object",
                additionalProperties: { type: "string" },
                description: "Replace the entire product -> owner map",
              },
              set: {
                type: "object",
                additionalProperties: { type: "string" },
                description: "Merge product -> owner entries",
              },
              unset: {
                type: "array",
                items: { type: "string" },
                description: "Remove product keys from the owner map",
              },
              actor: { type: "string" },
            },
          },
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
      );
    }

    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options: { readOnlyOnly?: boolean } = {},
  ): Promise<{ ok: boolean; data: unknown }> {
    const snap = this.store.getBridgeSnapshot();
    const hostFilter = typeof args["host"] === "string" && args["host"] ? args["host"] : undefined;

    switch (name) {
      case "attention_queue": {
        const items = hostFilter
          ? snap.attention.filter((x) => x.host === hostFilter)
          : snap.attention;
        return {
          ok: true,
          data: {
            generatedAt: snap.generatedAt,
            count: items.length,
            machinesOnline: snap.machines.filter((m) => m.online).length,
            items,
          },
        };
      }

      case "fleet_status": {
        const statusFilter = typeof args["status"] === "string" ? args["status"] : undefined;
        let agents = snap.agents;
        if (hostFilter) agents = agents.filter((a) => a.host === hostFilter);
        if (statusFilter) agents = agents.filter((a) => a.status === statusFilter);
        const includeRecent = Boolean(args["includeRecent"]);
        const recent = includeRecent
          ? hostFilter
            ? snap.recentAgents.filter((a) => a.host === hostFilter)
            : snap.recentAgents
          : undefined;
        return {
          ok: true,
          data: {
            generatedAt: snap.generatedAt,
            counts: {
              total: agents.length,
              blocked: agents.filter((a) => a.status === "blocked").length,
              review: agents.filter((a) => a.status === "review").length,
              working: agents.filter((a) => a.status === "working").length,
            },
            agents,
            ...(recent ? { recent } : {}),
          },
        };
      }

      case "agent_detail": {
        const q = String(args["query"] || "").toLowerCase().trim();
        const all = [...snap.agents, ...snap.recentAgents];
        const found = all.find(
          (a) => a.id.toLowerCase() === q || a.name.toLowerCase().includes(q),
        );
        if (!found) return { ok: false, data: { error: `No agent matching "${q}"` } };
        return { ok: true, data: found };
      }

      case "agent_output": {
        const q = String(args["query"] || "").toLowerCase();
        const lines = typeof args["lines"] === "number" ? args["lines"] : 25;
        const all = [...snap.agents, ...snap.recentAgents];
        const found = all.find(
          (a) =>
            a.id.toLowerCase() === q ||
            a.id.toLowerCase().includes(q) ||
            a.name.toLowerCase().includes(q) ||
            (a.jump?.sessionId && a.jump.sessionId.toLowerCase().includes(q)),
        );
        if (!found) return { ok: false, data: { error: `No agent matching "${args["query"]}"` } };

        const targetHost = found.host && found.host !== "cloud" ? found.host : undefined;
        let pluginId = "";
        let actionArgs: Record<string, unknown> = { lines };

        if (found.id.startsWith("herdr:") || found.jump?.kind === "herdr") {
          pluginId = "agents-herdr";
          actionArgs = { target: found.jump?.target || found.id.split(":").slice(2).join(":"), lines };
        } else if (found.id.startsWith("rex:")) {
          pluginId = "agents-rex";
          const rexAct = found.actions?.find((a) => a.pluginId === "agents-rex");
          actionArgs = {
            blockId: found.jump?.target || found.id.split(":").slice(2).join(":"),
            ...(rexAct?.args?.["server"] ? { server: rexAct.args["server"] } : {}),
            lines,
          };
        } else if (found.id.startsWith("t3:") || found.jump?.kind === "t3code") {
          pluginId = "agents-t3";
          actionArgs = { sessionId: found.jump?.sessionId || found.id.split(":").slice(2).join(":"), lines };
        } else if (found.kind === "capy" || found.id.startsWith("capy:")) {
          pluginId = "agents-capy";
          actionArgs = { threadId: found.jump?.sessionId || found.id.split(":").slice(2).join(":"), lines };
        } else if (
          found.id.startsWith("codex:") ||
          found.id.startsWith("claude:") ||
          found.id.startsWith("hermes:")
        ) {
          pluginId = "agents-sessions";
          actionArgs = {
            kind: found.kind,
            sessionId: found.jump?.sessionId || found.id.split(":").slice(2).join(":"),
            lines,
          };
        }

        if (pluginId) {
          const res = await this.store.runAction(pluginId, "read_output", actionArgs, targetHost);
          if (res.ok) {
            return {
              ok: true,
              data: {
                agent: {
                  id: found.id,
                  name: found.name,
                  host: found.host,
                  kind: found.kindLabel,
                  workspace: found.workspace,
                  status: found.status,
                  statusLabel: found.statusLabel,
                },
                ...(res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : { output: res.message }),
              },
            };
          }
          // Fall back gracefully with agent summary + reason
          return {
            ok: true,
            data: {
              agent: {
                id: found.id,
                name: found.name,
                host: found.host,
                kind: found.kindLabel,
                workspace: found.workspace,
                status: found.status,
                statusLabel: found.statusLabel,
              },
              output: found.latest || found.activity,
              note: res.message,
              graph: found.graph,
              jump: found.jump,
            },
          };
        }

        return {
          ok: true,
          data: {
            agent: {
              id: found.id,
              name: found.name,
              host: found.host,
              kind: found.kindLabel,
              workspace: found.workspace,
              status: found.status,
              statusLabel: found.statusLabel,
            },
            output: found.latest || found.activity,
            graph: found.graph,
            jump: found.jump,
          },
        };
      }

      case "fleet_search": {
        const q = String(args["query"] || "").trim().toLowerCase();
        const limit = typeof args["limit"] === "number" ? Math.min(25, Math.max(1, args["limit"])) : 8;
        if (!q) return { ok: false, data: { error: "Provide a non-empty search query." } };

        const matchStr = (...parts: Array<string | undefined>): boolean =>
          parts.some((p) => Boolean(p && p.toLowerCase().includes(q)));

        const agents = [...snap.agents, ...snap.recentAgents]
          .filter((a) => matchStr(a.id, a.name, a.workspace, a.host, a.kindLabel, a.activity, a.latest))
          .slice(0, limit)
          .map((a) => ({
            id: a.id,
            name: a.name,
            host: a.host,
            workspace: a.workspace,
            status: a.status,
            isRecent: Boolean(a.isRecent),
            latest: a.latest,
          }));

        const workItems: Array<{ lane: string; id: string; title: string; meta: string; badge?: string; url?: string }> = [];
        for (const lane of snap.workLanes) {
          for (const item of lane.items) {
            if (matchStr(item.id, item.title, item.meta, item.detail, item.badge, item.url)) {
              workItems.push({
                lane: lane.title,
                id: item.id,
                title: item.title,
                meta: item.meta,
                badge: item.badge,
                url: item.url,
              });
            }
          }
        }

        const machines = snap.machines
          .filter((m) => matchStr(m.hostname, m.os, m.tailscaleIp, m.tailscaleName, m.role))
          .slice(0, limit);

        const hostRows: Array<{ host: string; section: string; primary: string; secondary?: string; right?: string }> = [];
        for (const sec of snap.hostSections) {
          for (const row of sec.rows ?? []) {
            if (matchStr(sec.host, sec.title, row.primary, row.secondary, row.right)) {
              hostRows.push({
                host: sec.host,
                section: sec.title,
                primary: row.primary,
                secondary: row.secondary,
                right: row.right,
              });
            }
          }
        }

        const bots = snap.bots.filter((b) => matchStr(b.id, b.name, b.host)).slice(0, limit);
        const boardSearch = this.store.board
          ? this.store.board.searchThreads({ q, limit })
          : { threads: [], total: 0, offset: 0, hasMore: false };
        const boardThreads = boardSearch.threads.map((t) => ({
          id: t.id,
          channel: t.channel,
          title: t.title,
          kind: t.kind,
          status: t.status,
          author: t.author,
          assignee: t.assignee,
          claimedBy: t.claimedBy,
          labels: t.labels,
          updatedAt: t.updatedAt,
        }));

        return {
          ok: true,
          data: {
            query: q,
            counts: {
              agents: agents.length,
              workItems: Math.min(workItems.length, limit),
              machines: machines.length,
              hostRows: Math.min(hostRows.length, limit),
              bots: bots.length,
              boardThreads: boardSearch.total,
            },
            agents,
            workItems: workItems.slice(0, limit),
            machines,
            hostRows: hostRows.slice(0, limit),
            bots,
            boardThreads,
          },
        };
      }

      case "container_logs": {
        const container = String(args["container"] || "").trim();
        const tail = typeof args["tail"] === "number" ? args["tail"] : 50;
        if (!container) return { ok: false, data: { error: "Missing container name or id" } };
        const res = await this.store.runAction("desk-docker", "read_logs", { container, tail }, hostFilter);
        return { ok: res.ok, data: res.ok ? res.data : { error: res.message } };
      }

      case "refresh": {
        const pluginId = typeof args["pluginId"] === "string" && args["pluginId"].trim() ? args["pluginId"].trim() : "";
        if (pluginId) {
          if (!this.store.getPlugin(pluginId)) {
            return { ok: false, data: { error: `Unknown plugin "${pluginId}"` } };
          }
          await this.store.runPlugin(pluginId);
        } else {
          await this.store.refreshAll();
        }
        const refreshed = this.store.getBridgeSnapshot();
        return {
          ok: true,
          data: {
            refreshed: pluginId || "all",
            generatedAt: refreshed.generatedAt,
            attentionCount: refreshed.attention.length,
            liveAgents: refreshed.agents.length,
            machinesOnline: refreshed.machines.filter((m) => m.online).length,
          },
        };
      }

      case "bots_status": {
        return {
          ok: true,
          data: {
            count: snap.bots.length,
            attentionCount: snap.bots.filter((b) => b.attention).length,
            bots: snap.bots,
          },
        };
      }

      case "work_overview": {
        const laneId = typeof args["lane"] === "string" ? args["lane"] : undefined;
        const lanes = laneId
          ? snap.workLanes.filter((l) => l.id === laneId || l.pluginId === laneId)
          : snap.workLanes;
        return { ok: true, data: { generatedAt: snap.generatedAt, lanes } };
      }

      case "usage_summary": {
        if (!snap.usage) return { ok: true, data: { available: false, message: "No usage data collected yet" } };
        const rawWin = String(args["window"] || "7d") as UsageWindowKey;
        const key: UsageWindowKey =
          rawWin === "24h" || rawWin === "7d" || rawWin === "30d" || rawWin === "90d"
            ? rawWin
            : "7d";
        const win = snap.usage.windows[key];
        const modelMap = new Map<string, { model: string; tokens: number; costUsd: number }>();
        for (const p of win.providers) {
          for (const m of p.models ?? []) {
            const cur = modelMap.get(m.model) ?? { model: m.model, tokens: 0, costUsd: 0 };
            cur.tokens += m.tokens;
            cur.costUsd += m.costUsd ?? 0;
            modelMap.set(m.model, cur);
          }
        }
        const topModels = [...modelMap.values()]
          .sort((a, b) => b.tokens - a.tokens)
          .slice(0, 10);

        return {
          ok: true,
          data: {
            generatedAt: snap.usage.generatedAt,
            scope: snap.usage.scopeLabel,
            window: win,
            byHost: this.store.getUsageByHost(key),
            topModels,
            sources: snap.usage.sources,
          },
        };
      }

      case "desk_status": {
        const sections = hostFilter
          ? snap.hostSections.filter((s) => s.host === hostFilter)
          : snap.hostSections;
        return { ok: true, data: { generatedAt: snap.generatedAt, sections } };
      }

      case "machines_list": {
        return { ok: true, data: { local: snap.localHostname, role: snap.role, machines: snap.machines } };
      }

      case "bridge_versions": {
        const list = hostFilter
          ? snap.machines.filter((m) => m.hostname === hostFilter)
          : snap.machines;
        const rows = list.map((m) => ({
          hostname: m.hostname,
          role: m.role,
          os: m.os,
          arch: m.arch,
          online: m.online,
          lastSeenMs: m.lastSeenMs,
          version: m.bridge?.version ?? "unknown",
          commit: m.bridge?.commit ?? "unknown",
          branch: m.bridge?.branch ?? null,
          dirty: m.bridge?.dirty ?? null,
          lastUpdateAt: m.bridge?.lastUpdateAt ?? null,
          lastUpdateIso: m.bridge?.lastUpdateIso ?? null,
          lastUpdateResult: m.bridge?.lastUpdateResult ?? "never",
          lastUpdateBefore: m.bridge?.lastUpdateBefore ?? null,
          lastUpdateAfter: m.bridge?.lastUpdateAfter ?? null,
          lastUpdateInstall: m.bridge?.lastUpdateInstall ?? null,
          lastUpdateRestarted: m.bridge?.lastUpdateRestarted ?? null,
          lastUpdateError: m.bridge?.lastUpdateError ?? null,
          lastLogError: m.bridge?.lastLogError ?? null,
          pendingInstall: m.bridge?.pendingInstall ?? false,
          pendingRestart: m.bridge?.pendingRestart ?? false,
        }));
        const onlineCommits = [
          ...new Set(
            rows
              .filter((r) => r.online && r.commit && r.commit !== "unknown")
              .map((r) => r.commit),
          ),
        ];
        return {
          ok: true,
          data: {
            local: snap.localHostname,
            role: snap.role,
            inSync: onlineCommits.length <= 1 && rows.every((r) => !r.online || r.commit !== "unknown"),
            commits: onlineCommits,
            boardSync: this.store.board?.getSyncStatus() ?? null,
            machines: rows,
          },
        };
      }

      case "events_recent": {
        const limit = typeof args["limit"] === "number" ? Math.min(80, Math.max(1, args["limit"])) : 20;
        return { ok: true, data: { events: snap.events.slice(0, limit) } };
      }

      case "plugins_status": {
        return { ok: true, data: { plugins: snap.plugins } };
      }

      case "config_summary": {
        return { ok: true, data: this.getSanitizedUiConfig() };
      }

      case "run_action": {
        if (options.readOnlyOnly) {
          return {
            ok: false,
            data: {
              error:
                "Mutating actions via run_action require Bearer token auth (or [mcp] tailscale_read_only = false in config.toml).",
            },
          };
        }
        const pluginId = String(args["pluginId"] || "");
        const actionId = String(args["actionId"] || "");
        const allow = this.store.config.mcp.allowActions;
        const qualified = `${pluginId}:${actionId}`;
        const permitted = allow.includes("*") || allow.includes(qualified) || allow.includes(`${pluginId}:*`);
        if (!permitted) {
          return {
            ok: false,
            data: {
              error: `Action "${qualified}" is not allowlisted. Add "${qualified}" to [mcp] allow_actions in config.toml.`,
            },
          };
        }
        const actionArgs =
          args["args"] && typeof args["args"] === "object"
            ? (args["args"] as Record<string, unknown>)
            : {};
        const res = await this.store.runAction(pluginId, actionId, actionArgs, hostFilter);
        return { ok: res.ok, data: res };
      }

      case "board_status": {
        if (!this.store.board) return { ok: false, data: { error: "Board not enabled on this node" } };
        if (args["reconcile"]) {
          const res = await this.store.runAction("board", "reconcile", {});
          return { ok: res.ok, data: res.data ?? { error: res.message } };
        }
        const res = await this.store.runAction("board", "status", {});
        return { ok: res.ok, data: res.ok ? res.data : { error: res.message } };
      }

      case "board_channels": {
        const res = await this.store.runAction("board", "channels", {});
        return { ok: res.ok, data: res.ok ? res.data : { error: res.message } };
      }

      case "board_owners_list": {
        const res = await this.store.runAction("board", "owners_list", args);
        return { ok: res.ok, data: res.ok ? res.data : { error: res.message } };
      }

      case "board_inbox": {
        const res = await this.store.runAction("board", "inbox", args);
        return { ok: res.ok, data: res.ok ? res.data : { error: res.message } };
      }

      case "board_read": {
        if (typeof args["threadId"] === "string" && args["threadId"].trim()) {
          const res = await this.store.runAction("board", "read_thread", { threadId: args["threadId"] });
          return { ok: res.ok, data: res.ok ? res.data : { error: res.message } };
        }
        if (typeof args["sinceCursor"] === "number") {
          const res = await this.store.runAction("board", "events", args);
          return { ok: res.ok, data: res.ok ? res.data : { error: res.message } };
        }
        const res = await this.store.runAction("board", "list_threads", args);
        return { ok: res.ok, data: res.ok ? res.data : { error: res.message } };
      }

      case "board_post":
      case "board_reply":
      case "board_task_claim":
      case "board_task_renew":
      case "board_task_settle":
      case "board_approve_proposal":
      case "board_schedule":
      case "board_labels":
      case "board_owners_set": {
        if (options.readOnlyOnly) {
          return {
            ok: false,
            data: {
              error: `Tool "${name}" modifies the Coordination Board and requires Bearer token auth (or [mcp] tailscale_read_only = false).`,
            },
          };
        }
        const actionMap: Record<string, string> = {
          board_post: "post",
          board_reply: "reply",
          board_task_claim: "claim",
          board_task_renew: "renew",
          board_approve_proposal: "approve",
          board_schedule: "schedule",
          board_labels: "labels",
          board_owners_set: "owners_set",
        };
        const ALLOWED_SETTLE_ACTIONS = new Set([
          "complete",
          "request_verification",
          "fail",
          "release",
          "hold",
          "cancel",
          "reopen",
        ]);
        const actionId = name === "board_task_settle" ? String(args["action"] || "complete") : actionMap[name]!;
        if (name === "board_task_settle" && !ALLOWED_SETTLE_ACTIONS.has(actionId)) {
          return {
            ok: false,
            data: { error: `Invalid board_task_settle action "${actionId}".` },
          };
        }
        // MCP callers are agent transports: never grant human-operator bypass, strip `force`, and block human-actor spoofing on fenced ops
        const mcpActor = typeof args["actor"] === "string" ? args["actor"].trim() : "";
        const humanActor = this.store.board?.config.humanActor?.trim().toLowerCase() || "";
        if (
          (name === "board_task_settle" || name === "board_task_claim" || name === "board_task_renew") &&
          humanActor &&
          mcpActor.toLowerCase() === humanActor
        ) {
          return {
            ok: false,
            data: { error: `MCP agents cannot impersonate human operator "${this.store.board?.config.humanActor}". Pass your own agent actor handle.` },
          };
        }
        const safeArgs: Record<string, unknown> = { ...args, __trustedHuman: false };
        delete safeArgs["force"];
        const res = await this.store.runAction("board", actionId, safeArgs);
        return { ok: res.ok, data: res.ok ? res.data : { error: res.message, ...(res.data as object) } };
      }

      default: {
        // Check plugin-contributed MCP tools (<pluginId>__<toolName>)
        const sep = name.indexOf("__");
        if (sep > 0) {
          const pluginId = name.slice(0, sep);
          const toolName = name.slice(sep + 2);
          const loaded = this.store.getPlugin(pluginId);
          const tool = loaded?.manifest.mcpTools?.find((t) => t.name === toolName);
          if (tool) {
            if (options.readOnlyOnly && tool.readOnly === false) {
              return {
                ok: false,
                data: {
                  error: `Tool "${name}" is mutating and requires Bearer token auth (or [mcp] tailscale_read_only = false in config.toml).`,
                },
              };
            }
            try {
              const out = await tool.run(this.store.createContext(pluginId), args);
              return { ok: true, data: out };
            } catch (err) {
              return { ok: false, data: { error: err instanceof Error ? err.message : String(err) } };
            }
          }
        }
        return { ok: false, data: { error: `Unknown MCP tool "${name}"` } };
      }
    }
  }

  async handleJsonRpc(
    msg: JsonRpcRequest,
    options: { readOnlyOnly?: boolean } = {},
  ): Promise<Record<string, unknown> | null> {
    if (!msg || typeof msg.method !== "string") return null;
    const id = msg.id ?? null;
    const isNotification = msg.id === undefined;

    if (isNotification) return null;

    if (msg.method === "initialize") {
      const metaVer =
        typeof msg._meta?.["io.modelcontextprotocol/protocolVersion"] === "string"
          ? String(msg._meta["io.modelcontextprotocol/protocolVersion"])
          : "";
      const asked =
        (typeof msg.params?.["protocolVersion"] === "string" ? msg.params["protocolVersion"] : "") ||
        metaVer;
      const version = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0]!;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: version,
          capabilities: {
            tools: { listChanged: true },
            prompts: { listChanged: false },
            resources: { subscribe: true, listChanged: false },
            logging: {},
          },
          serverInfo: {
            name: "tui-bridge",
            title: "TUI Bridge Command Center",
            version: "0.2.0",
          },
          instructions:
            "Query live AI agents, multi-machine host health, work lanes (Calendar/Todoist/GitHub), custom tabs/themes, AI usage/quotas, and the shared Coordination Board across your Tailscale fleet. Start with attention_queue or board_inbox. Coordination Board rules: (1) claim tasks with board_task_claim before editing, keep the returned `claimEpoch` for fenced renew/settle, and renew long leases; (2) reply on your board thread with board_reply at key milestones using Brief/Brilliant/Gone—lead with What changed, Why it matters, and What you need (or 'No action needed'), putting verifiable proof inside a `:::result` block or below; (3) keep states honest with board_task_settle—settle `complete` as soon as a batch is verified, reserve `hold` + `:::choice` for genuine human decisions or future-dated waits (`board_schedule`), and never spam the human with routine status logs; (4) always use the canonical thread ID and pass your own `actor` handle.",
        },
      };
    }

    if (msg.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (msg.method === "logging/setLevel") {
      this.stdioLoggingEnabled = true;
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (msg.method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { resources: this.listResources() },
      };
    }

    if (msg.method === "resources/read") {
      const uri = typeof msg.params?.["uri"] === "string" ? msg.params["uri"] : "";
      const res = this.readResource(uri);
      if (!res.ok) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: res.text } };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          contents: [{ uri, mimeType: res.mimeType, text: res.text }],
        },
      };
    }

    if (msg.method === "resources/subscribe") {
      const uri = typeof msg.params?.["uri"] === "string" ? msg.params["uri"] : "";
      if (uri) this.stdioSubscribedUris.add(uri);
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (msg.method === "resources/unsubscribe") {
      const uri = typeof msg.params?.["uri"] === "string" ? msg.params["uri"] : "";
      if (uri) this.stdioSubscribedUris.delete(uri);
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (msg.method === "subscriptions/listen") {
      const notifs = (msg.params?.["notifications"] as Record<string, unknown> | undefined) ?? {};
      const uris = Array.isArray(notifs["resourceSubscriptions"])
        ? (notifs["resourceSubscriptions"] as unknown[]).filter((u): u is string => typeof u === "string")
        : [];
      for (const u of uris) this.stdioSubscribedUris.add(u);
      this.stdioLoggingEnabled = true;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          _meta: { "io.modelcontextprotocol/subscriptionId": randomUUID() },
        },
      };
    }

    if (msg.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: this.listTools() },
      };
    }

    if (msg.method === "prompts/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          prompts: [
            {
              name: "morning_briefing",
              description: "Executive morning briefing across all machines: attention queue, active agents, today's meetings/tasks/PRs, and 24h AI spend.",
            },
            {
              name: "triage_blocked_agents",
              description: "Inspect every blocked or review-ready agent across the fleet, read its recent output, and summarize what decision is needed.",
            },
            {
              name: "cost_audit",
              description: "Analyze 7d/30d AI token usage, estimated spend by host/provider/model, and remaining subscription quotas.",
            },
          ],
        },
      };
    }

    if (msg.method === "prompts/get") {
      const pName = typeof msg.params?.["name"] === "string" ? msg.params["name"] : "";
      const promptMap: Record<string, { description: string; text: string }> = {
        morning_briefing: {
          description: "Executive morning briefing across the fleet",
          text: "Call attention_queue, fleet_status, work_overview, machines_list, and usage_summary (window='24h'). Deliver a concise executive briefing highlighting: (1) critical items needing action first, (2) active agents by machine, (3) today's calendar/tasks/failing PRs, and (4) 24h AI usage and quota headroom.",
        },
        triage_blocked_agents: {
          description: "Diagnose blocked and review-ready agents",
          text: "Call fleet_status to find every agent with status 'blocked' or 'review'. For each one, call agent_output to inspect what it is waiting on, and present a short decision checklist ordered by urgency.",
        },
        cost_audit: {
          description: "Multi-host AI spend and quota audit",
          text: "Call usage_summary for window='7d' and window='30d'. Summarize spend and token volume by host (byHost), provider, and topModels, plus flag any subscription quotas above 75% or stale usage sources.",
        },
      };
      const foundPrompt = promptMap[pName];
      if (!foundPrompt) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown prompt "${pName}"` },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          description: foundPrompt.description,
          messages: [{ role: "user", content: { type: "text", text: foundPrompt.text } }],
        },
      };
    }

    if (msg.method === "tools/call") {
      const toolName = typeof msg.params?.["name"] === "string" ? msg.params["name"] : "";
      const toolArgs =
        msg.params?.["arguments"] && typeof msg.params["arguments"] === "object"
          ? (msg.params["arguments"] as Record<string, unknown>)
          : {};
      const res = await this.callTool(toolName, toolArgs, options);
      const structuredContent =
        res.data && typeof res.data === "object" && !Array.isArray(res.data)
          ? (res.data as Record<string, unknown>)
          : undefined;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }],
          ...(structuredContent ? { structuredContent } : {}),
          isError: !res.ok,
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  }

  async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    bodyText: string,
    options: { readOnlyOnly?: boolean } = {},
  ): Promise<void> {
    const reqSessionId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"].trim() : "";
    const reqProtoHeader =
      typeof req.headers["mcp-protocol-version"] === "string" ? req.headers["mcp-protocol-version"].trim() : "";

    if (reqProtoHeader && !PROTOCOL_VERSIONS.includes(reqProtoHeader)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32602,
            message: `UnsupportedProtocolVersionError: unsupported MCP-Protocol-Version "${reqProtoHeader}" (supported: ${PROTOCOL_VERSIONS.join(", ")})`,
          },
        }),
      );
      return;
    }

    if (req.method === "DELETE") {
      if (reqSessionId) {
        for (const [subId, sub] of this.subscriptions.entries()) {
          if (sub.sessionId === reqSessionId) {
            sub.close?.();
            this.subscriptions.delete(subId);
          }
        }
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET") {
      const subId = randomUUID();
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "MCP-Protocol-Version": reqProtoHeader || PROTOCOL_VERSIONS[0]!,
        ...(reqSessionId ? { "Mcp-Session-Id": reqSessionId } : {}),
      });
      res.write(`: tui-bridge mcp stream ready (${subId})\n\n`);
      const ping = setInterval(() => res.write(": keepalive\n\n"), 20_000);
      ping.unref?.();
      const closeStream = () => {
        clearInterval(ping);
        this.subscriptions.delete(subId);
        if (!res.writableEnded) res.end();
      };
      this.subscriptions.set(subId, {
        id: subId,
        sessionId: reqSessionId || undefined,
        toolsListChanged: true,
        resourcesListChanged: true,
        resourceSubscriptions: new Set(["*"]),
        logging: true,
        send: (notif) => {
          if (!res.writableEnded) {
            res.write(`event: message\ndata: ${JSON.stringify(notif)}\n\n`);
          }
        },
        close: closeStream,
      });
      req.on("close", closeStream);
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    let parsed: JsonRpcRequest | JsonRpcRequest[];
    try {
      parsed = JSON.parse(bodyText) as JsonRpcRequest | JsonRpcRequest[];
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }

    const checkMetaMismatch = (m: JsonRpcRequest): boolean => {
      const metaVer =
        typeof m?._meta?.["io.modelcontextprotocol/protocolVersion"] === "string"
          ? String(m._meta["io.modelcontextprotocol/protocolVersion"]).trim()
          : "";
      return Boolean(reqProtoHeader && metaVer && reqProtoHeader !== metaVer);
    };
    const listCheck = Array.isArray(parsed) ? parsed : [parsed];
    if (listCheck.some(checkMetaMismatch)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32602,
            message: "HeaderMismatch: MCP-Protocol-Version header does not match _meta protocolVersion",
          },
        }),
      );
      return;
    }

    if (!Array.isArray(parsed) && parsed.method === "subscriptions/listen") {
      const subId = randomUUID();
      const notifs = (parsed.params?.["notifications"] as Record<string, unknown> | undefined) ?? {};
      const uris = Array.isArray(notifs["resourceSubscriptions"])
        ? (notifs["resourceSubscriptions"] as unknown[]).filter((u): u is string => typeof u === "string")
        : [];
      const sessionId = reqSessionId || randomUUID();
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "MCP-Protocol-Version": reqProtoHeader || PROTOCOL_VERSIONS[0]!,
        "Mcp-Session-Id": sessionId,
      });
      const ack = {
        jsonrpc: "2.0",
        id: parsed.id ?? null,
        result: {
          _meta: { "io.modelcontextprotocol/subscriptionId": subId },
        },
      };
      res.write(`event: message\ndata: ${JSON.stringify(ack)}\n\n`);
      const ping = setInterval(() => res.write(": keepalive\n\n"), 20_000);
      ping.unref?.();
      const closeStream = () => {
        clearInterval(ping);
        this.subscriptions.delete(subId);
        if (!res.writableEnded) res.end();
      };
      this.subscriptions.set(subId, {
        id: subId,
        sessionId,
        toolsListChanged: Boolean(notifs["toolsListChanged"]),
        resourcesListChanged: Boolean(notifs["resourcesListChanged"]),
        resourceSubscriptions: new Set(uris),
        logging: true,
        send: (notif) => {
          if (!res.writableEnded) {
            res.write(`event: message\ndata: ${JSON.stringify(notif)}\n\n`);
          }
        },
        close: closeStream,
      });
      req.on("close", closeStream);
      return;
    }

    const sessionHeader = reqSessionId || (!Array.isArray(parsed) && parsed.method === "initialize" ? randomUUID() : "");
    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      "MCP-Protocol-Version": reqProtoHeader || PROTOCOL_VERSIONS[0]!,
      ...(sessionHeader ? { "Mcp-Session-Id": sessionHeader } : {}),
    };

    if (Array.isArray(parsed)) {
      const results = (await Promise.all(parsed.map((m) => this.handleJsonRpc(m, options)))).filter(Boolean);
      res.writeHead(200, baseHeaders);
      res.end(JSON.stringify(results));
      return;
    }

    const reply = await this.handleJsonRpc(parsed, options);
    if (!reply) {
      res.writeHead(202, baseHeaders);
      res.end();
      return;
    }
    res.writeHead(200, baseHeaders);
    res.end(JSON.stringify(reply));
  }

  serveStdio(): void {
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          void this.handleStdioLine(line);
        }
        idx = buffer.indexOf("\n");
      }
    });
  }

  private async handleStdioLine(line: string): Promise<void> {
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(line) as JsonRpcRequest;
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    const reply = await this.handleJsonRpc(parsed);
    if (reply) {
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  }
}
