import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { safeExec } from "@tui-bridge/sdk";

const MOD_NAMES = ["tui-bridge-hud", "tui-bridge-fleet", "tui-bridge-board"] as const;
const LAYOUT_NAME = "tui-bridge";

function resolveRepoRoot(): string {
  const cliEntry = fileURLToPath(import.meta.url);
  return resolve(dirname(cliEntry), "..", "..", "..");
}

function resolveHerdrAppHome(): string {
  return process.env["HERDR_APP_HOME"] || join(homedir(), ".config", "herdr-app");
}

function resolveHerdrAppBin(): string | null {
  const home = homedir();
  for (const c of [
    join(home, ".local", "bin", "herdr-app"),
    "/opt/homebrew/bin/herdr-app",
    "/usr/local/bin/herdr-app",
    "/usr/bin/herdr-app",
    "/Applications/Herdr.app/Contents/MacOS/herdr-app",
  ]) {
    if (existsSync(c)) return c;
  }
  return null;
}

function resolveHcBin(): string | null {
  const home = homedir();
  for (const c of [
    join(home, ".local", "bin", "hc"),
    join(home, ".local", "bin", "herdr-core"),
    "/opt/homebrew/bin/hc",
    "/usr/local/bin/hc",
  ]) {
    if (existsSync(c)) return c;
  }
  return null;
}

function printHerdrHelp(): void {
  process.stdout.write(`tui-bridge herdr — Native Herdr Core (hc) & Herdr App GPUI Integration

Usage:
  tui-bridge herdr [status]                 Show hc, herdr-app, mods, and layout readiness
  tui-bridge herdr install [--no-layout] [--switch]
                                            Install native GPUI mods & layout into ~/.config/herdr-app and run herdr-app check
  tui-bridge herdr check                    Verify all installed TUI Bridge mods via herdr-app check
  tui-bridge herdr layout [name]            Switch herdr-app layout (default: tui-bridge; use "main" to restore)
  tui-bridge herdr remove                   Remove TUI Bridge mods & layout from ~/.config/herdr-app
`);
}

export async function runHerdrCommand(
  rest: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (flags["help"] || rest[0] === "help") {
    printHerdrHelp();
    return;
  }

  const sub = (rest[0] || "status").toLowerCase();
  const repoRoot = resolveRepoRoot();
  const appHome = resolveHerdrAppHome();
  const appBin = resolveHerdrAppBin();
  const hcBin = resolveHcBin();
  const appRunning = existsSync(join(appHome, "herdr-app.sock"));

  if (sub === "status") {
    const hcVer = hcBin ? await safeExec(hcBin, ["--version"], { timeoutMs: 1500 }) : null;
    const appVer = appBin ? await safeExec(appBin, ["--version"], { timeoutMs: 1500 }) : null;
    process.stdout.write(`TUI Bridge · Herdr Integration\n`);
    process.stdout.write(`==============================\n`);
    process.stdout.write(`  herdr-core (hc) : ${hcBin ? `${hcBin} (${hcVer?.stdout.trim() || "ok"})` : "not found ○"}\n`);
    process.stdout.write(
      `  herdr-app       : ${appBin ? `${appBin} (${appVer?.stdout.trim() || "ok"}) · ${appRunning ? "running ✓" : "closed ○"}` : "not found ○"}\n`,
    );
    process.stdout.write(`  herdr-app home  : ${appHome}\n\n`);
    process.stdout.write(`Native GPUI Mods:\n`);
    for (const m of MOD_NAMES) {
      const installed = existsSync(join(appHome, "mods", m, "main.js"));
      process.stdout.write(`  ${installed ? "✓" : "○"} ${m.padEnd(20)} ${installed ? "installed" : "not installed"}\n`);
    }
    const layoutInstalled = existsSync(join(appHome, "layouts", `${LAYOUT_NAME}.json`));
    process.stdout.write(
      `  ${layoutInstalled ? "✓" : "○"} ${`${LAYOUT_NAME}.json`.padEnd(20)} ${layoutInstalled ? "installed (Ctrl+Shift+L to switch)" : "not installed"}\n`,
    );
    if (!layoutInstalled) {
      process.stdout.write(`\nInstall everything & verify:\n  tui-bridge herdr install\n`);
    }
    return;
  }

  if (sub === "install") {
    const srcModsRoot = join(repoRoot, "herdr", "mods");
    const srcLayout = join(repoRoot, "herdr", "layouts", `${LAYOUT_NAME}.json`);
    if (!existsSync(srcModsRoot)) {
      process.stderr.write(`✗ Bundled Herdr mods not found at ${srcModsRoot}\n`);
      process.exit(1);
    }

    mkdirSync(join(appHome, "mods"), { recursive: true });
    mkdirSync(join(appHome, "layouts"), { recursive: true });

    let failed = 0;
    for (const m of MOD_NAMES) {
      const src = join(srcModsRoot, m);
      const dst = join(appHome, "mods", m);
      cpSync(src, dst, { recursive: true, force: true });
      if (appBin) {
        const chk = await safeExec(appBin, ["check", dst], { timeoutMs: 8000 });
        if (chk.ok) {
          process.stdout.write(`✓ Installed & verified mod "${m}" -> ${dst}\n`);
        } else {
          failed++;
          process.stderr.write(`✗ Mod "${m}" check failed:\n${chk.stderr || chk.stdout}\n`);
        }
      } else {
        process.stdout.write(`✓ Installed mod "${m}" -> ${dst} (herdr-app not found; skipped check)\n`);
      }
    }

    if (!flags["no-layout"] && existsSync(srcLayout)) {
      const dstLayout = join(appHome, "layouts", `${LAYOUT_NAME}.json`);
      cpSync(srcLayout, dstLayout, { force: true });
      process.stdout.write(`✓ Installed layout "${LAYOUT_NAME}" -> ${dstLayout}\n`);
    }

    if (failed > 0) {
      process.exit(1);
    }

    if (flags["switch"] && appBin && appRunning) {
      const sw = await safeExec(appBin, ["do", "layout.switch", JSON.stringify({ name: LAYOUT_NAME })], {
        timeoutMs: 4000,
      });
      if (sw.ok) {
        process.stdout.write(`✓ Switched herdr-app to layout "${LAYOUT_NAME}"\n`);
      } else {
        process.stderr.write(`! Could not auto-switch layout: ${sw.stderr || sw.stdout}\n`);
      }
    } else {
      process.stdout.write(`\nSwitch to the TUI Bridge layout anytime inside Herdr with Ctrl+Shift+L, or run:\n`);
      process.stdout.write(`  tui-bridge herdr layout tui-bridge\n`);
    }
    return;
  }

  if (sub === "check") {
    if (!appBin) {
      process.stderr.write(`✗ herdr-app binary not found in PATH\n`);
      process.exit(1);
    }
    let failed = 0;
    for (const m of MOD_NAMES) {
      const dst = join(appHome, "mods", m);
      if (!existsSync(dst)) {
        process.stdout.write(`○ ${m}: not installed\n`);
        continue;
      }
      const chk = await safeExec(appBin, ["check", dst], { timeoutMs: 8000 });
      if (chk.ok) {
        process.stdout.write(`✓ ${m}: ok\n`);
      } else {
        failed++;
        process.stderr.write(`✗ ${m}: ${chk.stderr || chk.stdout}\n`);
      }
    }
    if (failed > 0) process.exit(1);
    return;
  }

  if (sub === "layout") {
    if (!appBin || !appRunning) {
      process.stderr.write(`✗ herdr-app is not currently running\n`);
      process.exit(1);
    }
    const name = rest[1] || LAYOUT_NAME;
    const sw = await safeExec(appBin, ["do", "layout.switch", JSON.stringify({ name })], { timeoutMs: 4000 });
    if (sw.ok) {
      process.stdout.write(`✓ Switched herdr-app layout -> ${name}\n`);
    } else {
      process.stderr.write(`✗ Layout switch failed: ${sw.stderr || sw.stdout}\n`);
      process.exit(1);
    }
    return;
  }

  if (sub === "remove" || sub === "uninstall") {
    for (const m of MOD_NAMES) {
      const dst = join(appHome, "mods", m);
      if (existsSync(dst)) {
        rmSync(dst, { recursive: true, force: true });
        process.stdout.write(`✓ Removed mod ${dst}\n`);
      }
    }
    const dstLayout = join(appHome, "layouts", `${LAYOUT_NAME}.json`);
    if (existsSync(dstLayout)) {
      rmSync(dstLayout, { force: true });
      process.stdout.write(`✓ Removed layout ${dstLayout}\n`);
    }
    return;
  }

  process.stderr.write(`Unknown herdr subcommand "${sub}". Run \`tui-bridge herdr --help\`.\n`);
  process.exit(1);
}
