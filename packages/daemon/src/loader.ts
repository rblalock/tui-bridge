import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { builtinPlugins } from "@tui-bridge/plugins";
import type { BridgeConfig, PluginManifest } from "@tui-bridge/sdk";

export interface LoadedPlugin {
  manifest: PluginManifest;
  source: "builtin" | "user";
  entryPath?: string;
}

function isPluginManifest(val: unknown): val is PluginManifest {
  if (!val || typeof val !== "object") return false;
  const o = val as Record<string, unknown>;
  return (
    typeof o["id"] === "string" &&
    typeof o["name"] === "string" &&
    typeof o["kind"] === "string" &&
    typeof o["collect"] === "function"
  );
}

/**
 * Loads built-in plugins plus any user/agent-authored plugins dropped into
 * ~/.config/tui-bridge/plugins/<name>/index.{ts,js,mjs} (or single .ts/.js file).
 */
export async function loadAllPlugins(
  config: BridgeConfig,
  onWarn?: (msg: string) => void,
): Promise<LoadedPlugin[]> {
  const loaded: LoadedPlugin[] = [];
  const seenIds = new Set<string>();

  for (const manifest of builtinPlugins()) {
    seenIds.add(manifest.id);
    loaded.push({ manifest, source: "builtin" });
  }

  for (const dir of config.plugins.userDirs) {
    if (!existsSync(dir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.startsWith(".") || entry.startsWith("_")) continue;
      const full = join(dir, entry);
      let candidate = "";
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          for (const name of ["index.ts", "index.mts", "index.js", "index.mjs"]) {
            const p = join(full, name);
            if (existsSync(p)) {
              candidate = p;
              break;
            }
          }
        } else if (/\.(ts|mts|js|mjs)$/.test(entry)) {
          candidate = full;
        }
      } catch {
        continue;
      }
      if (!candidate) continue;

      try {
        const mod = (await import(pathToFileURL(candidate).href)) as Record<string, unknown>;
        const exported = mod["default"] ?? mod["plugin"];
        if (!isPluginManifest(exported)) {
          onWarn?.(`Skipped user plugin ${candidate}: default export is not a valid PluginManifest`);
          continue;
        }
        // User plugins can override a built-in plugin with the same id
        if (seenIds.has(exported.id)) {
          const idx = loaded.findIndex((p) => p.manifest.id === exported.id);
          if (idx >= 0) loaded.splice(idx, 1);
        }
        seenIds.add(exported.id);
        loaded.push({ manifest: exported, source: "user", entryPath: candidate });
      } catch (err) {
        onWarn?.(
          `Failed loading user plugin ${candidate}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return loaded;
}
