import { VERSION } from "@earendil-works/pi-coding-agent";
import { existsSync, lstatSync } from "node:fs";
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

// Pi 1.11 changed both the interpretation of tool arguments and which tools
// look up alternate spellings. The extension runs against the host's SDK.
const [major, minor] = VERSION.split(".").map(Number);
const legacy = major < 1 || (major === 1 && minor < 11);
const unicodeSpaces = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;

function variants(name: string): string[] {
  const nfd = name.normalize("NFD");
  return [
    name,
    name.replace(/ (AM|PM)\./gi, "\u202f$1."),
    nfd,
    name.replaceAll("'", "\u2019"),
    nfd.replaceAll("'", "\u2019"),
  ];
}

function resolveToCwd(name: string, cwd: string): string | undefined {
  const path = expandPath(name);
  if (path === undefined) return undefined;
  const base = isAbsolute(path) ? "" : expandPath(cwd);
  return base === undefined ? undefined : resolve(base, path);
}

function hasEntry(path: string): boolean {
  // A dangling link or an inaccessible entry stops Pi's lookup too.
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export function resolveToolPath(tool: string, raw: string, cwd: string): string | undefined {
  if (legacy) {
    // Before 1.11 only read tried variants, and it varied the whole resolved path.
    const path = resolveToCwd(raw.replace(unicodeSpaces, " ").replace(/^@/, ""), cwd);
    if (path === undefined || tool !== "read") return path;
    const candidates = new Set(variants(path));
    if (candidates.size > 1) {
      for (const candidate of candidates) if (existsSync(candidate)) return candidate;
    }
    return path;
  }

  const absolute = resolveToCwd(raw, cwd);
  if (absolute === undefined || tool === "write") return absolute;

  // Vary the supplied name, not the cwd or expanded home. File URLs name
  // absolute paths and their variants apply to the decoded spelling.
  const spelling = raw.startsWith("file://") ? absolute : raw;
  const candidates = new Set(variants(spelling));
  const plain = spelling.replace(unicodeSpaces, " ");
  if (plain !== spelling) {
    for (const variant of variants(plain)) candidates.add(variant);
  }
  if (candidates.size === 1) return absolute;
  for (const candidate of candidates) {
    const path = candidate === spelling ? absolute : resolveToCwd(candidate, cwd);
    if (path !== undefined && hasEntry(path)) return path;
  }
  return absolute;
}
