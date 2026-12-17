import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildChoiceReplyPayload,
  buildPlanReplyPayload,
  definePlugin,
  formatAge,
  formatCompactNumber,
  parseBoardBlocks,
  parseBoardFilterQuery,
  parseToml,
  verifyPlugin,
} from "../src/index.ts";
import { loadConfig } from "../src/config.ts";

describe("@tui-bridge/sdk", () => {
  it("parses TOML sections, arrays, booleans, numbers, and [[array-of-tables]]", () => {
    const raw = `
# comment
[daemon]
role = "hub"
port = 7742
enabled = true

[mcp]
allow_actions = ["work-todoist:complete", "agents-herdr:focus"]

[[calendar]]
label = "Work"
ics = "https://example.com/a.ics"

[[calendar]]
label = "Personal"
ics = "https://example.com/b.ics"
`;
    const parsed = parseToml(raw);
    assert.deepEqual(parsed["daemon"], { role: "hub", port: 7742, enabled: true });
    assert.deepEqual(parsed["mcp"], {
      allow_actions: ["work-todoist:complete", "agents-herdr:focus"],
    });
    assert.equal(Array.isArray(parsed["calendar"]), true);
    assert.equal((parsed["calendar"] as unknown[]).length, 2);
  });

  it("verifies valid and invalid plugin manifests", async () => {
    const plugin = definePlugin({
      id: "sample-widget",
      name: "Sample Widget",
      version: "0.1.0",
      description: "Test plugin",
      kind: "work-source",
      scope: "account",
      pollIntervalMs: 10_000,
      collect: () => ({
        workLanes: [
          {
            id: "sample",
            pluginId: "sample-widget",
            title: "SAMPLE",
            priority: 50,
            items: [{ id: "1", title: "Hello", meta: "now" }],
            emptyHint: "Empty",
          },
        ],
      }),
    });

    const cfg = loadConfig("/nonexistent/config.toml");
    const report = await verifyPlugin(plugin, {
      host: "test-host",
      machineId: "test-id",
      config: {},
      globalConfig: cfg,
      cacheDir: "/tmp",
      stateDir: "/tmp",
      nowMs: () => 1_700_000_000_000,
      log: () => {},
    });

    assert.equal(report.ok, true);
    assert.equal(report.detected, true);
    assert.equal(report.summary.workLanes, 1);
  });

  it("formats compact numbers and relative ages", () => {
    assert.equal(formatCompactNumber(1_760_000_000), "1.76B");
    assert.equal(formatCompactNumber(35_450_000), "35.45M");
    assert.equal(formatCompactNumber(1_500), "1.5K");
    const now = 1_700_000_000_000;
    assert.equal(formatAge(now - 20_000, now), "NOW");
    assert.equal(formatAge(now - 5 * 60_000, now), "5m");
    assert.equal(formatAge(now - 3 * 3600_000, now), "3h");
  });

  it("loads [ui], [[tabs]], plugin placement overrides, and [themes.<name>] from config.toml", () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-sdk-cfg-"));
    try {
      const cfgPath = join(dir, "config.toml");
      writeFileSync(
        cfgPath,
        `
[ui]
theme = "catppuccin"
cmd_mode = "split"
usage_window = "30d"
default_tab = "ops"
show_sub_agents = true

[[tabs]]
id = "ops"
label = "OPS"
plugins = ["work-github", "usage", "desk-docker"]
layout = "columns"
columns = 3
exclusive = true

[http-health]
urls = ["https://example.com/health"]
tab = "infra"
priority = 12

[plugins.placement.work-todoist]
priority = 5
hidden = false

[themes.catppuccin]
label = "Catppuccin Mocha"
base = "obsidian"
bg = "#1e1e2e"
panel = "#181825"
blue = "#89b4fa"
teal = "#94e2d5"
`,
        "utf8",
      );
      const cfg = loadConfig(cfgPath);
      assert.equal(cfg.ui.theme, "catppuccin");
      assert.equal(cfg.ui.cmdMode, "split");
      assert.equal(cfg.ui.usageWindow, "30d");
      assert.equal(cfg.ui.defaultTab, "ops");
      assert.equal(cfg.ui.showSubAgents, true);
      assert.equal(cfg.ui.tabs.length, 1);
      assert.equal(cfg.ui.tabs[0]?.id, "ops");
      assert.deepEqual(cfg.ui.tabs[0]?.plugins, ["work-github", "usage-aggregator", "desk-docker"]);
      assert.equal(cfg.ui.tabs[0]?.exclusive, true);
      assert.equal(cfg.ui.placement["http-health"]?.tab, "infra");
      assert.equal(cfg.ui.placement["http-health"]?.priority, 12);
      assert.equal(cfg.ui.placement["work-todoist"]?.priority, 5);
      assert.equal(cfg.ui.themes["catppuccin"]?.bg, "#1e1e2e");
      assert.equal(cfg.ui.themes["catppuccin"]?.blue, "#89b4fa");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads watcher secrets from sibling env file and parses signing mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-sdk-env-"));
    try {
      const cfgPath = join(dir, "config.toml");
      writeFileSync(
        join(dir, "env"),
        `# Board webhook secrets\nTEST_GROK_WHSEC="whsec_dGVzdGtleQ=="\n`,
        "utf8",
      );
      writeFileSync(
        cfgPath,
        `
[[board.watchers]]
name = "grok-test"
mention = "@grok-bot"
actors = ["alice", "bob"]
target_kind = "webhook"
target = "https://example.com/hook"
signing = "standard-webhooks"
auth_token_env = "TEST_GROK_WHSEC"

[[board.watchers]]
name = "human-singular"
actor = "alice"
participants = ["devin", "devin-bot"]
assignees = ["devin", "devin-bot"]
ignore_mentions = ["@devin"]
target_kind = "attention"
target = "cmd"
`,
        "utf8",
      );
      const cfg = loadConfig(cfgPath);
      assert.equal(cfg.board?.watchers?.length, 2);
      assert.equal(cfg.board?.watchers?.[0]?.signing, "standard-webhooks");
      assert.equal(cfg.board?.watchers?.[0]?.authToken, "whsec_dGVzdGtleQ==");
      assert.deepEqual(cfg.board?.watchers?.[0]?.actors, ["alice", "bob"]);
      assert.deepEqual(cfg.board?.watchers?.[1]?.actors, ["alice"]);
      assert.deepEqual(cfg.board?.watchers?.[1]?.participants, ["devin", "devin-bot"]);
      assert.deepEqual(cfg.board?.watchers?.[1]?.assignees, ["devin", "devin-bot"]);
      assert.deepEqual(cfg.board?.watchers?.[1]?.ignoreMentions, ["@devin"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses structured Board filter queries with qualifiers, labels, and free text", () => {
    const parsed = parseBoardFilterQuery(
      `#dev/api from:alice to:codex by:devin status:active kind:task label:priority=p0|p1 repo=* "oauth callback" timeout`,
    );
    assert.equal(parsed.channel, "dev/api");
    assert.equal(parsed.author, "alice");
    assert.equal(parsed.assignee, "codex");
    assert.equal(parsed.participant, "devin");
    assert.equal(parsed.status, "active");
    assert.equal(parsed.kind, "task");
    assert.deepEqual(parsed.labels, { priority: "p0|p1", repo: "*" });
    assert.equal(parsed.q, "oauth callback timeout");

    const shorthand = parseBoardFilterQuery(`is:proposal is:held ch:lounge`);
    assert.equal(shorthand.kind, "proposal");
    assert.equal(shorthand.status, "held");
    assert.equal(shorthand.channel, "lounge");
    assert.equal(shorthand.q, undefined);
  });

  it("parses [board.mirror] config defaults and overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-sdk-mirror-"));
    try {
      const defPath = join(dir, "default.toml");
      writeFileSync(defPath, `[board]\nbackend = "sqlite"\n`, "utf8");
      const defCfg = loadConfig(defPath);
      assert.deepEqual(defCfg.board?.mirror, {
        enabled: true,
        minIntervalSec: 600,
        maxChars: 600,
      });

      const customPath = join(dir, "custom.toml");
      writeFileSync(
        customPath,
        `[board.mirror]\nenabled = false\nmin_interval_sec = 120\nmax_chars = 350\n`,
        "utf8",
      );
      const customCfg = loadConfig(customPath);
      assert.deepEqual(customCfg.board?.mirror, {
        enabled: false,
        minIntervalSec: 120,
        maxChars: 350,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores a leftover [board.thymer] section from older configs", () => {
    const dir = mkdtempSync(join(tmpdir(), "tui-bridge-sdk-legacy-"));
    try {
      const path = join(dir, "legacy.toml");
      writeFileSync(
        path,
        '[board]\nbackend = "sqlite"\n\n[board.thymer]\nenabled = true\nmcp_url = "http://127.0.0.1:13100/mcp"\n',
        "utf8",
      );
      const cfg = loadConfig(path);
      assert.equal(cfg.board?.backend, "sqlite");
      assert.equal(cfg.board?.enabled, true);
      assert.equal("thymer" in (cfg.board ?? {}), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses :::plan, :::choice (with images), :::review, :::run, and :::secret blocks cleanly", () => {
    const body = [
      "Ready for your look.",
      "",
      ":::plan",
      "title: Two-way Board session delivery",
      "version: 2",
      "- [x] Sync session_link labels to XOR",
      "- [ ] Forward replies into T3 threads",
      ":::",
      "",
      ":::choice",
      "prompt: Pick Orc silhouette",
      "- id: a | label: Variant A | image: https://example.com/a.jpg | desc: Heavy armor",
      "- id: b | label: Variant B | image: https://example.com/b.jpg | desc: Scout silhouette",
      ":::",
      "",
      ":::review",
      "title: Guided Review PR #210",
      "url: https://systemofreason.com/pages/review-210",
      "base: 4880988",
      "head: e1d7b47",
      "- 1. Lock and outbox",
      "- 2. Full ID reconcile",
      ":::",
      "",
      ":::run",
      "title: Run suite",
      "folder: /repos/tui-bridge",
      "uses: VERCEL_TOKEN, $XOR_API_KEY",
      "```bash",
      "pnpm test",
      "```",
      ":::",
      "",
      ":::secret",
      "name: `XOR_API_KEY`",
      "where: https://systemofreason.com/account",
      "Needed for Board sync",
      ":::",
    ].join("\n");

    const parsed = parseBoardBlocks(body);
    assert.equal(parsed.prose, "Ready for your look.");
    assert.equal(parsed.blocks.length, 5);

    const [plan, choice, review, run, secret] = parsed.blocks;
    assert.equal(plan?.kind, "plan");
    if (plan?.kind === "plan") {
      assert.equal(plan.title, "Two-way Board session delivery");
      assert.equal(plan.version, 2);
      assert.equal(plan.items.length, 2);
      assert.equal(plan.items[0]?.checked, true);
      const reply = buildPlanReplyPayload(plan, "approve");
      assert.match(reply.body, /Approved plan/);
      assert.equal((reply.data["blockResponse"] as { action: string }).action, "approve");
    }

    assert.equal(choice?.kind, "choice");
    if (choice?.kind === "choice") {
      assert.equal(choice.prompt, "Pick Orc silhouette");
      assert.equal(choice.options.length, 2);
      assert.equal(choice.options[0]?.image, "https://example.com/a.jpg");
      const pick = buildChoiceReplyPayload(choice, [choice.options[1]!]);
      assert.match(pick.body, /Variant B/);
      assert.deepEqual((pick.data["blockResponse"] as { selected: string[] }).selected, ["b"]);
    }

    assert.equal(review?.kind, "review");
    if (review?.kind === "review") {
      assert.equal(review.url, "https://systemofreason.com/pages/review-210");
      assert.equal(review.sections.length, 2);
    }

    assert.equal(run?.kind, "run");
    if (run?.kind === "run") {
      assert.deepEqual(run.uses, ["VERCEL_TOKEN", "XOR_API_KEY"]);
      assert.equal(run.command, "pnpm test");
    }

    assert.equal(secret?.kind, "secret");
    if (secret?.kind === "secret") {
      assert.equal(secret.name, "XOR_API_KEY");
      assert.equal(secret.where, "https://systemofreason.com/account");
    }

    // Unclosed fence degrades cleanly to plain prose
    const unclosed = parseBoardBlocks(":::plan\ntitle: Oops\n- step 1");
    assert.equal(unclosed.blocks.length, 0);
    assert.match(unclosed.prose, /title: Oops/);
  });

  it("parses :::result proof blocks and :::finding verifier blocks gracefully", () => {
    const body = [
      "Both webhook retry fixes are verified. No action needed.",
      "",
      ":::result",
      "category: code",
      "title: Webhook retry cap verified",
      "repo: acme-api",
      "branch: fix/webhook-dlq",
      "sha: 8f31c9a",
      "url: https://github.com/example/acme-api/pull/42",
      "- [x] pnpm typecheck (exit 0)",
      "- PASS: pnpm test (214/214)",
      ":::",
      "",
      ":::finding",
      "severity: blocking",
      "title: Missing migration rollback script",
      "evidence: db/migrations/0042.sql",
      "Down migration is empty; add DROP INDEX before merging.",
      ":::",
    ].join("\n");

    const parsed = parseBoardBlocks(body);
    assert.equal(parsed.prose, "Both webhook retry fixes are verified. No action needed.");
    assert.equal(parsed.blocks.length, 2);

    const res = parsed.blocks[0];
    assert.equal(res?.kind, "result");
    if (res?.kind === "result") {
      assert.equal(res.status, "verified");
      assert.equal(res.category, "code");
      assert.equal(res.repo, "acme-api");
      assert.equal(res.branch, "fix/webhook-dlq");
      assert.equal(res.sha, "8f31c9a");
      assert.equal(res.url, "https://github.com/example/acme-api/pull/42");
      assert.equal(res.checks.length, 2);
      assert.equal(res.checks[0]?.ok, true);
      assert.equal(res.checks[1]?.ok, true);
    }

    const finding = parsed.blocks[1];
    assert.equal(finding?.kind, "finding");
    if (finding?.kind === "finding") {
      assert.equal(finding.severity, "blocking");
      assert.equal(finding.blocking, true);
      assert.equal(finding.title, "Missing migration rollback script");
      assert.equal(finding.evidence, "db/migrations/0042.sql");
      assert.match(finding.detail || "", /DROP INDEX/);
    }

    // Failing check ALWAYS forces failed status even if header claims status: verified!
    const dishonest = parseBoardBlocks(":::result\nstatus: verified\n- PASS: lint\n- FAIL: unit tests (exit 1)\n:::");
    assert.equal(dishonest.blocks[0]?.kind, "result");
    if (dishonest.blocks[0]?.kind === "result") {
      assert.equal(dishonest.blocks[0].status, "failed");
    }

    // Empty :::result with no checks defaults to pending (never fake verified)
    const emptyRes = parseBoardBlocks(":::result\ntitle: Draft\n:::");
    assert.equal(emptyRes.blocks[0]?.kind, "result");
    if (emptyRes.blocks[0]?.kind === "result") {
      assert.equal(emptyRes.blocks[0].status, "pending");
    }

    // Preserves documented ops/outcome fields (target, probe, artifact_url, criteria_met)
    const opsRes = parseBoardBlocks(
      ":::result\ncategory: ops\ntarget: acme-api\nprobe: HTTP 200\nartifact_url: https://example.test/report\ncriteria_met: P99 < 200ms\n- [x] probe ok\n:::",
    );
    if (opsRes.blocks[0]?.kind === "result") {
      assert.equal(opsRes.blocks[0].target, "acme-api");
      assert.equal(opsRes.blocks[0].probe, "HTTP 200");
      assert.equal(opsRes.blocks[0].url, "https://example.test/report");
      assert.equal(opsRes.blocks[0].criteriaMet, "P99 < 200ms");
      assert.equal(opsRes.blocks[0].status, "verified");
    }

    // :::steer block parses directive, checkpoint, and budget_min
    const steerParsed = parseBoardBlocks(
      ":::steer\ndirective: Narrow scope to webhook retries only\ncheckpoint: 3\nbudget_min: 15\n:::",
    );
    assert.equal(steerParsed.blocks[0]?.kind, "steer");
    if (steerParsed.blocks[0]?.kind === "steer") {
      assert.equal(steerParsed.blocks[0].directive, "Narrow scope to webhook retries only");
      assert.equal(steerParsed.blocks[0].checkpoint, 3);
      assert.equal(steerParsed.blocks[0].budgetMin, 15);
    }
  });
});
