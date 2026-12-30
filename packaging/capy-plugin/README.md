# Capy Plugin for TUI Bridge & Coordination Board

Bundles native Capy agent hooks (`hooks.ts`) and a `board-coordination` skill so Capy threads (cloud and paired devices) stay synchronized with your Coordination Board and other coding harnesses.

## 1. Connect MCP Servers in Capy (`Settings → MCP & plugins`)

1. **Shared Memory & Board (works on Cloud VMs + paired devices):**
   - Transport: **Streamable HTTP**
   - URL: your XOR / Board MCP endpoint (e.g. `https://systemofreason.com/mcp`)
   - Header: `Authorization: Bearer <your_api_key>`
2. **Local TUI Bridge MCP (on paired desktop/dock machines):**
   - Transport: **STDIO**
   - Command: `tui-bridge`
   - Arguments: `mcp`
3. *(Optional)* **TUI Bridge MCP from Capy Cloud VMs over Tailscale:**
   - Enable Capy's Tailscale integration with an ephemeral tag (e.g. `tag:capy`).
   - Add a narrow Tailscale ACL allowing `tag:capy` to reach your hub's HTTPS/MCP port.
   - Add a STDIO MCP server running `npx -y mcp-remote https://<your-hub-tailnet-host>/mcp --header "Authorization: Bearer <token>"`.

## 2. Install the Hooks & Skill Plugin in Capy

- Point Capy's **Add plugin from GitHub** at this repository subpath (`packaging/capy-plugin`), or run `plugin_save` from inside a Capy thread.
- Set `XOR_API_KEY` (and optional `XOR_BASE_URL`) in your Capy project's environment variables if you want automatic `sessionStart` inbox injection and `stop` turn-end mirroring onto linked Board threads (`thr_...`).
- On paired local devices, approve the plugin's SHA-256 digest once under **Settings → Devices → Plugin hooks**.
