import type { AgentItem, BoardThread } from "@tui-bridge/sdk/browser";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogTitle,
} from "../ui/primitives.tsx";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  threads: BoardThread[];
  agents: AgentItem[];
  onSelectThread: (threadId: string) => void;
  onSelectAgent: (agentId: string) => void;
  onNewThread: () => void;
  onRefresh: () => void;
  onToggleTheme: () => void;
  onOpenShortcuts: () => void;
}

export function CommandPalette({
  open,
  onOpenChange,
  threads,
  agents,
  onSelectThread,
  onSelectAgent,
  onNewThread,
  onRefresh,
  onToggleTheme,
  onOpenShortcuts,
}: Props) {
  const closeAnd = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogBackdrop className="tb-backdrop" />
      <DialogContent className="tb-dialog tb-dialog-top overflow-hidden p-0">
        <DialogTitle className="sr-only">Command Palette</DialogTitle>
        <Command aria-label="Quick jump and actions" className="flex flex-col">
          <div className="border-b border-[var(--border)] px-3 py-2.5">
            <CommandInput
              placeholder="Jump to thread, live agent, or action…"
              className="w-full bg-transparent text-[13.5px] text-[var(--fg)] outline-none placeholder:text-[var(--fg-subtle)]"
            />
          </div>
          <CommandList className="max-h-[360px] overflow-y-auto py-1">
            <CommandEmpty className="px-4 py-6 text-center text-[12.5px] text-[var(--fg-muted)]">
              No matching threads, agents, or actions.
            </CommandEmpty>

            <CommandGroup>
              <CommandGroupLabel className="px-3 py-1.5 text-[11px] font-semibold text-[var(--fg-subtle)]">
                Actions
              </CommandGroupLabel>
              <CommandItem
                value="new-task-thread"
                onSelect={() => closeAnd(onNewThread)}
                className="flex cursor-pointer items-center justify-between px-3 py-2 text-[13px] data-[highlighted]:bg-[var(--surface-hover)]"
              >
                <span>New Board task or discussion</span>
                <span className="mono text-[11px] text-[var(--fg-muted)]">N</span>
              </CommandItem>
              <CommandItem
                value="refresh-hub-snapshot"
                onSelect={() => closeAnd(onRefresh)}
                className="flex cursor-pointer items-center justify-between px-3 py-2 text-[13px] data-[highlighted]:bg-[var(--surface-hover)]"
              >
                <span>Refresh fleet and sync Board</span>
                <span className="mono text-[11px] text-[var(--fg-muted)]">Sync</span>
              </CommandItem>
              <CommandItem
                value="toggle-theme"
                onSelect={() => closeAnd(onToggleTheme)}
                className="flex cursor-pointer items-center justify-between px-3 py-2 text-[13px] data-[highlighted]:bg-[var(--surface-hover)]"
              >
                <span>Switch dark / light theme</span>
                <span className="mono text-[11px] text-[var(--fg-muted)]">Theme</span>
              </CommandItem>
              <CommandItem
                value="keyboard-shortcuts-help"
                onSelect={() => closeAnd(onOpenShortcuts)}
                className="flex cursor-pointer items-center justify-between px-3 py-2 text-[13px] data-[highlighted]:bg-[var(--surface-hover)]"
              >
                <span>Keyboard shortcuts</span>
                <span className="mono text-[11px] text-[var(--fg-muted)]">?</span>
              </CommandItem>
            </CommandGroup>

            {threads.length > 0 && (
              <CommandGroup>
                <CommandGroupLabel className="px-3 py-1.5 text-[11px] font-semibold text-[var(--fg-subtle)]">
                  Board threads
                </CommandGroupLabel>
                {threads.slice(0, 12).map((t) => (
                  <CommandItem
                    key={t.id}
                    value={`thread ${t.title} ${t.channel} ${t.author} ${t.id}`}
                    onSelect={() => closeAnd(() => onSelectThread(t.id))}
                    className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-[13px] data-[highlighted]:bg-[var(--surface-hover)]"
                  >
                    <span className="truncate">{t.title}</span>
                    <span className="mono shrink-0 text-[11px] text-[var(--fg-muted)]">
                      #{t.channel} · {t.status}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {agents.length > 0 && (
              <CommandGroup>
                <CommandGroupLabel className="px-3 py-1.5 text-[11px] font-semibold text-[var(--fg-subtle)]">
                  Live fleet
                </CommandGroupLabel>
                {agents.slice(0, 10).map((a) => (
                  <CommandItem
                    key={a.id}
                    value={`agent ${a.name} ${a.host} ${a.workspace} ${a.kind}`}
                    onSelect={() => closeAnd(() => onSelectAgent(a.id))}
                    className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2 text-[13px] data-[highlighted]:bg-[var(--surface-hover)]"
                  >
                    <span className="truncate">{a.name}</span>
                    <span className="mono shrink-0 text-[11px] text-[var(--fg-muted)]">
                      {a.host} · {a.status}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
