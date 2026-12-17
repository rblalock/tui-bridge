import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeConfig } from "@tui-bridge/sdk";

export type WebAuthMode = "token" | "tailscale" | "open" | "none";

export interface WebAuthResult {
  authorized: boolean;
  mode: WebAuthMode;
  readOnly: boolean;
  actor: string;
}

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

const STATIC_MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
};

function tokensEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function extractBearerFromReq(req: IncomingMessage): string {
  const auth = typeof req.headers["authorization"] === "string" ? req.headers["authorization"] : "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  try {
    const url = new URL(req.url || "/", "http://localhost");
    return (url.searchParams.get("token") || "").trim();
  } catch {
    return "";
  }
}

function isLoopbackBind(bindHost: string): boolean {
  return bindHost === "127.0.0.1" || bindHost === "::1" || bindHost === "localhost";
}

function isLoopbackRemote(req: IncomingMessage): boolean {
  const addr = req.socket?.remoteAddress || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/**
 * Resolves authentication for the Web App (`/api/*`, `/ws/client`, `/api/web/me`, `/api/board/media`).
 * - Accepts `[daemon].auth_token` via `Authorization: Bearer <token>` (full read+write).
 * - When bound strictly to loopback and called from loopback (e.g. behind `tailscale serve`),
 *   accepts `Tailscale-User-Login` matching `[web].trust_tailscale_users` (falling back to `[mcp].trust_tailscale_users`).
 * - Defaults Tailscale-only auth to read-only unless `[web].tailscale_read_only = false`.
 */
export function resolveWebAuth(req: IncomingMessage, config: BridgeConfig): WebAuthResult {
  const defaultActor = config.board?.humanActor || "human";
  const expectedToken = config.authToken || "";

  if (!expectedToken) {
    return { authorized: true, mode: "open", readOnly: false, actor: defaultActor };
  }

  const provided = extractBearerFromReq(req);
  if (provided && tokensEqual(provided, expectedToken)) {
    return { authorized: true, mode: "token", readOnly: false, actor: defaultActor };
  }

  if (isLoopbackBind(config.bindHost) && isLoopbackRemote(req)) {
    const rawTrusted =
      config.web?.trustTailscaleUsers && config.web.trustTailscaleUsers.length > 0
        ? config.web.trustTailscaleUsers
        : config.mcp.trustTailscaleUsers ?? [];
    const trustedUsers = rawTrusted.map((u) => u.trim().toLowerCase()).filter(Boolean);
    const tsUser = String(req.headers["tailscale-user-login"] || "").trim().toLowerCase();
    if (tsUser && trustedUsers.includes(tsUser)) {
      const readOnly = config.web?.tailscaleReadOnly !== false;
      const actor = config.board?.humanActor || tsUser.split("@")[0] || "human";
      return { authorized: true, mode: "tailscale", readOnly, actor };
    }
  }

  return { authorized: false, mode: "none", readOnly: true, actor: "" };
}

/**
 * Enforces same-origin CSRF protection on mutating requests when authenticated via ambient
 * Tailscale Serve identity headers (`mode === "tailscale"`).
 */
export function checkWebCsrf(
  req: IncomingMessage,
  authMode: WebAuthMode,
): { ok: true } | { ok: false; reason: string } {
  const method = (req.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return { ok: true };
  }
  if (authMode !== "tailscale") {
    return { ok: true };
  }

  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return { ok: false, reason: `Cross-site request blocked (Sec-Fetch-Site: ${secFetchSite})` };
  }

  const origin = typeof req.headers["origin"] === "string" ? req.headers["origin"].trim() : "";
  const hostHeader = String(req.headers["x-forwarded-host"] || req.headers["host"] || "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();

  if (origin) {
    let originHost = "";
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return { ok: false, reason: "Invalid Origin header" };
    }
    if (!hostHeader || originHost !== hostHeader) {
      return { ok: false, reason: `Origin mismatch (${originHost} !== ${hostHeader || "unknown"})` };
    }
    return { ok: true };
  }

  // Require at least a matching Origin or explicit Sec-Fetch-Site: same-origin for browser ambient auth.
  if (secFetchSite === "same-origin") {
    return { ok: true };
  }

  return { ok: false, reason: "Missing Origin or Sec-Fetch-Site header for Tailscale-authenticated mutation" };
}

export interface SafeMediaResolution {
  ok: true;
  realPath: string;
  mime: string;
  size: number;
}

export interface SafeMediaError {
  ok: false;
  status: number;
  error: string;
}

/**
 * Resolves a local file path for `/api/board/media?path=...`:
 * - Requires an absolute path with no null bytes.
 * - Strictly allowlists image/video extensions.
 * - Resolves symlinks via `realpathSync` and verifies strict containment inside configured `allowedRoots`.
 */
export function resolveSafeMediaPath(
  rawPath: string,
  allowedRoots: string[],
): SafeMediaResolution | SafeMediaError {
  const trimmed = (rawPath || "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { ok: false, status: 400, error: "Invalid media path" };
  }
  if (!isAbsolute(trimmed)) {
    return { ok: false, status: 400, error: "Media path must be absolute" };
  }

  const ext = extname(trimmed).toLowerCase();
  const mime = MEDIA_MIME_BY_EXT[ext];
  if (!mime) {
    return { ok: false, status: 403, error: `Disallowed media extension: ${ext || "(none)"}` };
  }

  let realFile: string;
  try {
    realFile = realpathSync(trimmed);
  } catch {
    return { ok: false, status: 404, error: "Media file not found" };
  }

  // Re-check extension after symlink resolution
  const realExt = extname(realFile).toLowerCase();
  const realMime = MEDIA_MIME_BY_EXT[realExt];
  if (!realMime) {
    return { ok: false, status: 403, error: "Resolved symlink target has disallowed extension" };
  }

  const canonicalRoots: string[] = [];
  for (const r of allowedRoots) {
    if (!r) continue;
    try {
      canonicalRoots.push(realpathSync(r));
    } catch {
      // Root directory does not exist on this host; skip
    }
  }

  const allowed = canonicalRoots.some((root) => {
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    return realFile === root || realFile.startsWith(prefix);
  });
  if (!allowed) {
    return { ok: false, status: 403, error: "Media path is outside configured media_roots" };
  }

  let st;
  try {
    st = statSync(realFile);
  } catch {
    return { ok: false, status: 404, error: "Media file not readable" };
  }
  if (!st.isFile()) {
    return { ok: false, status: 403, error: "Media path is not a regular file" };
  }

  return { ok: true, realPath: realFile, mime: realMime, size: st.size };
}

export function serveMediaFile(
  req: IncomingMessage,
  res: ServerResponse,
  rawPath: string,
  allowedRoots: string[],
): void {
  const resolved = resolveSafeMediaPath(rawPath, allowedRoots);
  if (!resolved.ok) {
    res.writeHead(resolved.status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: resolved.error }));
    return;
  }

  const { realPath, mime, size } = resolved;
  const baseHeaders: Record<string, string | number> = {
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=60",
    "X-Content-Type-Options": "nosniff",
  };

  const rangeHeader = typeof req.headers["range"] === "string" ? req.headers["range"].trim() : "";
  if (rangeHeader && rangeHeader.startsWith("bytes=")) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (!match) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }
    const startRaw = match[1];
    const endRaw = match[2];
    let start = startRaw ? Number.parseInt(startRaw, 10) : 0;
    let end = endRaw ? Number.parseInt(endRaw, 10) : size - 1;
    if (!startRaw && endRaw) {
      // Suffix range: bytes=-500
      const suffix = Number.parseInt(endRaw, 10);
      start = Math.max(0, size - suffix);
      end = size - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || end < start) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }
    end = Math.min(end, size - 1);
    const chunkLen = end - start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": chunkLen,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(realPath, { start, end });
    stream.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    "Content-Length": size,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(realPath);
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

export function resolveWebDistDir(config: BridgeConfig): string {
  if (config.web?.distDir) {
    return resolve(config.web.distDir);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "../../web/dist");
}

/**
 * Serves built static assets and SPA index fallback from `distDir`.
 * Returns `true` if the request was handled, `false` to fall through to 404.
 */
export function serveWebStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  distDir: string,
): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (!existsSync(distDir)) return false;

  let canonicalDist: string;
  try {
    canonicalDist = realpathSync(distDir);
  } catch {
    return false;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain" });
    res.end("Bad path");
    return true;
  }
  if (decoded.includes("\0")) return false;

  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const candidate = resolve(canonicalDist, rel);
  const distPrefix = canonicalDist.endsWith(sep) ? canonicalDist : `${canonicalDist}${sep}`;
  if (candidate !== canonicalDist && !candidate.startsWith(distPrefix)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden");
    return true;
  }

  let fileToServe: string | null = null;
  let isAsset = false;
  if (existsSync(candidate)) {
    try {
      const realCand = realpathSync(candidate);
      if (realCand.startsWith(distPrefix) && statSync(realCand).isFile()) {
        fileToServe = realCand;
        isAsset = rel.startsWith("assets/");
      }
    } catch {
      fileToServe = null;
    }
  }

  // SPA fallback for client-side routes without a file extension
  if (!fileToServe && !extname(rel)) {
    const indexPath = join(canonicalDist, "index.html");
    if (existsSync(indexPath)) {
      fileToServe = indexPath;
    }
  }

  if (!fileToServe) return false;

  const ext = extname(fileToServe).toLowerCase();
  const mime = STATIC_MIME_BY_EXT[ext] || "application/octet-stream";
  const st = statSync(fileToServe);
  res.writeHead(200, {
    "Content-Type": mime,
    "Content-Length": st.size,
    "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  createReadStream(fileToServe).pipe(res);
  return true;
}
