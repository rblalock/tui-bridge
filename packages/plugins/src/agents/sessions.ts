import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { definePlugin, openExternalUrl, type AgentItem, type AgentStatus, type GraphNode } from "@tui-bridge/sdk";

/**
 * Unified local session reader for Codex, Claude Code, Hermes, and Devin CLI
 * (covers agents running outside Herdr/T3 on both Linux and macOS).
 */
const LIVE_MS = 15 * 60 * 1000;
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

function readFirstLine(filePath: string): string {
  try {
    const raw = readFileSync(filePath, "utf8");
    const nl = raw.indexOf("\n");
    return nl >= 0 ? raw.slice(0, nl) : raw;
  } catch {
    return "";
  }
}

function readTailLines(filePath: string, maxBytes = 64 * 1024): string[] {
  try {
    const st = statSync(filePath);
    const buf = readFileSync(filePath);
    const slice = buf.length > maxBytes ? buf.subarray(buf.length - maxBytes) : buf;
    return slice.toString("utf8").split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function collectCodexSessions(host: string, nowMs: number): { live: AgentItem[]; recent: AgentItem[] } {
  const root = join(process.env["CODEX_HOME"] || join(homedir(), ".codex"), "sessions");
  if (!existsSync(root)) return { live: [], recent: [] };

  const files: Array<{ path: string; mtimeMs: number }> = [];
  for (let d = 0; d < 4; d++) {
    const dt = new Date(nowMs - d * 86400_000);
    const dir = join(
      root,
      String(dt.getFullYear()),
      String(dt.getMonth() + 1).padStart(2, "0"),
      String(dt.getDate()).padStart(2, "0"),
    );
    if (!existsSync(dir)) continue;
    try {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        const full = join(dir, f);
        try {
          files.push({ path: full, mtimeMs: statSync(full).mtimeMs });
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const live: AgentItem[] = [];
  const recent: AgentItem[] = [];
  const codexById = new Map<string, AgentItem>();
  const pendingParentLinks: Array<{ item: AgentItem; parentSid: string }> = [];

  for (const file of files.slice(0, 16)) {
    const firstLine = readFirstLine(file.path);
    const lines = readTailLines(file.path, 48 * 1024);
    let cwd = "";
    let latest = "";
    let sessionId = basename(file.path, ".jsonl");
    let model = "";
    let parentSid = "";

    if (firstLine) {
      try {
        const meta = JSON.parse(firstLine) as Record<string, unknown>;
        const mp = meta["payload"] as Record<string, unknown> | undefined;
        if (typeof mp?.["cwd"] === "string") cwd = mp["cwd"];
        if (typeof mp?.["id"] === "string" && mp["id"].length > 8) sessionId = mp["id"];
        else if (typeof mp?.["session_id"] === "string" && mp["session_id"].length > 8) sessionId = mp["session_id"];
        const src = mp?.["source"] as Record<string, unknown> | undefined;
        const subagent = src?.["subagent"] as Record<string, unknown> | undefined;
        const spawn = subagent?.["thread_spawn"] as Record<string, unknown> | undefined;
        parentSid = String(
          spawn?.["parent_thread_id"] ||
            mp?.["parent_session_id"] ||
            mp?.["forked_from_id"] ||
            "",
        );
      } catch {
        // ignore malformed header line
      }
    }

    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const obj = JSON.parse(lines[i]!) as Record<string, unknown>;
        const payload = obj["payload"] as Record<string, unknown> | undefined;
        if (!cwd && typeof payload?.["cwd"] === "string") cwd = payload["cwd"];
        if (!model && typeof payload?.["model"] === "string") model = payload["model"];
        if (!latest && typeof payload?.["message"] === "string") {
          latest = payload["message"].replace(/\s+/g, " ").trim().slice(0, 120);
        }
        if (typeof payload?.["id"] === "string" && payload["id"].length > 8) {
          sessionId = payload["id"];
        }
      } catch {
        // ignore malformed tail line
      }
      if (cwd && latest && model) break;
    }

    const isLive = nowMs - file.mtimeMs < LIVE_MS;
    const status: AgentStatus =
      nowMs - file.mtimeMs < 90_000
        ? "working"
        : parentSid && isLive
          ? "done"
          : isLive
            ? "review"
            : "done";
    const item: AgentItem = {
      id: `codex:${host}:${sessionId}`,
      name: cwd ? `Codex · ${basename(cwd)}` : `Codex · ${sessionId.slice(0, 8)}`,
      kind: "codex",
      kindLabel: "Codex",
      workspace: cwd ? basename(cwd) : "Codex",
      host,
      status,
      statusLabel:
        status === "working"
          ? "WORKING"
          : parentSid && isLive
            ? "SUB DONE"
            : status === "review"
              ? "REVIEW READY"
              : "RECENT",
      activity: status === "working" ? "Active session" : parentSid ? "Sub-agent session" : "Recent session",
      latest: latest || (cwd || "Codex CLI session"),
      sinceMs: file.mtimeMs,
      isRecent: !isLive,
      usageModel: model || undefined,
      parentId: parentSid ? `codex:${host}:${parentSid}` : undefined,
      jump: {
        kind: "codex",
        sessionId,
        cwd: cwd || undefined,
        resumeCommand: `codex resume ${sessionId}`,
      },
    };
    codexById.set(sessionId, item);
    if (parentSid) pendingParentLinks.push({ item, parentSid });
    if (isLive) live.push(item);
    else recent.push(item);
  }

  for (const { item, parentSid } of pendingParentLinks) {
    const parent = codexById.get(parentSid);
    if (parent) {
      item.parentName = parent.name;
      parent.graph = [
        ...(parent.graph ?? []),
        {
          id: item.jump?.sessionId || item.id,
          label: item.name,
          status: item.status === "working" ? "working" : "done",
          detail: item.usageModel || undefined,
        },
      ];
    }
  }

  return { live, recent };
}

function collectClaudeSessions(host: string, nowMs: number): { live: AgentItem[]; recent: AgentItem[] } {
  const root = join(homedir(), ".claude", "projects");
  if (!existsSync(root)) return { live: [], recent: [] };

  const candidates: Array<{ path: string; project: string; mtimeMs: number }> = [];
  try {
    for (const proj of readdirSync(root)) {
      const pDir = join(root, proj);
      try {
        if (!statSync(pDir).isDirectory()) continue;
        for (const f of readdirSync(pDir)) {
          if (!f.endsWith(".jsonl")) continue;
          const full = join(pDir, f);
          const mtimeMs = statSync(full).mtimeMs;
          if (nowMs - mtimeMs <= RECENT_MS) {
            candidates.push({ path: full, project: proj, mtimeMs });
          }
        }
      } catch {
        // ignore
      }
    }
  } catch {
    return { live: [], recent: [] };
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const live: AgentItem[] = [];
  const recent: AgentItem[] = [];

  for (const c of candidates.slice(0, 10)) {
    const sid = basename(c.path, ".jsonl");
    const ws = c.project.split("-").filter(Boolean).slice(-2).join("-") || "Claude";
    const isLive = nowMs - c.mtimeMs < LIVE_MS;
    const status: AgentStatus = nowMs - c.mtimeMs < 60_000 ? "working" : isLive ? "review" : "done";
    const parentId = `claude:${host}:${sid}`;
    const parentName = `Claude · ${ws}`;

    // Read Claude Code native subagents from ~/.claude/projects/<project>/<sid>/subagents/agent-*.meta.json
    const subDir = join(root, c.project, sid, "subagents");
    const graph: GraphNode[] = [];
    const liveSubItems: AgentItem[] = [];
    if (existsSync(subDir)) {
      try {
        const metaFiles = readdirSync(subDir)
          .filter((f) => f.endsWith(".meta.json"))
          .map((f) => {
            const full = join(subDir, f);
            try {
              return { f, full, mtimeMs: statSync(full).mtimeMs };
            } catch {
              return null;
            }
          })
          .filter((x): x is { f: string; full: string; mtimeMs: number } => Boolean(x))
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, 14);

        for (const mf of metaFiles) {
          try {
            const meta = JSON.parse(readFileSync(mf.full, "utf8")) as Record<string, unknown>;
            const subId = mf.f.replace(/\.meta\.json$/, "");
            const desc = String(meta["description"] || meta["agentType"] || subId).trim();
            const agentType = String(meta["agentType"] || "").trim();
            const subModel = String(meta["pickedEffortModel"] || meta["model"] || "").trim();
            const finished = meta["finished"] === true;
            const subWorking = !finished && nowMs - mf.mtimeMs < LIVE_MS;
            graph.push({
              id: subId,
              label: desc.slice(0, 60),
              status: subWorking ? "working" : "done",
              detail: agentType || subModel || undefined,
            });
            if (isLive && (subWorking || nowMs - mf.mtimeMs < LIVE_MS)) {
              liveSubItems.push({
                id: `claude:${host}:${sid}:${subId}`,
                name: desc.slice(0, 90),
                kind: "claude",
                kindLabel: "Claude Subagent",
                workspace: ws,
                host,
                status: subWorking ? "working" : "done",
                statusLabel: subWorking ? "WORKING" : "SUB DONE",
                activity: subWorking ? `Running (${agentType || "subagent"})` : "Returned to parent",
                latest: subModel ? `${agentType || "subagent"} (${subModel})` : agentType || "subagent",
                sinceMs: mf.mtimeMs,
                usageModel: subModel || undefined,
                parentId,
                parentName,
              });
            }
          } catch {
            // ignore malformed subagent meta
          }
        }
      } catch {
        // ignore unreadable subagents dir
      }
    }

    const item: AgentItem = {
      id: parentId,
      name: parentName,
      kind: "claude",
      kindLabel: "Claude Code",
      workspace: ws,
      host,
      status,
      statusLabel: status === "working" ? "WORKING" : status === "review" ? "REVIEW READY" : "RECENT",
      activity: status === "working" ? "Active turn" : "Recent session",
      latest: `claude --resume ${sid.slice(0, 12)}`,
      sinceMs: c.mtimeMs,
      isRecent: !isLive,
      graph: graph.length > 0 ? graph : undefined,
      jump: {
        kind: "resume",
        sessionId: sid,
        resumeCommand: `claude --resume ${sid}`,
      },
    };
    if (isLive) {
      live.push(item);
      live.push(...liveSubItems);
    } else {
      recent.push(item);
    }
  }
  return { live, recent };
}

function collectHermesSessions(host: string, nowMs: number): { live: AgentItem[]; recent: AgentItem[] } {
  const dbFile = join(process.env["HERMES_HOME"] || join(homedir(), ".hermes"), "state.db");
  if (!existsSync(dbFile)) return { live: [], recent: [] };
  let db: DatabaseSync | null = null;
  const live: AgentItem[] = [];
  const recent: AgentItem[] = [];
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, title, model, last_activity_at FROM sessions
         WHERE last_activity_at >= ? ORDER BY last_activity_at DESC LIMIT 16`,
      )
      .all(Math.floor((nowMs - RECENT_MS) / 1000)) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const sid = String(r["id"] || "");
      const title = String(r["title"] || sid || "Hermes");
      const at = Number(r["last_activity_at"] || 0) * 1000;
      const isLive = nowMs - at < LIVE_MS;
      const status: AgentStatus = nowMs - at < 90_000 ? "working" : isLive ? "review" : "done";
      const item: AgentItem = {
        id: `hermes:${host}:${sid}`,
        name: title,
        kind: "hermes",
        kindLabel: "Hermes",
        workspace: "Hermes",
        host,
        status,
        statusLabel: status === "working" ? "WORKING" : status === "review" ? "REVIEW READY" : "RECENT",
        activity: status === "working" ? "In-flight" : "Recent chat",
        latest: String(r["model"] || ""),
        sinceMs: at,
        isRecent: !isLive,
        usageModel: typeof r["model"] === "string" ? r["model"] : undefined,
        jump: {
          kind: "hermes",
          url: `hermes://open/${sid}`,
          sessionId: sid,
          resumeCommand: `hermes --resume ${sid}`,
        },
        actions: [
          {
            id: "open-url",
            pluginId: "agents-sessions",
            label: "Open in Hermes",
            host,
            args: { url: `hermes://open/${sid}` },
            mutating: true,
          },
        ],
      };
      if (isLive) live.push(item);
      else recent.push(item);
    }
  } catch {
    // ignore
  } finally {
    db?.close();
  }
  return { live, recent };
}

export const localSessionsPlugin = definePlugin({
  id: "agents-sessions",
  name: "Local CLI Sessions",
  version: "0.1.0",
  description: "Auto-discovers local Codex, Claude Code, and Hermes sessions",
  kind: "agent-source",
  scope: "machine",
  pollIntervalMs: 8000,

  detect() {
    return (
      existsSync(join(process.env["CODEX_HOME"] || join(homedir(), ".codex"), "sessions")) ||
      existsSync(join(homedir(), ".claude", "projects")) ||
      existsSync(join(process.env["HERMES_HOME"] || join(homedir(), ".hermes"), "state.db"))
    );
  },

  collect(ctx) {
    const now = ctx.nowMs();
    const codex = collectCodexSessions(ctx.host, now);
    const claude = collectClaudeSessions(ctx.host, now);
    const hermes = collectHermesSessions(ctx.host, now);
    return {
      agents: [...codex.live, ...claude.live, ...hermes.live],
      recentAgents: [...codex.recent, ...claude.recent, ...hermes.recent]
        .sort((a, b) => b.sinceMs - a.sinceMs)
        .slice(0, 24),
    };
  },

  actions: {
    "open-url": {
      id: "open-url",
      description: "Open a session URL on this machine",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || ""));
      },
    },
    read_output: {
      id: "read_output",
      description: "Read recent transcript lines for a local Codex or Claude Code session",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string" },
          sessionId: { type: "string" },
          lines: { type: "number" },
        },
        required: ["sessionId"],
      },
      run(ctx, args) {
        const sid = String(args["sessionId"] || "").trim();
        const kind = String(args["kind"] || "").toLowerCase();
        const maxMsgs = Math.min(25, Math.max(3, Number(args["lines"] || 12)));
        if (!sid) return { ok: false, message: "Missing sessionId" };

        let matchedPath = "";
        if (!kind || kind === "codex") {
          const codexRoot = join(process.env["CODEX_HOME"] || join(homedir(), ".codex"), "sessions");
          const now = ctx.nowMs();
          for (let d = 0; d < 7 && !matchedPath; d++) {
            const dt = new Date(now - d * 86400_000);
            const dir = join(
              codexRoot,
              String(dt.getFullYear()),
              String(dt.getMonth() + 1).padStart(2, "0"),
              String(dt.getDate()).padStart(2, "0"),
            );
            if (!existsSync(dir)) continue;
            try {
              for (const f of readdirSync(dir)) {
                if (f.endsWith(".jsonl") && f.includes(sid)) {
                  matchedPath = join(dir, f);
                  break;
                }
              }
            } catch {
              // ignore
            }
          }
        }
        if (!matchedPath && (!kind || kind === "claude")) {
          const claudeRoot = join(homedir(), ".claude", "projects");
          if (existsSync(claudeRoot)) {
            try {
              for (const proj of readdirSync(claudeRoot)) {
                const candidate = join(claudeRoot, proj, `${sid}.jsonl`);
                if (existsSync(candidate)) {
                  matchedPath = candidate;
                  break;
                }
              }
            } catch {
              // ignore
            }
          }
        }

        if (!matchedPath) {
          return { ok: false, message: `Transcript file not found for session ${sid} on ${ctx.host}` };
        }

        const rawLines = readTailLines(matchedPath, 128 * 1024);
        const extracted: string[] = [];
        for (const raw of rawLines) {
          try {
            const obj = JSON.parse(raw) as Record<string, unknown>;
            // Codex event format
            const payload = obj["payload"] as Record<string, unknown> | undefined;
            if (payload && typeof payload["message"] === "string" && payload["message"].trim()) {
              const role = String(payload["type"] || obj["type"] || "event").toUpperCase();
              extracted.push(`[${role}] ${payload["message"].replace(/\s+/g, " ").trim().slice(0, 500)}`);
              continue;
            }
            if (payload && Array.isArray(payload["content"])) {
              const role = String(payload["role"] || "message").toUpperCase();
              const text = (payload["content"] as Array<Record<string, unknown>>)
                .map((c) => (typeof c["text"] === "string" ? c["text"] : ""))
                .filter(Boolean)
                .join(" ")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 500);
              if (text) extracted.push(`[${role}] ${text}`);
              continue;
            }
            // Claude Code JSONL format
            const msg = obj["message"] as Record<string, unknown> | undefined;
            if (msg && (typeof msg["content"] === "string" || Array.isArray(msg["content"]))) {
              const role = String(msg["role"] || obj["type"] || "message").toUpperCase();
              const text =
                typeof msg["content"] === "string"
                  ? msg["content"]
                  : (msg["content"] as Array<Record<string, unknown>>)
                      .map((c) => (typeof c["text"] === "string" ? c["text"] : ""))
                      .filter(Boolean)
                      .join(" ");
              const clean = text.replace(/\s+/g, " ").trim().slice(0, 500);
              if (clean) extracted.push(`[${role}] ${clean}`);
            }
          } catch {
            // ignore malformed JSONL line
          }
        }

        const tail = extracted.slice(-maxMsgs).join("\n\n").slice(-6000);
        return {
          ok: true,
          message: `Read ${Math.min(extracted.length, maxMsgs)} recent entries from ${sid}`,
          data: { sessionId: sid, host: ctx.host, output: tail || "(no text messages in tail)" },
        };
      },
    },
  },
});
