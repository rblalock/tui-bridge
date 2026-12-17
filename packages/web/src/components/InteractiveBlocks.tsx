import { useState } from "react";
import {
  buildChoiceReplyPayload,
  buildPlanReplyPayload,
  buildReviewReplyPayload,
  type BoardChoiceBlock,
  type BoardFindingBlock,
  type BoardInteractiveBlock,
  type BoardPlanBlock,
  type BoardResultBlock,
  type BoardReviewBlock,
  type BoardReviewNote,
  type BoardRunBlock,
  type BoardSecretBlock,
  type BoardSteerBlock,
} from "@tui-bridge/sdk/browser";
import { buildMediaUrl } from "../lib/api.ts";
import { diffLines } from "../lib/format.ts";
import { CheckCircleIcon, ExternalIcon } from "./Icons.tsx";

interface BlockCallbacks {
  disabled: boolean;
  previousPlan?: BoardPlanBlock;
  supersededByVersion?: number;
  onReplyPayload: (payload: { body: string; data: Record<string, unknown> }) => Promise<void>;
  onOpenLightbox: (src: string, alt: string) => void;
  onToast: (msg: string) => void;
}

function PlanBlockView({
  block,
  disabled,
  previousPlan,
  supersededByVersion,
  onReplyPayload,
}: { block: BoardPlanBlock } & BlockCallbacks) {
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [showDiff, setShowDiff] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const activeNotes = Object.entries(notes)
    .map(([idx, note]) => ({ idx: Number(idx), note: note.trim() }))
    .filter((entry) => entry.note.length > 0);

  const handleApprove = async () => {
    setSubmitting(true);
    try {
      await onReplyPayload(buildPlanReplyPayload(block, "approve"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRequestChanges = async () => {
    setSubmitting(true);
    try {
      const formatted = activeNotes.map(({ idx, note }) => {
        const step = block.items[idx]?.text;
        return step ? `Step ${idx + 1} (${step}): ${note}` : note;
      });
      await onReplyPayload(
        buildPlanReplyPayload(
          block,
          "request_changes",
          formatted.length > 0 ? formatted : ["Please revise this plan."],
        ),
      );
      setNotes({});
      setEditingIdx(null);
    } finally {
      setSubmitting(false);
    }
  };

  const diff =
    showDiff && previousPlan
      ? diffLines(
          previousPlan.items.map((it) => it.text),
          block.items.map((it) => it.text),
        )
      : null;

  return (
    <div className="tb-card my-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13.5px] font-semibold text-[var(--fg)]">{block.title}</span>
          <span className="tb-badge mono">v{block.version}</span>
          {supersededByVersion ? (
            <span className="tb-badge">Superseded by v{supersededByVersion}</span>
          ) : block.status === "approved" ? (
            <span className="tb-badge tb-badge-ok">Approved</span>
          ) : block.status === "changes_requested" ? (
            <span className="tb-badge tb-badge-warn">Changes requested</span>
          ) : (
            <span className="tb-badge tb-badge-warn">Needs approval</span>
          )}
        </div>
        {previousPlan && (
          <button
            type="button"
            className="tb-btn tb-btn-sm"
            onClick={() => setShowDiff((v) => !v)}
          >
            {showDiff ? `Hide v${previousPlan.version} diff` : `Compare v${previousPlan.version}`}
          </button>
        )}
      </div>

      {diff && (
        <div className="mono mt-3 rounded-lg border border-[var(--border)] bg-[var(--code-bg)] px-3 py-2.5 text-[11.5px] leading-relaxed">
          {diff.map((d, idx) => (
            <div
              key={idx}
              className={
                d.kind === "del"
                  ? "text-[var(--danger)]"
                  : d.kind === "add"
                    ? "text-[var(--ok)]"
                    : "text-[var(--fg-muted)]"
              }
            >
              {d.kind === "del" ? "- " : d.kind === "add" ? "+ " : "  "}
              {d.text}
            </div>
          ))}
        </div>
      )}

      {block.items.length > 0 && (
        <div className="mt-3 divide-y divide-[var(--border)]">
          {block.items.map((item, idx) => {
            const hasNote = Boolean(notes[idx]?.trim());
            const isOpen = editingIdx === idx || hasNote;
            return (
              <div key={idx} className="py-2.5 first:pt-1">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 text-[13px]">
                    {item.checked ? (
                      <CheckCircleIcon size={15} className="mt-0.5 shrink-0 text-[var(--accent)]" />
                    ) : (
                      <span className="mono mt-0.5 inline-flex h-[17px] w-[17px] shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] text-[10px] text-[var(--fg-muted)]">
                        {idx + 1}
                      </span>
                    )}
                    <span className={item.checked ? "text-[var(--fg-muted)] line-through" : "text-[var(--fg)]"}>
                      {item.text}
                    </span>
                  </div>
                  {!supersededByVersion && (
                    <button
                      type="button"
                      className="tb-btn tb-btn-sm shrink-0"
                      onClick={() => setEditingIdx(editingIdx === idx ? null : idx)}
                    >
                      {hasNote ? "Edit note" : "Add note"}
                    </button>
                  )}
                </div>
                {isOpen && !supersededByVersion && (
                  <input
                    type="text"
                    className="tb-input mt-2 text-[12.5px]"
                    placeholder={`Feedback on step ${idx + 1}…`}
                    value={notes[idx] || ""}
                    onChange={(e) => setNotes((prev) => ({ ...prev, [idx]: e.target.value }))}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {!supersededByVersion && block.status !== "approved" && (
        <div className="mt-3 flex items-center justify-end gap-2 border-t border-[var(--border)] pt-3">
          <button
            type="button"
            className="tb-btn"
            disabled={disabled || submitting}
            onClick={() => void handleRequestChanges()}
          >
            Request changes{activeNotes.length > 0 ? ` (${activeNotes.length})` : ""}
          </button>
          <button
            type="button"
            className="tb-btn tb-btn-primary"
            disabled={disabled || submitting}
            onClick={() => void handleApprove()}
          >
            Approve &amp; start
          </button>
        </div>
      )}
    </div>
  );
}

function ChoiceBlockView({
  block,
  disabled,
  onReplyPayload,
  onOpenLightbox,
}: { block: BoardChoiceBlock } & BlockCallbacks) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const hasImages = block.options.some((o) => Boolean(o.image));

  const toggle = (id: string) => {
    setSelectedIds((prev) => {
      if (block.multi) {
        return prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
      }
      return prev[0] === id ? [] : [id];
    });
  };

  const handleConfirm = async () => {
    const chosen = block.options.filter((o) => selectedIds.includes(o.id));
    if (chosen.length === 0) return;
    setSubmitting(true);
    try {
      await onReplyPayload(buildChoiceReplyPayload(block, chosen));
      setSelectedIds([]);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="tb-card my-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13.5px] font-semibold text-[var(--fg)]">{block.prompt}</span>
        <span className="tb-badge">{block.multi ? "Multi-select" : "Pick one"}</span>
      </div>

      {hasImages ? (
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {block.options.map((opt) => {
            const selected = selectedIds.includes(opt.id);
            const imgSrc = opt.image ? buildMediaUrl(opt.image) : "";
            return (
              <div
                key={opt.id}
                className={`overflow-hidden rounded-lg border transition ${
                  selected
                    ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                    : "border-[var(--border)] bg-[var(--surface)]"
                }`}
              >
                {imgSrc && (
                  <div className="relative aspect-[16/10] bg-[var(--code-bg)]">
                    <img
                      src={imgSrc}
                      alt={opt.label}
                      loading="lazy"
                      className="h-full w-full cursor-pointer object-cover"
                      onClick={() => toggle(opt.id)}
                    />
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenLightbox(imgSrc, opt.label);
                      }}
                      className="absolute bottom-2 right-2 rounded-md bg-black/75 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-black/90"
                    >
                      Zoom
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => toggle(opt.id)}
                  className="flex w-full items-start justify-between gap-2 p-3 text-left"
                >
                  <div>
                    <div className="text-[13px] font-semibold text-[var(--fg)]">{opt.label}</div>
                    {opt.description && (
                      <div className="mt-0.5 text-[12px] text-[var(--fg-muted)]">{opt.description}</div>
                    )}
                  </div>
                  <span
                    className={`tb-badge shrink-0 ${selected ? "tb-badge-accent" : ""}`}
                  >
                    {selected ? "Selected" : opt.id}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-2">
          {block.options.map((opt) => {
            const selected = selectedIds.includes(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => toggle(opt.id)}
                className={`flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition ${
                  selected
                    ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                    : "border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-strong)]"
                }`}
              >
                <div>
                  <div className="text-[13px] font-medium text-[var(--fg)]">{opt.label}</div>
                  {opt.description && (
                    <div className="text-[12px] text-[var(--fg-muted)]">{opt.description}</div>
                  )}
                </div>
                <span className={`tb-badge ${selected ? "tb-badge-accent" : ""}`}>
                  {selected ? "Selected" : opt.id}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className="mt-3 flex justify-end border-t border-[var(--border)] pt-3">
        <button
          type="button"
          className="tb-btn tb-btn-primary"
          disabled={disabled || submitting || selectedIds.length === 0}
          onClick={() => void handleConfirm()}
        >
          Confirm selection{selectedIds.length > 0 ? ` (${selectedIds.length})` : ""}
        </button>
      </div>
    </div>
  );
}

function ReviewBlockView({
  block,
  disabled,
  onReplyPayload,
}: { block: BoardReviewBlock } & BlockCallbacks) {
  const [notes, setNotes] = useState<BoardReviewNote[]>([]);
  const [activeSection, setActiveSection] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [draftSeverity, setDraftSeverity] = useState<"blocking" | "suggestion" | "nit">("suggestion");
  const [submitting, setSubmitting] = useState(false);

  const addNote = () => {
    if (!activeSection || !draftNote.trim()) return;
    setNotes((prev) => [...prev, { section: activeSection, severity: draftSeverity, note: draftNote.trim() }]);
    setDraftNote("");
    setActiveSection(null);
  };

  const submitReview = async (verdict: "approve" | "request_changes" | "comment") => {
    setSubmitting(true);
    try {
      await onReplyPayload(buildReviewReplyPayload(block, verdict, notes));
      setNotes([]);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="tb-card my-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13.5px] font-semibold text-[var(--fg)]">{block.title}</span>
          {block.base && block.head && (
            <span className="tb-badge mono">
              {block.base}..{block.head}
            </span>
          )}
        </div>
        {block.url && (
          <a href={block.url} target="_blank" rel="noreferrer" className="tb-btn tb-btn-sm">
            <span>Walkthrough</span>
            <ExternalIcon size={12} />
          </a>
        )}
      </div>

      <div className="mt-3 divide-y divide-[var(--border)]">
        {block.sections.map((section) => {
          const secNotes = notes.filter((n) => n.section === section);
          const isEditing = activeSection === section;
          return (
            <div key={section} className="py-2.5 first:pt-1">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[13px] text-[var(--fg)]">{section}</span>
                <button
                  type="button"
                  className="tb-btn tb-btn-sm shrink-0"
                  onClick={() => setActiveSection(isEditing ? null : section)}
                >
                  {isEditing ? "Cancel" : "Comment"}
                </button>
              </div>
              {secNotes.map((n, idx) => (
                <div
                  key={idx}
                  className="mt-2 flex items-center justify-between gap-2 rounded-md border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-[12px]"
                >
                  <span>
                    <span className="mono mr-1.5 text-[11px] font-medium text-[var(--warn)]">[{n.severity}]</span>
                    {n.note}
                  </span>
                  <button
                    type="button"
                    className="tb-btn-ghost h-6 px-2 text-[11px]"
                    onClick={() => setNotes((prev) => prev.filter((item) => item !== n))}
                  >
                    Remove
                  </button>
                </div>
              ))}
              {isEditing && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <select
                    value={draftSeverity}
                    onChange={(e) => setDraftSeverity(e.target.value as "blocking" | "suggestion" | "nit")}
                    className="tb-input w-auto py-1.5 text-[12px]"
                  >
                    <option value="blocking">blocking</option>
                    <option value="suggestion">suggestion</option>
                    <option value="nit">nit</option>
                  </select>
                  <input
                    type="text"
                    className="tb-input flex-1 text-[12.5px]"
                    placeholder="Add review note…"
                    value={draftNote}
                    onChange={(e) => setDraftNote(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addNote();
                      }
                    }}
                  />
                  <button type="button" className="tb-btn" onClick={addNote}>
                    Queue
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-3 flex items-center justify-end gap-2 border-t border-[var(--border)] pt-3">
        <button
          type="button"
          className="tb-btn"
          disabled={disabled || submitting}
          onClick={() => void submitReview(notes.length > 0 ? "request_changes" : "comment")}
        >
          Request changes{notes.length > 0 ? ` (${notes.length})` : ""}
        </button>
        <button
          type="button"
          className="tb-btn tb-btn-primary"
          disabled={disabled || submitting}
          onClick={() => void submitReview("approve")}
        >
          Approve{notes.length > 0 ? ` (${notes.length})` : ""}
        </button>
      </div>
    </div>
  );
}

function RunBlockView({ block, onToast }: { block: BoardRunBlock } & BlockCallbacks) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(block.command);
      onToast("Command copied");
    } catch {
      onToast("Clipboard unavailable");
    }
  };

  return (
    <div className="tb-card my-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-[var(--fg)]">{block.title}</span>
        <button type="button" className="tb-btn tb-btn-sm" onClick={() => void copy()}>
          Copy command
        </button>
      </div>
      {(block.folder || block.uses.length > 0) && (
        <div className="mono mt-1.5 flex flex-wrap gap-3 text-[11.5px] text-[var(--fg-muted)]">
          {block.folder && <span>cwd: {block.folder}</span>}
          {block.uses.length > 0 && <span>env: {block.uses.join(", ")}</span>}
        </div>
      )}
      {block.command && (
        <pre className="mono mt-2.5 overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--code-bg)] px-3 py-2.5 text-[12px]">
          {block.command}
        </pre>
      )}
      {block.why && <p className="mt-2 text-[12.5px] text-[var(--fg-muted)]">{block.why}</p>}
    </div>
  );
}

function SecretBlockView({ block }: { block: BoardSecretBlock }) {
  return (
    <div className="tb-card my-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-[var(--fg)]">
          Secret required: <span className="mono">{block.name}</span>
        </span>
        <span className="tb-badge tb-badge-warn">Out-of-band</span>
      </div>
      {block.where && (
        <div className="mono mt-1.5 text-[11.5px] text-[var(--fg-muted)]">Location: {block.where}</div>
      )}
      {block.why && <p className="mt-1.5 text-[12.5px] text-[var(--fg-muted)]">{block.why}</p>}
    </div>
  );
}

function ResultBlockView({ block }: { block: BoardResultBlock }) {
  const [expanded, setExpanded] = useState(block.status === "failed");
  const passedCount = block.checks.filter((c) => c.ok).length;
  const hasDetails = Boolean(
    block.repo ||
      block.branch ||
      block.sha ||
      block.target ||
      block.probe ||
      block.criteriaMet ||
      block.checks.length > 0,
  );
  const badgeClass =
    block.status === "verified"
      ? "tb-badge-ok"
      : block.status === "failed"
        ? "tb-badge-danger"
        : "tb-badge-warn";
  const statusLabel =
    block.status === "verified" ? "Verified" : block.status === "failed" ? "Failed" : "Pending check";

  return (
    <div className="tb-card my-3 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className={`tb-badge ${badgeClass}`}>{statusLabel}</span>
          <span className="truncate text-[13px] font-semibold text-[var(--fg)]">
            {block.title || (block.category ? `${block.category} proof` : "Outcome proof")}
          </span>
          {block.checks.length > 0 && (
            <span className="mono text-[11px] text-[var(--fg-muted)]">
              {passedCount}/{block.checks.length} checks
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {block.url && (
            <a
              href={block.url}
              target="_blank"
              rel="noreferrer"
              className="tb-btn tb-btn-sm"
            >
              <span>Link</span>
              <ExternalIcon size={11} />
            </a>
          )}
          {hasDetails && (
            <button
              type="button"
              aria-expanded={expanded}
              className="tb-btn tb-btn-sm"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "Hide proof" : "Inspect proof"}
            </button>
          )}
        </div>
      </div>

      {block.summary && (
        <p className="mt-2 break-words text-[12.5px] text-[var(--fg-muted)]">{block.summary}</p>
      )}

      {expanded && hasDetails && (
        <div className="mt-2.5 rounded-lg border border-[var(--border)] bg-[var(--code-bg)] px-3 py-2.5 text-[12px]">
          {(block.repo || block.branch || block.sha || block.target || block.probe || block.criteriaMet) && (
            <div className="mono mb-2 flex flex-wrap gap-x-3 gap-y-1 break-all text-[11px] text-[var(--fg-muted)]">
              {block.repo && <span>repo: {block.repo}</span>}
              {block.branch && <span>branch: {block.branch}</span>}
              {block.sha && <span>sha: {block.sha}</span>}
              {block.target && <span>target: {block.target}</span>}
              {block.probe && <span>probe: {block.probe}</span>}
              {block.criteriaMet && <span>criteria: {block.criteriaMet}</span>}
            </div>
          )}
          {block.checks.length > 0 && (
            <div className="flex flex-col gap-1">
              {block.checks.map((chk, idx) => (
                <div key={idx} className="mono flex items-start gap-2 break-words text-[11.5px]">
                  <span className={chk.ok ? "text-[var(--ok)]" : "text-[var(--danger)]"}>
                    {chk.ok ? "✓" : "✕"}
                  </span>
                  <span className={chk.ok ? "text-[var(--fg)]" : "text-[var(--danger)]"}>
                    {chk.label}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function FindingBlockView({ block }: { block: BoardFindingBlock }) {
  const [showDetail, setShowDetail] = useState(block.blocking);
  const badgeClass =
    block.severity === "blocking"
      ? "tb-badge-danger"
      : block.severity === "warning"
        ? "tb-badge-warn"
        : "";
  const label = block.blocking ? "Blocking finding" : block.severity === "warning" ? "Warning" : "Note";

  return (
    <div className="tb-card my-3 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className={`tb-badge ${badgeClass}`}>{label}</span>
          <span className="break-words text-[13px] font-semibold text-[var(--fg)]">{block.title}</span>
        </div>
        {(block.detail || block.evidence) && (
          <button
            type="button"
            aria-expanded={showDetail}
            className="tb-btn tb-btn-sm"
            onClick={() => setShowDetail((v) => !v)}
          >
            {showDetail ? "Hide details" : "Inspect"}
          </button>
        )}
      </div>
      {showDetail && (block.detail || block.evidence) && (
        <div className="mt-2 rounded-lg border border-[var(--border)] bg-[var(--code-bg)] px-3 py-2 text-[12px] text-[var(--fg-muted)]">
          {block.evidence && <div className="mono mb-1 break-all text-[11px] text-[var(--fg)]">{block.evidence}</div>}
          {block.detail && <div className="whitespace-pre-wrap break-words">{block.detail}</div>}
        </div>
      )}
    </div>
  );
}

function SteerBlockView({ block }: { block: BoardSteerBlock }) {
  return (
    <div className="tb-card my-2.5 px-3.5 py-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="tb-badge tb-badge-accent">Steer</span>
        {block.checkpoint !== undefined && (
          <span className="tb-badge mono">checkpoint #{block.checkpoint}</span>
        )}
        {block.budgetMin !== undefined && (
          <span className="tb-badge mono">budget {block.budgetMin}m</span>
        )}
      </div>
      <p className="mt-1.5 text-[12.5px] text-[var(--fg)]">{block.directive}</p>
    </div>
  );
}

export function InteractiveBlockRenderer(
  props: { block: BoardInteractiveBlock } & BlockCallbacks,
) {
  const { block, ...rest } = props;
  if (block.kind === "plan") return <PlanBlockView block={block} {...rest} />;
  if (block.kind === "choice") return <ChoiceBlockView block={block} {...rest} />;
  if (block.kind === "review") return <ReviewBlockView block={block} {...rest} />;
  if (block.kind === "run") return <RunBlockView block={block} {...rest} />;
  if (block.kind === "result") return <ResultBlockView block={block} />;
  if (block.kind === "finding") return <FindingBlockView block={block} />;
  if (block.kind === "steer") return <SteerBlockView block={block} />;
  return <SecretBlockView block={block} />;
}
