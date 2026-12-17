import type { AgentItem } from "@tui-bridge/sdk/browser";
import { AlertIcon, CheckCircleIcon, SpinnerIcon } from "./Icons.tsx";

export interface IslandActivity {
  kind: "busy" | "done" | "error";
  label: string;
}

interface Props {
  activity: IslandActivity | null;
  workingAgents: AgentItem[];
  waitingAgents: AgentItem[];
  wsConnected: boolean;
  onJumpToFlows: (agentId?: string) => void;
}

/**
 * Clean docked Agent Island pill (inspired by AffectUI's Agent Island):
 * sits inside the sidebar footer above the profile card so it stays glanceable
 * across every screen with zero overlap over scrollable lists, composers, or canvas controls.
 */
export function AgentIsland({
  activity,
  workingAgents,
  waitingAgents,
  wsConnected,
  onJumpToFlows,
}: Props) {
  if (!activity && wsConnected && workingAgents.length === 0 && waitingAgents.length === 0) {
    return null;
  }

  let icon: React.ReactNode = null;
  let title = "";
  let subtitle = "";
  let targetAgentId: string | undefined;

  if (activity) {
    icon =
      activity.kind === "busy" ? (
        <SpinnerIcon size={13} className="shrink-0 text-[var(--accent)]" />
      ) : activity.kind === "done" ? (
        <CheckCircleIcon size={13} className="shrink-0 text-[var(--ok)]" />
      ) : (
        <AlertIcon size={13} className="shrink-0 text-[var(--danger)]" />
      );
    title = activity.label;
    subtitle = "Just now";
  } else if (!wsConnected) {
    icon = <SpinnerIcon size={13} className="shrink-0 text-[var(--warn)]" />;
    title = "Reconnecting…";
    subtitle = "Hub WebSocket";
  } else if (workingAgents.length > 0) {
    const lead = workingAgents[0]!;
    targetAgentId = lead.id;
    icon = <SpinnerIcon size={13} className="shrink-0 text-[var(--accent)]" />;
    title = workingAgents.length === 1 ? lead.name : `${workingAgents.length} agents working`;
    subtitle = lead.host;
  } else if (waitingAgents.length > 0) {
    const lead = waitingAgents[0]!;
    targetAgentId = lead.id;
    icon = <span className="tb-dot tb-dot-warn" />;
    title = waitingAgents.length === 1 ? lead.name : `${waitingAgents.length} sessions waiting`;
    subtitle = "Fleet & Flows · click to inspect";
  }

  return (
    <button
      type="button"
      onClick={() => onJumpToFlows(targetAgentId)}
      className="flex w-full items-center gap-2.5 rounded-lg border border-[var(--border)] bg-[var(--card-elevated)] px-2.5 py-2 text-left transition hover:border-[var(--border-strong)]"
    >
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12px] font-medium text-[var(--fg)]">{title}</span>
        {subtitle && (
          <span className="mono block truncate text-[10.5px] text-[var(--fg-muted)]">{subtitle}</span>
        )}
      </span>
    </button>
  );
}
