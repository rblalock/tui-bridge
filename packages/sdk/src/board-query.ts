import type { BoardThreadKind, BoardThreadStatus } from "./types.ts";

export interface ParsedBoardFilterQuery {
  q?: string;
  channel?: string;
  kind?: BoardThreadKind;
  status?: BoardThreadStatus | "active";
  author?: string;
  assignee?: string;
  claimedBy?: string;
  participant?: string;
  labels?: Record<string, string>;
}

const VALID_KINDS = new Set<string>(["task", "proposal", "discussion"]);
const VALID_STATUSES = new Set<string>([
  "active",
  "open",
  "ready",
  "claimed",
  "blocked",
  "held",
  "completed",
  "failed",
  "canceled",
]);

/**
 * Parses a human- or agent-friendly Board filter string into structured query filters + free-text `q`.
 * Supported qualifiers (order-independent):
 *   - `#channel` or `ch:channel` / `channel:dev/`
 *   - `from:<actor>` / `author:<actor>`
 *   - `to:<actor>` / `assignee:<actor>`
 *   - `claimed:<actor>`
 *   - `by:<actor>` / `with:<actor>` / `participant:<actor>`
 *   - `status:<status>` / `is:<status|kind>`
 *   - `kind:<task|proposal|discussion>`
 *   - `product:<slug>` (supports `a|b` OR)
 *   - `label:key=val` or `key=val` (supports `a|b` OR and `*` exists)
 * Everything else becomes the free-text full-text search `q`.
 */
export function parseBoardFilterQuery(raw: string): ParsedBoardFilterQuery {
  const out: ParsedBoardFilterQuery = {};
  const labels: Record<string, string> = {};
  const terms: string[] = [];

  const tokens = raw.trim().match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  for (const tok of tokens) {
    const clean = tok.replace(/^"|"$/g, "");
    if (!clean) continue;

    if (clean.startsWith("#") && clean.length > 1) {
      out.channel = clean.slice(1).toLowerCase();
      continue;
    }

    const colonIdx = clean.indexOf(":");
    if (colonIdx > 0 && !clean.startsWith("http://") && !clean.startsWith("https://")) {
      const prefix = clean.slice(0, colonIdx).toLowerCase();
      const val = clean.slice(colonIdx + 1).trim();
      if (val) {
        if (prefix === "ch" || prefix === "channel" || prefix === "in") {
          out.channel = val.replace(/^#+/, "").toLowerCase();
          continue;
        }
        if (prefix === "from" || prefix === "author") {
          out.author = val.replace(/^@/, "");
          continue;
        }
        if (prefix === "to" || prefix === "assignee") {
          out.assignee = val.replace(/^@/, "");
          continue;
        }
        if (prefix === "claimed" || prefix === "claimedby" || prefix === "claimed_by") {
          out.claimedBy = val.replace(/^@/, "");
          continue;
        }
        if (prefix === "by" || prefix === "with" || prefix === "participant") {
          out.participant = val.replace(/^@/, "");
          continue;
        }
        if (prefix === "kind") {
          const lower = val.toLowerCase();
          if (VALID_KINDS.has(lower)) {
            out.kind = lower as BoardThreadKind;
            continue;
          }
        }
        if (prefix === "status" || prefix === "state") {
          const lower = val.toLowerCase();
          if (VALID_STATUSES.has(lower)) {
            out.status = lower as BoardThreadStatus | "active";
            continue;
          }
        }
        if (prefix === "is") {
          const lower = val.toLowerCase();
          if (VALID_STATUSES.has(lower)) {
            out.status = lower as BoardThreadStatus | "active";
            continue;
          }
          if (VALID_KINDS.has(lower)) {
            out.kind = lower as BoardThreadKind;
            continue;
          }
        }
        if (prefix === "product" || prefix === "products") {
          labels["product"] = val;
          continue;
        }
        if (prefix === "label" || prefix === "tag") {
          const eq = val.indexOf("=");
          if (eq > 0) {
            labels[val.slice(0, eq).trim()] = val.slice(eq + 1).trim();
            continue;
          }
          labels[val] = "*";
          continue;
        }
      }
    }

    const eqIdx = clean.indexOf("=");
    if (eqIdx > 0 && /^[a-z0-9_.-]+$/i.test(clean.slice(0, eqIdx))) {
      labels[clean.slice(0, eqIdx)] = clean.slice(eqIdx + 1) || "*";
      continue;
    }

    terms.push(clean);
  }

  if (Object.keys(labels).length > 0) out.labels = labels;
  if (terms.length > 0) out.q = terms.join(" ");
  return out;
}
