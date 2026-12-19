/** File path rules: glob matching against resolved absolute paths. */

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from "node:path";
import type { Action, CompiledPathRule, PathOp, PathRule, PathTarget } from "./types";

const ALL_OPS: PathOp[] = ["read", "write", "delete"];

export function expandTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith(`~${sep}`)) return join(homedir(), path.slice(2));
  return path;
}

// Glob syntax uses slash. On POSIX a backslash belongs to the filename.
export function normalizeSeparators(value: string): string {
  return sep === "/" ? value : value.replaceAll(sep, "/");
}

export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** Slash-written Windows roots stay absolute when the config is read on POSIX. */
function hasWindowsRoot(pattern: string): boolean {
  return /^[A-Za-z]:\//.test(pattern) || pattern.startsWith("//");
}

function kindOf(pattern: string): "base" | "abs" | "rel" {
  // `**` is the project tree, not "any basename": a whitelist needs one pattern.
  if (pattern === "**") return "rel";
  if (!pattern.includes("/")) return "base";
  if (pattern.startsWith("~") || isAbsolute(pattern) || hasWindowsRoot(pattern)) return "abs";
  return "rel";
}

function compilePattern(pattern: string): CompiledPathRule["compiled"][number] {
  const normalized = normalizeSeparators(expandTilde(pattern));
  return { value: pattern, kind: kindOf(normalized), re: globToRegExp(normalized) };
}

export function compilePathRules(rules: PathRule[]): { rules: CompiledPathRule[]; warnings: string[] } {
  const warnings: string[] = [];
  const compiled: CompiledPathRule[] = [];

  for (const rule of rules) {
    if (!rule || typeof rule.id !== "string" || !rule.id.trim()) {
      warnings.push(`ignore path rule without id: ${JSON.stringify(rule)}`);
      continue;
    }
    if (!Array.isArray(rule.patterns) || rule.patterns.length === 0) {
      warnings.push(`path rule ${rule.id}: no patterns, ignored`);
      continue;
    }
    compiled.push({
      ...rule,
      compiled: rule.patterns.map(compilePattern),
      compiledExcept: (rule.except ?? []).map(compilePattern),
    });
  }

  return { rules: compiled, warnings };
}

export interface PathCandidate {
  readonly abs: string;
  readonly real: string;
  readonly rel: string;
  readonly relReal: string;
  readonly exists: boolean;
}

function relativeTo(root: string, abs: string): string {
  // win32.relative can report "..\\..\\other" between two shares on one server.
  // Treat that as a change of root, just like a different drive.
  if (sep === "\\" && root.startsWith("\\\\")) {
    const share = (path: string) => parse(normalize(path)).root.toLowerCase();
    if (share(root) !== share(abs)) return abs;
  }
  return relative(root, abs);
}

export function insideWorkspace(rel: string): boolean {
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/**
 * Real path of a target that may not exist yet: symlinked ancestors are resolved,
 * and so is a symlink whose own target is missing, since a write follows it there.
 * The missing tail is appended unchanged.
 */
function realPathOf(abs: string, resolved: Map<string, string>, seen = new Set<string>()): string | undefined {
  let current = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      // Missing siblings may share an existing parent, including the workspace root.
      let real = resolved.get(current);
      if (real === undefined) {
        real = realpathSync(current);
        resolved.set(current, real);
      }
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      if (!seen.has(current) && seen.size < 16) {
        try {
          if (lstatSync(current).isSymbolicLink()) {
            seen.add(current);
            const target = realPathOf(resolve(dirname(current), readlinkSync(current)), resolved, seen);
            if (target) return tail.length > 0 ? join(target, ...tail.reverse()) : target;
          }
        } catch {
          // Unreadable link: fall through to the parent.
        }
      }
      const parent = dirname(current);
      if (parent === current) return undefined;
      tail.push(basename(current));
      current = parent;
    }
  }
}

export type PathResolver = (rawPath: string) => PathCandidate;

// Share filesystem facts for one tool call, never matches or permissions.
// A default alone needs only the absolute name, not a filesystem probe.
export function createPathResolver(cwd: string): PathResolver {
  const root = resolve(cwd);
  const paths = new Map<string, PathCandidate>();
  const resolved = new Map<string, string>();
  let physicalRoot: string | undefined;
  const realRoot = () => physicalRoot ??= realPathOf(root, resolved) ?? root;

  return (rawPath) => {
    const expanded = expandTilde(rawPath);
    const abs = isAbsolute(expanded) ? normalize(expanded) : resolve(root, expanded);
    const cached = paths.get(abs);
    if (cached) return cached;

    let real: string | undefined;
    let exists: boolean | undefined;
    let rel: string | undefined;
    let relReal: string | undefined;
    const candidate: PathCandidate = {
      abs,
      get real() { return real ??= realPathOf(abs, resolved) ?? abs; },
      get exists() { return exists ??= existsSync(abs); },
      get rel() {
        // The workspace can be named by its entry point or its physical root.
        // A separate link into it is not a third spelling of the workspace.
        if (rel === undefined) {
          rel = relativeTo(root, abs);
          if (!insideWorkspace(rel)) rel = relativeTo(realRoot(), abs);
        }
        return rel;
      },
      get relReal() { return relReal ??= relativeTo(realRoot(), this.real); },
    };
    paths.set(abs, candidate);
    return candidate;
  };
}

function patternMatches(
  pattern: { value: string; kind: "base" | "abs" | "rel"; re: RegExp },
  candidate: PathCandidate,
): boolean {
  const matches = (value: string) => pattern.re.test(normalizeSeparators(value));
  if (pattern.kind === "rel") {
    // A workspace rule requires both the written name and the destination inside.
    if (!insideWorkspace(candidate.rel) || !insideWorkspace(candidate.relReal)) return false;
    return matches(candidate.rel) || matches(candidate.relReal);
  }
  if (pattern.kind === "base") return matches(basename(candidate.abs)) || matches(basename(candidate.real));
  return matches(candidate.abs) || matches(candidate.real);
}

export function formatTarget(target: PathTarget): string {
  const op = target.inferred ? "possible path" : target.unclassified ? "unknown operation" : target.op;
  const qualifier = target.unresolved ? " (unresolved)" : target.basenameOnly ? " (basename only)" : "";
  return `${op}${qualifier} ${JSON.stringify(target.path)}`;
}

export interface PathHit {
  rule: string;
  reason: string;
  path: string;
  action: Action;
}

/** All matching rules for the operation, in rule order. */
export function matchPath(
  rules: CompiledPathRule[],
  candidate: PathCandidate,
  op: PathOp,
  options: { basenameOnly?: boolean; opUnknown?: boolean } = {},
): PathHit[] {
  const testable = (pattern: CompiledPathRule["compiled"][number]) =>
    !options.basenameOnly || pattern.kind === "base";

  const hits: PathHit[] = [];
  for (const rule of rules) {
    const ops = rule.ops ?? ALL_OPS;
    // An explicit list covers known operations only; an unclassified option has none.
    if (options.opUnknown === true ? rule.ops !== undefined : !ops.includes(op)) continue;
    if (rule.onlyIfExists && !candidate.exists && !options.basenameOnly) continue;
    if (rule.compiledExcept.some((pattern) => testable(pattern) && patternMatches(pattern, candidate))) continue;
    if (!rule.compiled.some((pattern) => testable(pattern) && patternMatches(pattern, candidate))) continue;
    hits.push({
      rule: rule.id,
      path: candidate.abs,
      action: rule.action ?? "deny",
      reason: rule.reason?.trim() || `pi-permission: ${rule.id} protects ${candidate.abs}`,
    });
  }

  return hits;
}
