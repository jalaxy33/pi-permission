import { parseArgs, type Args } from "./argv";
import { matchRule } from "./match";
import { MAX_NESTING, scriptAfterC } from "./ops";
import { tokenize } from "./tokenize";
import type { Action, CompiledRule, GateRules, Verdict } from "./types";

const RANK: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };

function allowed(): Verdict {
  return { action: "allow", reasons: [], grants: [], terminate: false };
}

/** A session grant covers one rule with the same flags, not every command it matches. */
function grantKey(rule: CompiledRule, args: Args): string {
  return `rule:${rule.id}:${[...args.flags].filter(canonicalFlag).sort().join(",")}`;
}

/** `-rf` and `-fr` are the same flags; keep only the letters for grant keys. */
function canonicalFlag(flag: string): boolean {
  return !/^-[A-Za-z0-9]{2,}$/.test(flag);
}

function decideOne(argv: string[], rules: GateRules): Verdict {
  const args = parseArgs(argv);
  if (!args) return allowed();

  const deny = rules.deny.filter((rule) => matchRule(rule, args));
  if (deny.length > 0) {
    return {
      action: "deny",
      reasons: deny.map((rule) => rule.reason ?? rule.id),
      grants: [],
      terminate: deny.some((rule) => rule.terminate === true),
    };
  }

  if (rules.allow.some((rule) => matchRule(rule, args))) return allowed();

  const ask = rules.ask.filter((rule) => matchRule(rule, args));
  if (ask.length > 0) {
    return {
      action: "ask",
      reasons: ask.map((rule) => rule.reason ?? rule.id),
      grants: ask.map((rule) => grantKey(rule, args)),
      terminate: false,
    };
  }

  return allowed();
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
}

/** Strictest verdict across every simple command, including `sh -c` scripts. */
export function decide(command: string, rules: GateRules, depth = 0): Verdict {
  const merged: Verdict = { action: "allow", reasons: [], grants: [], terminate: false };

  for (const simple of tokenize(command)) {
    mergeInto(merged, decideOne(simple.argv, rules));

    const script = scriptAfterC(simple.argv);
    if (script && depth < MAX_NESTING) mergeInto(merged, decide(script, rules, depth + 1));
  }

  return merged;
}
