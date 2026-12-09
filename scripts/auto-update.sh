#!/usr/bin/env bash
# Scheduled spoke auto-update for TUI Bridge (launchd: dev.tuibridge.update).
# Runs `tui-bridge update`, which is a no-op when origin/main has not moved, never
# touches a dirty or diverged checkout, and leaves the running daemon alone on failure.
set -u
# Keep the caller's PATH (the launchd plist puts the right node first); only append fallbacks.
export PATH="${PATH:+$PATH:}$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export CI=true
# Works both from the repo (scripts/) and from a stable copy in ~/.local/bin.
REPO="${TUI_BRIDGE_REPO:-$HOME/repos/tui-bridge}"
LOG_DIR="$HOME/Library/Logs"
[ "$(uname -s)" = "Darwin" ] || LOG_DIR="$HOME/.local/state/tui-bridge"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/tui-bridge-update.log"

# Keep the log bounded (~1 MB).
if [ -f "$LOG" ] && [ "$(wc -c <"$LOG" | tr -d ' ')" -gt 1000000 ]; then
  mv -f "$LOG" "$LOG.1"
fi

{
  echo "[$(date '+%Y-%m-%d %H:%M:%S %Z')] auto-update start (repo $REPO, at $(git -C "$REPO" rev-parse --short HEAD 2>/dev/null))"
  node "$REPO/packages/cli/src/cli.ts" update </dev/null 2>&1
  rc=$?
  echo "[$(date '+%Y-%m-%d %H:%M:%S %Z')] auto-update end rc=$rc (at $(git -C "$REPO" rev-parse --short HEAD 2>/dev/null))"
  exit $rc
} >>"$LOG" 2>&1
