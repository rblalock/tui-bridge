import {
  definePlugin,
  openExternalUrl,
  type WorkItem,
  type WorkLane,
} from "@tui-bridge/sdk";

interface TodoistTask {
  id: string;
  content: string;
  project_id?: string;
  priority?: number;
  url?: string;
  due?: {
    date?: string;
    string?: string;
    is_recurring?: boolean;
  } | null;
}

interface TodoistProject {
  id: string;
  name: string;
}

function getToken(config: Record<string, unknown>): string {
  const fromCfg = typeof config["token"] === "string" ? config["token"].trim() : "";
  return fromCfg || (process.env["TODOIST_API_TOKEN"] || "").trim();
}

function todayIsoDate(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export const todoistPlugin = definePlugin({
  id: "work-todoist",
  name: "Todoist",
  version: "0.1.0",
  description: "Overdue and today tasks from Todoist with one-key completion",
  kind: "work-source",
  scope: "account",
  pollIntervalMs: 30_000,
  configHint: "Set [todoist] token in config.toml or TODOIST_API_TOKEN env var",

  async collect(ctx) {
    const token = getToken(ctx.config);
    const fallbackUrl = "https://app.todoist.com/app/today";
    if (!token) {
      const lane: WorkLane = {
        id: "todoist",
        pluginId: "work-todoist",
        title: "TODOIST",
        priority: 20,
        items: [],
        emptyHint: "Set TODOIST_API_TOKEN or [todoist].token",
        fallbackUrl,
        collapsible: true,
      };
      return { workLanes: [lane] };
    }

    const headers = { Authorization: `Bearer ${token}` };
    try {
      const [tasksResp, projectsResp] = await Promise.all([
        fetch("https://api.todoist.com/api/v1/tasks/filter?query=today%20|%20overdue", {
          headers,
          signal: AbortSignal.timeout(8000),
        }).then(async (r) => {
          if (r.ok) return r.json();
          // Fallback to REST v2 endpoint
          const v2 = await fetch("https://api.todoist.com/rest/v2/tasks?filter=today%20|%20overdue", {
            headers,
            signal: AbortSignal.timeout(8000),
          });
          if (!v2.ok) throw new Error(`Todoist HTTP ${v2.status}`);
          return v2.json();
        }),
        fetch("https://api.todoist.com/api/v1/projects", {
          headers,
          signal: AbortSignal.timeout(8000),
        })
          .then(async (r) => (r.ok ? r.json() : []))
          .catch(() => []),
      ]);

      const rawTasks: TodoistTask[] = Array.isArray(tasksResp)
        ? tasksResp
        : Array.isArray((tasksResp as Record<string, unknown>)?.["results"])
          ? ((tasksResp as Record<string, unknown>)["results"] as TodoistTask[])
          : [];

      const rawProjects: TodoistProject[] = Array.isArray(projectsResp)
        ? projectsResp
        : Array.isArray((projectsResp as Record<string, unknown>)?.["results"])
          ? ((projectsResp as Record<string, unknown>)["results"] as TodoistProject[])
          : [];

      const projMap = new Map<string, string>();
      for (const p of rawProjects) {
        if (p.id && p.name) projMap.set(String(p.id), p.name);
      }

      const today = todayIsoDate(new Date(ctx.nowMs()));
      const items: WorkItem[] = rawTasks.map((t) => {
        const dueDate = (t.due?.date || "").slice(0, 10);
        const overdue = Boolean(dueDate && dueDate < today);
        const project = t.project_id ? projMap.get(String(t.project_id)) || "" : "";
        const dueLabel = overdue ? `OVERDUE ${dueDate}` : t.due?.string || "Today";
        const meta = [dueLabel, project].filter(Boolean).join(" · ");
        const url = t.url || `https://app.todoist.com/app/task/${t.id}`;

        return {
          id: String(t.id),
          title: t.content,
          meta,
          url,
          badge: overdue ? "OVERDUE" : t.priority === 4 ? "P1" : undefined,
          tone: overdue ? "warn" : t.priority === 4 ? "danger" : "normal",
          completable: true,
          checked: false,
          attention: overdue || t.priority === 4,
          actions: [
            {
              id: "complete",
              pluginId: "work-todoist",
              label: "Complete Task",
              args: { id: String(t.id) },
              mutating: true,
            },
            {
              id: "open",
              pluginId: "work-todoist",
              label: "Open in Todoist",
              args: { url },
              mutating: true,
            },
          ],
        };
      });

      items.sort((a, b) => {
        const oa = a.badge === "OVERDUE" ? 0 : 1;
        const ob = b.badge === "OVERDUE" ? 0 : 1;
        return oa - ob;
      });

      return {
        workLanes: [
          {
            id: "todoist",
            pluginId: "work-todoist",
            title: "TODOIST",
            subtitle: `${items.length} due`,
            priority: 20,
            items: items.slice(0, 30),
            emptyHint: "Nothing due today",
            fallbackUrl,
            collapsible: false,
          },
        ],
      };
    } catch (err) {
      return {
        workLanes: [
          {
            id: "todoist",
            pluginId: "work-todoist",
            title: "TODOIST",
            priority: 20,
            items: [],
            emptyHint: "Todoist unavailable",
            fallbackUrl,
            error: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }
  },

  actions: {
    complete: {
      id: "complete",
      description: "Mark a Todoist task as completed",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      async run(ctx, args) {
        const token = getToken(ctx.config);
        const id = String(args["id"] || "").trim();
        if (!token || !id) return { ok: false, message: "Missing Todoist token or task id" };
        const headers = { Authorization: `Bearer ${token}` };
        let resp = await fetch(`https://api.todoist.com/api/v1/tasks/${encodeURIComponent(id)}/close`, {
          method: "POST",
          headers,
          signal: AbortSignal.timeout(8000),
        });
        if (!resp.ok) {
          resp = await fetch(`https://api.todoist.com/rest/v2/tasks/${encodeURIComponent(id)}/close`, {
            method: "POST",
            headers,
            signal: AbortSignal.timeout(8000),
          });
        }
        return resp.ok
          ? { ok: true, message: `Completed Todoist task ${id}`, refresh: true }
          : { ok: false, message: `Todoist close failed (HTTP ${resp.status})` };
      },
    },
    open: {
      id: "open",
      description: "Open a Todoist task URL",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || "https://app.todoist.com/app/today"));
      },
    },
    add: {
      id: "add",
      description: "Create a new Todoist task (opt-in via [mcp] allow_actions)",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          content: { type: "string", description: "Task title" },
          due_string: { type: "string", description: "Natural language due date (e.g. 'today', 'tomorrow')" },
          priority: { type: "number", description: "1 (normal) to 4 (P1 urgent)" },
        },
        required: ["content"],
      },
      async run(ctx, args) {
        const token = getToken(ctx.config);
        const content = String(args["content"] || "").trim();
        if (!token || !content) return { ok: false, message: "Missing Todoist token or task content" };
        const body: Record<string, unknown> = { content };
        if (typeof args["due_string"] === "string" && args["due_string"].trim()) {
          body["due_string"] = args["due_string"].trim();
        }
        if (typeof args["priority"] === "number" && args["priority"] >= 1 && args["priority"] <= 4) {
          body["priority"] = Math.round(args["priority"]);
        }
        const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
        let resp = await fetch("https://api.todoist.com/api/v1/tasks", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        if (!resp.ok) {
          resp = await fetch("https://api.todoist.com/rest/v2/tasks", {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(8000),
          });
        }
        if (!resp.ok) return { ok: false, message: `Todoist create failed (HTTP ${resp.status})` };
        const created = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
        return { ok: true, message: `Created Todoist task "${content}"`, data: created, refresh: true };
      },
    },
    reschedule: {
      id: "reschedule",
      description: "Reschedule a Todoist task by due_string (e.g. 'tomorrow')",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          due_string: { type: "string" },
        },
        required: ["id", "due_string"],
      },
      async run(ctx, args) {
        const token = getToken(ctx.config);
        const id = String(args["id"] || "").trim();
        const dueString = String(args["due_string"] || "").trim();
        if (!token || !id || !dueString) {
          return { ok: false, message: "Missing Todoist token, task id, or due_string" };
        }
        const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
        const payload = JSON.stringify({ due_string: dueString });
        let resp = await fetch(`https://api.todoist.com/api/v1/tasks/${encodeURIComponent(id)}`, {
          method: "POST",
          headers,
          body: payload,
          signal: AbortSignal.timeout(8000),
        });
        if (!resp.ok) {
          resp = await fetch(`https://api.todoist.com/rest/v2/tasks/${encodeURIComponent(id)}`, {
            method: "POST",
            headers,
            body: payload,
            signal: AbortSignal.timeout(8000),
          });
        }
        return resp.ok
          ? { ok: true, message: `Rescheduled Todoist task ${id} to "${dueString}"`, refresh: true }
          : { ok: false, message: `Todoist reschedule failed (HTTP ${resp.status})` };
      },
    },
  },
});
