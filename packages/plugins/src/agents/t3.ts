import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  definePlugin,
  openExternalUrl,
  safeExec,
  type AgentItem,
  type AgentStatus,
  type GraphNode,
} from "@tui-bridge/sdk";

function resolveT3Bin(): string {
  const candidates = [
    join(homedir(), ".local", "bin", "t3"),
    "/opt/homebrew/bin/t3",
    "/usr/local/bin/t3",
    "/usr/bin/t3",
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return "t3";
}

function t3Home(): string {
  return process.env["T3CODE_HOME"] || join(homedir(), ".t3");
}

function dbPath(): string {
  return join(t3Home(), "userdata", "statev2.sqlite");
}

function envId(): string {
  try {
    const raw = readFileSync(join(t3Home(), "userdata", "environment-id"), "utf8").trim();
    return raw.length === 36 ? raw : "";
  } catch {
    return "";
  }
}

function parseIsoMs(raw: unknown): number {
  if (typeof raw === "number") return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === "string" && raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

const LIVE_WINDOW_MS = 60 * 60 * 1000;
const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const t3Plugin = definePlugin({
  id: "agents-t3",
  name: "T3 Code Threads",
  version: "0.1.0",
  description: "Reads live and recent T3 Code orchestration threads and sub-agents from local SQLite",
  kind: "agent-source",
  scope: "machine",
  pollIntervalMs: 5000,

  detect() {
    return existsSync(dbPath());
  },

  collect(ctx) {
    const file = dbPath();
    if (!existsSync(file)) return { agents: [], recentAgents: [] };

    const now = ctx.nowMs();
    const environment = envId();
    const live: AgentItem[] = [];
    const recent: AgentItem[] = [];

    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const rows = db
        .prepare(
          `
          SELECT
            t.thread_id,
            t.title,
            t.project_id,
            t.default_provider,
            t.updated_at,
            t.payload_json,
            p.title AS project_title,
            p.workspace_root,
            (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_runtime_requests r
              WHERE r.thread_id = t.thread_id
                AND r.resolved_at IS NULL
                AND r.status != 'resolved'
            ) AS pending,
            (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_subagents s
              WHERE s.thread_id = t.thread_id
                AND s.completed_at IS NULL
                AND s.status NOT IN ('completed', 'cancelled', 'stopped')
            ) AS running_subs,
            (
              SELECT COUNT(*)
              FROM orchestration_v2_projection_runs u
              WHERE u.thread_id = t.thread_id
                AND u.completed_at IS NULL
                AND u.status NOT IN ('completed', 'cancelled', 'stopped')
            ) AS running_runs
          FROM orchestration_v2_projection_threads t
          LEFT JOIN projection_projects p ON p.project_id = t.project_id
          WHERE t.deleted_at IS NULL
            AND t.archived_at IS NULL
          ORDER BY t.updated_at DESC
          LIMIT 60
        `,
        )
        .all() as Array<Record<string, unknown>>;

      const titleByTid = new Map<string, string>();
      for (const r of rows) {
        const id = String(r["thread_id"] || "");
        const t = String(r["title"] || "");
        if (id && t) titleByTid.set(id, t);
      }

      const parentByChildTid = new Map<string, { parentTid: string; parentTitle: string }>();
      try {
        const parentRows = db
          .prepare(
            `
            SELECT s.child_thread_id, s.thread_id AS parent_thread_id, pt.title AS parent_title
            FROM orchestration_v2_projection_subagents s
            LEFT JOIN orchestration_v2_projection_threads pt ON pt.thread_id = s.thread_id
            WHERE s.child_thread_id IS NOT NULL AND s.child_thread_id != ''
          `,
          )
          .all() as Array<Record<string, unknown>>;
        for (const pr of parentRows) {
          const childId = String(pr["child_thread_id"] || "");
          const parentId = String(pr["parent_thread_id"] || "");
          if (!childId || !parentId) continue;
          const parentTitle =
            String(pr["parent_title"] || "") || titleByTid.get(parentId) || parentId.slice(0, 12);
          parentByChildTid.set(childId, { parentTid: parentId, parentTitle });
        }
      } catch {
        // Older T3 SQLite schemas without child_thread_id: ignore cleanly
      }

      let subStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
      try {
        subStmt = db.prepare(
          `
          SELECT subagent_id, child_thread_id, provider, status, payload_json
          FROM orchestration_v2_projection_subagents
          WHERE thread_id = ?
          ORDER BY rowid DESC
          LIMIT 20
        `,
        );
      } catch {
        try {
          subStmt = db.prepare(
            `
            SELECT subagent_id, provider, status, payload_json
            FROM orchestration_v2_projection_subagents
            WHERE thread_id = ?
            ORDER BY rowid DESC
            LIMIT 20
          `,
          );
        } catch {
          subStmt = null;
        }
      }

      let lastAssistantStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
      try {
        lastAssistantStmt = db.prepare(
          `
          SELECT created_at, updated_at, payload_json, search_text
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ?
            AND role = 'assistant'
            AND streaming = 0
            AND message_id NOT LIKE '%thinking%'
          ORDER BY created_at DESC
          LIMIT 4
        `,
        );
      } catch {
        lastAssistantStmt = null;
      }

      for (const row of rows) {
        const title = String(row["title"] || "");
        if (!title || title.startsWith("/root/preview")) continue;

        let payload: Record<string, unknown> = {};
        if (typeof row["payload_json"] === "string" && row["payload_json"]) {
          try {
            payload = JSON.parse(row["payload_json"]) as Record<string, unknown>;
          } catch {
            payload = {};
          }
        }
        const source = String(payload["creationSource"] || "");
        const visited = payload["lastVisitedAt"];
        if (source === "provider" && !visited) continue;

        const tid = String(row["thread_id"] || "");
        const updatedMs = parseIsoMs(row["updated_at"]);
        if (!updatedMs || now - updatedMs > RECENT_WINDOW_MS) continue;

        const parentInfo = parentByChildTid.get(tid);
        const pending = Number(row["pending"] || 0);
        const running = Number(row["running_subs"] || 0) + Number(row["running_runs"] || 0);
        const settled = Boolean(payload["settledAt"]);

        const selection = payload["modelSelection"] as Record<string, unknown> | undefined;
        const model = selection && typeof selection["model"] === "string" ? selection["model"] : "";
        const provider = String(
          payload["providerInstanceId"] ||
            (selection && typeof selection["instanceId"] === "string" ? selection["instanceId"] : "") ||
            row["default_provider"] ||
            "t3",
        );

        const wsRoot = String(row["workspace_root"] || "");
        const workspace = String(row["project_title"] || "") || (wsRoot ? basename(wsRoot) : "T3");

        let status: AgentStatus = "idle";
        let statusLabel = "IDLE";
        let activity = "Idle";
        if (pending > 0) {
          status = "blocked";
          statusLabel = "APPROVAL";
          activity = `${pending} pending request${pending > 1 ? "s" : ""}`;
        } else if (running > 0) {
          status = "working";
          statusLabel = "WORKING";
          activity = "Working";
        } else if (parentInfo && !settled && now - updatedMs < LIVE_WINDOW_MS) {
          // Delegated child threads report back to their parent rather than needing direct human review
          status = "done";
          statusLabel = "SUB DONE";
          activity = "Returned to parent";
        } else if (!settled && now - updatedMs < LIVE_WINDOW_MS) {
          status = "review";
          statusLabel = "REVIEW READY";
          activity = "Waiting for your response";
        } else {
          status = "done";
          statusLabel = "RECENT";
          activity = settled ? "Settled" : "Inactive";
        }

        const graph: GraphNode[] = [];
        if (subStmt) {
          try {
            const subs = subStmt.all(tid) as Array<Record<string, unknown>>;
            for (const s of subs) {
              const st = String(s["status"] || "").toLowerCase();
              let subPayload: Record<string, unknown> = {};
              if (typeof s["payload_json"] === "string" && s["payload_json"]) {
                try {
                  subPayload = JSON.parse(s["payload_json"]) as Record<string, unknown>;
                } catch {
                  subPayload = {};
                }
              }
              const childTid = String(s["child_thread_id"] || "").trim();
              graph.push({
                id: String(s["subagent_id"] || "sub"),
                label: String(subPayload["title"] || subPayload["role"] || s["provider"] || "subagent"),
                status:
                  st === "completed" || st === "cancelled" || st === "stopped" ? "done" : "working",
                detail: String(subPayload["role"] || s["provider"] || ""),
                agentId: childTid ? `t3:${ctx.host}:${childTid}` : undefined,
                jumpUrl: childTid && environment ? `t3code://app/${environment}/${childTid}` : undefined,
              });
            }
          } catch {
            // Table schema varies across T3 versions; ignore cleanly
          }
        }

        const jumpUrl = environment ? `t3code://app/${environment}/${tid}` : "";
        const isLive =
          pending > 0 || running > 0 || (!settled && now - updatedMs < LIVE_WINDOW_MS);

        let lastTurnSummary: string | undefined;
        let lastTurnAt: number | undefined;
        if (isLive && lastAssistantStmt) {
          try {
            const msgRows = lastAssistantStmt.all(tid) as Array<Record<string, unknown>>;
            for (const m of msgRows) {
              let txt = "";
              if (typeof m["payload_json"] === "string" && m["payload_json"]) {
                try {
                  const mp = JSON.parse(m["payload_json"]) as Record<string, unknown>;
                  if (typeof mp["text"] === "string") txt = mp["text"].trim();
                } catch {
                  // ignore malformed payload
                }
              }
              if (!txt && typeof m["search_text"] === "string") {
                txt = m["search_text"].trim();
              }
              if (txt) {
                lastTurnSummary = txt.length > 1600 ? `${txt.slice(0, 1599)}…` : txt;
                lastTurnAt = parseIsoMs(m["updated_at"] || m["created_at"]) || updatedMs;
                break;
              }
            }
          } catch {
            // Table schema varies across T3 versions; ignore cleanly
          }
        }

        const item: AgentItem = {
          id: `t3:${ctx.host}:${tid}`,
          name: title,
          kind: "t3",
          kindLabel: `T3 · ${provider}`,
          workspace,
          host: ctx.host,
          status,
          statusLabel,
          activity,
          latest: model ? `${activity} (${model})` : activity,
          lastTurnSummary,
          lastTurnAt,
          sinceMs: updatedMs,
          isRecent: !isLive,
          usageModel: model || undefined,
          parentId: parentInfo ? `t3:${ctx.host}:${parentInfo.parentTid}` : undefined,
          parentName: parentInfo?.parentTitle,
          graph: graph.length > 0 ? graph : undefined,
          jump: {
            kind: "t3code",
            url: jumpUrl || undefined,
            sessionId: tid,
            cwd: wsRoot || undefined,
            workspace,
          },
          actions: jumpUrl
            ? [
                {
                  id: "open",
                  pluginId: "agents-t3",
                  label: "Open in T3 Code",
                  host: ctx.host,
                  args: { url: jumpUrl },
                  mutating: true,
                },
              ]
            : undefined,
        };

        if (isLive) live.push(item);
        else recent.push(item);
      }
    } catch (err) {
      ctx.log("warn", `t3 sqlite read skipped: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      db?.close();
    }

    return {
      agents: live.slice(0, 48),
      recentAgents: recent.slice(0, 24),
    };
  },

  actions: {
    open: {
      id: "open",
      description: "Open a T3 Code thread URL on this machine",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        const url = String(args["url"] || "");
        if (!url.startsWith("t3code://")) {
          return { ok: false, message: "Invalid t3code:// URL" };
        }
        return openExternalUrl(url);
      },
    },
    start: {
      id: "start",
      description: "Start a new T3 Code thread in a project via `t3 thread start`",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string", description: "Project ID or workspace path" },
          message: { type: "string", description: "Initial prompt message for the new thread" },
          title: { type: "string", description: "Optional thread title" },
          provider: { type: "string", description: "Optional provider instance ID (requires model)" },
          model: { type: "string", description: "Optional model slug (requires provider)" },
        },
        required: ["project", "message"],
      },
      async run(ctx, args) {
        const project = String(args["project"] || "").trim();
        const message = String(args["message"] || "").trim();
        const title = String(args["title"] || "").trim();
        const provider = String(args["provider"] || "").trim();
        const model = String(args["model"] || "").trim();
        if (!project || !message) {
          return { ok: false, message: "Missing project or message" };
        }
        const cliArgs = ["thread", "start", "--json"];
        if (title) cliArgs.push("--title", title);
        if (provider && model) cliArgs.push("--provider", provider, "--model", model);
        cliArgs.push(project, message);

        const bin = resolveT3Bin();
        const res = await safeExec(bin, cliArgs, { timeoutMs: 20_000 });
        if (!res.ok) {
          return {
            ok: false,
            message: res.stderr.trim() || res.stdout.trim() || `t3 thread start failed for ${project}`,
          };
        }
        let threadId = "";
        const rawOut = res.stdout.trim();
        try {
          const parsed = JSON.parse(rawOut) as Record<string, unknown>;
          threadId = String(parsed["threadId"] || parsed["thread_id"] || parsed["id"] || "").trim();
        } catch {
          const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(rawOut);
          threadId = m?.[1] || rawOut.split(/\s+/)[0] || "";
        }
        return {
          ok: true,
          message: threadId ? `Started T3 thread ${threadId} on ${ctx.host}` : `Started T3 thread on ${ctx.host}`,
          refresh: true,
          data: {
            threadId,
            project,
            host: ctx.host,
            stdout: rawOut,
          },
        };
      },
    },
    send: {
      id: "send",
      description: "Send a message to a T3 Code thread via `t3 thread send` (queues safely without interrupting a busy turn)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          sessionId: { type: "string", description: "Target T3 thread ID" },
          text: { type: "string", description: "Message text to deliver as the thread's next turn" },
        },
        required: ["sessionId", "text"],
      },
      async run(_ctx, args) {
        const tid = String(args["sessionId"] || args["threadId"] || args["target"] || "").trim();
        const text = String(args["text"] || "").trim();
        if (!tid || !text) {
          return { ok: false, message: "Missing sessionId or text" };
        }
        const bin = resolveT3Bin();
        const res = await safeExec(bin, ["thread", "send", tid, text], { timeoutMs: 12_000 });
        if (!res.ok) {
          return {
            ok: false,
            message: res.stderr.trim() || res.stdout.trim() || `t3 thread send failed for ${tid}`,
          };
        }
        return {
          ok: true,
          message: `Delivered message to T3 thread ${tid}`,
          data: { threadId: tid, stdout: res.stdout.trim() },
        };
      },
    },
    read_output: {
      id: "read_output",
      description: "Read recent messages and pending runtime requests for a T3 Code thread",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string" }, lines: { type: "number" } },
        required: ["sessionId"],
      },
      run(_ctx, args) {
        const tid = String(args["sessionId"] || args["target"] || "").trim();
        const limit = Math.min(25, Math.max(3, Number(args["lines"] || 10)));
        const file = dbPath();
        if (!tid || !existsSync(file)) {
          return { ok: false, message: "T3 Code database or thread id unavailable" };
        }
        let db: DatabaseSync | null = null;
        try {
          db = new DatabaseSync(file, { readOnly: true });
          const msgs = db
            .prepare(
              `SELECT role, created_at, search_text
               FROM orchestration_v2_projection_messages
               WHERE thread_id = ?
               ORDER BY created_at DESC
               LIMIT ?`,
            )
            .all(tid, limit) as Array<Record<string, unknown>>;
          const pendingReqs = db
            .prepare(
              `SELECT kind, status, created_at, payload_json
               FROM orchestration_v2_projection_runtime_requests
               WHERE thread_id = ? AND resolved_at IS NULL AND status != 'resolved'
               ORDER BY created_at DESC
               LIMIT 5`,
            )
            .all(tid) as Array<Record<string, unknown>>;

          const formatted = msgs
            .reverse()
            .map((m) => {
              const role = String(m["role"] || "message").toUpperCase();
              const text = String(m["search_text"] || "").replace(/\s+/g, " ").trim().slice(0, 600);
              return `[${role}] ${text}`;
            })
            .filter((line) => line.length > 8);

          return {
            ok: true,
            message: `Read ${formatted.length} recent messages for thread ${tid}`,
            data: {
              threadId: tid,
              pendingRequests: pendingReqs.map((r) => ({
                kind: String(r["kind"] || ""),
                status: String(r["status"] || ""),
                createdAt: r["created_at"],
              })),
              output: formatted.join("\n\n").slice(-6000),
            },
          };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : "Failed reading T3 messages" };
        } finally {
          db?.close();
        }
      },
    },
    read_trace: {
      id: "read_trace",
      description: "Read structured plan tasks, activity ledger items, checkpoints, and sub-agents for a T3 Code thread",
      mutating: false,
      inputSchema: {
        type: "object",
        properties: { sessionId: { type: "string" }, limit: { type: "number" } },
        required: ["sessionId"],
      },
      run(_ctx, args) {
        const tid = String(args["sessionId"] || args["threadId"] || args["target"] || "").trim();
        const limit = Math.min(60, Math.max(10, Number(args["limit"] || 30)));
        const file = dbPath();
        if (!tid || !existsSync(file)) {
          return { ok: false, message: "T3 Code database or thread id unavailable" };
        }
        let db: DatabaseSync | null = null;
        try {
          db = new DatabaseSync(file, { readOnly: true });

          // 1. Latest task checklist / plan
          let plan: {
            status: string;
            kind: string;
            steps: Array<{ id: string; text: string; status: string }>;
          } | null = null;
          try {
            const planRow = db
              .prepare(
                `SELECT kind, status, payload_json
                 FROM orchestration_v2_projection_plans
                 WHERE thread_id = ?
                 ORDER BY rowid DESC
                 LIMIT 1`,
              )
              .get(tid) as Record<string, unknown> | undefined;
            if (planRow && typeof planRow["payload_json"] === "string") {
              const p = JSON.parse(planRow["payload_json"]) as Record<string, unknown>;
              const rawSteps = Array.isArray(p["steps"]) ? p["steps"] : [];
              plan = {
                kind: String(planRow["kind"] || "todo_list"),
                status: String(planRow["status"] || "active"),
                steps: rawSteps.map((s, idx) => {
                  const obj = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
                  return {
                    id: String(obj["id"] || `step-${idx}`),
                    text: String(obj["text"] || obj["title"] || "").trim(),
                    status: String(obj["status"] || "pending"),
                  };
                }),
              };
            }
          } catch {
            // Optional table on older T3 versions
          }

          // 2. Activity ledger (tool calls, file changes, commands, reasoning, subagents)
          const items: Array<{
            id: string;
            type: string;
            status: string;
            title: string;
            detail: string;
            updatedAt: number;
          }> = [];
          try {
            const itemRows = db
              .prepare(
                `SELECT turn_item_id, type, status, updated_at, payload_json
                 FROM orchestration_v2_projection_turn_items
                 WHERE thread_id = ?
                   AND type IN ('command_execution', 'file_change', 'file_search', 'web_search', 'dynamic_tool', 'reasoning', 'subagent', 'error')
                 ORDER BY ordinal DESC
                 LIMIT ?`,
              )
              .all(tid, limit) as Array<Record<string, unknown>>;
            for (const r of itemRows) {
              let p: Record<string, unknown> = {};
              if (typeof r["payload_json"] === "string" && r["payload_json"]) {
                try {
                  p = JSON.parse(r["payload_json"]) as Record<string, unknown>;
                } catch {
                  p = {};
                }
              }
              const type = String(r["type"] || "tool");
              const rawTitle = String(p["title"] || p["toolName"] || p["fileName"] || type).trim();
              let detail = "";
              if (type === "file_change") {
                detail = String(p["fileName"] || "").trim();
              } else if (type === "command_execution") {
                const inp = p["input"];
                detail = typeof inp === "string" ? inp : inp ? JSON.stringify(inp) : "";
              } else if (type === "reasoning") {
                detail = String(p["text"] || "").trim();
              } else if (type === "dynamic_tool") {
                detail = String(p["toolName"] || "").trim();
              } else if (typeof p["text"] === "string") {
                detail = p["text"].trim();
              }
              items.push({
                id: String(r["turn_item_id"] || ""),
                type,
                status: String(r["status"] || "completed"),
                title: rawTitle.slice(0, 120),
                detail: detail.replace(/\s+/g, " ").trim().slice(0, 220),
                updatedAt: parseIsoMs(r["updated_at"]),
              });
            }
          } catch {
            // Optional table on older T3 versions
          }

          // 3. Checkpoints
          const checkpoints: Array<{
            id: string;
            ordinal: number;
            status: string;
            capturedAt: number;
            gitRef?: string;
            files: string[];
          }> = [];
          try {
            const cpRows = db
              .prepare(
                `SELECT checkpoint_id, ordinal_within_scope, status, captured_at, payload_json
                 FROM orchestration_v2_projection_checkpoints
                 WHERE thread_id = ?
                 ORDER BY ordinal_within_scope DESC
                 LIMIT 24`,
              )
              .all(tid) as Array<Record<string, unknown>>;
            for (const c of cpRows) {
              let files: string[] = [];
              let gitRef: string | undefined;
              if (typeof c["payload_json"] === "string" && c["payload_json"]) {
                try {
                  const cp = JSON.parse(c["payload_json"]) as Record<string, unknown>;
                  if (typeof cp["gitRef"] === "string" && cp["gitRef"]) gitRef = cp["gitRef"];
                  else if (typeof cp["commitSha"] === "string" && cp["commitSha"]) gitRef = cp["commitSha"];
                  if (Array.isArray(cp["files"])) {
                    files = cp["files"]
                      .map((f) =>
                        typeof f === "string"
                          ? f
                          : f && typeof f === "object"
                            ? String((f as Record<string, unknown>)["path"] || (f as Record<string, unknown>)["fileName"] || "")
                            : "",
                      )
                      .filter(Boolean)
                      .slice(0, 64);
                  }
                } catch {
                  files = [];
                }
              }
              checkpoints.push({
                id: String(c["checkpoint_id"] || ""),
                ordinal: Number(c["ordinal_within_scope"] || 0),
                status: String(c["status"] || "ready"),
                capturedAt: parseIsoMs(c["captured_at"]),
                ...(gitRef ? { gitRef } : {}),
                files,
              });
            }
          } catch {
            // Optional table on older T3 versions
          }

          // 4. Sub-agents
          const subagents: Array<{
            id: string;
            label: string;
            role: string;
            provider: string;
            status: string;
          }> = [];
          try {
            const subRows = db
              .prepare(
                `SELECT subagent_id, provider, status, payload_json
                 FROM orchestration_v2_projection_subagents
                 WHERE thread_id = ?
                 ORDER BY rowid DESC
                 LIMIT 20`,
              )
              .all(tid) as Array<Record<string, unknown>>;
            for (const s of subRows) {
              let sp: Record<string, unknown> = {};
              if (typeof s["payload_json"] === "string" && s["payload_json"]) {
                try {
                  sp = JSON.parse(s["payload_json"]) as Record<string, unknown>;
                } catch {
                  sp = {};
                }
              }
              subagents.push({
                id: String(s["subagent_id"] || ""),
                label: String(sp["title"] || sp["role"] || s["provider"] || "subagent"),
                role: String(sp["role"] || ""),
                provider: String(s["provider"] || ""),
                status: String(s["status"] || "completed"),
              });
            }
          } catch {
            // Optional table on older T3 versions
          }

          return {
            ok: true,
            message: `Loaded T3 trace (${items.length} items, ${checkpoints.length} checkpoints)`,
            data: {
              threadId: tid,
              plan,
              items,
              checkpoints,
              subagents,
            },
          };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : "Failed reading T3 trace" };
        } finally {
          db?.close();
        }
      },
    },
  },
});
