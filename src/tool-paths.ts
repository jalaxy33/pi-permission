import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PathOp } from "./types";

export const FILE_TOOLS = new Map<string, { op: PathOp; defaultPath?: string }>([
  ["read", { op: "read" }],
  ["grep", { op: "read", defaultPath: "." }],
  ["find", { op: "read", defaultPath: "." }],
  ["ls", { op: "read", defaultPath: "." }],
  ["write", { op: "write" }],
  ["edit", { op: "write" }],
]);

// Pi's file tools interpret these spellings before accessing the filesystem.
// They are not aliases in Bash words or permission patterns.
function expandPath(path: string): string | undefined {
  const windows = process.platform === "win32";
  if (windows && !path.includes("\\")) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(path);
    if (drive) return `${drive[1].toUpperCase()}:/${drive[2] ?? ""}`;
  }
  if (path === "~") return homedir();
  if (path.startsWith("~/") || (windows && path.startsWith("~\\"))) return join(homedir(), path.slice(2));
  if (!path.startsWith("file://")) return path;
  try {
    return fileURLToPath(path);
  } catch {
    // A rejected URL does not name a local file relative to cwd.
    return undefined;
  }
}

// Only read tries alternate spellings, in this order, even on non-macOS hosts.
function selectReadPath(path: string): string {
  const nfd = path.normalize("NFD");
  const alternatives = new Set([
    path.replace(/ (AM|PM)\./gi, "\u202f$1."),
    nfd,
    path.replaceAll("'", "\u2019"),
    nfd.replaceAll("'", "\u2019"),
  ]);
  alternatives.delete(path);
  if (alternatives.size && !existsSync(path)) {
    for (const candidate of alternatives) if (existsSync(candidate)) return candidate;
  }
  return path;
}

export function resolveToolPath(tool: string, raw: string, cwd: string): string | undefined {
  const path = expandPath(raw.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, ""));
  if (path === undefined) return undefined;
  const base = isAbsolute(path) ? "" : expandPath(cwd);
  if (base === undefined) return undefined;
  const absolute = resolve(base, path);
  return tool === "read" ? selectReadPath(absolute) : absolute;
}
