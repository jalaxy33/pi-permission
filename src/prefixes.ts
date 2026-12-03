/**
 * Wrapper programs whose real command is visible in their own argv.
 *
 * Unwrapping has to know each wrapper's option table, so this stays a short
 * list of programs with a closed one. A wrapper that does not match its
 * expected shape is returned untouched, which keeps it visible to the rules
 * that ask about it.
 */

import { normalizeProgram } from "./program";

interface PrefixSpec {
  /** Flags that take no value. */
  flags?: string[];
  /** Flags that consume the next word. */
  valueFlags?: string[];
  /** Words to skip before the command itself (`timeout` takes a duration). */
  positional?: number;
  /** Only leading `VAR=VAL` words are accepted, and no flags at all (`env`). */
  assignmentsOnly?: boolean;
  /** Accept the obsolete `nice -5` form. */
  numericFlag?: boolean;
}

const SPECS: Record<string, PrefixSpec> = {
  time: { flags: ["-p", "-v", "-q", "--verbose", "--quiet"] },
  nice: { valueFlags: ["-n", "--adjustment"], numericFlag: true },
  nohup: {},
  setsid: { flags: ["-f", "-c", "-w", "--fork", "--ctty", "--wait"] },
  timeout: {
    flags: ["--preserve-status", "--foreground"],
    valueFlags: ["-k", "-s", "--kill-after", "--signal"],
    positional: 1,
  },
  stdbuf: { valueFlags: ["-i", "-o", "-e", "--input", "--output", "--error"] },
  command: { flags: ["-p"] },
  env: { assignmentsOnly: true },
};

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const NUMERIC_FLAG = /^-\d+$/;
const MAX_DEPTH = 2;

function stripOne(tokens: string[], spec: PrefixSpec): string[] | undefined {
  let positional = spec.positional ?? 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (token === "--") continue;

    if (token.startsWith("-") && token !== "-") {
      if (spec.assignmentsOnly === true) return undefined;
      const valueFlag = spec.valueFlags?.find((flag) => token === flag || token.startsWith(flag));
      if (valueFlag !== undefined) {
        // `-o0` carries its value; `-o 0` takes the next word.
        if (token === valueFlag) {
          if (i + 1 >= tokens.length) return undefined;
          i += 1;
        }
        continue;
      }
      if (spec.flags?.includes(token) === true) continue;
      if (spec.numericFlag === true && NUMERIC_FLAG.test(token)) continue;
      return undefined;
    }

    if (spec.assignmentsOnly === true && ASSIGNMENT.test(token)) continue;
    if (positional > 0) {
      positional -= 1;
      continue;
    }
    return tokens.slice(i);
  }

  return undefined;
}

/** Peels recognized wrapper programs; anything unrecognized is returned as is. */
export function stripPrefixes(argv: string[], depth = 0): string[] {
  if (depth >= MAX_DEPTH || argv.length === 0) return argv;
  const first = argv[0] as string;
  const spec = SPECS[normalizeProgram(first)];
  if (!spec) return argv;
  const inner = stripOne(argv.slice(1), spec);
  if (!inner || inner.length === 0) return argv;
  return stripPrefixes(inner, depth + 1);
}
