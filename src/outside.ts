/** Gate for paths outside the session working directory. */

import { isAbsolute, sep } from "node:path";
import { expandTilde, globToRegExp, insideWorkspace, normalizeSeparators, type PathCandidate } from "./paths";
import type { OutsideCwdConfig, OutsideMode, OutsideRule, PathOp } from "./types";

/**
 * The guard has no opinion of its own: with no `outsideCwd` in any config it
 * does not gate anything. The shipped allow list takes effect only when
 * a config selects ask or block.
 */
export function compileOutside(config?: OutsideCwdConfig): OutsideRule {
  const patterns = config?.allowPaths ?? [];
  return {
    mode: config?.mode ?? "allow",
    allow: patterns.map((pattern) => ({
      value: pattern,
      kind: pattern.startsWith("~") || isAbsolute(pattern) ? "abs" : "rel",
      re: globToRegExp(normalizeSeparators(expandTilde(pattern))),
    })),
  };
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
  candidate: PathCandidate,
  op: PathOp,
  unresolvedTail?: string,
): OutsideHit | undefined {
  if (rule.mode === "allow" || op === "read") return undefined;

  // Unlike workspace rules, the outside guard considers only where the write lands.
  if (insideWorkspace(candidate.relReal)) return undefined;
  // Do not normalize through an expansion: `$DIR/..` need not cancel out.
  const destination = (path: string) =>
    unresolvedTail ? path + (path.endsWith(sep) ? "" : sep) + unresolvedTail : path;
  const allowed = rule.allow.some((pattern) => {
    if (pattern.kind === "rel" && isAbsolute(candidate.relReal)) return false;
    const path = pattern.kind === "abs" ? candidate.real : candidate.relReal;
    return pattern.re.test(normalizeSeparators(destination(path)));
  });

  return allowed ? undefined : { path: destination(candidate.abs), mode: rule.mode };
}
