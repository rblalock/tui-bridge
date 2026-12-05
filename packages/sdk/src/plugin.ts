import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PluginCollectResult, PluginContext, PluginManifest } from "./types.ts";

const execFileAsync = promisify(execFile);

/**
 * Helper to define a strongly-typed TUI Bridge plugin.
 */
export function definePlugin(manifest: PluginManifest): PluginManifest {
  return manifest;
}

export interface PluginVerificationReport {
  ok: boolean;
  pluginId: string;
  detected: boolean;
  durationMs: number;
  errors: string[];
  warnings: string[];
  summary: {
    agents: number;
    recentAgents: number;
    bots: number;
    workLanes: number;
    hostSections: number;
    customWidgets: number;
    attention: number;
    hasUsage: boolean;
    actions: number;
    mcpTools: number;
  };
  result?: PluginCollectResult;
}

export async function verifyPlugin(
  plugin: PluginManifest,
  ctx: PluginContext,
): Promise<PluginVerificationReport> {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!plugin.id || !/^[a-z0-9][a-z0-9-]{1,48}$/.test(plugin.id)) {
    errors.push(`Invalid plugin id "${plugin.id}": use lowercase kebab-case (a-z, 0-9, -).`);
  }
  if (!plugin.name) errors.push("Missing plugin.name.");
  if (!plugin.description) warnings.push("Missing plugin.description.");
  if (!plugin.pollIntervalMs || plugin.pollIntervalMs < 1000) {
    warnings.push("pollIntervalMs < 1000ms may cause excessive CPU usage.");
  }
  if (typeof plugin.collect !== "function") {
    errors.push("plugin.collect must be a function.");
  }

  let detected = true;
  if (plugin.detect) {
    try {
      detected = Boolean(await plugin.detect(ctx));
    } catch (err) {
      errors.push(`detect() threw: ${err instanceof Error ? err.message : String(err)}`);
      detected = false;
    }
  }

  const started = Date.now();
  let result: PluginCollectResult | undefined;
  if (errors.length === 0 && detected) {
    try {
      result = await plugin.collect(ctx);
      if (!result || typeof result !== "object") {
        errors.push("collect() must return an object.");
      }
    } catch (err) {
      errors.push(`collect() threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const durationMs = Date.now() - started;
  if (durationMs > 8000) {
    warnings.push(`collect() took ${durationMs}ms (> 8s); consider caching or tighter timeouts.`);
  }

  return {
    ok: errors.length === 0,
    pluginId: plugin.id,
    detected,
    durationMs,
    errors,
    warnings,
    summary: {
      agents: result?.agents?.length ?? 0,
      recentAgents: result?.recentAgents?.length ?? 0,
      bots: result?.bots?.length ?? 0,
      workLanes: result?.workLanes?.length ?? 0,
      hostSections: result?.hostSections?.length ?? 0,
      customWidgets: result?.customWidgets?.length ?? 0,
      attention: result?.attention?.length ?? 0,
      hasUsage: Boolean(result?.usage),
      actions: Object.keys(plugin.actions ?? {}).length,
      mcpTools: plugin.mcpTools?.length ?? 0,
    },
    result,
  };
}

export async function safeExec(
  command: string,
  args: string[],
  options: { timeoutMs?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> {
  try {
    const res = await execFileAsync(command, args, {
      timeout: options.timeoutMs ?? 6000,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      env: options.env ?? process.env,
    });
    return { ok: true, stdout: res.stdout, stderr: res.stderr, code: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
      code: typeof e.code === "number" ? e.code : 1,
    };
  }
}

const SAFE_URL_SCHEME_RE = /^(https?|mailto|t3code|vscode|cursor|obsidian|linear|slack):\/\//i;

export async function openExternalUrl(
  url: string,
  options: { preferRex?: boolean } = {},
): Promise<{ ok: boolean; message: string }> {
  const trimmed = url.trim();
  if (!SAFE_URL_SCHEME_RE.test(trimmed) && !/^mailto:/i.test(trimmed)) {
    return { ok: false, message: "Refused unsupported URL scheme." };
  }
  if (options.preferRex || process.env["REX_BLOCK"]) {
    const rexRes = await safeExec("rex", ["open", "--autostart=false", "--", trimmed], { timeoutMs: 4000 });
    if (rexRes.ok) {
      return { ok: true, message: `Opened on Rex client: ${trimmed}` };
    }
  }
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", trimmed] : [trimmed];
  const res = await safeExec(cmd, args, { timeoutMs: 4000 });
  return res.ok
    ? { ok: true, message: `Opened ${trimmed}` }
    : { ok: false, message: res.stderr.trim() || `Failed to open ${trimmed}` };
}

export function formatAge(sinceMs: number, nowMs = Date.now()): string {
  if (!sinceMs || sinceMs <= 0) return "—";
  const diff = Math.max(0, Math.floor((nowMs - sinceMs) / 1000));
  if (diff < 60) return "NOW";
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `${days}d`;
}

export function formatCompactNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n >= 1000) return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `$${n.toFixed(2)}`;
}

export function formatRate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "0 B/s";
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  if (bps >= 1024) return `${Math.round(bps / 1024)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0m";
  const days = Math.floor(seconds / 86400);
  const hrs = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hrs}h`;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}
