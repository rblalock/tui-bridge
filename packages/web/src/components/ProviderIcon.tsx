import React from "react";

export type ProviderId =
  | "claude"
  | "openai"
  | "gemini"
  | "grok"
  | "devin"
  | "capy"
  | "cursor"
  | "t3"
  | "xor"
  | "copilot"
  | "terminal"
  | "system"
  | "bot";

export interface ProviderMeta {
  id: ProviderId;
  label: string;
  bg: string;
  fg: string;
}

export const PROVIDER_META: Record<ProviderId, ProviderMeta> = {
  claude: { id: "claude", label: "Claude", bg: "rgba(217, 119, 87, 0.18)", fg: "#e58c6d" },
  openai: { id: "openai", label: "OpenAI / Codex", bg: "rgba(16, 185, 129, 0.16)", fg: "#34d399" },
  gemini: { id: "gemini", label: "Gemini", bg: "rgba(96, 165, 250, 0.18)", fg: "#60a5fa" },
  grok: { id: "grok", label: "Grok", bg: "rgba(229, 231, 235, 0.14)", fg: "#e5e7eb" },
  devin: { id: "devin", label: "Devin", bg: "rgba(45, 212, 191, 0.16)", fg: "#2dd4bf" },
  capy: { id: "capy", label: "Capy", bg: "rgba(245, 158, 11, 0.18)", fg: "#fbbf24" },
  cursor: { id: "cursor", label: "Cursor", bg: "rgba(165, 180, 252, 0.16)", fg: "#a5b4fc" },
  t3: { id: "t3", label: "T3 Code", bg: "rgba(56, 189, 248, 0.16)", fg: "#38bdf8" },
  xor: { id: "xor", label: "XOR", bg: "rgba(192, 132, 252, 0.16)", fg: "#c084fc" },
  copilot: { id: "copilot", label: "Copilot", bg: "rgba(148, 163, 184, 0.16)", fg: "#cbd5e1" },
  terminal: { id: "terminal", label: "CLI Agent", bg: "rgba(251, 191, 36, 0.16)", fg: "#fbbf24" },
  system: { id: "system", label: "System", bg: "rgba(148, 163, 184, 0.14)", fg: "#94a3b8" },
  bot: { id: "bot", label: "Agent", bg: "rgba(99, 102, 241, 0.16)", fg: "#a5b4fc" },
};

export interface ProviderMatchInput {
  model?: string | null;
  kind?: string | null;
  kindLabel?: string | null;
  actor?: string | null;
  detail?: string | null;
}

function matchProviderText(raw: string): ProviderId | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;

  // Model & specific AI provider families (checked first so T3 + Gemini -> Gemini, T3 + Codex -> OpenAI, etc.)
  if (/(^|[^a-z])(claude|anthropic|opus|sonnet|haiku|fable)([^a-z]|$)/.test(s) || s.includes("claudeagent")) {
    return "claude";
  }
  if (/(^|[^a-z])(codex|openai|gpt|chatgpt|astra|o1|o3|o4)([^a-z0-9]|$)/.test(s) || /^gpt[-.\d]/.test(s)) {
    return "openai";
  }
  if (
    /(^|[^a-z])(gemini|antigravity|google|vertex)([^a-z]|$)/.test(s) ||
    /(^|[^a-z])(neon|carbon|helium|hydrogen)([^a-z]|$)/.test(s)
  ) {
    return "gemini";
  }
  if (/(^|[^a-z])(grok|grokbot|xai)([^a-z]|$)/.test(s)) {
    return "grok";
  }
  if (/(^|[^a-z])(devin|cognition)([^a-z]|$)/.test(s)) {
    return "devin";
  }
  if (/(^|[^a-z])capy([^a-z]|$)/.test(s)) {
    return "capy";
  }
  if (/(^|[^a-z])cursor([^a-z]|$)/.test(s)) {
    return "cursor";
  }
  if (/(^|[^a-z])(copilot|github)([^a-z]|$)/.test(s)) {
    return "copilot";
  }
  if (/(^|[^a-z])xor([^a-z]|$)/.test(s)) {
    return "xor";
  }
  if (/(^|[^a-z])(t3|t3code)([^a-z0-9]|$)/.test(s)) {
    return "t3";
  }
  if (/(^|[^a-z])(herdr|rex|opencode|amp|aider|hermes|pi|cli)([^a-z]|$)/.test(s)) {
    return "terminal";
  }
  if (/^(system|scheduler|autopilot|daemon|hub|tui-bridge)$/.test(s)) {
    return "system";
  }
  return null;
}

/**
 * Resolves the most specific provider icon for a session, sub-agent, or Board actor.
 * Priority: model -> detail -> kindLabel -> kind -> actor -> generic `*-bot` / `*-agent`.
 * Returns `null` for plain human names so humans keep crisp initials avatars.
 */
export function resolveProviderId(input: ProviderMatchInput): ProviderId | null {
  const candidates = [input.model, input.detail, input.kindLabel, input.kind, input.actor];
  for (const c of candidates) {
    if (!c) continue;
    const hit = matchProviderText(c);
    if (hit) return hit;
  }
  const actor = (input.actor || "").trim().toLowerCase().replace(/^@/, "");
  if (actor && (actor.endsWith("-bot") || actor.endsWith("_bot") || actor.endsWith("-agent") || actor.endsWith("bot"))) {
    return "bot";
  }
  return null;
}

export function ProviderGlyph({
  provider,
  size = 14,
  className = "",
}: {
  provider: ProviderId;
  size?: number;
  className?: string;
}) {
  switch (provider) {
    case "claude":
      // Anthropic / Claude starburst mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <path
            d="M12 2.5v19M2.5 12h19M5.28 5.28l13.44 13.44M18.72 5.28 5.28 18.72M8.36 3.22l7.28 17.56M20.78 8.36 3.22 15.64"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      );

    case "openai":
      // OpenAI / Codex hexagonal knot mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <path
            d="M12 3.2a4.3 4.3 0 0 1 3.75 2.2 4.3 4.3 0 0 1 4.1 5.95 4.3 4.3 0 0 1-1.95 6.85 4.3 4.3 0 0 1-5.9 2.6 4.3 4.3 0 0 1-5.9-2.6 4.3 4.3 0 0 1-1.95-6.85 4.3 4.3 0 0 1 4.1-5.95A4.3 4.3 0 0 1 12 3.2Z"
            stroke="currentColor"
            strokeWidth="1.75"
          />
          <polygon
            points="12,8.4 15.1,10.2 15.1,13.8 12,15.6 8.9,13.8 8.9,10.2"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "gemini":
      // Google Gemini 4-point concave sparkle star
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
          <path d="M12 2C12.55 7.45 16.55 11.45 22 12C16.55 12.55 12.55 16.55 12 22C11.45 16.55 7.45 12.55 2 12C7.45 11.45 11.45 7.45 12 2Z" />
        </svg>
      );

    case "grok":
      // xAI / Grok diagonal slash + ring mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <path
            d="M18.36 6.64A8.5 8.5 0 1 0 19.8 15.2"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path d="M5.5 19.5 19.5 4.5" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" />
        </svg>
      );

    case "devin":
      // Cognition Devin geometric hex-bridge mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <path
            d="M12 3 20 7.6v8.8L12 21l-8-4.6V7.6L12 3Z"
            stroke="currentColor"
            strokeWidth="1.85"
            strokeLinejoin="round"
          />
          <path
            d="M8.8 9.2h3.4a2.8 2.8 0 0 1 0 5.6H8.8V9.2Z"
            stroke="currentColor"
            strokeWidth="1.85"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "capy":
      // Capy minimal geometric badge mark (warm rounded ear silhouette + dot eye)
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <path
            d="M5.5 14.5C5.5 9.8 8.3 7 13 7c3.9 0 6.5 2.3 6.5 6.2 0 3.2-2.2 5.3-6.2 5.3H9.5c-2.5 0-4-1.5-4-4Z"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <path d="M8.5 7.4 7.6 5.2M13.5 7l.7-2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
          <circle cx="14.7" cy="11.6" r="1.25" fill="currentColor" />
        </svg>
      );

    case "cursor":
      // Cursor 3D isometric cube-pointer mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <path
            d="M12 2.5 20.5 7.4v9.2L12 21.5 3.5 16.6V7.4L12 2.5Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <path d="M12 2.5v9.5m0 0 8.5-4.6M12 12l-8.5-4.6M12 12v9.5" stroke="currentColor" strokeWidth="1.5" opacity="0.65" />
          <polygon points="12,12 20.5,7.4 12,21.5" fill="currentColor" opacity="0.35" />
        </svg>
      );

    case "t3":
      // T3 Code geometric monogram
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <path d="M4 6.5h9M8.5 6.5v11" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
          <path
            d="M14 7.5h5a2 2 0 0 1 0 4h-3.5m3.5 0a2.25 2.25 0 0 1 0 4.5H14"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "xor":
      // XOR mathematical circle-plus ⊕ mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="2" />
          <path d="M12 3.5v17M3.5 12h17" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );

    case "copilot":
      // Copilot visor mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <rect x="3" y="7" width="18" height="10" rx="5" stroke="currentColor" strokeWidth="1.9" />
          <circle cx="9" cy="12" r="1.6" fill="currentColor" />
          <circle cx="15" cy="12" r="1.6" fill="currentColor" />
        </svg>
      );

    case "terminal":
      // CLI agent terminal prompt mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <polyline points="5 8 10 12 5 16" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          <line x1="12.5" y1="16" x2="19" y2="16" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );

    case "system":
      // System / scheduler bolt mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <polygon
            points="13 2 4.5 13.5 11.5 13.5 11 22 19.5 10.5 12.5 10.5 13 2"
            stroke="currentColor"
            strokeWidth="1.85"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "bot":
    default:
      // Generic agent/bot head mark
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden="true">
          <path d="M12 4v3" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
          <rect x="4.5" y="7" width="15" height="12" rx="3.5" stroke="currentColor" strokeWidth="1.9" />
          <circle cx="9.5" cy="13" r="1.35" fill="currentColor" />
          <circle cx="14.5" cy="13" r="1.35" fill="currentColor" />
        </svg>
      );
  }
}

export function ProviderBadge({
  provider,
  size = 24,
  customTone,
  title,
}: {
  provider: ProviderId;
  size?: number;
  customTone?: { bg: string; fg: string };
  title?: string;
}) {
  const meta = PROVIDER_META[provider];
  const tone = customTone ?? { bg: meta.bg, fg: meta.fg };
  const glyphSize = Math.max(11, Math.round(size * 0.56));
  return (
    <span
      title={title ?? meta.label}
      aria-label={title ?? meta.label}
      style={{
        width: size,
        height: size,
        background: tone.bg,
        color: tone.fg,
      }}
      className="inline-flex shrink-0 items-center justify-center rounded-full select-none"
    >
      <ProviderGlyph provider={provider} size={glyphSize} />
    </span>
  );
}
