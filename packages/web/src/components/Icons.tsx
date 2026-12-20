import React from "react";
import { ProviderBadge, resolveProviderId, type ProviderMatchInput } from "./ProviderIcon.tsx";

interface IconProps {
  className?: string;
  size?: number;
}

const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.75,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
});

export function BrandMark({ size = 16, className = "" }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" className={className}>
      <rect x="2" y="2" width="4.5" height="4.5" rx="1.2" />
      <rect x="9.5" y="2" width="4.5" height="4.5" rx="1.2" opacity="0.45" />
      <rect x="2" y="9.5" width="4.5" height="4.5" rx="1.2" opacity="0.45" />
      <rect x="9.5" y="9.5" width="4.5" height="4.5" rx="1.2" />
    </svg>
  );
}

export function InboxIcon({ size = 15, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </svg>
  );
}

export function FleetIcon({ size = 15, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <line x1="8" y1="20" x2="16" y2="20" />
      <line x1="12" y1="16" x2="12" y2="20" />
    </svg>
  );
}

export function FlowIcon({ size = 15, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <rect x="9" y="3" width="6" height="5" rx="1" />
      <rect x="3" y="16" width="6" height="5" rx="1" />
      <rect x="15" y="16" width="6" height="5" rx="1" />
      <path d="M12 8v4m0 0H6v4m6-4h6v4" />
    </svg>
  );
}

export function SearchIcon({ size = 14, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <circle cx="11" cy="11" r="7" />
      <line x1="20" y1="20" x2="16.65" y2="16.65" />
    </svg>
  );
}

export function FilterIcon({ size = 14, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
    </svg>
  );
}

export function PlusIcon({ size = 14, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

export function SidebarIcon({ size = 15, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <line x1="9" y1="3" x2="9" y2="21" />
    </svg>
  );
}

export function HashIcon({ size = 14, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <line x1="4" y1="9" x2="20" y2="9" />
      <line x1="4" y1="15" x2="20" y2="15" />
      <line x1="10" y1="3" x2="8" y2="21" />
      <line x1="16" y1="3" x2="14" y2="21" />
    </svg>
  );
}

export function ExternalIcon({ size = 13, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <polyline points="15 3 21 3 21 9" />
      <line x1="10" y1="14" x2="21" y2="3" />
    </svg>
  );
}

export function SpinnerIcon({ size = 13, className = "" }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={`tb-spin ${className}`}>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.22" strokeWidth="2.5" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

export function CheckCircleIcon({ size = 14, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <circle cx="12" cy="12" r="9" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

export function AlertIcon({ size = 14, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}

export function ClockIcon({ size = 13, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15 14" />
    </svg>
  );
}

export function ChevronDownIcon({ size = 13, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

export function SendIcon({ size = 13, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <line x1="22" y1="2" x2="11" y2="13" />
      <polygon points="22 2 15 22 11 13 2 9 22 2" />
    </svg>
  );
}

export function CopyIcon({ size = 12, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function CheckIcon({ size = 12, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export function KeyboardIcon({ size = 14, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M18 13h.01M9 13h6" />
    </svg>
  );
}

export function ArrowUpIcon({ size = 14, className = "" }: IconProps) {
  return (
    <svg {...base(size)} className={className}>
      <line x1="12" y1="19" x2="12" y2="5" />
      <polyline points="5 12 12 5 19 12" />
    </svg>
  );
}

const AVATAR_TONES = [
  { bg: "rgba(59, 130, 246, 0.2)", fg: "#93c5fd" },
  { bg: "rgba(16, 185, 129, 0.2)", fg: "#6ee7b7" },
  { bg: "rgba(168, 85, 247, 0.2)", fg: "#d8b4fe" },
  { bg: "rgba(245, 158, 11, 0.2)", fg: "#fcd34d" },
  { bg: "rgba(236, 72, 153, 0.2)", fg: "#f9a8d4" },
  { bg: "rgba(20, 184, 166, 0.2)", fg: "#5eead4" },
];

function hashName(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) {
    h = (h * 31 + name.charCodeAt(i)) >>> 0;
  }
  return h;
}

export function initialsFor(name: string): string {
  const clean = (name || "?").replace(/^@/, "").trim();
  const parts = clean.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase() || "?";
}

export function ActorAvatar({
  name,
  isSelf = false,
  size = 26,
  hint,
}: {
  name: string;
  isSelf?: boolean;
  size?: number;
  hint?: ProviderMatchInput;
}) {
  if (!isSelf) {
    const provider = resolveProviderId({ ...hint, actor: name });
    if (provider) {
      const customTone =
        provider === "bot"
          ? AVATAR_TONES[hashName(name.toLowerCase()) % AVATAR_TONES.length]!
          : undefined;
      return <ProviderBadge provider={provider} size={size} customTone={customTone} title={name} />;
    }
  }
  const tone = isSelf
    ? { bg: "var(--fg)", fg: "var(--shell)" }
    : AVATAR_TONES[hashName(name.toLowerCase()) % AVATAR_TONES.length]!;
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        background: tone.bg,
        color: tone.fg,
        fontSize: Math.max(9.5, Math.round(size * 0.38)),
      }}
      className="inline-flex shrink-0 items-center justify-center rounded-full font-semibold tracking-tight select-none"
    >
      {initialsFor(name)}
    </span>
  );
}
