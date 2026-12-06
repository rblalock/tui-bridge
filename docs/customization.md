# Customizing TUI Bridge — Tabs, Layouts, Plugin Placement & Themes

TUI Bridge works out of the box with **zero configuration** (4 default tabs: `CMD`, `WORK`, `DESK`, `PLUGINS`), while giving both **humans** and **AI coding agents** complete control over tabs, plugin placement, responsive layouts, and color themes via `~/.config/tui-bridge/config.toml`.

> Tip for AI agents: run `tui-bridge docs customization` (or `tui-bridge plugin docs --json`) to read this guide and inspect the machine's live config path.

---

## 1. Mental Model: Plugins Emit Data, Tabs Arrange Views

Plugins **never draw raw terminal pixels or hardcode pages**. Each plugin returns normalized data structures from `collect(ctx)`:

| Plugin Kind | Emits | Default Tab | Can Move to Other Tabs? |
| :--- | :--- | :--- | :--- |
| `agent-source` | `agents[]`, `recentAgents[]`, `bots[]` | `CMD` | Powers `CMD` (`LANES`, `SPLIT`, `CARDS`, `GRAPH`, `RECENT`) |
| `work-source` | `workLanes[]` | `WORK` | **Yes** — place on `WORK`, `DESK`, or any custom tab (`ops`, `biz`, etc.) |
| `usage-source` | `usage` | `WORK` | **Yes** — reference as `"usage"` or `"usage-aggregator"` on any tab |
| `host-source` | `hostSections[]` | `DESK` | **Yes** — place on `DESK`, `WORK`, or any custom tab |
| `custom-widget` | `customWidgets[]` | `DESK` | **Yes** — place on `DESK`, `WORK`, or any custom tab |

All plugins — regardless of which tab displays them — also feed the unified **Attention Queue** (`tui-bridge status` & `attention_queue` MCP), **Fuzzy Search** (`/`), and **Domain MCP** (`<pluginId>__<toolName>`).

---

## 2. Default UI Preferences (`[ui]`)

Configure startup defaults in `~/.config/tui-bridge/config.toml`:

```toml
[ui]
theme = "obsidian"      # omarchy | obsidian | midnight | daylight | <custom-theme-name>
cmd_mode = "lanes"      # lanes | split | cards | graph | recent
usage_window = "7d"     # 24h | 7d | 30d | 90d
default_tab = "cmd"     # cmd | work | desk | plugins | <custom-tab-id>
show_sub_agents = false # false = SUBS: NESTED, true = SUBS: FLAT
```

---

## 3. Moving & Ordering Plugins (1-Line Placement)

Every plugin already has a `[<plugin-id>]` table in `config.toml`. Add `tab`, `priority`, or `hidden` right inside it (or under `[plugins.placement.<plugin-id>]`):

```toml
# Move http-health onto a brand-new OPS tab (auto-created automatically!)
[http-health]
urls = ["https://api.example.com/health"]
tab = "ops"
priority = 10

# Put Vercel deploys next to it on the same OPS tab
[vercel-deploys]
tab = "ops"
priority = 20

# Move Docker onto WORK, or hide a noisy panel from TUI while keeping its MCP tools live
[desk-docker]
priority = 50
# hidden = true
```

**Auto-tab magic:** if any plugin sets `tab = "ops"` and no `[[tabs]]` block defines `"ops"`, TUI Bridge automatically creates an `OPS` tab right before `PLUGINS` (accessible via number key `4`, mouse click, or `/` search).

---

## 4. Custom Tabs & Layouts (`[[tabs]]`)

Use `[[tabs]]` to create custom pages, rename/hide default tabs, pick exact plugin order, or control column count and layout mode:

```toml
# Add a custom OPS tab (inserted before PLUGINS -> keys 1..5)
[[tabs]]
id = "ops"
label = "OPS"
plugins = ["vercel-deploys", "http-health", "desk-docker"]
layout = "auto"         # auto | columns | grid | rows
columns = 3             # optional max columns (1..4)
exclusive = true        # true = move listed plugins here instead of mirroring

# Override a built-in tab (e.g. customize WORK order or hide DESK)
[[tabs]]
id = "work"
label = "WORK"
plugins = ["work-todoist", "usage", "work-github"]
layout = "columns"
```

### How `[[tabs]]` Merges With Defaults
- **By default (`replace_default_tabs = false`):**
  - Built-in tabs (`CMD`, `WORK`, `DESK`, `PLUGINS`) stay intact.
  - A `[[tabs]]` entry with an existing built-in `id` (`cmd`, `work`, `desk`, `plugins`) overrides that tab's `label`, `plugins`, `layout`, `columns`, or `hidden = true`.
  - Any new `id` (e.g. `ops`, `infra`, `home`) is inserted right before `PLUGINS`.
- **Full tab bar control (`replace_default_tabs = true` under `[ui]`):**
  - Renders **only** the tabs listed in `[[tabs]]`, in the exact order listed.

### Responsive Layout Modes & Breakpoints

TUI Bridge adapts every tab across 4 terminal width tiers automatically:
- `compact` (`< 80 cols`) → max `1` column
- `standard` (`80–129 cols`) → max `2` columns
- `wide` (`130–199 cols`) → max `3` columns
- `ultrawide` (`200+ cols`) → max `4` columns

Layout choices per tab (`layout = "..."`):
- `columns`: Side-by-side panels capped at the tier's max columns (never crushes 6 lanes into skinny slivers — press `[` / `]` to slide across overflow lanes).
- `grid`: Distributes widgets across up to `columns` (default 3) columns and stacks extra widgets vertically inside each column.
- `rows`: Full-width vertical stack (great for narrow splits or wide log/table widgets).
- `auto`: Uses `columns` for `WORK` / lane-centric tabs and `grid` for `DESK` / multi-section tabs.

### Layout Limitations to Keep in Mind
- **`CMD` (`agent-source`)** uses specialized multi-agent views (`LANES`, `SPLIT`, `CARDS`, `GRAPH`, `RECENT`). Keep `id = "cmd"` in your tab bar for live coding agents.
- **Empty collapsible lanes** (such as `work-calendar` with 0 events today) automatically collapse into a sleek 1-line top bar when placed on a tab with other active widgets.
- **Number shortcuts** map `1`–`9` to the first 9 visible tabs; all tabs are also clickable in the header bar and searchable via `/`.

---

## 5. Custom Themes (`[themes.<name>]`)

TUI Bridge includes 4 built-in themes (`omarchy` live-synced from `~/.config/omarchy/current/theme/colors.toml`, `obsidian`, `midnight`, and `daylight`), plus **unlimited custom themes** defined in `config.toml`.

Every custom theme inherits from a `base` (`obsidian`, `midnight`, `daylight`, or `omarchy`) and auto-derives missing surface layers (`panel_focus`, `raised`, `grid`, `muted`, `faint`, `heat_low/mid/high`) — so you can override **2 accent colors** OR craft a complete palette!

### Example: Full Custom Palette (Catppuccin Mocha)

```toml
[ui]
theme = "catppuccin"

[themes.catppuccin]
label = "Catppuccin Mocha"
base = "obsidian"
bg = "#1e1e2e"
panel = "#181825"
panel_focus = "#242438"
raised = "#313244"
grid = "#45475a"
white = "#cdd6f4"
text = "#bac2de"
muted = "#a6adc8"
faint = "#6c7086"
blue = "#89b4fa"
teal = "#94e2d5"
green = "#a6e3a1"
amber = "#f9e2af"
red = "#f38ba8"
violet = "#cba6f7"
```

### Example: Minimal 3-Line Accent Override

```toml
[ui]
theme = "synth"

[themes.synth]
label = "Synthwave"
base = "obsidian"
blue = "#ff79c6"
teal = "#50fa7b"
```

Custom themes automatically appear in:
- `t` (theme cycler)
- `/` fuzzy search (`[THEME] ...`)
- `tui-bridge --theme <name>`
- `tui/agent` live UI MCP (`setTheme`)

---

## 6. Telling an AI Agent to Customize Your Setup

Because every layout, tab, placement, and theme setting lives in `~/.config/tui-bridge/config.toml`, you can prompt Claude Code, Codex, T3 Code, or Cursor directly:

> *"Read `tui-bridge docs customization`, install `./examples/plugins/http-health` and `./examples/plugins/vercel-deploys`, put them plus Docker on a new `OPS` tab, and add a Gruvbox dark theme to my `~/.config/tui-bridge/config.toml`."*
