import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  definePlugin,
  openExternalUrl,
  safeExec,
  type AgentItem,
  type AgentStatus,
  type GraphNode,
} from "@tui-bridge/sdk";

interface DevinProfile {
  id?: string;
  label?: string;
  orgId?: string;
  userId?: string;
  enabled?: boolean;
  token?: string;
}

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const LIVE_GRACE_MS = 60 * 60 * 1000;
const CACHE_TTL_MS = 25_000;

let cache: { at: number; live: AgentItem[]; recent: AgentItem[] } | null = null;

function profilesPath(): string {
  return join(homedir(), ".config", "agents", "devin-profiles.json");
}

function loadProfiles(config: Record<string, unknown>): DevinProfile[] {
  let profiles: DevinProfile[] = [];
  if (existsSync(profilesPath())) {
    try {
      const parsed = JSON.parse(readFileSync(profilesPath(), "utf8")) as {
        profiles?: DevinProfile[];
      };
      if (Array.isArray(parsed.profiles)) profiles = parsed.profiles;
    } catch {
      // ignore
    }
  }
  if (profiles.length === 0 && typeof config["orgId"] === "string") {
    profiles = [
      {
        id: "default",
        label: String(config["label"] || "Devin"),
        orgId: config["orgId"],
        token: typeof config["token"] === "string" ? config["token"] : undefined,
      },
    ];
  }
  return profiles;
}

async function lookupToken(profile: DevinProfile): Promise<string> {
  if (typeof profile.token === "string" && profile.token.trim()) return profile.token.trim();
  const pid = String(profile.id || "").trim();
  if (pid) {
    if (process.platform === "linux") {
      const res = await safeExec(
        "secret-tool",
        ["lookup", "application", "agents", "purpose", "devin-api", "profile", pid],
        { timeoutMs: 2000 },
      );
      if (res.ok && res.stdout.trim()) return res.stdout.trim();
    } else if (process.platform === "darwin") {
      const res = await safeExec(
        "security",
        ["find-generic-password", "-s", `devin-api:${pid}`, "-w"],
        { timeoutMs: 2000 },
      );
      if (res.ok && res.stdout.trim()) return res.stdout.trim();
    }
  }
  return (process.env["DEVIN_API_KEY"] || "").trim();
}

function parseStampMs(raw: unknown): number {
  if (typeof raw === "number") return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === "string" && raw) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function waitLabel(detail: string): string {
  if (detail === "waiting_for_approval") return "Waiting for approval";
  if (detail === "waiting_for_instructions") return "Waiting for instructions";
  return "Waiting for your response";
}

const DEVIN_SESSION_ID_RE = /^(?:devin-)?([0-9a-fA-F]{8,64})$/;

function detectDevinDesktopScheme(config: Record<string, unknown>): "devin-next" | "devin" | null {
  const configured = String(config["desktopScheme"] || config["desktop_scheme"] || "").trim().toLowerCase();
  if (configured === "web" || configured === "none" || configured === "false") return null;
  if (configured === "devin-next" || configured === "devin") return configured;

  if (process.platform === "darwin") {
    if (existsSync("/Applications/Devin - Next.app")) return "devin-next";
    if (existsSync("/Applications/Devin.app")) return "devin";
    return null;
  }
  if (
    existsSync("/usr/share/applications/devin-desktop-next-url-handler.desktop") ||
    existsSync("/opt/devin-desktop-next")
  ) {
    return "devin-next";
  }
  if (
    existsSync("/usr/share/applications/devin-desktop-url-handler.desktop") ||
    existsSync("/opt/devin-desktop")
  ) {
    return "devin";
  }
  return null;
}

function buildDevinSessionUrls(
  rawUrl: unknown,
  sid: string,
  desktopScheme: "devin-next" | "devin" | null,
): { primaryUrl: string; webUrl: string; isDesktop: boolean } {
  const webUrl =
    typeof rawUrl === "string" && rawUrl.startsWith("https://")
      ? rawUrl
      : `https://app.devin.ai/sessions/${sid}`;
  if (desktopScheme && DEVIN_SESSION_ID_RE.test(sid)) {
    return {
      primaryUrl: `${desktopScheme}://session/${sid}`,
      webUrl,
      isDesktop: true,
    };
  }
  return { primaryUrl: webUrl, webUrl, isDesktop: false };
}

function formatPrSummary(prs: unknown): string {
  if (!Array.isArray(prs) || prs.length === 0) return "";
  const first = prs[0] as { pr_url?: string; pr_state?: string } | undefined;
  const url = String(first?.pr_url || "");
  const m = url.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/);
  if (!m) return "";
  const state = first?.pr_state ? ` ${first.pr_state}` : "";
  const extra = prs.length > 1 ? ` (+${prs.length - 1})` : "";
  return `PR ${m[1]}#${m[2]}${state}${extra}`;
}

export const devinPlugin = definePlugin({
  id: "agents-devin",
  name: "Devin Cloud",
  version: "0.2.0",
  description: "Live and recent Devin cloud sessions with PR summaries, parent/child graph links, and direct reply",
  kind: "agent-source",
  scope: "account",
  pollIntervalMs: 30_000,

  detect(ctx) {
    return (
      existsSync(profilesPath()) ||
      Boolean(process.env["DEVIN_API_KEY"]) ||
      Boolean(ctx.config["orgId"])
    );
  },

  async collect(ctx) {
    const now = ctx.nowMs();
    if (cache && now - cache.at < CACHE_TTL_MS) {
      return { agents: cache.live, recentAgents: cache.recent };
    }

    const profiles = loadProfiles(ctx.config);
    const live: AgentItem[] = [];
    const recent: AgentItem[] = [];
    const afterSec = Math.floor((now - RECENT_MS) / 1000);

    for (const profile of profiles.slice(0, 8)) {
      if (!profile || profile.enabled === false) continue;
      const pid = String(profile.id || "").trim();
      const org = String(profile.orgId || "").trim();
      if (!pid || !org) continue;

      const token = await lookupToken(profile);
      if (!token.startsWith("cog_") && !token.startsWith("apk_")) continue;

      const url = `https://api.devin.ai/v3/organizations/${encodeURIComponent(org)}/sessions?first=50&is_archived=false&updated_after=${afterSec}`;
      try {
        const resp = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) continue;
        const payload = (await resp.json()) as {
          items?: Array<Record<string, unknown>>;
          sessions?: Array<Record<string, unknown>>;
        };
        const items = payload.items ?? payload.sessions ?? [];
        const mine = String(profile.userId || "").trim();

        // Index sessions by ID so parent_session_id / child_session_ids link into `graph`
        const bySid = new Map<string, Record<string, unknown>>();
        for (const s of items) {
          const sid = String(s["session_id"] || s["id"] || "").trim();
          if (sid) bySid.set(sid, s);
        }

        for (const s of items.slice(0, 50)) {
          const sid = String(s["session_id"] || s["id"] || "").trim();
          if (!sid) continue;
          if (mine) {
            const owner = String(s["user_id"] || s["created_by"] || "").trim();
            if (owner && owner !== mine) continue;
          }

          const since = parseStampMs(s["updated_at"] || s["created_at"]) || now;
          const statusRaw = String(s["status"] || "").toLowerCase();
          const detail = String(s["status_detail"] || "").toLowerCase();
          const archived = Boolean(s["is_archived"]);

          const waiting =
            detail === "waiting_for_user" ||
            detail === "waiting_for_approval" ||
            detail === "waiting_for_instructions";

          let status: AgentStatus = "done";
          let statusLabel = "RECENT";
          let activity = "";
          let isLive = false;

          if (waiting) {
            status = detail === "waiting_for_approval" ? "blocked" : "review";
            statusLabel = detail === "waiting_for_approval" ? "APPROVAL" : "REVIEW READY";
            activity = waitLabel(detail);
            isLive = true;
          } else if (
            statusRaw === "new" ||
            statusRaw === "claimed" ||
            statusRaw === "resuming" ||
            statusRaw === "running"
          ) {
            status = "working";
            statusLabel = "WORKING";
            activity = "Devin is thinking…";
            isLive = true;
          } else if (
            (statusRaw === "suspended" || statusRaw === "sleeping" || statusRaw === "paused") &&
            !archived &&
            now - since < LIVE_GRACE_MS
          ) {
            status = "idle";
            statusLabel = "SLEEPING";
            activity = "Session suspended";
            isLive = true;
          }

          const desktopScheme = detectDevinDesktopScheme(ctx.config);
          const { primaryUrl: href, webUrl, isDesktop } = buildDevinSessionUrls(s["url"], sid, desktopScheme);

          const prSummary = formatPrSummary(s["pull_requests"]);
          const acus = typeof s["acus_consumed"] === "number" && s["acus_consumed"] > 0
            ? `${s["acus_consumed"].toFixed(1)} ACU`
            : undefined;
          const tags = Array.isArray(s["tags"])
            ? (s["tags"] as unknown[])
                .map(String)
                .filter((t) => t && !t.includes(":") && t.length <= 20)
                .slice(0, 2)
            : [];

          const latestParts = [prSummary, activity || statusLabel].filter(Boolean);
          const latest = latestParts.join(" · ");

          // Child sessions linked into graph nodes
          const childIds = Array.isArray(s["child_session_ids"])
            ? (s["child_session_ids"] as unknown[]).map(String)
            : [];
          const graph: GraphNode[] = [];
          for (const cid of childIds.slice(0, 8)) {
            const child = bySid.get(cid);
            if (!child) continue;
            const cStatus = String(child["status"] || "").toLowerCase();
            const childUrls = buildDevinSessionUrls(child["url"], cid, desktopScheme);
            graph.push({
              id: cid,
              label: String(child["title"] || cid).slice(0, 48),
              status: cStatus === "running" || cStatus === "new" ? "working" : "done",
              detail: formatPrSummary(child["pull_requests"]) || undefined,
              agentId: `devin:${pid}:${cid}`,
              jumpUrl: childUrls.primaryUrl || undefined,
            });
          }

          const parentSid =
            typeof s["parent_session_id"] === "string" ? s["parent_session_id"] : "";
          const parentSession = parentSid ? bySid.get(parentSid) : undefined;
          const parentTitle = parentSession
            ? String(parentSession["title"] || parentSid).trim().slice(0, 80)
            : parentSid || undefined;

          const item: AgentItem = {
            id: `devin:${pid}:${sid}`,
            name: String(s["title"] || "Devin session").trim().slice(0, 100),
            kind: "devin",
            kindLabel: "Devin",
            workspace: tags.length > 0 ? `${String(profile.label || pid)} · ${tags[0]}` : String(profile.label || pid),
            host: "cloud",
            status,
            statusLabel,
            activity: activity || statusLabel,
            latest,
            sinceMs: since,
            isRecent: !isLive,
            usageCost: acus,
            parentId: parentSid ? `devin:${pid}:${parentSid}` : undefined,
            parentName: parentTitle,
            graph: graph.length > 0 ? graph : undefined,
            jump: {
              kind: "url",
              url: href,
              sessionId: sid,
              workspace: String(profile.label || pid),
            },
            actions: [
              {
                id: "open",
                pluginId: "agents-devin",
                label: isDesktop ? "Open in Devin Desktop" : "Open in Devin",
                args: { url: href },
                mutating: true,
              },
              ...(isDesktop
                ? [
                    {
                      id: "open_web",
                      pluginId: "agents-devin",
                      label: "Open on web",
                      args: { url: webUrl },
                      mutating: true,
                    },
                  ]
                : []),
              {
                id: "send",
                pluginId: "agents-devin",
                label: "Reply to Devin",
                args: { profileId: pid, orgId: org, sessionId: sid },
                mutating: true,
              },
            ],
          };

          if (isLive) live.push(item);
          else if (now - since <= RECENT_MS) recent.push(item);
        }
      } catch {
        // isolate per-profile failure
      }
    }

    live.sort((a, b) => b.sinceMs - a.sinceMs);
    recent.sort((a, b) => b.sinceMs - a.sinceMs);
    cache = { at: now, live: live.slice(0, 20), recent: recent.slice(0, 20) };
    return { agents: cache.live, recentAgents: cache.recent };
  },

  actions: {
    open: {
      id: "open",
      description: "Open a Devin session in Devin Desktop (when installed) or the browser",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || "https://app.devin.ai"));
      },
    },
    open_web: {
      id: "open_web",
      description: "Open a Devin session in the web browser (app.devin.ai)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || "https://app.devin.ai"));
      },
    },
    send: {
      id: "send",
      description: "Send a reply message to an existing Devin Cloud session",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          profileId: { type: "string" },
          orgId: { type: "string" },
          sessionId: { type: "string" },
          text: { type: "string" },
        },
        required: ["sessionId", "text"],
      },
      async run(ctx, args) {
        const sid = String(args["sessionId"] || "").trim();
        const text = String(args["text"] || "").trim();
        if (!sid || !text) return { ok: false, message: "Missing sessionId or text" };
        const profiles = loadProfiles(ctx.config);
        const targetProfile =
          profiles.find((p) => p.id === args["profileId"] || p.orgId === args["orgId"]) ?? profiles[0];
        if (!targetProfile?.orgId) return { ok: false, message: "Devin profile not found" };
        const token = await lookupToken(targetProfile);
        if (!token) return { ok: false, message: "Devin API token unavailable" };

        const url = `https://api.devin.ai/v3/organizations/${encodeURIComponent(targetProfile.orgId)}/sessions/${encodeURIComponent(sid)}/messages`;
        const resp = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ message: text }),
          signal: AbortSignal.timeout(8000),
        });
        cache = null;
        if (!resp.ok) {
          return { ok: false, message: `Devin API ${resp.status}: ${(await resp.text()).slice(0, 120)}` };
        }
        return { ok: true, message: `Sent reply to Devin session ${sid}` };
      },
    },
  },
});
