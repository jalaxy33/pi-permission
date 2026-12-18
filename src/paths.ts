/** File path rules: glob matching against resolved absolute paths. */

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type { Action, CompiledPathRule, PathOp, PathRule, PathTarget } from "./types";

const ALL_OPS: PathOp[] = ["read", "write", "delete"];

export function expandTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return resolve(homedir(), path.slice(2));
  return path;
}

/**
 * Glob matching works on one separator. A pattern written with `/` has to match
 * the `\` that `node:path` produces on Windows, so both sides go through here
 * before they meet a RegExp.
 */
export function normalizeSeparators(value: string): string {
  return value.replace(/\\/g, "/");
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

/** Windows drive (`C:/x`), UNC (`//server/share`) or MSYS (`/c/x`) root. */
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

interface Candidate {
  abs: string;
  real?: string;
  rel: string;
  relReal?: string;
  base: string;
  baseReal?: string;
  exists: boolean;
}

/**
 * Real path of a target that may not exist yet: symlinked ancestors are resolved,
 * and so is a symlink whose own target is missing, since a write follows it there.
 * The missing tail is appended unchanged.
 */
function realPathOf(abs: string, seen = new Set<string>()): string | undefined {
  let current = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      if (!seen.has(current) && seen.size < 16) {
        try {
          if (lstatSync(current).isSymbolicLink()) {
            seen.add(current);
            const target = realPathOf(resolve(dirname(current), readlinkSync(current)), seen);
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

export function resolveCandidate(rawPath: string, cwd: string): Candidate {
  const expanded = expandTilde(rawPath);
  const abs = normalize(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
  const exists = existsSync(abs);
  const real = realPathOf(abs);
  return {
    abs,
    real,
    rel: relative(cwd, abs),
    relReal: real ? relative(cwd, real) : undefined,
    base: basename(abs),
    baseReal: real ? basename(real) : undefined,
    exists,
  };
}

function patternMatches(
  pattern: { value: string; kind: "base" | "abs" | "rel"; re: RegExp },
  candidate: Candidate,
): boolean {
  if (pattern.kind === "rel") {
    // A relative pattern describes paths under the project, never `../outside`.
    // Both the written path and the real path must stay inside, so a symlink in
    // the workspace cannot make an allow rule cover an outside file.
    const inside = (value: string) => value !== ".." && !value.startsWith(`..${sep}`);
    if (!inside(candidate.rel)) return false;
    if (candidate.relReal !== undefined && !inside(candidate.relReal)) return false;
    const rel = normalizeSeparators(candidate.rel);
    const relReal = candidate.relReal === undefined ? undefined : normalizeSeparators(candidate.relReal);
    return pattern.re.test(rel) || (relReal !== undefined && pattern.re.test(relReal));
  }
  const raw = pattern.kind === "base" ? [candidate.base, candidate.baseReal] : [candidate.abs, candidate.real];
  const paths = raw.filter((value): value is string => typeof value === "string").map(normalizeSeparators);
  return paths.some((value) => pattern.re.test(value));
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
  rawPath: string,
  cwd: string,
  op: PathOp,
  options: { basenameOnly?: boolean; opUnknown?: boolean } = {},
): PathHit[] {
  const candidate = resolveCandidate(rawPath, cwd);
  const testable = (pattern: CompiledPathRule["compiled"][number]) =>
    !options.basenameOnly || pattern.kind === "base";

  const hits: PathHit[] = [];
  for (const rule of rules) {
    const ops = rule.ops ?? ALL_OPS;
    // An unknown operation can only be judged by a rule that names every
    // operation: a rule written for reads must not decide a write in disguise.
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

/** First matching rule, for callers that only need one. */
export function checkPath(
  rules: CompiledPathRule[],
  rawPath: string,
  cwd: string,
  op: PathOp,
  options: { basenameOnly?: boolean } = {},
): PathHit | undefined {
  return matchPath(rules, rawPath, cwd, op, options)[0];
}
