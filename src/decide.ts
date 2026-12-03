import { parseArgs, programWordIndex, type Args } from "./argv";
import { matchRule } from "./match";
import { MAX_NESTING, scriptAfterC, SHELLS } from "./ops";
import { isCodeRunner, scriptHash, scriptOperand } from "./scripts";
import { tokenizeDetailed, type SimpleCommand, type WordMeta } from "./tokenize";
import { unlayer } from "./unlayer";
import type { Action, CompiledRule, GateRules, Verdict } from "./types";

const RANK: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };

function verdict(action: Action, matched: boolean): Verdict {
  return { action, reasons: [], grants: [], terminate: false, matched };
}

/**
 * Text the gate could not resolve, and script text that only becomes a
 * command at runtime. Guessing here would turn a bypass into a silent allow,
 * so it asks instead.
 */
function unreadable(what: string): Verdict {
  const result = verdict("ask", true);
  result.reasons = [`gate cannot inspect this command: ${what}`];
  result.grants = [`unreadable:${what}`];
  return result;
}

/** A `-c` script that reads a variable runs code this gate never sees. */
function hasRuntimeExpansion(script: string): boolean {
  return /\$(?!\()/.test(script);
}

/** A program name built from a substitution, escape or glob is not a name. */
function unreadableProgram(meta: WordMeta | undefined): Verdict | undefined {
  if (!meta) return undefined;
  if (meta.expansion || meta.escape || meta.glob) return unreadable("program name is not a literal");
  return undefined;
}

/** Source code the gate can see but not read. */
function unreadableScript(program: string, why: string, grant?: string): Verdict {
  const result = verdict("ask", true);
  result.reasons = [`${why}. The gate cannot read the ${program} script`];
  if (grant !== undefined) result.grants = [grant];
  return result;
}

/** The script a command runs, when it comes from somewhere other than `-c`. */
export function decideInput(
  simple: SimpleCommand,
  argv: string[],
  rules: GateRules,
  fallback: Action,
  depth: number,
  options: DecideOptions,
): Verdict | undefined {
  const args = parseArgs(argv);
  if (!args) return undefined;
  const shell = SHELLS.has(args.program);
  if (!shell && !isCodeRunner(args.program)) return undefined;
  // `-c` names the code inline, and `-n` only parses; neither runs a file.
  if (scriptAfterC(argv) !== undefined) return undefined;
  if (shell && args.flags.has("-n")) return undefined;

  if (shell && simple.heredoc !== undefined) {
    if (depth >= MAX_NESTING) return unreadable("nested script");
    return decide(simple.heredoc, rules, fallback, depth + 1, options);
  }

  const operand = scriptOperand(args.positional);
  if (operand !== undefined) {
    const text = options.readScript?.(operand);
    if (text === undefined) {
      return unreadableScript(args.program, `cannot read ${operand}`, `opaque:${args.program}:${operand}`);
    }
    if (depth >= MAX_NESTING) return unreadable("nested script");
    if (shell) return decide(text, rules, fallback, depth + 1, options);
    return unreadableScript(
      args.program,
      `${operand} is not shell code, so it is not parsed`,
      `opaque:${args.program}:file:${scriptHash(text)}`,
    );
  }

  const fromStdin =
    simple.stdinPiped === true ||
    simple.stdinText !== undefined ||
    args.flags.has("-") ||
    (shell && args.flags.has("-s")) ||
    simple.redirects.some((redirect) => redirect.op === "<");
  if (fromStdin) return unreadableScript(args.program, "its script arrives on stdin, which the command text does not contain");
  return undefined;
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
export interface DecideOptions {
  /** Reads a script file named by a command. Undefined when it cannot be read. */
  readScript?: (path: string) => string | undefined;
}

export function decide(
  command: string,
  rules: GateRules,
  fallback: Action = "allow",
  depth = 0,
  options: DecideOptions = {},
): Verdict {
  const merged: Verdict = { action: "allow", reasons: [], grants: [], terminate: false, matched: false };

  const split = tokenizeDetailed(command);
  for (const hazard of split.hazards) mergeInto(merged, unreadable(hazard));

  for (const simple of split.commands) {
    const argv = unlayer(simple.argv);
    if (!argv) continue;
    // `FOO=1 "$CMD" x` puts the program one word later than the segment start.
    const wordIndex = programWordIndex(argv);
    const meta = wordIndex === -1 ? undefined : simple.words[simple.argv.length - argv.length + wordIndex];
    mergeInto(merged, unreadableProgram(meta) ?? verdict("allow", false));
    mergeInto(merged, decideOne(argv, rules, fallback));

    const input = decideInput(simple, argv, rules, fallback, depth, options);
    if (input) mergeInto(merged, input);

    const script = scriptAfterC(argv);
    if (!script) continue;
    if (depth >= MAX_NESTING) {
      mergeInto(merged, unreadable("nested script"));
      continue;
    }
    mergeInto(merged, decide(script, rules, fallback, depth + 1, options));
    if (hasRuntimeExpansion(script)) mergeInto(merged, unreadable("script expansion"));
  }

  return merged;
}
