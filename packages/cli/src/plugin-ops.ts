import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadAllPlugins } from "@tui-bridge/daemon";
import {
  cacheDir,
  configDir,
  safeExec,
  stableMachineId,
  stateDir,
  verifyPlugin,
  type BridgeConfig,
  type PluginContext,
  type PluginKind,
  type PluginManifest,
} from "@tui-bridge/sdk";
import { restartServiceIfRunning } from "./onboard.ts";

export type ParsedPluginSource =
  | { type: "local"; path: string }
  | { type: "raw-url"; url: string }
  | { type: "git"; repoUrl: string; ref?: string; subpath?: string };

export function parsePluginSource(raw: string): ParsedPluginSource {
  const trimmed = raw.trim();
  const expanded = trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;

  // Explicit local paths or existing local files/directories
  if (
    expanded.startsWith("/") ||
    expanded.startsWith("./") ||
    expanded.startsWith("../") ||
    expanded === "." ||
    existsSync(resolve(expanded))
  ) {
    return { type: "local", path: resolve(expanded) };
  }

  // GitHub blob URL -> raw URL (must precede generic .ts raw-url check!)
  const ghBlob = trimmed.match(
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+\.(ts|mts|js|mjs))$/i,
  );
  if (ghBlob) {
    return {
      type: "raw-url",
      url: `https://raw.githubusercontent.com/${ghBlob[1]}/${ghBlob[2]}/${ghBlob[3]}/${ghBlob[4]}`,
    };
  }

  // Raw single-file URL (e.g. raw.githubusercontent.com/.../index.ts)
  if (/^https?:\/\/.+\.(ts|mts|js|mjs)(\?.*)?$/i.test(trimmed)) {
    return { type: "raw-url", url: trimmed };
  }

  // GitHub web tree URL: https://github.com/owner/repo/tree/branch/sub/dir
  const ghTree = trimmed.match(
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)(?:\/(.+))?\/?$/i,
  );
  if (ghTree) {
    return {
      type: "git",
      repoUrl: `https://github.com/${ghTree[1]}/${ghTree[2]}.git`,
      ref: ghTree[3],
      subpath: ghTree[4]?.replace(/^\/+|\/+$/g, ""),
    };
  }

  // Full git URL (https://... or git@...)
  if (/^(https?:\/\/|git@|ssh:\/\/)/i.test(trimmed)) {
    const clean = trimmed.replace(/\/+$/, "");
    return {
      type: "git",
      repoUrl: clean.endsWith(".git") || clean.startsWith("git@") ? clean : `${clean}.git`,
    };
  }

  // GitHub shorthand: owner/repo[@ref] or owner/repo/sub/path[@ref]
  const atIdx = trimmed.lastIndexOf("@");
  const basePart = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
  const ref = atIdx > 0 ? trimmed.slice(atIdx + 1) : undefined;
  const parts = basePart.split("/").filter(Boolean);
  if (parts.length >= 2) {
    const [owner, repo, ...sub] = parts;
    return {
      type: "git",
      repoUrl: `https://github.com/${owner}/${repo}.git`,
      ref,
      subpath: sub.length > 0 ? sub.join("/") : undefined,
    };
  }

  return { type: "local", path: resolve(expanded) };
}

function findEntryInDir(dir: string): string | null {
  for (const name of ["index.ts", "index.mts", "index.js", "index.mjs", "plugin.ts"]) {
    const candidate = join(dir, name);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function discoverCandidatePluginDirs(rootDir: string): string[] {
  const found: string[] = [];
  const checkParent = (base: string, relPrefix: string) => {
    if (!existsSync(base) || !statSync(base).isDirectory()) return;
    for (const ent of readdirSync(base, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
      const full = join(base, ent.name);
      if (findEntryInDir(full)) {
        found.push(relPrefix ? `${relPrefix}/${ent.name}` : ent.name);
      }
    }
  };
  checkParent(join(rootDir, "examples", "plugins"), "examples/plugins");
  checkParent(join(rootDir, "plugins"), "plugins");
  checkParent(rootDir, "");
  return [...new Set(found)];
}

export interface InstallPluginOptions {
  targetBaseDir?: string;
  overrideName?: string;
  force?: boolean;
  noRestart?: boolean;
}

export interface InstallPluginResult {
  pluginId: string;
  name: string;
  kind: PluginKind;
  scope: "machine" | "account";
  installedDir: string;
  entryPath: string;
  detected: boolean;
  actions: string[];
  mcpTools: string[];
  restarted: boolean;
  restartMessage: string;
}

export async function installPluginFromSource(
  cfg: BridgeConfig,
  rawSource: string,
  opts: InstallPluginOptions = {},
): Promise<InstallPluginResult> {
  const parsed = parsePluginSource(rawSource);
  const stageRoot = mkdtempSync(join(tmpdir(), "tui-bridge-install-"));

  try {
    let stagedPluginDir = join(stageRoot, "plugin");
    let stagedEntry = "";

    if (parsed.type === "local") {
      if (!existsSync(parsed.path)) {
        throw new Error(`Local plugin path not found: ${parsed.path}`);
      }
      const st = statSync(parsed.path);
      if (st.isFile()) {
        mkdirSync(stagedPluginDir, { recursive: true });
        const destFile = join(stagedPluginDir, "index.ts");
        cpSync(parsed.path, destFile);
        stagedEntry = destFile;
      } else {
        const entry = findEntryInDir(parsed.path);
        if (!entry) {
          const candidates = discoverCandidatePluginDirs(parsed.path);
          if (candidates.length > 0) {
            throw new Error(
              `No index.ts at ${parsed.path}. Found plugins inside:\n` +
                candidates.map((c) => `  • ${join(parsed.path, c)}`).join("\n"),
            );
          }
          throw new Error(`No index.ts (or plugin.ts / index.js) found in ${parsed.path}`);
        }
        cpSync(parsed.path, stagedPluginDir, {
          recursive: true,
          filter: (src) => basename(src) !== ".git" && basename(src) !== "node_modules",
        });
        stagedEntry = findEntryInDir(stagedPluginDir)!;
      }
    } else if (parsed.type === "raw-url") {
      const resp = await fetch(parsed.url, { signal: AbortSignal.timeout(15_000) });
      if (!resp.ok) {
        throw new Error(`Failed to fetch ${parsed.url}: HTTP ${resp.status} ${resp.statusText}`);
      }
      const code = await resp.text();
      mkdirSync(stagedPluginDir, { recursive: true });
      stagedEntry = join(stagedPluginDir, "index.ts");
      writeFileSync(stagedEntry, code, "utf8");
    } else {
      const cloneDir = join(stageRoot, "repo");
      const gitArgs = ["clone", "--depth", "1"];
      if (parsed.ref) gitArgs.push("--branch", parsed.ref);
      gitArgs.push(parsed.repoUrl, cloneDir);
      const cloned = await safeExec("git", gitArgs, { timeoutMs: 30_000 });
      if (!cloned.ok) {
        throw new Error(`git clone failed for ${parsed.repoUrl}: ${cloned.stderr || cloned.stdout}`);
      }

      const cloneRoot = resolve(cloneDir);
      const targetInRepo = parsed.subpath ? resolve(cloneRoot, parsed.subpath) : cloneRoot;
      if (targetInRepo !== cloneRoot && !targetInRepo.startsWith(`${cloneRoot}/`)) {
        throw new Error(`Refused invalid plugin subpath "${parsed.subpath}" (escapes repository root).`);
      }
      if (!existsSync(targetInRepo)) {
        throw new Error(`Subpath "${parsed.subpath}" not found in ${parsed.repoUrl}`);
      }
      const st = statSync(targetInRepo);
      if (st.isFile()) {
        mkdirSync(stagedPluginDir, { recursive: true });
        stagedEntry = join(stagedPluginDir, "index.ts");
        cpSync(targetInRepo, stagedEntry);
      } else {
        const directEntry = findEntryInDir(targetInRepo);
        if (directEntry) {
          cpSync(targetInRepo, stagedPluginDir, {
            recursive: true,
            filter: (src) => basename(src) !== ".git" && basename(src) !== "node_modules",
          });
          stagedEntry = findEntryInDir(stagedPluginDir)!;
        } else {
          const candidates = discoverCandidatePluginDirs(targetInRepo);
          if (candidates.length === 1) {
            const onlyDir = join(targetInRepo, candidates[0]!);
            cpSync(onlyDir, stagedPluginDir, {
              recursive: true,
              filter: (src) => basename(src) !== ".git" && basename(src) !== "node_modules",
            });
            stagedEntry = findEntryInDir(stagedPluginDir)!;
          } else if (candidates.length > 1) {
            const base = rawSource.replace(/@[^@]+$/, "");
            throw new Error(
              `Repository contains multiple plugins. Specify one subpath:\n` +
                candidates.map((c) => `  tui-bridge plugin install ${base}/${c}`).join("\n"),
            );
          } else {
            throw new Error(`No plugin entry (index.ts) found in ${rawSource}`);
          }
        }
      }
    }

    // Validate the staged plugin BEFORE touching the user's live plugins directory!
    const modUrl = `${pathToFileURL(stagedEntry).href}?installCheck=${Date.now()}`;
    const mod = (await import(modUrl)) as Record<string, unknown>;
    const manifest = (mod["default"] ?? mod["plugin"]) as PluginManifest | undefined;
    if (!manifest || typeof manifest !== "object") {
      throw new Error(`Plugin module does not export a default or named \`plugin\` PluginManifest.`);
    }

    const ctx: PluginContext = {
      host: cfg.machineName,
      machineId: stableMachineId(cfg.machineName),
      config: cfg.plugins.config[manifest.id] ?? {},
      globalConfig: cfg,
      cacheDir: cacheDir(),
      stateDir: stateDir(),
      nowMs: () => Date.now(),
      log: () => {},
    };
    const report = await verifyPlugin(manifest, ctx);
    if (!report.ok) {
      throw new Error(`Plugin verification failed:\n${report.errors.map((e) => `  • ${e}`).join("\n")}`);
    }

    const folderName = (opts.overrideName || manifest.id)
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!folderName) {
      throw new Error(`Invalid plugin folder id "${manifest.id}"`);
    }

    const targetBase = opts.targetBaseDir ? resolve(opts.targetBaseDir) : join(configDir(), "plugins");
    mkdirSync(targetBase, { recursive: true, mode: 0o700 });
    const installedDir = join(targetBase, folderName);

    if (existsSync(installedDir)) {
      if (!opts.force) {
        throw new Error(
          `Plugin "${folderName}" is already installed at ${installedDir}. Re-run with --force to replace it.`,
        );
      }
      rmSync(installedDir, { recursive: true, force: true });
    }

    cpSync(stagedPluginDir, installedDir, { recursive: true });
    const entryPath = findEntryInDir(installedDir) || join(installedDir, "index.ts");

    const restart = opts.noRestart
      ? { restarted: false, message: "Skipped daemon restart (--no-restart)." }
      : await restartServiceIfRunning();

    return {
      pluginId: manifest.id,
      name: manifest.name,
      kind: manifest.kind,
      scope: manifest.scope,
      installedDir,
      entryPath,
      detected: report.detected,
      actions: Object.keys(manifest.actions ?? {}),
      mcpTools: (manifest.mcpTools ?? []).map((t) => `${manifest.id}__${t.name}`),
      restarted: restart.restarted,
      restartMessage: restart.message,
    };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

export async function removeInstalledPlugin(
  rawId: string,
  opts: { targetBaseDir?: string; noRestart?: boolean } = {},
): Promise<{ removedPath: string; restarted: boolean; restartMessage: string }> {
  const id = rawId.trim();
  if (!id || !/^[a-z0-9][a-z0-9-]{0,60}$/.test(id)) {
    throw new Error(`Invalid plugin id "${rawId}". Pass a kebab-case drop-in plugin id.`);
  }
  const targetBase = opts.targetBaseDir ? resolve(opts.targetBaseDir) : join(configDir(), "plugins");
  const targetDir = join(targetBase, id);
  const targetFile = join(targetBase, `${id}.ts`);

  let removedPath = "";
  if (existsSync(targetDir)) {
    rmSync(targetDir, { recursive: true, force: true });
    removedPath = targetDir;
  } else if (existsSync(targetFile)) {
    rmSync(targetFile, { force: true });
    removedPath = targetFile;
  } else {
    throw new Error(
      `Drop-in plugin "${id}" not found in ${targetBase}. (Built-in plugins can be disabled via [plugins] disabled = ["${id}"] in config.toml.)`,
    );
  }

  const restart = opts.noRestart
    ? { restarted: false, message: "Skipped daemon restart (--no-restart)." }
    : await restartServiceIfRunning();

  return {
    removedPath,
    restarted: restart.restarted,
    restartMessage: restart.message,
  };
}

export function buildAgentPluginPrompt(goal: string, kind?: PluginKind): string {
  const cleanGoal = goal.trim() || "<describe the tool, API, or metric you want to integrate>";
  const kindHint = kind
    ? `Use plugin kind \`${kind}\`.`
    : `Pick the best plugin kind (\`agent-source\`, \`work-source\`, \`usage-source\`, \`host-source\`, or \`custom-widget\`).`;

  return [
    `Build and onboard a drop-in TUI Bridge plugin for: ${cleanGoal}`,
    ``,
    `Follow this exact workflow:`,
    `1. Run \`tui-bridge plugin docs\` (and \`tui-bridge onboard --json\`) to inspect the PluginManifest TypeScript contract, rules, and this machine's environment.`,
    `2. ${kindHint} Scaffold it with:`,
    `   \`tui-bridge plugin new <kebab-id> --kind <kind>\``,
    `3. Implement the plugin in \`~/.config/tui-bridge/plugins/<kebab-id>/index.ts\` following all Node 24 drop-in rules:`,
    `   - Zero third-party imports (Node 24 built-ins + global \`fetch\` only; do not import \`@tui-bridge/sdk\`).`,
    `   - Erasable TypeScript syntax only (no \`enum\`, \`namespace\`, or constructor parameter properties).`,
    `   - Read settings/tokens from both \`ctx.config\` (table \`[<kebab-id>]\` in \`~/.config/tui-bridge/config.toml\`) and env vars; return \`false\` quickly in \`detect()\` if unconfigured.`,
    `   - Never write to \`stdout\` (use \`ctx.log(...)\`) and never leak secrets into snapshots or MCP outputs.`,
    `   - Include useful read-only \`mcpTools\` (auto-exposed as \`<kebab-id>__<tool>\`) and any clickable \`actions\` where appropriate.`,
    `4. Verify contract, \`detect()\`, \`collect()\`, and all 4 responsive TUI sizes headlessly:`,
    `   \`tui-bridge plugin verify ~/.config/tui-bridge/plugins/<kebab-id>/index.ts\``,
    `5. Load it into the daemon (\`tui-bridge service restart\` if installed) and confirm with \`tui-bridge status\`.`,
    `6. If the user asked to place the plugin on a specific or custom tab (or customize themes/layout), run \`tui-bridge docs customization\` and update \`~/.config/tui-bridge/config.toml\` (\`tab = "<tab-id>"\`, \`priority\`, \`[[tabs]]\`, or \`[themes.<name>]\`).`,
    `7. Reply with: the installed file path, any \`[<kebab-id>]\` / \`[[tabs]]\` config snippet for \`~/.config/tui-bridge/config.toml\`, and the new MCP tool names.`,
  ].join("\n");
}

export function copyToClipboard(text: string): boolean {
  const candidates: Array<[string, string[]]> =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : [
          ["wl-copy", []],
          ["xclip", ["-selection", "clipboard"]],
          ["xsel", ["--clipboard", "--input"]],
        ];
  for (const [bin, args] of candidates) {
    const res = spawnSync(bin, args, { input: text, encoding: "utf8", timeout: 2500 });
    if (res.status === 0) return true;
  }
  return false;
}

export async function runPluginDocsCommand(
  cfg: BridgeConfig,
  repoRoot: string,
  flags: Record<string, string | boolean>,
): Promise<void> {
  const guidePath = join(repoRoot, "docs", "creating-a-plugin.md");
  const contractPath = join(repoRoot, ".agents", "skills", "tui-bridge-plugin", "references", "contract.md");
  const customPath = join(repoRoot, "docs", "customization.md");
  const examplesDir = join(repoRoot, "examples", "plugins");
  const loaded = await loadAllPlugins(cfg);
  const userPlugins = loaded.filter((p) => p.source === "user").map((p) => p.manifest.id);
  const examples = existsSync(examplesDir)
    ? readdirSync(examplesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && findEntryInDir(join(examplesDir, d.name)))
        .map((d) => join(examplesDir, d.name, "index.ts"))
    : [];

  const guideText = existsSync(guidePath) ? readFileSync(guidePath, "utf8").trimEnd() : "";
  const contractText = existsSync(contractPath) ? readFileSync(contractPath, "utf8").trimEnd() : "";
  const customizationText = existsSync(customPath) ? readFileSync(customPath, "utf8").trimEnd() : "";

  if (flags["json"]) {
    process.stdout.write(
      `${JSON.stringify(
        {
          environment: {
            nodeVersion: process.versions.node,
            platform: `${process.platform}/${process.arch}`,
            hostname: cfg.machineName,
            role: cfg.role,
            configPath: join(configDir(), "config.toml"),
            pluginsDir: join(configDir(), "plugins"),
            userPluginDirs: cfg.plugins.userDirs,
            installedUserPlugins: userPlugins,
            examplePlugins: examples,
            configuredTabs: cfg.ui.tabs,
            configuredThemes: Object.keys(cfg.ui.themes),
          },
          commands: {
            onboard: "tui-bridge onboard --json",
            customizationDocs: "tui-bridge docs customization",
            scaffold: "tui-bridge plugin new <id> --kind <kind>",
            install: "tui-bridge plugin install <owner/repo|path|url>",
            verify: "tui-bridge plugin verify <path>",
            reload: "tui-bridge service restart",
            status: "tui-bridge status",
            prompt: 'tui-bridge plugin prompt "<goal>"',
          },
          guideMarkdown: guideText,
          customizationMarkdown: customizationText,
          contractMarkdown: contractText,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  const header = [
    `# TUI Bridge Plugin Environment (Live)`,
    `- Node.js      : v${process.versions.node} (native TypeScript, erasable syntax only, zero third-party imports for drop-ins)`,
    `- Config file  : ${join(configDir(), "config.toml")}`,
    `- Drop-in dir  : ${join(configDir(), "plugins")}`,
    `- User dirs    : ${cfg.plugins.userDirs.length > 0 ? cfg.plugins.userDirs.join(", ") : "(none configured)"}`,
    `- User plugins : ${userPlugins.length > 0 ? userPlugins.join(", ") : "(none yet)"}`,
    examples.length > 0 ? `- Examples     : ${examples.join(", ")}` : "",
    `- Quick loop   : \`tui-bridge plugin new <id> --kind <kind>\` -> edit -> \`tui-bridge plugin verify <path>\` -> \`tui-bridge service restart\``,
    `- Install 3rd  : \`tui-bridge plugin install <owner/repo[/subpath]|local-path|raw-ts-url>\``,
    `- Custom tabs  : \`tui-bridge docs customization\` (configure \`[[tabs]]\`, \`[<id>] tab = "ops"\`, \`[themes.<name>]\`)`,
    ``,
    `---`,
    ``,
  ]
    .filter((l) => l !== "" || true)
    .join("\n");

  process.stdout.write(header);
  if (guideText) process.stdout.write(`${guideText}\n\n---\n\n`);
  if (customizationText) process.stdout.write(`${customizationText}\n\n---\n\n`);
  if (contractText) process.stdout.write(`${contractText}\n`);
}
