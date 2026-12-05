/**
 * Lightweight, zero-dependency TOML parser covering standard config files:
 * tables [a.b], array-of-tables [[a]], strings (basic/literal), numbers,
 * booleans, inline string/number arrays, and # comments.
 */

export type TomlValue =
  | string
  | number
  | boolean
  | TomlValue[]
  | { [key: string]: TomlValue };

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inDouble && ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function unescapeBasicString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++i];
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      default:
        out += next;
        break;
    }
  }
  return out;
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (depth === 0 && ch === sep) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

function parseValue(raw: string): TomlValue {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return unescapeBasicString(trimmed.slice(1, -1));
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map((item) => parseValue(item));
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    const obj: Record<string, TomlValue> = {};
    if (!inner) return obj;
    for (const pair of splitTopLevel(inner, ",")) {
      const eq = pair.indexOf("=");
      if (eq < 0) continue;
      const k = pair.slice(0, eq).trim().replace(/^["']|["']$/g, "");
      obj[k] = parseValue(pair.slice(eq + 1));
    }
    return obj;
  }
  if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?$/.test(trimmed)) {
    return Number(trimmed.replace(/_/g, ""));
  }
  return trimmed;
}

function ensurePath(root: Record<string, TomlValue>, keys: string[]): Record<string, TomlValue> {
  let cursor = root;
  for (const key of keys) {
    const existing = cursor[key];
    if (Array.isArray(existing) && existing.length > 0) {
      const last = existing[existing.length - 1];
      if (last && typeof last === "object" && !Array.isArray(last)) {
        cursor = last as Record<string, TomlValue>;
        continue;
      }
    }
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, TomlValue>;
  }
  return cursor;
}

export function parseToml(source: string): Record<string, TomlValue> {
  const root: Record<string, TomlValue> = {};
  let current: Record<string, TomlValue> = root;

  for (const rawLine of source.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith("[[") && line.endsWith("]]")) {
      const path = line
        .slice(2, -2)
        .split(".")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      if (path.length === 0) continue;
      const parent = ensurePath(root, path.slice(0, -1));
      const leaf = path[path.length - 1]!;
      const existing = parent[leaf];
      const arr = Array.isArray(existing) ? existing : [];
      const item: Record<string, TomlValue> = {};
      arr.push(item);
      parent[leaf] = arr;
      current = item;
      continue;
    }

    if (line.startsWith("[") && line.endsWith("]")) {
      const path = line
        .slice(1, -1)
        .split(".")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      if (path.length === 0) continue;
      current = ensurePath(root, path);
      continue;
    }

    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const rawKey = line.slice(0, eq).trim();
    const rawVal = line.slice(eq + 1).trim();
    const keyParts = rawKey
      .split(".")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
    if (keyParts.length === 0) continue;
    const target = ensurePath(current, keyParts.slice(0, -1));
    target[keyParts[keyParts.length - 1]!] = parseValue(rawVal);
  }

  return root;
}
