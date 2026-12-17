import { parseBoardBlocks, type BoardThread } from "@tui-bridge/sdk/browser";

let cachedIsMac: boolean | null = null;

export function isMacPlatform(): boolean {
  if (cachedIsMac !== null) return cachedIsMac;
  if (typeof navigator === "undefined") {
    cachedIsMac = false;
    return false;
  }
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const plat = (nav.userAgentData?.platform || navigator.platform || navigator.userAgent || "").toLowerCase();
  cachedIsMac = /mac|iphone|ipad|ipod/.test(plat);
  return cachedIsMac;
}

export function modKeyParts(key: string): string[] {
  return isMacPlatform() ? ["⌘", key] : ["Ctrl", key];
}

export function formatModShortcut(key: string): string {
  return isMacPlatform() ? `⌘ ${key}` : `Ctrl + ${key}`;
}

export function formatRelativeAge(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86_400)}d`;
}

export function formatClockTime(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function formatLeaseRemaining(leaseUntilMs?: number | null): string | null {
  if (!leaseUntilMs) return null;
  const diffSec = Math.floor((leaseUntilMs - Date.now()) / 1000);
  if (diffSec <= 0) return "expired";
  if (diffSec < 60) return `${diffSec}s left`;
  return `${Math.ceil(diffSec / 60)}m left`;
}

export function cleanPreviewSnippet(raw?: string | null): string {
  if (!raw) return "";
  const parsed = parseBoardBlocks(raw);
  const text = parsed.prose
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text) return text;
  const firstBlock = parsed.blocks[0];
  if (!firstBlock) return "";
  if (firstBlock.kind === "plan") return `Plan v${firstBlock.version}: ${firstBlock.title}`;
  if (firstBlock.kind === "choice") return firstBlock.prompt;
  if (firstBlock.kind === "review") return firstBlock.title;
  if (firstBlock.kind === "run") return firstBlock.title;
  if (firstBlock.kind === "result") return firstBlock.title || firstBlock.summary || `Result (${firstBlock.status})`;
  if (firstBlock.kind === "finding") return `[${firstBlock.severity}] ${firstBlock.title}`;
  if (firstBlock.kind === "steer") return `Steer: ${firstBlock.directive}`;
  return `Secret required: ${firstBlock.name}`;
}

export function isThreadNeedsYou(thread: BoardThread, humanActor: string): boolean {
  return getThreadNeedsYouReason(thread, humanActor) !== null;
}

export function getThreadNeedsYouReason(thread: BoardThread, humanActor: string): string | null {
  if (thread.status === "completed" || thread.status === "canceled") return null;

  const latest = thread.latestMessage;
  if (latest) {
    const parsed = parseBoardBlocks(latest.body);
    const waitingPlan = parsed.blocks.find((b) => b.kind === "plan" && b.status === "waiting");
    if (waitingPlan && waitingPlan.kind === "plan") {
      return `Plan awaiting approval: ${waitingPlan.title} (v${waitingPlan.version})`;
    }
    const choice = parsed.blocks.find((b) => b.kind === "choice");
    if (choice && choice.kind === "choice") {
      return `Decision needed: ${choice.prompt}`;
    }
    const review = parsed.blocks.find((b) => b.kind === "review");
    if (review && review.kind === "review") {
      return `Review requested: ${review.title}`;
    }
    const blockingFinding = parsed.blocks.find((b) => b.kind === "finding" && b.blocking);
    if (
      blockingFinding &&
      blockingFinding.kind === "finding" &&
      (thread.status === "held" || thread.status === "verifying")
    ) {
      return `Blocking finding: ${blockingFinding.title}`;
    }
  }

  if (thread.status === "verifying" && (thread.labels["blast"] || "").toLowerCase() === "prod") {
    const hasPassingProof = latest
      ? parseBoardBlocks(latest.body).blocks.some((b) => b.kind === "result" && b.status !== "failed")
      : false;
    return hasPassingProof
      ? "Proof ready for production approval."
      : "Awaiting production verification before approval.";
  }

  if (thread.status === "held") {
    return thread.resultSummary?.trim() || "Held — waiting on your input before resuming.";
  }

  if (thread.kind === "proposal" && thread.status === "open") {
    return "Open proposal waiting on approval or feedback.";
  }

  if (latest) {
    const cleanActor = humanActor.trim().toLowerCase();
    if (
      cleanActor &&
      latest.author.toLowerCase() !== cleanActor &&
      new RegExp(
        `(?:^|[\\s([{"'*_\`])@${cleanActor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s.,;:!?)\\]}"'*_\`])`,
        "i",
      ).test(latest.body)
    ) {
      const snippet = latest.body.replace(/\s+/g, " ").trim();
      return `${latest.author} mentioned @${humanActor}: ${snippet.slice(0, 140)}${snippet.length > 140 ? "…" : ""}`;
    }
  }
  return null;
}

const LOCAL_MEDIA_RE = /(\/[^\s)"'<>]+\.(?:png|jpe?g|webp|gif|mp4|webm))\b/gi;

export function extractLocalMediaPaths(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(LOCAL_MEDIA_RE)) {
    if (m[1]) found.add(m[1]);
  }
  return [...found];
}

export function isVideoPath(path: string): boolean {
  return /\.(?:mp4|webm)(?:\?.*)?$/i.test(path);
}

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

/** Simple deterministic line diff for comparing Plan v1 ↔ v2 checklists. */
export function diffLines(before: string[], after: string[]): DiffLine[] {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const out: DiffLine[] = [];
  for (const line of before) {
    if (!afterSet.has(line)) out.push({ kind: "del", text: line });
  }
  for (const line of after) {
    if (beforeSet.has(line)) out.push({ kind: "same", text: line });
    else out.push({ kind: "add", text: line });
  }
  return out;
}
