import { useEffect, useMemo, useRef, useState } from "react";
import type { BoardActorEntry } from "../lib/api.ts";
import { modKeyParts } from "../lib/format.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/primitives.tsx";
import { ActorAvatar, ArrowUpIcon, PlusIcon, SpinnerIcon } from "./Icons.tsx";

export interface SlashCommandSpec {
  id: string;
  cmd: string;
  usage: string;
  description: string;
  kind: "action" | "template";
  insertText: string;
}

export const BOARD_SLASH_COMMANDS: SlashCommandSpec[] = [
  {
    id: "done",
    cmd: "/done",
    usage: "/done [summary]",
    description: "Complete this thread with an optional closing note",
    kind: "action",
    insertText: "/done ",
  },
  {
    id: "verify",
    cmd: "/verify",
    usage: "/verify [proof summary]",
    description: "Submit this task for independent verification (requires :::result proof)",
    kind: "action",
    insertText: "/verify ",
  },
  {
    id: "hold",
    cmd: "/hold",
    usage: "/hold [reason]",
    description: "Put this thread on hold waiting for input",
    kind: "action",
    insertText: "/hold ",
  },
  {
    id: "reopen",
    cmd: "/reopen",
    usage: "/reopen",
    description: "Reopen a held or completed thread",
    kind: "action",
    insertText: "/reopen",
  },
  {
    id: "claim",
    cmd: "/claim",
    usage: "/claim",
    description: "Claim the active task lease",
    kind: "action",
    insertText: "/claim",
  },
  {
    id: "release",
    cmd: "/release",
    usage: "/release",
    description: "Release the current task lease",
    kind: "action",
    insertText: "/release",
  },
  {
    id: "assign",
    cmd: "/assign",
    usage: "/assign @actor",
    description: "Assign or reassign this thread to an actor",
    kind: "action",
    insertText: "/assign @",
  },
  {
    id: "schedule",
    cmd: "/schedule",
    usage: "/schedule 2h Follow up",
    description: "Schedule a timed follow-up wake (e.g. 30m, 2h, 1d)",
    kind: "action",
    insertText: "/schedule 2h ",
  },
  {
    id: "label",
    cmd: "/label",
    usage: "/label key=value",
    description: "Set one or more labels on this thread",
    kind: "action",
    insertText: "/label ",
  },
  {
    id: "choice",
    cmd: "/choice",
    usage: "/choice",
    description: "Insert an interactive :::choice decision card",
    kind: "template",
    insertText: `:::choice id=decision-1 prompt="Which direction should we take?"\n- Option A | Recommended default\n- Option B | Alternative path\n:::\n`,
  },
  {
    id: "plan",
    cmd: "/plan",
    usage: "/plan",
    description: "Insert an interactive :::plan checklist card",
    kind: "template",
    insertText: `:::plan id=plan-1 version=1 status=waiting title="Proposed plan"\n- [ ] Step 1\n- [ ] Step 2\n:::\n`,
  },
  {
    id: "review",
    cmd: "/review",
    usage: "/review",
    description: "Insert an interactive :::review approval card",
    kind: "template",
    insertText: `:::review id=review-1 title="Ready for review"\nSummary of what changed and what to check.\n:::\n`,
  },
  {
    id: "result",
    cmd: "/result",
    usage: "/result",
    description: "Insert a collapsible :::result verifiable proof block",
    kind: "template",
    insertText: `:::result\ncategory: code\nstatus: pending\ntitle: Outcome proof\n- [ ] <command and observed exit code>\n:::\n`,
  },
  {
    id: "steer",
    cmd: "/steer",
    usage: "/steer <directive>",
    description: "Queue a durable :::steer directive for the active agent",
    kind: "action",
    insertText: "/steer ",
  },
  {
    id: "halt",
    cmd: "/halt",
    usage: "/halt [reason]",
    description: "Emergency kill switch: freeze automated dispatch, claims, and watchers",
    kind: "action",
    insertText: "/halt ",
  },
  {
    id: "resume",
    cmd: "/resume",
    usage: "/resume",
    description: "Resume Board dispatch, claims, and watchers after /halt",
    kind: "action",
    insertText: "/resume",
  },
];

export type ParsedSlashCommand =
  | { kind: "settle"; action: "complete" | "hold" | "reopen" | "release" | "request_verification"; summary: string }
  | { kind: "claim" }
  | { kind: "assign"; assignee: string }
  | { kind: "schedule"; inSec: number; prompt: string }
  | { kind: "label"; set: Record<string, string> }
  | { kind: "steer"; directive: string }
  | { kind: "halt"; reason: string }
  | { kind: "resume" };

function parseDurationToSeconds(raw: string): number | null {
  const m = /^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  if (!Number.isFinite(n) || n <= 0) return null;
  if (unit.startsWith("s")) return n;
  if (unit.startsWith("m")) return n * 60;
  if (unit.startsWith("h")) return n * 3600;
  return n * 86_400;
}

export function parseBoardSlashCommand(raw: string): ParsedSlashCommand | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return null;
  const spaceIdx = trimmed.search(/\s/);
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (cmd === "/done" || cmd === "/complete") {
    return { kind: "settle", action: "complete", summary: rest };
  }
  if (cmd === "/verify") {
    return { kind: "settle", action: "request_verification", summary: rest };
  }
  if (cmd === "/hold") {
    return { kind: "settle", action: "hold", summary: rest };
  }
  if (cmd === "/reopen") {
    return { kind: "settle", action: "reopen", summary: rest };
  }
  if (cmd === "/release") {
    return { kind: "settle", action: "release", summary: rest };
  }
  if (cmd === "/claim") {
    return { kind: "claim" };
  }
  if (cmd === "/assign") {
    return { kind: "assign", assignee: rest.replace(/^@+/, "").split(/\s+/)[0] || "" };
  }
  if (cmd === "/schedule") {
    const parts = rest.split(/\s+/);
    const durToken = parts[0] || "";
    const inSec = parseDurationToSeconds(durToken);
    if (inSec && parts.length > 1) {
      return { kind: "schedule", inSec, prompt: parts.slice(1).join(" ") };
    }
    return { kind: "schedule", inSec: 3600, prompt: rest || "Follow up on this thread" };
  }
  if (cmd === "/steer" && rest) {
    return { kind: "steer", directive: rest };
  }
  if (cmd === "/halt") {
    return { kind: "halt", reason: rest };
  }
  if (cmd === "/resume") {
    return { kind: "resume" };
  }
  if (cmd === "/label") {
    const set: Record<string, string> = {};
    for (const pair of rest.split(/\s+/)) {
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (k) set[k] = v;
      }
    }
    if (Object.keys(set).length > 0) {
      return { kind: "label", set };
    }
  }
  return null;
}

interface Props {
  mode?: "reply" | "create";
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  wakeSummary: string;
  actors: BoardActorEntry[];
  disabled: boolean;
  sending: boolean;
  canSubmit?: boolean;
  onSubmit: (body: string, opts: { noSync: boolean }) => Promise<void>;
  onRunSlashCommand?: (cmd: ParsedSlashCommand) => Promise<boolean | void>;
}

export function BoardComposer({
  mode = "reply",
  inputRef,
  value,
  onChange,
  placeholder,
  wakeSummary,
  actors,
  disabled,
  sending,
  canSubmit,
  onSubmit,
  onRunSlashCommand,
}: Props) {
  const [noSync, setNoSync] = useState(false);
  const [caretPos, setCaretPos] = useState(0);
  const [menuIndex, setMenuIndex] = useState(0);
  const [dismissedTrigger, setDismissedTrigger] = useState<string | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const sendKeyParts = useMemo(() => modKeyParts("Enter"), []);

  // Auto-grow textarea height smoothly
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, [value, inputRef]);

  // Detect active `/` command or `@` mention trigger at cursor
  const activeTrigger = useMemo(() => {
    const before = value.slice(0, caretPos);
    // Slash menu only at start of input before whitespace
    const slashMatch = /^\/([a-z]*)$/i.exec(before);
    if (slashMatch) {
      return {
        kind: "slash" as const,
        start: 0,
        end: caretPos,
        query: (slashMatch[1] || "").toLowerCase(),
        key: `slash:${before}`,
      };
    }
    // Mention menu anywhere after start or whitespace
    const mentionMatch = /(?:^|\s)@([a-z0-9_.-]*)$/i.exec(before);
    if (mentionMatch) {
      const tokenLen = (mentionMatch[1] || "").length + 1;
      return {
        kind: "mention" as const,
        start: caretPos - tokenLen,
        end: caretPos,
        query: (mentionMatch[1] || "").toLowerCase(),
        key: `mention:${before.slice(caretPos - tokenLen)}`,
      };
    }
    return null;
  }, [value, caretPos]);

  const menuOpen = Boolean(activeTrigger && dismissedTrigger !== activeTrigger.key);

  const availableSlashCommands = useMemo(
    () =>
      mode === "create"
        ? BOARD_SLASH_COMMANDS.filter((c) => c.kind === "template")
        : BOARD_SLASH_COMMANDS,
    [mode],
  );

  const slashItems = useMemo(() => {
    if (!activeTrigger || activeTrigger.kind !== "slash") return [];
    const q = activeTrigger.query;
    return availableSlashCommands.filter(
      (c) => !q || c.cmd.slice(1).startsWith(q) || c.description.toLowerCase().includes(q),
    );
  }, [activeTrigger, availableSlashCommands]);

  const mentionItems = useMemo(() => {
    if (!activeTrigger || activeTrigger.kind !== "mention") return [];
    const q = activeTrigger.query;
    return actors
      .filter((a) => !q || a.handle.toLowerCase().includes(q))
      .slice(0, 8);
  }, [activeTrigger, actors]);

  const itemCount =
    activeTrigger?.kind === "slash"
      ? slashItems.length
      : activeTrigger?.kind === "mention"
        ? mentionItems.length
        : 0;

  useEffect(() => {
    setMenuIndex(0);
  }, [activeTrigger?.kind, activeTrigger?.query]);

  const activeParsedSlash = useMemo(
    () => (mode === "reply" ? parseBoardSlashCommand(value) : null),
    [mode, value],
  );
  const slashHint = useMemo(() => {
    const trimmed = value.trim();
    if (!trimmed.startsWith("/")) return null;
    const first = trimmed.split(/\s+/)[0]?.toLowerCase() || "";
    return availableSlashCommands.find((c) => c.cmd === first || (first === "/complete" && c.cmd === "/done")) ?? null;
  }, [value, availableSlashCommands]);

  const applyMention = (actor: BoardActorEntry) => {
    if (!activeTrigger || activeTrigger.kind !== "mention") return;
    const replacement = `@${actor.handle} `;
    const next = value.slice(0, activeTrigger.start) + replacement + value.slice(activeTrigger.end);
    const nextPos = activeTrigger.start + replacement.length;
    onChange(next);
    setDismissedTrigger(null);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(nextPos, nextPos);
      setCaretPos(nextPos);
    });
  };

  const applySlashSpec = (spec: SlashCommandSpec) => {
    const next = spec.insertText;
    onChange(next);
    // Dismiss autocomplete after selection so Enter submits commands like /resume instead of re-selecting
    setDismissedTrigger(`slash:0:${next.trim()}`);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.length, next.length);
      setCaretPos(next.length);
    });
  };

  const insertAtCursor = (snippet: string) => {
    const el = inputRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const needsSpace = start > 0 && !/\s$/.test(value.slice(0, start)) && !snippet.startsWith("\n");
    const prefix = needsSpace ? " " : "";
    const next = value.slice(0, start) + prefix + snippet + value.slice(end);
    const nextPos = start + prefix.length + snippet.length;
    onChange(next);
    setDismissedTrigger(null);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(nextPos, nextPos);
      setCaretPos(nextPos);
    });
  };

  const isReadyToSubmit = canSubmit !== undefined ? canSubmit : Boolean(value.trim());

  const handleSubmit = async () => {
    if (disabled || sending || !isReadyToSubmit) return;
    if (mode === "reply" && onRunSlashCommand) {
      const parsedCmd = parseBoardSlashCommand(value);
      if (parsedCmd) {
        const ok = await onRunSlashCommand(parsedCmd);
        if (ok !== false) {
          onChange("");
        }
        return;
      }
    }
    await onSubmit(value, { noSync: mode === "reply" ? noSync : false });
  };

  const triggerRef = useRef<HTMLDivElement>(null);

  return (
    <div ref={triggerRef} className="relative flex flex-col gap-1.5">
      {/* Floating @mention or /slash autocomplete popover */}
      {menuOpen && itemCount > 0 && (
        <div
          role="listbox"
          className={`absolute left-0 right-0 z-30 max-h-[240px] overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] p-1.5 shadow-[0_14px_38px_rgba(0,0,0,0.48)] ${
            mode === "create" ? "top-full mt-2" : "bottom-full mb-2"
          }`}
        >
          <div className="px-2.5 py-1 text-[10.5px] font-semibold text-[var(--fg-subtle)]">
            {activeTrigger?.kind === "slash" ? "Board commands & templates" : "Mention an actor"}
          </div>
          {activeTrigger?.kind === "slash" &&
            slashItems.map((spec, idx) => (
              <button
                key={spec.id}
                type="button"
                role="option"
                aria-selected={idx === menuIndex}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applySlashSpec(spec);
                }}
                onMouseEnter={() => setMenuIndex(idx)}
                className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition ${
                  idx === menuIndex ? "bg-[var(--surface-hover)]" : "hover:bg-[var(--surface-2)]"
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="mono text-[12.5px] font-semibold text-[var(--fg)]">{spec.usage}</span>
                  </div>
                  <div className="truncate text-[11.5px] text-[var(--fg-muted)]">{spec.description}</div>
                </div>
                <span className="tb-badge shrink-0 text-[10px]">
                  {spec.kind === "action" ? "Action" : "Block"}
                </span>
              </button>
            ))}

          {activeTrigger?.kind === "mention" &&
            mentionItems.map((actor, idx) => (
              <button
                key={actor.handle}
                type="button"
                role="option"
                aria-selected={idx === menuIndex}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyMention(actor);
                }}
                onMouseEnter={() => setMenuIndex(idx)}
                className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-1.5 text-left transition ${
                  idx === menuIndex ? "bg-[var(--surface-hover)]" : "hover:bg-[var(--surface-2)]"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <ActorAvatar name={actor.handle} size={22} />
                  <span className="mono truncate text-[12.5px] font-medium text-[var(--fg)]">
                    @{actor.handle}
                  </span>
                </div>
                {actor.hasWatcher ? (
                  <span className="tb-badge tb-badge-accent shrink-0 text-[10px]">wakes</span>
                ) : (
                  <span className="text-[11px] text-[var(--fg-subtle)]">{actor.role}</span>
                )}
              </button>
            ))}
        </div>
      )}

      {/* Quiet routing strip above composer (AffectUI Orchestrator strip) */}
      <div className="flex items-center justify-between gap-2 px-1 text-[11.5px] text-[var(--fg-muted)]">
        <span className="truncate">
          {activeParsedSlash
            ? `⚡ Command ready: ${slashHint?.usage ?? value.trim().split(/\s+/)[0]}`
            : noSync
              ? "Local note · stays on Hub (won't wake watchers)"
              : `→ ${wakeSummary}`}
        </span>
        {slashHint && !activeParsedSlash && (
          <span className="mono shrink-0 text-[10.5px] text-[var(--fg-subtle)]">{slashHint.usage}</span>
        )}
      </div>

      {/* Rounded AffectUI Chat Composer card */}
      <div className="rounded-xl border border-[var(--border-strong)] bg-[var(--card-elevated)] px-3.5 pt-3 pb-2.5 transition focus-within:border-[var(--fg-subtle)]">
        <textarea
          ref={inputRef}
          rows={1}
          disabled={disabled || sending}
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setCaretPos(e.target.selectionStart ?? e.target.value.length);
            setDismissedTrigger(null);
          }}
          onSelect={(e) => setCaretPos(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={(e) => {
            if (menuOpen && itemCount > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setMenuIndex((i) => (i + 1) % itemCount);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setMenuIndex((i) => (i - 1 + itemCount) % itemCount);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
                e.preventDefault();
                if (activeTrigger?.kind === "slash" && slashItems[menuIndex]) {
                  applySlashSpec(slashItems[menuIndex]!);
                } else if (activeTrigger?.kind === "mention" && mentionItems[menuIndex]) {
                  applyMention(mentionItems[menuIndex]!);
                }
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedTrigger(activeTrigger?.key ?? null);
                return;
              }
            }
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void handleSubmit();
              return;
            }
            // Instant Enter submit for single-line /slash commands when popover is closed
            if (e.key === "Enter" && !e.shiftKey && activeParsedSlash && !value.includes("\n")) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          placeholder={disabled ? "Read-only session" : placeholder}
          className="tb-composer-input w-full resize-none bg-transparent text-[13.5px] leading-relaxed text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)]"
        />

        {/* AffectUI composer bottom toolbar */}
        <div className="mt-2 flex items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-1">
            <Popover open={plusOpen} onOpenChange={setPlusOpen}>
              <PopoverTrigger
                disabled={disabled}
                title="Insert interactive block or action"
                className="tb-icon-btn h-7 w-7 rounded-md border border-[var(--border)] bg-[var(--surface)]"
              >
                <PlusIcon size={13} />
              </PopoverTrigger>
              <PopoverContent side="top" align="start" sideOffset={8} className="tb-popover flex w-60 flex-col gap-0.5 p-1.5">
                <div className="px-2 py-1 text-[10.5px] font-semibold text-[var(--fg-subtle)]">
                  Insert structured block
                </div>
                {BOARD_SLASH_COMMANDS.filter((c) => c.kind === "template").map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => {
                      setPlusOpen(false);
                      insertAtCursor(tpl.insertText);
                    }}
                    className="flex flex-col rounded-md px-2 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                  >
                    <span className="mono text-[12px] font-medium text-[var(--fg)]">{tpl.cmd}</span>
                    <span className="text-[11px] text-[var(--fg-muted)]">{tpl.description}</span>
                  </button>
                ))}
                {mode === "reply" && (
                  <>
                    <div className="my-1 border-t border-[var(--border)]" />
                    <button
                      type="button"
                      onClick={() => {
                        setPlusOpen(false);
                        applySlashSpec(BOARD_SLASH_COMMANDS.find((c) => c.id === "schedule")!);
                      }}
                      className="flex flex-col rounded-md px-2 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                    >
                      <span className="mono text-[12px] font-medium text-[var(--fg)]">/schedule</span>
                      <span className="text-[11px] text-[var(--fg-muted)]">Schedule a follow-up wake</span>
                    </button>
                  </>
                )}
              </PopoverContent>
            </Popover>

            <button
              type="button"
              disabled={disabled}
              title="Mention an actor (@)"
              onClick={() => insertAtCursor("@")}
              className="tb-btn-ghost mono h-7 rounded-md px-2 text-[12px]"
            >
              @
            </button>

            <button
              type="button"
              disabled={disabled}
              title={mode === "create" ? "Insert block template (/)" : "Run a Board command (/)"}
              onClick={() => {
                onChange("/");
                setDismissedTrigger(null);
                window.requestAnimationFrame(() => {
                  inputRef.current?.focus();
                  inputRef.current?.setSelectionRange(1, 1);
                  setCaretPos(1);
                });
              }}
              className="tb-btn-ghost mono h-7 rounded-md px-2 text-[12px]"
            >
              /
            </button>

            {mode === "reply" && (
              <button
                type="button"
                disabled={disabled}
                onClick={() => setNoSync((v) => !v)}
                title="Save an internal Hub note without syncing to XOR or waking watchers"
                className={`h-7 rounded-md border px-2 text-[11.5px] font-medium transition ${
                  noSync
                    ? "border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-transparent text-[var(--fg-subtle)] hover:bg-[var(--surface-hover)] hover:text-[var(--fg)]"
                }`}
              >
                Local note
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className="hidden items-center gap-1 text-[10.5px] text-[var(--fg-subtle)] sm:inline-flex">
              {sendKeyParts.map((part) => (
                <kbd
                  key={part}
                  className="mono rounded border border-[var(--border)] bg-[var(--surface-2)] px-1.5 py-0.5 leading-none text-[var(--fg-muted)]"
                >
                  {part}
                </kbd>
              ))}
            </span>
            <button
              type="button"
              aria-label={mode === "create" ? "Post to Board" : activeParsedSlash ? "Run command" : "Send reply"}
              disabled={disabled || sending || !isReadyToSubmit}
              onClick={() => void handleSubmit()}
              className="tb-btn tb-btn-primary h-7 w-7 rounded-lg p-0"
            >
              {sending ? <SpinnerIcon size={13} /> : <ArrowUpIcon size={14} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
