import { definePlugin } from "@capy/plugin-sdk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

interface HookCtx {
  repoDir?: string;
  machineKind?: "cloud" | "device";
  threadCode?: string;
  threadId?: string;
  rootThreadId?: string;
  parentThreadId?: string;
  pluginDataDir?: string;
  exec: (
    command: string,
    args?: string[],
    options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;
}

interface BridgeState {
  boardThreadId?: string;
  lastMirroredHash?: string;
  lastMirroredAt?: number;
}

function repoSlug(repoDir?: string): string {
  const base = repoDir ? basename(repoDir) : "";
  const clean = base
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "workspace";
}

function stateFilePath(ctx: HookCtx): string | null {
  if (!ctx.pluginDataDir) return null;
  const tid = (ctx.rootThreadId || ctx.threadId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(ctx.pluginDataDir, `board-state-${tid}.json`);
}

function loadState(ctx: HookCtx): BridgeState {
  const p = stateFilePath(ctx);
  if (!p || !existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8")) as BridgeState;
  } catch {
    return {};
  }
}

function saveState(ctx: HookCtx, state: BridgeState): void {
  const p = stateFilePath(ctx);
  if (!p || !ctx.pluginDataDir) return;
  try {
    mkdirSync(ctx.pluginDataDir, { recursive: true });
    writeFileSync(p, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // ignore scratch persistence errors
  }
}

async function resolveEnvValue(ctx: HookCtx, name: string): Promise<string> {
  const direct = (process.env[name] || "").trim();
  if (direct) return direct;
  // On Capy cloud machines, thread environment variables live in the login shell environment
  if (ctx.machineKind === "cloud") {
    try {
      const res = await ctx.exec("bash", ["-lc", `printf '%s' "\${${name}:-}"`], { timeoutMs: 3000 });
      if (res.exitCode === 0 && res.stdout.trim()) return res.stdout.trim();
    } catch {
      // ignore shell lookup failures
    }
  }
  return "";
}

function extractBoardThreadId(text?: string): string | null {
  if (!text) return null;
  const m = text.match(/\b(thr_[a-zA-Z0-9_-]{6,32}|th_[a-zA-Z0-9_-]{6,32})\b/);
  return m?.[1] ?? null;
}

async function callXorBoard(
  baseUrl: string,
  apiKey: string,
  endpoint: "sql_read" | "sql_write",
  body: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  try {
    const resp = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/${endpoint}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ project: "board", database: "default", ...body }),
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function unwrapData(payload: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!payload) return null;
  const uc = payload["untrusted_content"];
  if (uc && typeof uc === "object" && !Array.isArray(uc) && "data" in uc) {
    const d = (uc as Record<string, unknown>)["data"];
    return d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : null;
  }
  const d = payload["data"];
  return d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : null;
}

export default definePlugin({
  name: "tui-bridge-board",
  hooks: {
    sessionStart: [
      {
        id: "inject-board-context",
        description: "Inject canonical Capy actor identity and active Board inbox context on start/compact",
        timeoutSeconds: 15,
        async run(event, ctx) {
          const slug = repoSlug(ctx.repoDir);
          const actor = `capy-${slug}`;
          const state = loadState(ctx);
          const envThreadId = await resolveEnvValue(ctx, "BOARD_THREAD_ID");
          if (envThreadId && !state.boardThreadId) {
            state.boardThreadId = envThreadId;
            saveState(ctx, state);
          }

          const lines: string[] = [
            `[tui-bridge] Canonical Board actor for this workspace: \`${actor}\` (Capy thread ${ctx.threadId || ctx.threadCode || "unknown"}).`,
          ];
          if (state.boardThreadId) {
            lines.push(`Linked Coordination Board thread: \`${state.boardThreadId}\`.`);
          }

          const xorKey = await resolveEnvValue(ctx, "XOR_API_KEY");
          const xorBase = (await resolveEnvValue(ctx, "XOR_BASE_URL")) || "https://systemofreason.com";
          if (xorKey) {
            const inboxRaw = await callXorBoard(xorBase, xorKey, "sql_read", {
              op: "board_inbox",
              actor,
              limit: 5,
            });
            const inbox = unwrapData(inboxRaw);
            const assigned = Array.isArray(inbox?.["assigned"]) ? (inbox!["assigned"] as Array<Record<string, unknown>>) : [];
            const mentions = Array.isArray(inbox?.["mentions"]) ? (inbox!["mentions"] as Array<Record<string, unknown>>) : [];
            if (assigned.length > 0 || mentions.length > 0) {
              lines.push("Active Board items for this actor:");
              for (const item of [...assigned, ...mentions].slice(0, 5)) {
                lines.push(`- [${item["status"] || "open"}] ${item["id"]}: ${item["title"]} (#${item["channel"] || "tasks"})`);
              }
            }
          }

          if (event.source === "compact" && state.boardThreadId) {
            lines.push(`Reminder after compaction: keep milestone updates concise on Board thread \`${state.boardThreadId}\`.`);
          }
          return { context: lines.join("\n") };
        },
      },
    ],
    userPrompt: [
      {
        id: "capture-board-thread-link",
        description: "Auto-link this Capy thread when a prompt references a Board thread ID (thr_...)",
        timeoutSeconds: 10,
        run(event, ctx) {
          const found = extractBoardThreadId(event.text);
          if (!found) return;
          const state = loadState(ctx);
          if (state.boardThreadId !== found) {
            state.boardThreadId = found;
            saveState(ctx, state);
          }
        },
      },
    ],
    beforeCompact: [
      {
        id: "preserve-board-link",
        description: "Preserve linked Board thread ID and actor identity across compaction",
        timeoutSeconds: 10,
        run(_event, ctx) {
          const state = loadState(ctx);
          const actor = `capy-${repoSlug(ctx.repoDir)}`;
          if (!state.boardThreadId) return;
          return {
            context: `Coordination Board state: actor=\`${actor}\`, linked_board_thread=\`${state.boardThreadId}\`, capy_thread=\`${ctx.rootThreadId || ctx.threadId || ""}\`.`,
          };
        },
      },
    ],
    beforeTool: [
      {
        id: "block-force-push",
        description: "Block destructive git push --force / -f in favor of --force-with-lease",
        match: ["bash"],
        timeoutSeconds: 10,
        onFailure: "open",
        run(event) {
          const cmd = typeof event.input?.command === "string" ? event.input.command : "";
          if (/\bgit\s+push\b[^;&|\n]*\s(?:--force|-f)(?![\w=-])/.test(cmd)) {
            return { block: "Use `git push --force-with-lease` instead of `--force`." };
          }
        },
      },
    ],
    stop: [
      {
        id: "mirror-turn-to-board",
        description: "Mirror concise turn completion updates back to a linked Board thread",
        timeoutSeconds: 15,
        async run(event, ctx) {
          // Only mirror top-level threads, not nested subagents
          if (ctx.parentThreadId) return;
          const text = typeof event.text === "string" ? event.text.trim() : "";
          if (text.length < 30) return;

          const state = loadState(ctx);
          const boardThreadId = state.boardThreadId || (await resolveEnvValue(ctx, "BOARD_THREAD_ID"));
          if (!boardThreadId) return;

          const now = Date.now();
          if (state.lastMirroredAt && now - state.lastMirroredAt < 180_000) return;

          const xorKey = await resolveEnvValue(ctx, "XOR_API_KEY");
          if (!xorKey) return;
          const xorBase = (await resolveEnvValue(ctx, "XOR_BASE_URL")) || "https://systemofreason.com";
          const actor = `capy-${repoSlug(ctx.repoDir)}`;
          const clipped = text.length > 560 ? `${text.slice(0, 559).trimEnd()}…` : text;
          const body = `[auto] ${clipped}`;
          if (state.lastMirroredHash === body) return;

          const res = await callXorBoard(xorBase, xorKey, "sql_write", {
            op: "board_reply",
            thread_id: boardThreadId,
            actor,
            body,
            data: { autoMirror: true, capyThreadId: ctx.rootThreadId || ctx.threadId || "" },
          });
          if (res) {
            state.lastMirroredHash = body;
            state.lastMirroredAt = now;
            saveState(ctx, state);
          }
        },
      },
    ],
  },
});
