import {
  definePlugin,
  formatAge,
  openExternalUrl,
  safeExec,
  type WorkItem,
  type WorkLane,
  type WorkStatsSummary,
} from "@tui-bridge/sdk";

function isoUtc(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function periodStarts(now: Date): { day: Date; week: Date; month: Date } {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const dow = (day.getDay() + 6) % 7; // Monday = 0
  const week = new Date(day.getTime() - dow * 86400_000);
  const month = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  return { day, week, month };
}

async function ghApi(args: string[]): Promise<Record<string, unknown> | null> {
  const res = await safeExec("gh", ["api", ...args], { timeoutMs: 12_000 });
  if (!res.ok) return null;
  try {
    return JSON.parse(res.stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
}

let cachedStats: { at: number; scope: string; stats: WorkStatsSummary } | null = null;
const STATS_TTL_MS = 5 * 60_000;

async function resolveOwners(config: Record<string, unknown>): Promise<string[]> {
  if (Array.isArray(config["owners"]) && config["owners"].length > 0) {
    return config["owners"].map((o) => String(o).trim()).filter(Boolean);
  }
  if (typeof config["org"] === "string" && config["org"].trim()) {
    return [config["org"].trim()];
  }
  const user = await ghApi(["user"]);
  if (user && typeof user["login"] === "string" && user["login"]) {
    return [user["login"]];
  }
  return [];
}

async function collectStats(owners: string[], now: Date): Promise<WorkStatsSummary | undefined> {
  const scope = owners.map((o) => `user:${o}`).join(" ");
  const label = owners.join(", ");
  if (cachedStats && cachedStats.scope === scope && Date.now() - cachedStats.at < STATS_TTL_MS) {
    return cachedStats.stats;
  }

  const starts = periodStarts(now);
  const nowIso = isoUtc(now);
  const q = {
    dayOpened: `${scope} is:pr archived:false created:${isoUtc(starts.day)}..${nowIso}`,
    dayMerged: `${scope} is:pr archived:false is:merged merged:${isoUtc(starts.day)}..${nowIso}`,
    weekOpened: `${scope} is:pr archived:false created:${isoUtc(starts.week)}..${nowIso}`,
    weekMerged: `${scope} is:pr archived:false is:merged merged:${isoUtc(starts.week)}..${nowIso}`,
    monthOpened: `${scope} is:pr archived:false created:${isoUtc(starts.month)}..${nowIso}`,
    monthMerged: `${scope} is:pr archived:false is:merged merged:${isoUtc(starts.month)}..${nowIso}`,
    openNow: `${scope} is:pr is:open archived:false`,
    reviewNow: `${scope} is:pr is:open archived:false review-requested:@me`,
  };

  const gql = `query {\n${Object.entries(q)
    .map(([k, query]) => `  ${k}: search(query:${JSON.stringify(query)}, type:ISSUE, first:1) { issueCount }`)
    .join("\n")}\n}`;

  const [prData, dayCommits, weekCommits, monthCommits] = await Promise.all([
    ghApi(["graphql", "-f", `query=${gql}`]),
    ghApi(["--method", "GET", "search/commits", "-f", `q=${scope} committer-date:${isoUtc(starts.day)}..${nowIso} merge:false`, "-F", "per_page=1"]),
    ghApi(["--method", "GET", "search/commits", "-f", `q=${scope} committer-date:${isoUtc(starts.week)}..${nowIso} merge:false`, "-F", "per_page=1"]),
    ghApi(["--method", "GET", "search/commits", "-f", `q=${scope} committer-date:${isoUtc(starts.month)}..${nowIso} merge:false`, "-F", "per_page=1"]),
  ]);

  const data = (prData?.["data"] as Record<string, { issueCount?: number }> | undefined) ?? {};
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const commitNum = (res: Record<string, unknown> | null): number | null =>
    res && !res["incomplete_results"] ? num(res["total_count"]) : null;

  const openNow = num(data["openNow"]?.issueCount);
  const reviewNow = num(data["reviewNow"]?.issueCount);

  const stats: WorkStatsSummary = {
    scope: label,
    status: prData ? "ok" : "partial",
    rows: [
      {
        label: "PRs opened",
        today: num(data["dayOpened"]?.issueCount),
        week: num(data["weekOpened"]?.issueCount),
        month: num(data["monthOpened"]?.issueCount),
      },
      {
        label: "PRs merged",
        today: num(data["dayMerged"]?.issueCount),
        week: num(data["weekMerged"]?.issueCount),
        month: num(data["monthMerged"]?.issueCount),
      },
      {
        label: "Commits",
        today: commitNum(dayCommits),
        week: commitNum(weekCommits),
        month: commitNum(monthCommits),
      },
    ],
    badges: [
      { label: "open", value: openNow !== null ? String(openNow) : "—" },
      {
        label: "review",
        value: reviewNow !== null ? String(reviewNow) : "—",
        tone: reviewNow && reviewNow > 0 ? "warn" : "muted",
      },
    ],
  };

  cachedStats = { at: Date.now(), scope, stats };
  return stats;
}

export const githubPlugin = definePlugin({
  id: "work-github",
  name: "GitHub Activity",
  version: "0.1.0",
  description: "Today/Week/Month PR & commit velocity plus live PRs with CI status via gh CLI",
  kind: "work-source",
  scope: "account",
  pollIntervalMs: 45_000,
  configHint: "Uses existing `gh auth login`. Optional [github] owners = [\"you\", \"org\"] in config.toml",

  async detect() {
    const res = await safeExec("which", ["gh"], { timeoutMs: 1500 });
    return res.ok;
  },

  async collect(ctx) {
    const owners = await resolveOwners(ctx.config);
    const fallbackUrl = "https://github.com/pulls";
    if (owners.length === 0) {
      const lane: WorkLane = {
        id: "github",
        pluginId: "work-github",
        title: "GITHUB",
        priority: 40,
        items: [],
        emptyHint: "Run `gh auth login` or set [github].owners",
        fallbackUrl,
      };
      return { workLanes: [lane] };
    }

    const limit = typeof ctx.config["limit"] === "number" ? ctx.config["limit"] : 14;
    const scope = owners.map((o) => `user:${o}`).join(" ");
    const now = new Date(ctx.nowMs());

    const prQuery = `query {
      open: search(query: ${JSON.stringify(`${scope} is:pr is:open archived:false sort:updated-desc`)}, type: ISSUE, first: ${limit}) {
        nodes {
          ... on PullRequest {
            number
            title
            url
            isDraft
            updatedAt
            repository { name }
            author { login }
            reviewDecision
            commits(last: 1) {
              nodes {
                commit {
                  statusCheckRollup { state }
                }
              }
            }
          }
        }
      }
      merged: search(query: ${JSON.stringify(`${scope} is:pr is:merged archived:false sort:updated-desc`)}, type: ISSUE, first: 6) {
        nodes {
          ... on PullRequest {
            number
            title
            url
            mergedAt
            repository { name }
            author { login }
          }
        }
      }
    }`;

    const [stats, prResp] = await Promise.all([
      collectStats(owners, now),
      ghApi(["graphql", "-f", `query=${prQuery}`]),
    ]);

    const items: WorkItem[] = [];
    const data = prResp?.["data"] as Record<string, { nodes?: Array<Record<string, unknown>> }> | undefined;
    const openNodes = data?.["open"]?.nodes ?? [];
    const mergedNodes = data?.["merged"]?.nodes ?? [];

    for (const n of openNodes) {
      if (!n || typeof n["title"] !== "string") continue;
      const repo = String((n["repository"] as Record<string, unknown> | undefined)?.["name"] || "repo");
      const url = String(n["url"] || fallbackUrl);
      const commits = (n["commits"] as { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } } }> })?.nodes;
      const ciState = commits?.[0]?.commit?.statusCheckRollup?.state || "";
      const isFailing = ciState === "FAILURE" || ciState === "ERROR";
      const isPending = ciState === "PENDING" || ciState === "EXPECTED";
      const isDraft = n["isDraft"] === true;
      const updatedMs = Date.parse(String(n["updatedAt"] || "")) || ctx.nowMs();
      const age = formatAge(updatedMs, ctx.nowMs());

      const statusText = isFailing
        ? "CI failing"
        : isDraft
          ? "draft"
          : isPending
            ? "CI running"
            : "ready";

      items.push({
        id: `gh:open:${repo}#${String(n["number"] || "")}`,
        title: String(n["title"]),
        meta: `${repo} · ${statusText}`,
        url,
        badge: age.toUpperCase(),
        tone: isFailing ? "danger" : isDraft ? "muted" : isPending ? "warn" : "success",
        attention: isFailing,
        actions: [
          {
            id: "open",
            pluginId: "work-github",
            label: "Open PR",
            args: { url },
            mutating: true,
          },
        ],
      });
    }

    for (const n of mergedNodes) {
      if (!n || typeof n["title"] !== "string") continue;
      const repo = String((n["repository"] as Record<string, unknown> | undefined)?.["name"] || "repo");
      const url = String(n["url"] || fallbackUrl);
      const mergedMs = Date.parse(String(n["mergedAt"] || "")) || ctx.nowMs();
      items.push({
        id: `gh:merged:${repo}#${String(n["number"] || "")}`,
        title: String(n["title"]),
        meta: `${repo} · merged`,
        url,
        badge: formatAge(mergedMs, ctx.nowMs()).toUpperCase(),
        tone: "muted",
        actions: [
          {
            id: "open",
            pluginId: "work-github",
            label: "Open PR",
            args: { url },
            mutating: true,
          },
        ],
      });
    }

    const lane: WorkLane = {
      id: "github",
      pluginId: "work-github",
      title: "GITHUB",
      subtitle: owners.join(", "),
      priority: 40,
      items: items.slice(0, 20),
      stats,
      emptyHint: "No recent pull requests",
      fallbackUrl,
      error: !prResp && !stats ? "gh CLI failed — check `gh auth status`" : undefined,
    };

    return { workLanes: [lane] };
  },

  actions: {
    open: {
      id: "open",
      description: "Open a GitHub PR or search URL",
      mutating: true,
      inputSchema: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
      async run(_ctx, args) {
        return openExternalUrl(String(args["url"] || "https://github.com"));
      },
    },
  },

  mcpTools: [
    {
      name: "pr_checks",
      description:
        "Inspect a GitHub pull request's CI checks, merge state, review decision, and failing check details via gh CLI",
      readOnly: true,
      inputSchema: {
        type: "object",
        properties: {
          repo: {
            type: "string",
            description: "Repository in owner/repo format (or repo name if under your configured owners)",
          },
          pr: {
            type: "number",
            description: "Pull request number",
          },
        },
        required: ["repo", "pr"],
      },
      async run(ctx, args) {
        let repo = String(args["repo"] || "").trim();
        const prNum = Number(args["pr"]);
        if (!repo || !Number.isFinite(prNum) || prNum <= 0) {
          return { ok: false, error: "Provide valid repo (owner/repo) and pr (number)." };
        }
        if (!/^[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9_.-]+)?$/.test(repo)) {
          return { ok: false, error: "Invalid repo name format." };
        }
        if (!repo.includes("/")) {
          const owners = await resolveOwners(ctx.config);
          if (owners[0]) repo = `${owners[0]}/${repo}`;
        }

        const viewRes = await safeExec(
          "gh",
          [
            "pr",
            "view",
            String(prNum),
            "-R",
            repo,
            "--json",
            "number,title,state,isDraft,url,headRefName,baseRefName,mergeable,reviewDecision,author,statusCheckRollup",
          ],
          { timeoutMs: 10_000 },
        );
        if (!viewRes.ok) {
          return { ok: false, repo, pr: prNum, error: viewRes.stderr.trim() || "gh pr view failed" };
        }

        let prData: Record<string, unknown>;
        try {
          prData = JSON.parse(viewRes.stdout) as Record<string, unknown>;
        } catch {
          return { ok: false, repo, pr: prNum, error: "Failed to parse gh pr view JSON" };
        }

        const rollup = Array.isArray(prData["statusCheckRollup"])
          ? (prData["statusCheckRollup"] as Array<Record<string, unknown>>)
          : [];
        const checks = rollup.map((c) => {
          const conclusion = String(c["conclusion"] || c["state"] || c["status"] || "UNKNOWN");
          const detailsUrl = String(c["detailsUrl"] || c["targetUrl"] || "");
          return {
            name: String(c["name"] || c["context"] || "check"),
            workflow: typeof c["workflowName"] === "string" ? c["workflowName"] : undefined,
            status: String(c["status"] || ""),
            conclusion,
            detailsUrl: detailsUrl || undefined,
          };
        });

        const failing = checks.filter((c) =>
          /FAIL|ERROR|TIMED_OUT|CANCELLED|ACTION_REQUIRED/i.test(c.conclusion),
        );

        // Try fetching a concise failed-log snippet for the first failing GitHub Actions run
        let failedLogSnippet: string | undefined;
        const firstRunUrl = failing.find((c) => c.detailsUrl && /\/actions\/runs\/(\d+)/.test(c.detailsUrl))?.detailsUrl;
        const runMatch = firstRunUrl ? /\/actions\/runs\/(\d+)/.exec(firstRunUrl) : null;
        if (runMatch?.[1]) {
          const logRes = await safeExec(
            "gh",
            ["run", "view", runMatch[1], "-R", repo, "--log-failed"],
            { timeoutMs: 8000, maxBuffer: 2 * 1024 * 1024 },
          );
          if (logRes.ok && logRes.stdout.trim()) {
            failedLogSnippet = logRes.stdout
              .split(/\r?\n/)
              .filter(Boolean)
              .slice(-35)
              .join("\n")
              .slice(-4000);
          }
        }

        return {
          ok: true,
          repo,
          pr: prNum,
          title: prData["title"],
          state: prData["state"],
          isDraft: prData["isDraft"],
          url: prData["url"],
          branch: `${String(prData["headRefName"] || "")} -> ${String(prData["baseRefName"] || "")}`,
          mergeable: prData["mergeable"],
          reviewDecision: prData["reviewDecision"],
          summary: {
            total: checks.length,
            failing: failing.length,
          },
          failingChecks: failing,
          checks,
          ...(failedLogSnippet ? { failedLogSnippet } : {}),
        };
      },
    },
  ],
});
