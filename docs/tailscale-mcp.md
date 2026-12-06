# Tailscale Sync & MCP Setup

## 1. Run the Hub on Your Always-On Machine

Create `~/.config/tui-bridge/config.toml` (`chmod 600`):

```toml
[daemon]
role = "hub"
machine_name = "dev-box"
bind_host = "127.0.0.1"
port = 7742
auth_token = "<openssl rand -hex 24>"

[mcp]
enabled = true
allow_actions = ["work-todoist:complete", "agents-herdr:focus"]
```

Start the daemon (or install it as a boot service) and expose it privately on your tailnet:

```bash
tui-bridge service install
tailscale serve --bg http://127.0.0.1:7742
```

`tailscale serve` terminates HTTPS privately on your tailnet (`https://<hub-host>.<tailnet>.ts.net`) without opening any public ports.

## 2. Connect Laptops / Servers as Spokes

On each secondary machine (macOS or Linux), create `~/.config/tui-bridge/config.toml` (`chmod 600`):

```toml
[daemon]
role = "spoke"
machine_name = "laptop"
hub_url = "https://<hub-host>.<tailnet>.ts.net"
auth_token = "<same-token>"
```

Then start it as a background service (`systemd --user` on Linux, `launchd` on macOS):

```bash
tui-bridge service install
```

Spokes push live `NodeSnapshot` updates over outbound WebSockets (`/ws/spoke`) whenever local agents, usage, or host metrics change, reconnect automatically after sleep/wake, and execute targeted actions forwarded from the Hub.

Running `tui-bridge`, `tui-bridge status`, or `tui-bridge mcp` on a spoke automatically connects to its configured `hub_url` so you see the entire fleet from any machine (falling back seamlessly to the local spoke daemon if the Hub is unreachable; pass `--local` to view only the local machine).

## 3. Connect Remote AI Agents over Tailscale MCP

Point any Streamable HTTP MCP client at `https://<hub-host>.<tailnet>.ts.net/mcp` (`POST` JSON-RPC 2.0 + optional `GET` SSE keepalive stream; supports MCP protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05`).

### Authentication

TUI Bridge supports three clean authentication modes for `/mcp` (no OAuth flow — `/.well-known/oauth-protected-resource` is not served, and unauthenticated requests return a self-describing `401` with `WWW-Authenticate: Bearer`):

1. **Scoped Bearer Token (recommended for remote bots & cloud MCP clients):**
   - Header: `Authorization: Bearer <token>` (or URL fallback `?token=<token>` for clients without custom header support).
   - Set a dedicated `[mcp] auth_token` in `~/.config/tui-bridge/config.toml` (or `TUI_BRIDGE_MCP_TOKEN`) so bot tokens stay isolated from your `[daemon] auth_token` mesh key — or reuse `[daemon] auth_token`.
   - Print the token on the Hub with:
     ```bash
     awk -F'"' '/^auth_token/{print $2}' ~/.config/tui-bridge/config.toml
     ```

2. **Opt-In Zero-Token Tailscale Identity Auth (for clients that cannot store custom headers):**
   - Because the Hub binds strictly to `127.0.0.1` and `tailscale serve` proxies into loopback, `tailscale serve` injects unspoofable `Tailscale-User-Login` (and `X-Forwarded-For`) headers.
   - Add to `[mcp]` in `~/.config/tui-bridge/config.toml` on the Hub, then run `tui-bridge service restart`:
     ```toml
     [mcp]
     trust_tailscale_users = ["you@example.com"]
     # For tagged Tailscale bot nodes that don't send Tailscale-User-Login:
     # trust_tailscale_ips = ["100.64.0.42"]
     tailscale_read_only = true # default: read-only tools only without a bearer token
     ```
   - Any MCP client on your tailnet can then connect with **just the URL** `https://<hub-host>.<tailnet>.ts.net/mcp` — zero tokens or headers needed, while `/ws/spoke` and mutating actions remain bearer-token protected.

3. **Built-In Stdio-to-Hub Bridge (`tui-bridge mcp --hub <url>`):**
   - For local/bot MCP hosts that only support stdio servers or inject tokens via environment variables (`TUI_BRIDGE_MCP_TOKEN` / `TUI_BRIDGE_TOKEN`):
     ```json
     {
       "mcpServers": {
         "tui-bridge": {
           "command": "tui-bridge",
           "args": ["mcp", "--hub", "https://<hub-host>.<tailnet>.ts.net"]
         }
       }
     }
     ```

### Verify Connection

```bash
curl -sS -X POST https://<hub-host>.<tailnet>.ts.net/mcp \
  -H "Authorization: Bearer $(awk -F'"' '/^auth_token/{print $2}' ~/.config/tui-bridge/config.toml)" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

### Exposed Tools & Prompts

- `attention_queue` — One-call executive summary of everything needing attention across all machines
- `fleet_status` — Live and recent agents filtered by host or status
- `agent_detail` — Full metadata and sub-agent tree for one agent
- `agent_output` — Unified recent terminal/transcript output and pending approvals across Herdr, Rex, T3 Code, Codex, Claude Code, and Devin (forwarded transparently to spokes)
- `fleet_search` — Cross-fleet fuzzy search across agents, bots, PRs, tasks, calendar, hosts, and Docker containers
- `work_overview` — Calendar, Todoist, GitHub, and custom work lanes
- `usage_summary` — `24h` / `7d` / `30d` / `90d` tokens, costs, quota limits, per-host (`byHost`), and `topModels` merged across all connected hosts
- `desk_status` — Host diagnostics across all machines
- `container_logs` — Tail Docker logs on the Hub or any connected spoke (`container`, `host?`, `tail?`)
- `machines_list` — Connected fleet health
- `events_recent` — Recent state transitions across the fleet
- `plugins_status` & `refresh` — Inspect loaded plugins and trigger immediate refresh
- `run_action` — Opt-in allowlisted actions (`[mcp] allow_actions = [...]`)
- `<pluginId>__<toolName>` — Plugin-contributed tools (`work-github__pr_checks`, `agents-herdr__read_terminal`, `agents-rex__capture`, and private drop-ins)
- **MCP Prompts (`prompts/list` / `prompts/get`):** `morning_briefing`, `triage_blocked_agents`, `cost_audit`
