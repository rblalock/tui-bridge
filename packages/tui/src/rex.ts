import type { BridgeSnapshot } from "@tui-bridge/sdk";

export type Osc7501State = "idle" | "working" | "blocked" | "done" | "error" | "clear";
export type Osc7501Kind = "permission" | "question" | "auth";

export interface Osc7501Options {
  state: Osc7501State;
  kind?: Osc7501Kind;
  app?: string;
  msg?: string;
}

/**
 * Returns true when running inside a Superlogical Rex terminal block (`$REX_BLOCK` is set by Rex).
 */
export function isRunningInRex(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env["REX_BLOCK"] && env["REX_BLOCK"].trim().length > 0);
}

/**
 * Formats an exact OSC 7501 (Program Status Protocol) terminal escape sequence
 * supported natively by Superlogical Rex and libghostty-based terminals.
 */
export function formatOsc7501(opts: Osc7501Options): string {
  if (opts.state === "clear") {
    return "\x1b]7501;clear\x1b\\";
  }
  const parts: string[] = [`state=${opts.state}`];
  if (opts.state === "blocked" && opts.kind) {
    parts.push(`kind=${opts.kind}`);
  }
  const app = (opts.app || "tui-bridge").replace(/[:;\x00-\x1f\x7f]/g, "");
  if (app) {
    parts.push(`app=${app}`);
  }
  if (opts.msg && opts.msg.trim().length > 0) {
    const cleanMsg = opts.msg.replace(/[\r\n]+/g, " ").trim().slice(0, 180);
    const b64 = Buffer.from(cleanMsg, "utf8").toString("base64");
    parts.push(`msg=${b64}`);
  }
  return `\x1b]7501;${parts.join(":")}\x1b\\`;
}

/**
 * Computes the OSC 7501 Program Status sequence representing the entire TUI Bridge fleet
 * so Rex tab headers and the Rex session picker light up natively when any agent needs attention.
 */
export function buildFleetOsc7501(snap: BridgeSnapshot): string {
  const blocked = snap.agents.filter((a) => a.status === "blocked");
  if (blocked.length > 0) {
    const first = blocked[0]!;
    return formatOsc7501({
      state: "blocked",
      kind: "permission",
      app: "tui-bridge",
      msg: `${blocked.length} blocked · ${first.name}`,
    });
  }

  const review = snap.agents.filter((a) => a.status === "review");
  const criticalAttn = snap.attention.filter((a) => a.severity === "critical");
  if (review.length > 0 || criticalAttn.length > 0) {
    const count = review.length + criticalAttn.length;
    const label = review[0]?.name || criticalAttn[0]?.title || "Needs attention";
    return formatOsc7501({
      state: "blocked",
      kind: "question",
      app: "tui-bridge",
      msg: `${count} ready · ${label}`,
    });
  }

  const working = snap.agents.filter((a) => a.status === "working");
  if (working.length > 0) {
    const hosts = snap.machines.filter((m) => m.online).length;
    return formatOsc7501({
      state: "working",
      app: "tui-bridge",
      msg: `${working.length} working${hosts > 1 ? ` · ${hosts} hosts` : ""}`,
    });
  }

  return formatOsc7501({
    state: "idle",
    app: "tui-bridge",
    msg: "Fleet clear",
  });
}

export interface RexStatusReporter {
  report(snap: BridgeSnapshot): void;
  clear(): void;
}

/**
 * Emits deduplicated OSC 7501 status updates to stdout when running inside a Rex TTY pane.
 * No-op outside Rex or when stdout is not a TTY.
 */
export function createRexStatusReporter(
  writeFn: (seq: string) => void = (seq) => process.stdout.write(seq),
  enabled = isRunningInRex() && Boolean(process.stdout.isTTY),
): RexStatusReporter {
  let lastSeq = "";
  return {
    report(snap: BridgeSnapshot) {
      if (!enabled) return;
      const seq = buildFleetOsc7501(snap);
      if (seq !== lastSeq) {
        lastSeq = seq;
        writeFn(seq);
      }
    },
    clear() {
      if (!enabled || !lastSeq) return;
      lastSeq = "";
      writeFn(formatOsc7501({ state: "clear" }));
    },
  };
}
