#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${TUI_BRIDGE_REPO:-https://github.com/rblalock/tui-bridge.git}"
INSTALL_DIR="${TUI_BRIDGE_HOME:-$HOME/.local/share/tui-bridge}"
BIN_DIR="${TUI_BRIDGE_BIN_DIR:-$HOME/.local/bin}"

# Verify Node.js 24+ (native TypeScript execution & node:sqlite are built in)
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 24+ is required. Install from https://nodejs.org or via mise/nvm." >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 24 ]; then
  echo "Error: Node.js 24+ is required (found v$("$NODE_BIN" -v))." >&2
  exit 1
fi

mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR" "$HOME/.config/tui-bridge"

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "Updating TUI Bridge in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" pull --ff-only origin main
else
  echo "Cloning TUI Bridge into $INSTALL_DIR..."
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

echo "Installing dependencies..."
cd "$INSTALL_DIR"
if command -v pnpm >/dev/null 2>&1; then
  pnpm install
elif command -v corepack >/dev/null 2>&1; then
  corepack pnpm install
else
  npx -y pnpm@10 install
fi

cat > "$BIN_DIR/tui-bridge" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$INSTALL_DIR/packages/cli/src/cli.ts" "\$@"
EOF
chmod +x "$BIN_DIR/tui-bridge"

echo ""
echo "Installed tui-bridge -> $BIN_DIR/tui-bridge"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    echo "Add $BIN_DIR to your PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\")"
    ;;
esac

echo ""
echo "Try it immediately:"
echo "  tui-bridge --demo             # interactive 3-host demo (zero config)"
echo "  tui-bridge                    # launch live command center"
echo "  tui-bridge service install    # run daemon on boot (systemd / launchd)"
echo "  tui-bridge update             # pull updates & restart service"
