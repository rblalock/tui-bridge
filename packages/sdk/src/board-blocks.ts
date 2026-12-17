/**
 * Graceful-degradation parser for structured interactive Board message blocks:
 * `:::plan`, `:::choice` (including image comparisons), `:::review` (Guided Reviews),
 * `:::run`, `:::secret`, `:::result` (verifiable proof), and `:::finding` (verifier findings).
 *
 * Plain messages without `:::` fences return `blocks: []` and preserve full body verbatim.
 */

export interface BoardPlanItem {
  text: string;
  checked: boolean;
}

export interface BoardPlanBlock {
  kind: "plan";
  title: string;
  version: number;
  status: "waiting" | "approved" | "changes_requested";
  items: BoardPlanItem[];
  rawBody: string;
}

export interface BoardChoiceOption {
  id: string;
  label: string;
  description?: string;
  image?: string;
}

export interface BoardChoiceBlock {
  kind: "choice";
  prompt: string;
  multi: boolean;
  options: BoardChoiceOption[];
}

export interface BoardReviewBlock {
  kind: "review";
  title: string;
  url?: string;
  base?: string;
  head?: string;
  sections: string[];
}

export interface BoardRunBlock {
  kind: "run";
  title: string;
  folder?: string;
  uses: string[];
  command: string;
  why?: string;
}

export interface BoardSecretBlock {
  kind: "secret";
  name: string;
  where?: string;
  why?: string;
}

export interface BoardResultCheck {
  label: string;
  ok: boolean;
  detail?: string;
}

export interface BoardResultBlock {
  kind: "result";
  status: "verified" | "pending" | "failed";
  category?: "code" | "ops" | "outcome";
  title?: string;
  repo?: string;
  branch?: string;
  sha?: string;
  target?: string;
  probe?: string;
  criteriaMet?: string;
  url?: string;
  checks: BoardResultCheck[];
  summary?: string;
}

export interface BoardFindingBlock {
  kind: "finding";
  severity: "blocking" | "warning" | "info";
  blocking: boolean;
  title: string;
  evidence?: string;
  detail?: string;
}

export interface BoardSteerBlock {
  kind: "steer";
  directive: string;
  checkpoint?: number;
  budgetMin?: number;
}

export type BoardInteractiveBlock =
  | BoardPlanBlock
  | BoardChoiceBlock
  | BoardReviewBlock
  | BoardRunBlock
  | BoardSecretBlock
  | BoardResultBlock
  | BoardFindingBlock
  | BoardSteerBlock;

export interface ParsedBoardMessage {
  /** Plain prose segments outside structured blocks, trimmed. */
  prose: string;
  /** Structured interactive blocks in order of appearance. */
  blocks: BoardInteractiveBlock[];
}

const BLOCK_START_RE = /^:::(plan|choice|review|run|secret|result|finding|steer)\s*$/i;
const BLOCK_END_RE = /^:::\s*$/;

function parseKvHeader(lines: string[]): { headers: Record<string, string>; rest: string[] } {
  const headers: Record<string, string> = {};
  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx]!.trim();
    if (!line) {
      idx++;
      continue;
    }
    if (line.startsWith("-") || line.startsWith("*") || line.startsWith("```") || /^\d+\.\s/.test(line)) {
      break;
    }
    const m = /^([a-zA-Z_][a-zA-Z0-9_-]{0,31})\s*:\s*(.*)$/.exec(line);
    if (!m) break;
    headers[m[1]!.toLowerCase()] = m[2]!.trim();
    idx++;
  }
  return { headers, rest: lines.slice(idx) };
}

function parsePlanBlock(lines: string[]): BoardPlanBlock {
  const { headers, rest } = parseKvHeader(lines);
  const title = headers["title"] || "Proposed Plan";
  const versionRaw = Number(headers["version"] ?? 1);
  const version = Number.isFinite(versionRaw) && versionRaw >= 1 ? Math.floor(versionRaw) : 1;
  const rawStatus = (headers["status"] || "waiting").toLowerCase();
  const status: BoardPlanBlock["status"] =
    rawStatus === "approved"
      ? "approved"
      : rawStatus === "changes_requested" || rawStatus === "changes"
        ? "changes_requested"
        : "waiting";

  const items: BoardPlanItem[] = [];
  for (const raw of rest) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const chk = /^[-*]\s+\[([ xX])\]\s+(.+)$/.exec(trimmed);
    if (chk) {
      items.push({ checked: chk[1]!.toLowerCase() === "x", text: chk[2]!.trim() });
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(trimmed) || /^\d+\.\s+(.+)$/.exec(trimmed);
    if (bullet) {
      items.push({ checked: false, text: bullet[1]!.trim() });
    }
  }
  return {
    kind: "plan",
    title,
    version,
    status,
    items,
    rawBody: rest.join("\n").trim(),
  };
}

function parseChoiceOptionLine(raw: string, fallbackIndex: number): BoardChoiceOption | null {
  const trimmed = raw.trim();
  const bullet = /^[-*]\s+(.+)$/.exec(trimmed) || /^\d+\.\s+(.+)$/.exec(trimmed);
  if (!bullet) return null;
  const content = bullet[1]!.trim();
  if (!content) return null;

  // Pipe-delimited kv form: `id: a | label: Variant A | image: https://... | desc: ...`
  if (content.includes("|") && /\b(?:id|label|image|desc|description)\s*:/i.test(content)) {
    const kv: Record<string, string> = {};
    const parts = content.split("|").map((p) => p.trim()).filter(Boolean);
    const bare: string[] = [];
    for (const part of parts) {
      const m = /^(id|label|image|img|desc|description)\s*:\s*(.+)$/i.exec(part);
      if (m) {
        kv[m[1]!.toLowerCase()] = m[2]!.trim();
      } else {
        bare.push(part);
      }
    }
    const label = kv["label"] || bare[0] || kv["id"] || `Option ${fallbackIndex}`;
    const id = kv["id"] || String(fallbackIndex);
    return {
      id,
      label,
      ...(kv["desc"] || kv["description"] ? { description: kv["desc"] || kv["description"] } : {}),
      ...(kv["image"] || kv["img"] ? { image: kv["image"] || kv["img"] } : {}),
    };
  }

  // Bracketed shorthand: `[a] Variant A — description`
  const bracket = /^\[([a-zA-Z0-9_-]{1,24})\]\s+(.+)$/.exec(content);
  if (bracket) {
    return { id: bracket[1]!, label: bracket[2]!.trim() };
  }

  return { id: String(fallbackIndex), label: content };
}

function parseChoiceBlock(lines: string[]): BoardChoiceBlock {
  const { headers, rest } = parseKvHeader(lines);
  const prompt = headers["prompt"] || headers["title"] || "Decision needed";
  const multi = /^(true|yes|1)$/i.test(headers["multi"] || "");
  const options: BoardChoiceOption[] = [];
  for (const line of rest) {
    const opt = parseChoiceOptionLine(line, options.length + 1);
    if (opt) options.push(opt);
  }
  return { kind: "choice", prompt, multi, options };
}

function parseReviewBlock(lines: string[]): BoardReviewBlock {
  const { headers, rest } = parseKvHeader(lines);
  const sections: string[] = [];
  for (const raw of rest) {
    const trimmed = raw.trim();
    const m = /^[-*]\s+(.+)$/.exec(trimmed) || /^\d+\.\s+(.+)$/.exec(trimmed);
    if (m) sections.push(m[1]!.trim());
  }
  return {
    kind: "review",
    title: headers["title"] || "Guided Review",
    ...(headers["url"] ? { url: headers["url"] } : {}),
    ...(headers["base"] ? { base: headers["base"] } : {}),
    ...(headers["head"] ? { head: headers["head"] } : {}),
    sections,
  };
}

function parseRunBlock(lines: string[]): BoardRunBlock {
  const { headers, rest } = parseKvHeader(lines);
  const usesRaw = headers["uses"] || "";
  const uses = usesRaw
    .split(/[\s,;|]+/)
    .map((s) => s.replace(/^[`$"{]+|[`"$}.]+$/g, "").trim())
    .filter((s) => /^[A-Z][A-Z0-9_]{1,63}$/.test(s));

  let inFence = false;
  const cmdLines: string[] = [];
  const whyLines: string[] = [];
  for (const raw of rest) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      cmdLines.push(raw);
    } else if (trimmed) {
      whyLines.push(trimmed);
    }
  }
  return {
    kind: "run",
    title: headers["title"] || "Run command",
    ...(headers["folder"] ? { folder: headers["folder"] } : {}),
    uses,
    command: cmdLines.join("\n").trim(),
    ...(whyLines.length > 0 ? { why: whyLines.join(" ") } : {}),
  };
}

function parseSecretBlock(lines: string[]): BoardSecretBlock {
  const { headers, rest } = parseKvHeader(lines);
  const rawName = (headers["name"] || rest[0]?.trim() || "").replace(/^[`$]+|[`$]+$/g, "");
  const whyLines = headers["name"] ? rest : rest.slice(1);
  const why = whyLines.map((l) => l.trim()).filter(Boolean).join(" ");
  return {
    kind: "secret",
    name: rawName || "SECRET",
    ...(headers["where"] ? { where: headers["where"] } : {}),
    ...(why ? { why } : {}),
  };
}

function parseResultBlock(lines: string[]): BoardResultBlock {
  const { headers, rest } = parseKvHeader(lines);
  const checks: BoardResultCheck[] = [];
  const summaryLines: string[] = [];

  for (const raw of rest) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const chk = /^[-*]\s+\[([ xX!])\]\s+(.+)$/.exec(trimmed);
    if (chk) {
      checks.push({ ok: chk[1]!.toLowerCase() === "x", label: chk[2]!.trim() });
      continue;
    }
    const verdict = /^[-*]\s+(PASS|OK|FAIL|FAILED|ERROR)\s*[:\-–—]?\s+(.+)$/i.exec(trimmed);
    if (verdict) {
      const ok = /^(pass|ok)$/i.test(verdict[1]!);
      checks.push({ ok, label: verdict[2]!.trim() });
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(trimmed);
    if (bullet) {
      const text = bullet[1]!.trim();
      const failed = /\b(fail|failed|exit\s+[1-9]\d*|error)\b/i.test(text);
      checks.push({ ok: !failed, label: text });
      continue;
    }
    summaryLines.push(trimmed);
  }

  const rawStatus = (headers["status"] || "").toLowerCase();
  const hasFailedCheck = checks.some((c) => !c.ok);
  const allChecksPassed = checks.length > 0 && checks.every((c) => c.ok);
  let status: BoardResultBlock["status"];
  if (hasFailedCheck || rawStatus === "failed" || rawStatus === "fail" || rawStatus === "error") {
    status = "failed";
  } else if (rawStatus === "pending" || rawStatus === "unverified" || rawStatus === "verifying") {
    status = "pending";
  } else if (
    allChecksPassed ||
    rawStatus === "verified" ||
    rawStatus === "passed" ||
    rawStatus === "pass" ||
    rawStatus === "ok"
  ) {
    status = "verified";
  } else {
    status = "pending";
  }

  const rawCategory = (headers["category"] || headers["kind"] || headers["type"] || "").toLowerCase();
  const category: BoardResultBlock["category"] =
    rawCategory === "code" || rawCategory === "ops" || rawCategory === "outcome" ? rawCategory : undefined;
  const summary = [headers["summary"], ...summaryLines].filter(Boolean).join(" ").trim();
  const resolvedUrl =
    headers["url"] || headers["pr"] || headers["diff_or_pr"] || headers["artifact_url"] || headers["artifact"];

  return {
    kind: "result",
    status,
    ...(category ? { category } : {}),
    ...(headers["title"] ? { title: headers["title"] } : {}),
    ...(headers["repo"] ? { repo: headers["repo"] } : {}),
    ...(headers["branch"] ? { branch: headers["branch"] } : {}),
    ...(headers["sha"] || headers["head_sha"] ? { sha: headers["sha"] || headers["head_sha"] } : {}),
    ...(headers["target"] ? { target: headers["target"] } : {}),
    ...(headers["probe"] ? { probe: headers["probe"] } : {}),
    ...(headers["criteria_met"] ? { criteriaMet: headers["criteria_met"] } : {}),
    ...(resolvedUrl ? { url: resolvedUrl } : {}),
    checks,
    ...(summary ? { summary } : {}),
  };
}

function parseFindingBlock(lines: string[]): BoardFindingBlock {
  const { headers, rest } = parseKvHeader(lines);
  const rawSeverity = (headers["severity"] || "").toLowerCase();
  const explicitBlocking = headers["blocking"] ? /^(true|yes|1)$/i.test(headers["blocking"]) : undefined;
  const severity: BoardFindingBlock["severity"] =
    rawSeverity === "blocking" || rawSeverity === "critical" || rawSeverity === "high"
      ? "blocking"
      : rawSeverity === "warning" || rawSeverity === "warn" || rawSeverity === "medium"
        ? "warning"
        : rawSeverity === "info" || rawSeverity === "low" || rawSeverity === "nit"
          ? "info"
          : explicitBlocking
            ? "blocking"
            : "warning";
  const blocking = explicitBlocking ?? severity === "blocking";
  const detail = rest.map((l) => l.trim()).filter(Boolean).join("\n");
  return {
    kind: "finding",
    severity,
    blocking,
    title: headers["title"] || detail.split("\n")[0] || "Verification finding",
    ...(headers["evidence"] || headers["url"] ? { evidence: headers["evidence"] || headers["url"] } : {}),
    ...(detail && detail !== headers["title"] ? { detail } : {}),
  };
}

function parseSteerBlock(lines: string[]): BoardSteerBlock {
  const { headers, rest } = parseKvHeader(lines);
  const bodyDirective = rest.map((l) => l.trim()).filter(Boolean).join(" ");
  const directive = headers["directive"] || headers["message"] || bodyDirective || "Adjust execution scope";
  const cpRaw = Number(headers["checkpoint"]);
  const budgetRaw = Number(headers["budget_min"] ?? headers["budget"]);
  return {
    kind: "steer",
    directive,
    ...(Number.isFinite(cpRaw) && cpRaw >= 0 ? { checkpoint: Math.floor(cpRaw) } : {}),
    ...(Number.isFinite(budgetRaw) && budgetRaw > 0 ? { budgetMin: Math.floor(budgetRaw) } : {}),
  };
}

/**
 * Parses `:::plan`, `:::choice`, `:::review`, `:::run`, and `:::secret` blocks out of a Board message body.
 * Unclosed blocks fall back cleanly to plain prose.
 */
export function parseBoardBlocks(body: string): ParsedBoardMessage {
  if (!body || !body.includes(":::")) {
    return { prose: body.trim(), blocks: [] };
  }

  const lines = body.split(/\r?\n/);
  const proseLines: string[] = [];
  const blocks: BoardInteractiveBlock[] = [];

  let i = 0;
  let inOuterCodeFence = false;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().startsWith("```")) {
      inOuterCodeFence = !inOuterCodeFence;
      proseLines.push(line);
      i++;
      continue;
    }
    if (!inOuterCodeFence) {
      const startMatch = BLOCK_START_RE.exec(line.trim());
      if (startMatch) {
        const kind = startMatch[1]!.toLowerCase() as BoardInteractiveBlock["kind"];
        const innerLines: string[] = [];
        let j = i + 1;
        let innerFence = false;
        let closed = false;
        while (j < lines.length) {
          const cur = lines[j]!;
          if (cur.trim().startsWith("```")) {
            innerFence = !innerFence;
            innerLines.push(cur);
            j++;
            continue;
          }
          if (!innerFence && BLOCK_END_RE.test(cur.trim())) {
            closed = true;
            j++;
            break;
          }
          innerLines.push(cur);
          j++;
        }
        if (closed) {
          if (kind === "plan") blocks.push(parsePlanBlock(innerLines));
          else if (kind === "choice") blocks.push(parseChoiceBlock(innerLines));
          else if (kind === "review") blocks.push(parseReviewBlock(innerLines));
          else if (kind === "run") blocks.push(parseRunBlock(innerLines));
          else if (kind === "secret") blocks.push(parseSecretBlock(innerLines));
          else if (kind === "result") blocks.push(parseResultBlock(innerLines));
          else if (kind === "finding") blocks.push(parseFindingBlock(innerLines));
          else if (kind === "steer") blocks.push(parseSteerBlock(innerLines));
          i = j;
          continue;
        }
      }
    }
    proseLines.push(line);
    i++;
  }

  return {
    prose: proseLines.join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    blocks,
  };
}

/**
 * Formats a concise human-readable reply body + structured `data.blockResponse` payload
 * when answering a `:::plan` or `:::choice` block from TUI or web clients.
 */
export function buildPlanReplyPayload(
  block: BoardPlanBlock,
  action: "approve" | "request_changes",
  comments: string[] = [],
): { body: string; data: Record<string, unknown> } {
  const cleanComments = comments.map((c) => c.trim()).filter(Boolean);
  const body =
    action === "approve"
      ? `Approved plan **${block.title}** (v${block.version}) — go ahead and start.`
      : `Requested changes on plan **${block.title}** (v${block.version}):\n${cleanComments.map((c) => `- ${c}`).join("\n")}`;
  return {
    body,
    data: {
      blockResponse: {
        kind: "plan",
        action,
        title: block.title,
        version: block.version,
        ...(cleanComments.length > 0 ? { comments: cleanComments } : {}),
      },
    },
  };
}

export function buildChoiceReplyPayload(
  block: BoardChoiceBlock,
  selectedOptions: BoardChoiceOption[],
): { body: string; data: Record<string, unknown> } {
  const ids = selectedOptions.map((o) => o.id);
  const labels = selectedOptions.map((o) => o.label);
  const pickedText = selectedOptions.map((o) => `**${o.label}** (\`${o.id}\`)`).join(", ");
  return {
    body: `Selected for "${block.prompt}": ${pickedText}`,
    data: {
      blockResponse: {
        kind: "choice",
        prompt: block.prompt,
        selected: ids,
        labels,
      },
    },
  };
}

export interface BoardReviewNote {
  section: string;
  severity?: "blocking" | "suggestion" | "nit";
  note: string;
}

export function buildReviewReplyPayload(
  block: BoardReviewBlock,
  verdict: "approve" | "request_changes" | "comment",
  comments: BoardReviewNote[] = [],
): { body: string; data: Record<string, unknown> } {
  const clean = comments
    .map((c) => ({
      section: c.section.trim(),
      ...(c.severity ? { severity: c.severity } : {}),
      note: c.note.trim(),
    }))
    .filter((c) => c.note.length > 0);
  const heading =
    verdict === "approve"
      ? `Approved review **${block.title}**`
      : verdict === "request_changes"
        ? `Requested changes on review **${block.title}**`
        : `Review notes on **${block.title}**`;
  const lines = clean.map((c) => {
    const sev = c.severity ? `[${c.severity}] ` : "";
    return `- **${c.section}**: ${sev}${c.note}`;
  });
  const body = lines.length > 0 ? `${heading}:\n${lines.join("\n")}` : heading;
  return {
    body,
    data: {
      blockResponse: {
        kind: "review",
        title: block.title,
        verdict,
        comments: clean,
      },
    },
  };
}
