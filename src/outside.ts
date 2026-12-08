/** Gate for paths outside the session working directory. */

import { realpathSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { expandTilde, globToRegExp, resolveCandidate } from "./paths";
import type { OutsideCwdConfig, PathOp } from "./types";

export type OutsideMode = "allow" | "ask" | "block";

interface CompiledPattern {
  kind: "abs" | "rel";
  re: RegExp;
}

export interface OutsideRule {
  mode: OutsideMode;
  allow: CompiledPattern[];
}

/**
 * The guard has no opinion of its own: with no `outsideCwd` in any config it
 * does not gate anything. The shipped `rules/defaults.json` is what says `ask`,
 * and its allow list is what keeps `/tmp` and the cache directories quiet.
 */
export function compileOutside(config?: OutsideCwdConfig): OutsideRule {
  const patterns = config?.allowPaths ?? [];
  return {
    mode: config?.mode ?? "allow",
    allow: patterns.map((pattern) => ({
      kind: pattern.startsWith("~") || isAbsolute(pattern) ? "abs" : "rel",
      re: globToRegExp(expandTilde(pattern)),
    })),
  };
}

function insideCwd(abs: string, cwd: string): boolean {
  return abs === cwd || abs.startsWith(cwd.endsWith(sep) ? cwd : `${cwd}${sep}`);
}

/** The workspace as the filesystem sees it, so a symlinked cwd is not "outside". */
function realCwdOf(cwd: string): string | undefined {
  try {
    return realpathSync(cwd);
  } catch {
    return undefined;
  }
}

export interface OutsideHit {
  path: string;
  mode: OutsideMode;
}

/**
 * Returns a hit when the path is outside the workspace and not explicitly allowed.
 * Reads are not gated here; path rules cover files that must never be read.
 */
export function checkOutside(
  rule: OutsideRule,
  rawPath: string,
  cwd: string,
  op: PathOp,
): OutsideHit | undefined {
  if (rule.mode === "allow" || op === "read") return undefined;

  const candidate = resolveCandidate(rawPath, cwd);
  const realCwd = realCwdOf(cwd);
  const inside = (path: string | undefined) =>
    typeof path === "string" &&
    (insideCwd(path, cwd) || (realCwd !== undefined && insideCwd(path, realCwd)));
  // Where the write lands is the real path; a symlink to outside is outside.
  const outside = !inside(candidate.real ?? candidate.abs);
  if (!outside) return undefined;

  // Match the allow list against where the write lands, so a symlink out of /tmp stays gated.
  const allowed = rule.allow.some((pattern) => {
    const target = pattern.kind === "abs" ? candidate.real ?? candidate.abs : candidate.relReal ?? candidate.rel;
    return pattern.re.test(target);
  });

  return allowed ? undefined : { path: candidate.abs, mode: rule.mode };
}
