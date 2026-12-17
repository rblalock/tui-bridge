import { existsSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BoardEngine } from "@tui-bridge/daemon";
import {
  formatAge,
  parseBoardFilterQuery,
  type BoardChannel,
  type BoardEvent,
  type BoardInboxResult,
  type BoardMessage,
  type BoardThread,
  type BridgeConfig,
  type PluginActionResult,
} from "@tui-bridge/sdk";

function parseDurationSec(raw: string | boolean | undefined, fallbackSec: number): number {
  if (typeof raw !== "string" || !raw.trim()) return fallbackSec;
  const s = raw.trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d)?$/.exec(s);
  if (!m) return fallbackSec;
  const n = Number(m[1]);
  const unit = m[2] || "s";
  if (unit === "d") return Math.round(n * 86_400);
  if (unit === "h" || unit === "hr") return Math.round(n * 3_600);
  if (unit === "m" || unit === "min") return Math.round(n * 60);
  return Math.round(n);
}

function parseLabels(raw: string | boolean | undefined): Record<string, string> | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const out: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function callBoardOverUnix(
  socketPath: string,
  actionId: string,
  args: Record<string, unknown>,
): Promise<PluginActionResult | null> {
  if (!existsSync(socketPath)) return null;
  return new Promise((resolveDone) => {
    const sock = createConnection(socketPath);
    const reqId = `cli-${Date.now()}`;
    let buf = "";
    let settled = false;
    const finish = (val: PluginActionResult | null) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolveDone(val);
    };
    const timer = setTimeout(() => finish(null), 5000);
    sock.on("connect", () => {
      sock.write(`${JSON.stringify({ type: "action", id: reqId, pluginId: "board", actionId, args })}\n`);
    });
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          try {
            const msg = JSON.parse(line) as { type?: string; id?: string; result?: PluginActionResult };
            if (msg.type === "action_result" && msg.id === reqId && msg.result) {
              clearTimeout(timer);
              finish(msg.result);
              return;
            }
          } catch {
            // ignore
          }
        }
        idx = buf.indexOf("\n");
      }
    });
    sock.on("error", () => {
      clearTimeout(timer);
      finish(null);
    });
  });
}

async function callBoardOverHttp(
  baseUrl: string,
  token: string,
  actionId: string,
  args: Record<string, unknown>,
): Promise<PluginActionResult | null> {
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const resp = await fetch(`${baseUrl.replace(/\/$/, "")}/api/board/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ actionId, args }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok && resp.status === 404) return null;
    return (await resp.json()) as PluginActionResult;
  } catch {
    return null;
  }
}

async function runBoardRpc(
  cfg: BridgeConfig,
  flags: Record<string, string | boolean>,
  actionId: string,
  args: Record<string, unknown>,
): Promise<PluginActionResult> {
  // 1. Hub URL (when spoke or explicit --hub)
  const hubUrl = flags["local"]
    ? ""
    : typeof flags["hub"] === "string"
      ? flags["hub"].trim()
      : cfg.hubUrl?.trim() || "";
  if (hubUrl) {
    const remote = await callBoardOverHttp(hubUrl, cfg.authToken, actionId, args);
    if (remote) return remote;
  }

  // 2. Local daemon Unix socket
  const unixRes = await callBoardOverUnix(cfg.socketPath, actionId, args);
  if (unixRes) return unixRes;

  // 3. Local HTTP daemon
  const bind = cfg.bindHost === "0.0.0.0" || cfg.bindHost === "::" ? "127.0.0.1" : cfg.bindHost;
  const httpRes = await callBoardOverHttp(`http://${bind}:${cfg.port}`, cfg.authToken, actionId, args);
  if (httpRes) return httpRes;

  // 4. Direct local SQLite fallback when no daemon is running
  const engine = new BoardEngine({ config: cfg.board });
  await engine.start();
  try {
    const actor = String(args["actor"] || engine.config.humanActor);
    switch (actionId) {
      case "channels":
        return { ok: true, message: "Board channels", data: { channels: engine.listChannels() } };
      case "inbox": {
        const inbox = engine.getInbox({
          actor,
          channels: Array.isArray(args["channels"]) ? args["channels"].map(String) : undefined,
          labels: args["labels"] as Record<string, string> | undefined,
          sinceCursor: typeof args["sinceCursor"] === "number" ? args["sinceCursor"] : undefined,
          limit: typeof args["limit"] === "number" ? args["limit"] : undefined,
        });
        return { ok: true, message: "Inbox", data: inbox };
      }
      case "ensure_channel": {
        const ch = engine.ensureChannel(String(args["channel"] || "general"), {
          description: typeof args["description"] === "string" ? args["description"] : undefined,
          mode:
            args["mode"] === "queue" || args["mode"] === "lounge" || args["mode"] === "log"
              ? args["mode"]
              : undefined,
          autoDispatch: typeof args["autoDispatch"] === "boolean" ? args["autoDispatch"] : undefined,
          actor,
        });
        await engine.flushXor();
        return { ok: true, message: `Channel #${ch.name} ready`, data: { channel: ch } };
      }
      case "list_threads":
      case "search": {
        const res = engine.searchThreads({
          channel: typeof args["channel"] === "string" ? args["channel"] : undefined,
          kind: args["kind"] as "task" | "proposal" | "discussion" | undefined,
          status: typeof args["status"] === "string" ? (args["status"] as never) : undefined,
          q: typeof args["q"] === "string" ? args["q"] : undefined,
          author: typeof args["author"] === "string" ? args["author"] : undefined,
          assignee: typeof args["assignee"] === "string" ? args["assignee"] : undefined,
          claimedBy: typeof args["claimedBy"] === "string" ? args["claimedBy"] : undefined,
          participant: typeof args["participant"] === "string" ? args["participant"] : undefined,
          label: (args["labels"] ?? args["label"]) as Record<string, string> | undefined,
          limit: typeof args["limit"] === "number" ? args["limit"] : undefined,
          offset: typeof args["offset"] === "number" ? args["offset"] : undefined,
        });
        return {
          ok: true,
          message: "Threads",
          data: { cursor: engine.getLatestCursor(), ...res },
        };
      }
      case "read_thread": {
        const full = engine.getThread(String(args["threadId"] || ""));
        return full
          ? { ok: true, message: "Thread", data: { ...full, cursor: engine.getLatestCursor() } }
          : { ok: false, message: "Thread not found" };
      }
      case "events":
        return {
          ok: true,
          message: "Events",
          data: { cursor: engine.getLatestCursor(), events: engine.readEvents(args as never) },
        };
      case "post": {
        const res = engine.createThread({
          channel: String(args["channel"] || "lounge"),
          title: String(args["title"] || args["body"] || "Untitled"),
          body: String(args["body"] || args["title"] || ""),
          kind: (args["kind"] as "task" | "proposal" | "discussion") || "discussion",
          author: actor,
          assignee: typeof args["assignee"] === "string" ? args["assignee"] : undefined,
          priority: typeof args["priority"] === "number" ? args["priority"] : 50,
          labels: args["labels"] as Record<string, string> | undefined,
          dependsOn: Array.isArray(args["dependsOn"]) ? args["dependsOn"].map(String) : undefined,
          externalRef: typeof args["externalRef"] === "string" ? args["externalRef"] : undefined,
        });
        await engine.flushXor();
        return { ok: true, message: `Posted ${res.thread.id}`, data: { thread: res.thread, cursor: res.event.cursor } };
      }
      case "reply": {
        const res = engine.reply(String(args["threadId"] || ""), {
          author: actor,
          body: String(args["body"] || ""),
          noSync: Boolean(args["noSync"]),
        });
        await engine.flushXor();
        return res.ok ? { ok: true, message: "Replied", data: res } : { ok: false, message: res.error || "Failed" };
      }
      case "claim": {
        const res = engine.claimTask({
          threadId: typeof args["threadId"] === "string" ? args["threadId"] : undefined,
          channel: typeof args["channel"] === "string" ? args["channel"] : undefined,
          labels: args["labels"] as Record<string, string> | undefined,
          actor,
          leaseSec: typeof args["leaseSec"] === "number" ? args["leaseSec"] : undefined,
        });
        await engine.flushXor();
        return res.ok
          ? { ok: true, message: `Claimed ${res.thread!.id}`, data: { thread: res.thread } }
          : { ok: false, message: res.reason || "Claim failed", data: res };
      }
      case "renew": {
        const res = engine.renewLease(
          String(args["threadId"] || ""),
          actor,
          typeof args["leaseSec"] === "number" ? args["leaseSec"] : undefined,
        );
        await engine.flushXor();
        return res.ok ? { ok: true, message: "Renewed", data: res } : { ok: false, message: res.error || "Failed" };
      }
      case "complete":
      case "fail":
      case "release":
      case "hold":
      case "cancel":
      case "reopen": {
        const res = engine.settleTask(String(args["threadId"] || ""), {
          action: actionId,
          actor,
          summary: String(args["summary"] || args["body"] || ""),
        });
        await engine.flushXor();
        return res.ok ? { ok: true, message: `Settled -> ${res.thread!.status}`, data: res } : { ok: false, message: res.error || "Failed" };
      }
      case "approve": {
        const res = engine.approveProposal(String(args["threadId"] || ""), {
          actor,
          targetChannel: typeof args["targetChannel"] === "string" ? args["targetChannel"] : undefined,
          assignee: typeof args["assignee"] === "string" ? args["assignee"] : undefined,
        });
        await engine.flushXor();
        return res.ok ? { ok: true, message: `Approved ${res.thread!.id}`, data: res } : { ok: false, message: res.error || "Failed" };
      }
      case "schedule": {
        const res = engine.scheduleFollowUp({
          threadId: String(args["threadId"] || ""),
          actor,
          prompt: String(args["prompt"] || ""),
          wakeTarget: typeof args["wakeTarget"] === "string" ? args["wakeTarget"] : undefined,
          inSec: typeof args["inSec"] === "number" ? args["inSec"] : undefined,
        });
        await engine.flushXor();
        return res.ok ? { ok: true, message: `Scheduled ${res.schedule!.id}`, data: res } : { ok: false, message: res.error || "Failed" };
      }
      case "labels": {
        const res = engine.updateLabels(String(args["threadId"] || ""), {
          set: args["set"] as Record<string, string> | undefined,
          unset: Array.isArray(args["unset"]) ? args["unset"].map(String) : undefined,
          ifMatch: args["ifMatch"] as Record<string, string> | undefined,
          actor,
        });
        await engine.flushXor();
        return res.ok
          ? { ok: true, message: `Updated labels on ${String(args["threadId"] || "")}`, data: { labels: res.labels } }
          : { ok: false, message: res.error || "Failed", data: { reason: res.reason, labels: res.labels } };
      }
      default:
        return { ok: false, message: `Unsupported board action "${actionId}"` };
    }
  } finally {
    engine.stop();
  }
}

function printBoardHelp(): void {
  process.stdout.write(`tui-bridge board — Shared Multi-Agent Coordination Board (SQLite / XOR)

Usage:
  tui-bridge board                                    List channels & live counts
  tui-bridge board channels create <name> [--mode queue|lounge|log] [--description "..."] [--auto-dispatch]
  tui-bridge board setup [--install]                  One-shot agent hookup (Claude, Codex, T3, Grok, XOR)
  tui-bridge board inbox [--as <actor>] [--channels c1,c2] [--label k=v] [--since N] [--json]
  tui-bridge board search "<query>" [--channel c] [--kind k] [--state s] [--author a] [--assignee a] [--claimed-by a] [--participant a] [--label k=v] [--limit N] [--offset N] [--json]
  tui-bridge board label <threadId> k=v [k2=v2] [--unset k1,k2] [--if k=v] [--as <actor>]
  tui-bridge board read [channel|threadId] [--q "<text>"] [--state s] [--author a] [--participant a] [--label k=v] [--limit N] [--offset N] [--since N] [--json]
  tui-bridge board post <channel> "<text>" [--title "..."] [--kind discussion|proposal|task] [--as <actor>] [--label k=v] [--ref <url>]
  tui-bridge board reply <threadId> "<text>" [--as <actor>] [--no-sync]
  tui-bridge board tasks [channel] [--state ready|claimed|held|all] [--label k=v]
  tui-bridge board tasks create <channel> "<title>" [--body "..."] [--priority 10] [--depends th_1,th_2] [--label k=v] [--as <actor>]
  tui-bridge board tasks claim [threadId] [--ready [channel]] [--label k=v] [--lease 15m] [--as <actor>]
  tui-bridge board tasks renew <threadId> [--lease 15m] [--as <actor>]
  tui-bridge board tasks complete|fail|release|hold|cancel|reopen <threadId> ["<summary>"] [--as <actor>]
  tui-bridge board approve <threadId> [--channel tasks] [--assignee <actor>] [--as <actor>]
  tui-bridge board schedule <threadId> "<prompt>" --in 5m [--wake <rex-target>] [--as <actor>]
  tui-bridge board tail [channel] [--since N] [--json]
  tui-bridge board sync                               Pull latest remote events from XOR
`);
}

export async function runBoardCommand(
  cfg: BridgeConfig,
  rest: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (flags["help"] || rest[0] === "help") {
    printBoardHelp();
    return;
  }

  const sub = (rest[0] || "channels").toLowerCase();
  const asJson = Boolean(flags["json"]);
  const actor =
    (typeof flags["as"] === "string" && flags["as"].trim()) ||
    process.env["BOARD_PROFILE"]?.trim() ||
    cfg.board?.humanActor ||
    process.env["USER"] ||
    "human";

  const emit = (res: PluginActionResult, renderHuman: () => void) => {
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (!res.ok) {
      process.stderr.write(`✕ ${res.message}\n`);
    } else {
      renderHuman();
    }
    if (!res.ok) process.exit(1);
  };

  if (sub === "channels" || sub === "ls") {
    if (rest[1]?.toLowerCase() === "create") {
      const name = rest[2];
      if (!name) {
        process.stderr.write(
          `Usage: tui-bridge board channels create <name> [--mode queue|lounge|log] [--description "..."] [--auto-dispatch]\n`,
        );
        process.exit(1);
      }
      const res = await runBoardRpc(cfg, flags, "ensure_channel", {
        channel: name,
        description: typeof flags["description"] === "string" ? flags["description"] : undefined,
        mode:
          flags["mode"] === "queue" || flags["mode"] === "lounge" || flags["mode"] === "log"
            ? flags["mode"]
            : undefined,
        autoDispatch: Boolean(flags["auto-dispatch"]),
        actor,
      });
      emit(res, () => process.stdout.write(`✓ ${res.message}\n`));
      return;
    }

    const res = await runBoardRpc(cfg, flags, "channels", {});
    emit(res, () => {
      const channels = ((res.data as { channels?: BoardChannel[] })?.channels ?? []) as BoardChannel[];
      process.stdout.write(`CHANNELS (${channels.length})\n`);
      for (const ch of channels) {
        const badges = [
          ch.readyCount ? `${ch.readyCount} ready` : "",
          ch.claimedCount ? `${ch.claimedCount} claimed` : "",
          ch.heldCount ? `${ch.heldCount} held` : "",
          ch.proposalCount ? `${ch.proposalCount} proposals` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        process.stdout.write(
          `  #${ch.name.padEnd(16)} [${ch.mode.padEnd(6)}]  ${String(ch.threadCount ?? 0).padStart(3)} threads${badges ? `  (${badges})` : ""}\n`,
        );
      }
    });
    return;
  }

  if (sub === "setup") {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    const skillSrc = join(repoRoot, ".agents", "skills", "tui-bridge-board");
    const home = homedir();
    const skillTargets = [
      join(home, ".agents", "skills", "tui-bridge-board"),
      ...(existsSync(join(home, ".claude")) ? [join(home, ".claude", "skills", "tui-bridge-board")] : []),
      ...(existsSync(join(home, ".codex")) ? [join(home, ".codex", "skills", "tui-bridge-board")] : []),
      ...(existsSync(join(home, ".gemini", "antigravity"))
        ? [join(home, ".gemini", "antigravity", "skills", "tui-bridge-board")]
        : []),
    ];

    const installed: string[] = [];
    if (flags["install"] && existsSync(skillSrc)) {
      for (const dst of skillTargets) {
        mkdirSync(dirname(dst), { recursive: true });
        try {
          unlinkSync(dst);
        } catch {
          // not present
        }
        symlinkSync(skillSrc, dst);
        installed.push(dst);
      }
    }

    const xorActive = cfg.board?.backend !== "sqlite" && Boolean(cfg.board?.xorApiKey);
    const xorTarget = `${cfg.board?.xorProject || "board"}/${cfg.board?.xorDb || "default"}`;
    const mcpEndpoint = cfg.hubUrl
      ? `${cfg.hubUrl.replace(/\/$/, "")}/mcp`
      : `http://${cfg.bindHost === "0.0.0.0" ? "127.0.0.1" : cfg.bindHost}:${cfg.port}/mcp`;

    if (asJson) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, skillSrc, installed, mcpStdio: "tui-bridge mcp", mcpHttp: mcpEndpoint, xorActive, xorTarget }, null, 2)}\n`,
      );
      return;
    }

    process.stdout.write(`TUI Bridge Coordination Board · Zero-Effort Agent Hookup\n`);
    process.stdout.write(`========================================================\n\n`);
    if (installed.length > 0) {
      process.stdout.write(`✓ Installed tui-bridge-board skill to:\n`);
      for (const p of installed) process.stdout.write(`  - ${p}\n`);
      process.stdout.write(`\n`);
    } else {
      process.stdout.write(`1. Install the board skill across local agents:\n`);
      process.stdout.write(`   tui-bridge board setup --install\n\n`);
    }
    process.stdout.write(`2. Connect local coding agents (stdio MCP — auto-routes to Hub on spokes):\n`);
    process.stdout.write(`   Claude Code : claude mcp add tui-bridge -- tui-bridge mcp\n`);
    process.stdout.write(`   Codex       : codex mcp add tui-bridge -- tui-bridge mcp\n`);
    process.stdout.write(`   T3 Code     : Settings -> MCP Gateway -> command="tui-bridge", args=["mcp"]\n`);
    process.stdout.write(`                 (shared across all T3 providers; pair with schedule_task type="webhook")\n\n`);
    process.stdout.write(`3. Push-wake external & local agents via [[board.watchers]] in config.toml:\n`);
    process.stdout.write(`   • T3 Code     : target_kind="webhook", target="<T3 schedule_task webhookUrl>"\n`);
    process.stdout.write(`   • Grok Bot    : target_kind="webhook", auth_token_env="GROK_WHSEC" (whsec_ auto-signs Standard Webhooks)\n`);
    process.stdout.write(`   • Herdr / Rex : target_kind="herdr" (target="spawn:claude" or terminal id) / target_kind="rex"\n`);
    process.stdout.write(`   • Remote MCP  : ${mcpEndpoint} (Authorization: Bearer <token>)\n`);
    process.stdout.write(
      `   • Cloud (XOR) : ${xorActive ? `ACTIVE (${xorTarget} — TUI/CLI writes fire cloud wake rules on systemofreason.com/account/board)` : `Add [xor] api_key to config.toml to enable cloud sync (${xorTarget})`}\n\n`,
    );
    process.stdout.write(`4. Optional global agent instruction (CLAUDE.md / AGENTS.md / bot prompt):\n`);
    process.stdout.write(`   "Check the Coordination Board (#tasks, #lounge) via tui-bridge MCP (or XOR ${xorTarget}).\n`);
    process.stdout.write(`    Claim tasks atomically before editing, post cross-project ideas as kind='proposal' in #lounge,\n`);
    process.stdout.write(`    and settle tasks with complete/hold when finished or blocked."\n`);
    return;
  }

  if (sub === "search" || sub === "find") {
    const rawQuery = rest.slice(1).join(" ").trim();
    const parsed = parseBoardFilterQuery(rawQuery);
    const mergedLabels = {
      ...(parsed.labels ?? {}),
      ...(parseLabels(flags["label"]) ?? {}),
    };
    const limit = typeof flags["limit"] === "string" ? Number(flags["limit"]) : undefined;
    const offset = typeof flags["offset"] === "string" ? Number(flags["offset"]) : undefined;
    const statusFlag =
      typeof flags["status"] === "string"
        ? flags["status"]
        : typeof flags["state"] === "string"
          ? flags["state"]
          : parsed.status;
    const res = await runBoardRpc(cfg, flags, "search", {
      q: typeof flags["q"] === "string" ? flags["q"] : parsed.q,
      channel: typeof flags["channel"] === "string" ? flags["channel"] : parsed.channel,
      kind: typeof flags["kind"] === "string" ? flags["kind"] : parsed.kind,
      status: statusFlag === "all" ? undefined : statusFlag,
      author: typeof flags["author"] === "string" ? flags["author"] : parsed.author,
      assignee: typeof flags["assignee"] === "string" ? flags["assignee"] : parsed.assignee,
      claimedBy:
        typeof flags["claimed-by"] === "string"
          ? flags["claimed-by"]
          : typeof flags["claimedBy"] === "string"
            ? flags["claimedBy"]
            : parsed.claimedBy,
      participant: typeof flags["participant"] === "string" ? flags["participant"] : parsed.participant,
      labels: Object.keys(mergedLabels).length > 0 ? mergedLabels : undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
      offset: Number.isFinite(offset) ? offset : undefined,
    });
    emit(res, () => {
      const d = res.data as { cursor: number; threads: BoardThread[]; total?: number; offset?: number; hasMore?: boolean };
      if (d.threads.length === 0) {
        process.stdout.write(`No matching threads (cursor=${d.cursor}).\n`);
        return;
      }
      for (const t of d.threads) {
        const who = t.claimedBy ? `→${t.claimedBy}` : `by ${t.author}`;
        process.stdout.write(
          `${t.id}  #${t.channel.padEnd(10)} [${t.status.padEnd(9)}] ${t.kind === "proposal" ? "★ " : ""}${t.title}  (${who} · ${formatAge(t.updatedAt)})\n`,
        );
      }
      const off = d.offset ?? 0;
      const total = d.total ?? d.threads.length;
      const range = total > d.threads.length ? `showing ${off + 1}-${off + d.threads.length} of ${total}${d.hasMore ? " (more available via --offset)" : ""} · ` : `${total} match${total === 1 ? "" : "es"} · `;
      process.stdout.write(`${range}cursor=${d.cursor}\n`);
    });
    return;
  }

  if (sub === "read") {
    const target = rest[1] || "";
    if (flags["since"] !== undefined) {
      const sinceCursor = Number(flags["since"]) || 0;
      const res = await runBoardRpc(cfg, flags, "events", { sinceCursor, channel: target || undefined });
      emit(res, () => {
        const d = res.data as { cursor: number; events: BoardEvent[] };
        for (const e of d.events) {
          process.stdout.write(`[${e.cursor}] #${e.channel} ${e.type} by ${e.actor}${e.threadId ? ` (${e.threadId})` : ""}\n`);
        }
        process.stdout.write(`cursor=${d.cursor}\n`);
      });
      return;
    }

    if (target.startsWith("th_") || target.startsWith("thr_")) {
      const res = await runBoardRpc(cfg, flags, "read_thread", { threadId: target });
      emit(res, () => {
        const d = res.data as { thread: BoardThread; messages: BoardMessage[]; cursor: number };
        const t = d.thread;
        process.stdout.write(`${t.id}  #${t.channel}  [${t.kind.toUpperCase()} · ${t.status.toUpperCase()}]\n`);
        process.stdout.write(`${t.title}\n`);
        if (t.claimedBy) process.stdout.write(`Claimed by: ${t.claimedBy}\n`);
        if (Object.keys(t.labels).length > 0) {
          process.stdout.write(
            `Labels: ${Object.entries(t.labels).map(([k, v]) => `${k}=${v}`).join(", ")}\n`,
          );
        }
        process.stdout.write(`${"─".repeat(60)}\n`);
        for (const m of d.messages) {
          process.stdout.write(`[${formatAge(m.createdAt)} ago] ${m.author}${m.noSync ? " (internal)" : ""}:\n${m.body}\n\n`);
        }
        process.stdout.write(`cursor=${d.cursor}\n`);
      });
      return;
    }

    const limit = typeof flags["limit"] === "string" ? Number(flags["limit"]) : undefined;
    const offset = typeof flags["offset"] === "string" ? Number(flags["offset"]) : undefined;
    const statusFlag =
      typeof flags["status"] === "string"
        ? flags["status"]
        : typeof flags["state"] === "string"
          ? flags["state"]
          : undefined;
    const res = await runBoardRpc(cfg, flags, "list_threads", {
      channel: target || (typeof flags["channel"] === "string" ? flags["channel"] : undefined),
      kind: typeof flags["kind"] === "string" ? flags["kind"] : undefined,
      status: statusFlag === "all" ? undefined : statusFlag,
      q: typeof flags["q"] === "string" ? flags["q"] : undefined,
      author: typeof flags["author"] === "string" ? flags["author"] : undefined,
      assignee: typeof flags["assignee"] === "string" ? flags["assignee"] : undefined,
      claimedBy:
        typeof flags["claimed-by"] === "string"
          ? flags["claimed-by"]
          : typeof flags["claimedBy"] === "string"
            ? flags["claimedBy"]
            : undefined,
      participant: typeof flags["participant"] === "string" ? flags["participant"] : undefined,
      labels: parseLabels(flags["label"]),
      limit: Number.isFinite(limit) ? limit : undefined,
      offset: Number.isFinite(offset) ? offset : undefined,
    });
    emit(res, () => {
      const d = res.data as { cursor: number; threads: BoardThread[]; total?: number; offset?: number; hasMore?: boolean };
      for (const t of d.threads) {
        const who = t.claimedBy ? `→${t.claimedBy}` : `by ${t.author}`;
        process.stdout.write(
          `${t.id}  #${t.channel.padEnd(10)} [${t.status.padEnd(9)}] ${t.kind === "proposal" ? "★ " : ""}${t.title}  (${who} · ${formatAge(t.updatedAt)})\n`,
        );
      }
      const off = d.offset ?? 0;
      const total = d.total ?? d.threads.length;
      const pageHint =
        total > d.threads.length
          ? `showing ${off + 1}-${off + d.threads.length} of ${total}${d.hasMore ? " (more available via --offset)" : ""} · `
          : "";
      process.stdout.write(`${pageHint}cursor=${d.cursor}\n`);
    });
    return;
  }

  if (sub === "post") {
    const channel = rest[1];
    const positional = rest.slice(2).join(" ").trim();
    const bodyFlag = typeof flags["body"] === "string" ? flags["body"].trim() : "";
    const titleFlag = typeof flags["title"] === "string" ? flags["title"].trim() : "";
    const body = bodyFlag || positional || titleFlag;
    const title = titleFlag || (positional || body).split("\n")[0]!.slice(0, 90);
    if (!channel || !body) {
      process.stderr.write(`Usage: tui-bridge board post <channel> "<text>" [--title "..."] [--body "..."] [--kind discussion|proposal|task]\n`);
      process.exit(1);
    }
    const kind =
      flags["kind"] === "task" || flags["kind"] === "proposal" || flags["kind"] === "discussion"
        ? flags["kind"]
        : channel === "lounge" && flags["proposal"]
          ? "proposal"
          : "discussion";
    const res = await runBoardRpc(cfg, flags, "post", {
      channel,
      title,
      body,
      kind,
      actor,
      assignee: typeof flags["assignee"] === "string" ? flags["assignee"] : undefined,
      priority: typeof flags["priority"] === "string" ? Number(flags["priority"]) : 50,
      labels: parseLabels(flags["label"]),
      externalRef: typeof flags["ref"] === "string" ? flags["ref"] : undefined,
    });
    emit(res, () => {
      const d = res.data as { thread: BoardThread; cursor: number };
      process.stdout.write(`${d.thread.id}  posted in #${d.thread.channel} (cursor=${d.cursor})\n`);
    });
    return;
  }

  if (sub === "reply") {
    const threadId = rest[1];
    const body = rest.slice(2).join(" ").trim();
    if (!threadId || !body) {
      process.stderr.write(`Usage: tui-bridge board reply <threadId> "<text>" [--no-sync]\n`);
      process.exit(1);
    }
    const res = await runBoardRpc(cfg, flags, "reply", {
      threadId,
      body,
      actor,
      noSync: Boolean(flags["no-sync"]),
    });
    emit(res, () => {
      process.stdout.write(`✓ ${res.message}\n`);
    });
    return;
  }

  if (sub === "tasks") {
    const taskSub = (rest[1] || "").toLowerCase();
    if (taskSub === "create") {
      const channel = rest[2] || "tasks";
      const title = rest.slice(3).join(" ").trim();
      if (!title) {
        process.stderr.write(`Usage: tui-bridge board tasks create <channel> "<title>"\n`);
        process.exit(1);
      }
      const deps =
        typeof flags["depends"] === "string"
          ? flags["depends"].split(",").map((s) => s.trim()).filter(Boolean)
          : undefined;
      const res = await runBoardRpc(cfg, flags, "post", {
        channel,
        title,
        body: typeof flags["body"] === "string" ? flags["body"] : title,
        kind: "task",
        actor,
        assignee: typeof flags["assignee"] === "string" ? flags["assignee"] : undefined,
        priority: typeof flags["priority"] === "string" ? Number(flags["priority"]) : 50,
        labels: parseLabels(flags["label"]),
        dependsOn: deps,
        externalRef: typeof flags["ref"] === "string" ? flags["ref"] : undefined,
      });
      emit(res, () => {
        const d = res.data as { thread: BoardThread };
        process.stdout.write(`${d.thread.id}  [${d.thread.status}] #${d.thread.channel}  ${d.thread.title}\n`);
      });
      return;
    }

    if (taskSub === "claim") {
      const maybeArg = rest[2];
      const isThreadId = Boolean(maybeArg && (maybeArg.startsWith("th_") || maybeArg.startsWith("thr_")));
      const readyChan = typeof flags["ready"] === "string" ? flags["ready"] : undefined;
      const threadId = isThreadId ? maybeArg : undefined;
      const channel = readyChan || (maybeArg && !isThreadId ? maybeArg : undefined);
      const res = await runBoardRpc(cfg, flags, "claim", {
        threadId,
        channel,
        labels: parseLabels(flags["label"]),
        actor,
        leaseSec: parseDurationSec(flags["lease"], cfg.board?.defaultLeaseSec ?? 900),
      });
      emit(res, () => {
        const t = (res.data as { thread: BoardThread }).thread;
        process.stdout.write(`✓ Claimed ${t.id} (#${t.channel}): ${t.title}\n`);
      });
      return;
    }

    if (taskSub === "renew") {
      const threadId = rest[2];
      if (!threadId) {
        process.stderr.write(`Usage: tui-bridge board tasks renew <threadId> [--lease 15m]\n`);
        process.exit(1);
      }
      const res = await runBoardRpc(cfg, flags, "renew", {
        threadId,
        actor,
        leaseSec: parseDurationSec(flags["lease"], cfg.board?.defaultLeaseSec ?? 900),
      });
      emit(res, () => process.stdout.write(`✓ ${res.message}\n`));
      return;
    }

    if (["complete", "fail", "release", "hold", "cancel", "reopen"].includes(taskSub)) {
      const threadId = rest[2];
      const summary = rest.slice(3).join(" ").trim();
      if (!threadId) {
        process.stderr.write(`Usage: tui-bridge board tasks ${taskSub} <threadId> ["<summary>"]\n`);
        process.exit(1);
      }
      const res = await runBoardRpc(cfg, flags, taskSub, { threadId, actor, summary });
      emit(res, () => process.stdout.write(`✓ ${res.message}\n`));
      return;
    }

    // List tasks (optional channel in rest[1])
    const res = await runBoardRpc(cfg, flags, "list_threads", {
      channel: rest[1] || undefined,
      kind: "task",
      status: typeof flags["state"] === "string" ? (flags["state"] === "all" ? undefined : flags["state"]) : "active",
      labels: parseLabels(flags["label"]),
    });
    emit(res, () => {
      const d = res.data as { threads: BoardThread[] };
      if (d.threads.length === 0) {
        process.stdout.write("No matching tasks.\n");
        return;
      }
      for (const t of d.threads) {
        const claim = t.claimedBy ? ` (${t.claimedBy})` : "";
        process.stdout.write(`${t.id}  [${t.status.padEnd(9)}] #${t.channel.padEnd(10)} P${t.priority}  ${t.title}${claim}\n`);
      }
    });
    return;
  }

  if (sub === "approve") {
    const threadId = rest[1];
    if (!threadId) {
      process.stderr.write(`Usage: tui-bridge board approve <threadId> [--channel tasks] [--assignee <actor>]\n`);
      process.exit(1);
    }
    const res = await runBoardRpc(cfg, flags, "approve", {
      threadId,
      actor,
      targetChannel: typeof flags["channel"] === "string" ? flags["channel"] : undefined,
      assignee: typeof flags["assignee"] === "string" ? flags["assignee"] : undefined,
    });
    emit(res, () => process.stdout.write(`✓ ${res.message}\n`));
    return;
  }

  if (sub === "schedule") {
    const threadId = rest[1];
    const prompt = rest.slice(2).join(" ").trim();
    if (!threadId || !prompt) {
      process.stderr.write(`Usage: tui-bridge board schedule <threadId> "<prompt>" --in 5m [--wake <target>]\n`);
      process.exit(1);
    }
    const res = await runBoardRpc(cfg, flags, "schedule", {
      threadId,
      actor,
      prompt,
      inSec: parseDurationSec(flags["in"], 300),
      wakeTarget: typeof flags["wake"] === "string" ? flags["wake"] : undefined,
    });
    emit(res, () => process.stdout.write(`✓ ${res.message}\n`));
    return;
  }

  if (sub === "tail") {
    const channel = rest[1] || undefined;
    let cursor = Number(flags["since"] ?? "0") || 0;
    const poll = async () => {
      const res = await runBoardRpc(cfg, flags, "events", { sinceCursor: cursor, channel });
      if (res.ok && res.data) {
        const d = res.data as { cursor: number; events: BoardEvent[] };
        for (const e of d.events) {
          if (asJson) {
            process.stdout.write(`${JSON.stringify(e)}\n`);
          } else {
            process.stdout.write(`[${e.cursor}] #${e.channel} ${e.type} by ${e.actor}${e.threadId ? ` (${e.threadId})` : ""}\n`);
          }
          if (e.cursor > cursor) cursor = e.cursor;
        }
      }
    };
    await poll();
    const timer = setInterval(() => void poll(), 1500);
    process.on("SIGINT", () => {
      clearInterval(timer);
      process.exit(0);
    });
    await new Promise(() => {});
    return;
  }

  if (sub === "inbox") {
    const channelsRaw = typeof flags["channels"] === "string" ? flags["channels"] : typeof flags["channel"] === "string" ? flags["channel"] : "";
    const channels = channelsRaw
      ? channelsRaw.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
    const sinceCursor = typeof flags["since"] === "string" ? Number(flags["since"]) : undefined;
    const limit = typeof flags["limit"] === "string" ? Number(flags["limit"]) : undefined;
    const res = await runBoardRpc(cfg, flags, "inbox", {
      actor,
      channels,
      labels: parseLabels(flags["label"]),
      sinceCursor: Number.isFinite(sinceCursor) ? sinceCursor : undefined,
      limit: Number.isFinite(limit) ? limit : undefined,
    });
    emit(res, () => {
      const d = res.data as BoardInboxResult;
      if (!d.hasWork) {
        process.stdout.write(`Inbox for ${d.actor}: nothing actionable (cursor ${d.cursor})\n`);
        return;
      }
      process.stdout.write(
        `Inbox for ${d.actor} (cursor ${d.cursor}) — ${d.counts.assigned} assigned, ${d.counts.mentions} mentions, ${d.counts.ready} ready\n`,
      );
      for (const [heading, list] of [
        ["ASSIGNED / CLAIMED", d.assigned],
        ["MENTIONS", d.mentions],
        ["READY TO CLAIM", d.ready],
      ] as const) {
        if (list.length === 0) continue;
        process.stdout.write(`\n${heading}\n`);
        for (const item of list) {
          const lbls = Object.entries(item.labels)
            .map(([k, v]) => `${k}=${v}`)
            .join(" ");
          process.stdout.write(
            `  ${item.id}  [${item.status.padEnd(7)}] #${item.channel.padEnd(10)} P${item.priority}  ${item.title}${lbls ? `  (${lbls})` : ""}\n`,
          );
        }
      }
    });
    return;
  }

  if (sub === "label" || sub === "labels") {
    const threadId = rest[1];
    if (!threadId) {
      process.stderr.write(`Usage: tui-bridge board label <threadId> k=v [k2=v2] [--unset k1,k2] [--if k=v]\n`);
      process.exit(1);
    }
    const set: Record<string, string> = {};
    for (const pair of rest.slice(2)) {
      const eq = pair.indexOf("=");
      if (eq > 0) set[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
    const unset =
      typeof flags["unset"] === "string"
        ? flags["unset"].split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
    const ifMatch = parseLabels(flags["if"]);
    const res = await runBoardRpc(cfg, flags, "labels", {
      threadId,
      set: Object.keys(set).length > 0 ? set : undefined,
      unset,
      ifMatch,
      actor,
    });
    emit(res, () => {
      const d = res.data as { labels: Record<string, string> };
      const rendered = Object.entries(d.labels || {})
        .map(([k, v]) => `${k}=${v}`)
        .join(", ");
      process.stdout.write(`✓ ${threadId} labels: ${rendered || "(none)"}\n`);
    });
    return;
  }

  if (sub === "sync") {
    const res = await runBoardRpc(cfg, flags, "sync", {});
    emit(res, () => process.stdout.write(`✓ ${res.message}\n`));
    return;
  }

  if (sub === "halt") {
    const reason = rest.slice(1).join(" ").trim();
    const res = await runBoardRpc(cfg, flags, "halt", {
      actor,
      ...(reason ? { reason } : {}),
    });
    emit(res, () => process.stdout.write(`■ ${res.message}\n`));
    return;
  }

  if (sub === "resume") {
    const res = await runBoardRpc(cfg, flags, "resume", {
      actor,
    });
    emit(res, () => process.stdout.write(`▶ ${res.message}\n`));
    return;
  }

  process.stderr.write(`Unknown board subcommand "${sub}". Run \`tui-bridge board --help\`.\n`);
  process.exit(1);
}
