import { parseArgs, type Args } from "./argv";
import { matchRule } from "./match";
import { MAX_NESTING, scriptAfterC } from "./ops";
import { tokenize } from "./tokenize";
import type { Action, CompiledRule, GateRules, Verdict } from "./types";

const RANK: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };

function verdict(action: Action, matched: boolean): Verdict {
  return { action, reasons: [], grants: [], terminate: false, matched };
}

/** A session grant covers one rule with the same flags, not every command it matches. */
function grantKey(rule: CompiledRule, args: Args): string {
  return `rule:${rule.id}:${[...args.flags].filter(canonicalFlag).sort().join(",")}`;
}

/** `-rf` and `-fr` are the same flags; keep only the letters for grant keys. */
function canonicalFlag(flag: string): boolean {
  return flag.startsWith("-") && !/^-[A-Za-z0-9]{2,}$/.test(flag);
}

/** Fallback grants key on the program: approving one unmatched command grants that program. */
function fallbackGrant(args: Args): string {
  return `default:${args.program}:${[...args.flags].filter(canonicalFlag).sort().join(",")}`;
}

function decideOne(argv: string[], rules: GateRules, fallback: Action): Verdict {
  const args = parseArgs(argv);
  // A line of assignments has no program; there is nothing to ask about.
  if (!args) return verdict("allow", true);

  // `cd` is structural: later commands are judged in the directory it reaches,
  // so it stays allowed even in a deny-by-default setup.
  if (args.program === "cd" || args.program === "pushd") return verdict("allow", true);

  const deny = rules.deny.filter((rule) => matchRule(rule, args));
  if (deny.length > 0) {
    const result = verdict("deny", true);
    result.reasons = deny.map((rule) => rule.reason ?? rule.id);
    result.terminate = deny.some((rule) => rule.terminate === true);
    return result;
  }

  if (rules.allow.some((rule) => matchRule(rule, args))) return verdict("allow", true);

  const ask = rules.ask.filter((rule) => matchRule(rule, args));
  if (ask.length > 0) {
    const result = verdict("ask", true);
    result.reasons = ask.map((rule) => rule.reason ?? rule.id);
    result.grants = ask.map((rule) => grantKey(rule, args));
    return result;
  }

  if (fallback === "allow") return verdict("allow", false);

  const result = verdict(fallback, false);
  result.reasons = [`no command rule allows ${args.program}`];
  if (fallback === "ask") result.grants = [fallbackGrant(args)];
  return result;
}

function mergeInto(target: Verdict, source: Verdict): void {
  for (const reason of source.reasons) {
    if (!target.reasons.includes(reason)) target.reasons.push(reason);
  }
  for (const grant of source.grants) {
    if (!target.grants.includes(grant)) target.grants.push(grant);
  }
  if (RANK[source.action] > RANK[target.action]) target.action = source.action;
  if (source.terminate) target.terminate = true;
  if (source.matched) target.matched = true;
}

/**
 * Strictest verdict across every simple command, including `sh -c` scripts.
 * `fallback` is `defaultPermission.commands`: what an unmatched program does.
 */
export function decide(command: string, rules: GateRules, fallback: Action = "allow", depth = 0): Verdict {
  const merged: Verdict = { action: "allow", reasons: [], grants: [], terminate: false, matched: false };

  for (const simple of tokenize(command)) {
    mergeInto(merged, decideOne(simple.argv, rules, fallback));

    const script = scriptAfterC(simple.argv);
    if (script && depth < MAX_NESTING) mergeInto(merged, decide(script, rules, fallback, depth + 1));
  }

  return merged;
}
