import { isAbsolute, resolve } from "node:path";
import { parseArgs, programWordIndex, type Args } from "./argv";
import { matchRule } from "./match";
import { cwdAfter, isSyntaxCheck, scriptAfterC, scriptOptionIndex, SHELLS } from "./ops";
import { flagCarriesCode, isCodeRunner, scriptHash, scriptOperand } from "./scripts";
import { tokenizeDetailed, type SimpleCommand, type WordMeta } from "./tokenize";
import { unlayer } from "./unlayer";
import type { Action, CompiledRule, FactKind, FactRule, GateRules, Section, Trace, Verdict } from "./types";

const RANK: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };

/** Records a decision a rule made, next to the code that read it. */
function ruleTrace(trace: Trace | undefined, section: Section, id: string, subject: string): void {
  trace?.({ where: "command", action: section, source: { kind: "rule", section, id }, subject });
}

/**
 * The config's rules for one fact, or undefined when no rule names it. The
 * fact carries its own subject, so an approval covers one file, one text or
 * one command, never every command the gate could not read.
 */
export function askFact(facts: FactRule[], kind: FactKind, subject: string, trace?: Trace): Verdict | undefined {
  const matched = facts.filter((rule) => rule.fact === kind);
  if (matched.length === 0) return undefined;
  const result = verdict("ask", true);
  for (const rule of matched) {
    trace?.({ where: "command", action: "ask", source: { kind: "rule", section: "ask", id: rule.id }, subject });
    const reason = rule.reason ?? rule.id;
    if (!result.reasons.includes(reason)) result.reasons.push(reason);
    if (subject !== "") result.grants.push(`fact:${rule.id}:${subject}`);
  }
  return result;
}

function verdict(action: Action, matched: boolean): Verdict {
  return { action, reasons: [], grants: [], terminate: false, matched };
}

/**
 * A relative path resolved against the directory the command runs in. `~` is
 * left alone: the reader expands it, and resolving it here would make it
 * relative to the wrong directory.
 */
function pinned(path: string, base: string | undefined): string {
  if (!base || isAbsolute(path) || path.startsWith("~")) return path;
  return resolve(base, path);
}

/** A `-c` script that reads a variable runs code this gate never sees. */
function hasRuntimeExpansion(script: string): boolean {
  return /\$(?!\()/.test(script);
}

/** A program name built from a substitution, escape or glob is not a name. */
function isLiteralProgram(meta: WordMeta | undefined): boolean {
  if (!meta) return true;
  return !(meta.expansion || meta.escape || meta.glob);
}

/** Whether the `-c` word itself was built by the shell, so the text is not the script. */
function scriptWordExpands(simple: SimpleCommand, argv: string[]): boolean {
  const index = scriptOptionIndex(argv);
  if (index < 0) return false;
  const offset = simple.argv.length - argv.length;
  return simple.words[offset + index + 1]?.expansion === true;
}

/**
 * The text a command feeds on stdin, when the command holds it: a here-string,
 * or a file it redirects. A pipe carries no text here, so it gets no subject
 * and cannot be approved.
 */
function stdinSubject(simple: SimpleCommand, options: DecideOptions): string {
  if (simple.stdinText !== undefined) return scriptHash(simple.stdinText);
  const redirect = simple.redirects.find((candidate) => candidate.op === "<");
  if (!redirect) return "";
  const text = options.readScript?.(pinned(redirect.target, options.cwd));
  return text === undefined ? "" : scriptHash(text);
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
  // `-n` only parses; `-c` names code inline. An option after the script name
  // belongs to the script, not to the shell.
  if (isSyntaxCheck(args.program, argv)) return undefined;

  const seen = options.seen ?? new Set<string>();
  // A here-string replaces stdin, so a heredoc on the same command is not what
  // the program reads.
  const heredocs = simple.stdinText === undefined ? (simple.heredocs ?? []) : [];
  const stdinFed =
    simple.stdinPiped === true ||
    simple.processSubstitution === true ||
    simple.stdinText !== undefined ||
    args.flags.has("-") ||
    (shell && args.flags.has("-s")) ||
    simple.redirects.some((redirect) => redirect.op === "<");

  if (scriptAfterC(argv) !== undefined) {
    // The inline code is judged by the caller. Its stdin is not.
    if (heredocs.length > 0 || stdinFed) {
      return askFact(options.facts ?? [], "script-stdin", stdinSubject(simple, options), options.trace);
    }
    return undefined;
  }

  let merged: Verdict | undefined;
  const collect = (verdict: Verdict | undefined) => {
    if (!verdict) return;
    merged = merged === undefined ? verdict : mergeVerdicts(merged, verdict);
  };
  if (shell) {
    for (const body of heredocs) {
      const key = scriptHash(body);
      if (seen.has(key)) continue;
      seen.add(key);
      collect(decide(body, rules, fallback, depth + 1, options));
    }
  }

  const isFile = options.isFile
    ? (path: string) => options.isFile?.(pinned(path, options.cwd)) === true
    : undefined;
  const operand = scriptOperand(args.program, argv, isFile);
  if (operand !== undefined) {
    const file = pinned(operand, options.cwd);
    // The file is keyed by its name: a script that names itself is read once.
    const fileKey = `file:${file}`;
    if (!seen.has(fileKey)) {
      seen.add(fileKey);
      const text = options.readScript?.(file);
      if (text === undefined) {
        collect(askFact(options.facts ?? [], "script-file", file, options.trace));
      } else if (shell) {
        const key = scriptHash(text);
        if (!seen.has(key)) {
          seen.add(key);
          collect(decide(text, rules, fallback, depth + 1, { ...options, seen }));
        }
      } else {
        collect(askFact(options.facts ?? [], "script-file", scriptHash(text), options.trace));
      }
    }
  }
  if (merged) return merged;
  if (operand !== undefined) return undefined;

  // A heredoc is source code written into the command, so it can be approved:
  // the text was on screen. A pipe or a redirect is not, so it cannot.
  if (heredocs.length > 0) {
    return askFact(options.facts ?? [], "script-heredoc", scriptHash(heredocs.join("\n")), options.trace);
  }

  if (stdinFed) {
    return askFact(options.facts ?? [], "script-stdin", stdinSubject(simple, options), options.trace);
  }
  return undefined;
}

/**
 * A session grant covers one rule with the same flags, and with the same
 * subcommand or argument the rule matched on: `terraform apply` must not
 * approve `terraform destroy`.
 */
function grantKey(rule: CompiledRule, args: Args): string {
  const scope: string[] = [];
  if (rule.subcommand) scope.push(args.positional[0] ?? "");
  if (rule.args) scope.push(rule.args.find((word) => args.positional.includes(word)) ?? "");
  // A rule that names no subcommand, argument or line is about the object the
  // user saw: `sudo ls` must not approve `sudo cat`, and `rm -r build` must
  // not approve `rm -r /home`.
  if (!rule.subcommand && !rule.args && rule.argvRegex === undefined) scope.push(args.positional[0] ?? "");
  // A rule that matches on the whole line, or on a flag that carries code, is
  // about that exact invocation: `bun -e 'a'` must not approve `bun -e 'b'`.
  const carriesValue = rule.anyFlag?.some((flag) => flagCarriesCode(args.program, flag)) === true;
  const lineScoped = rule.argvRegex !== undefined || rule.scope === "line" || carriesValue;
  if (lineScoped) scope.push(scriptHash(args.joined));
  const flags = [...args.flags].filter(canonicalFlag).sort().join(",");
  const scopePart = scope.length > 0 ? `:${scope.join(",")}` : "";
  return `rule:${rule.id}${scopePart}:${flags}`;
}

/** `-rf` and `-fr` are the same flags; keep only the letters for grant keys. */
function canonicalFlag(flag: string): boolean {
  return flag.startsWith("-") && !/^-[A-Za-z0-9]{2,}$/.test(flag);
}

/** Fallback grants key on the program: approving one unmatched command grants that program. */
function fallbackGrant(args: Args): string {
  return `default:${args.program}:${[...args.flags].filter(canonicalFlag).sort().join(",")}`;
}

function decideOne(argv: string[], rules: GateRules, fallback: Action, trace?: Trace): Verdict {
  const args = parseArgs(argv);
  // A line of assignments has no program; there is nothing to ask about.
  if (!args) return verdict("allow", true);

  // `cd` is structural: later commands are judged in the directory it reaches,
  // so it stays allowed even in a deny-by-default setup.
  if (args.program === "cd" || args.program === "pushd") {
    trace?.({ where: "command", action: "allow", source: { kind: "code", label: "structural" }, subject: args.program });
    return verdict("allow", true);
  }

  const deny = rules.deny.filter((rule) => matchRule(rule, args));
  if (deny.length > 0) {
    for (const rule of deny) ruleTrace(trace, "deny", rule.id, args.program);
    const result = verdict("deny", true);
    result.reasons = deny.map((rule) => rule.reason ?? rule.id);
    result.terminate = deny.some((rule) => rule.terminate === true);
    return result;
  }

  const allow = rules.allow.find((rule) => matchRule(rule, args));
  if (allow) {
    ruleTrace(trace, "allow", allow.id, args.program);
    return verdict("allow", true);
  }

  const ask = rules.ask.filter((rule) => matchRule(rule, args));
  if (ask.length > 0) {
    for (const rule of ask) ruleTrace(trace, "ask", rule.id, args.program);
    const result = verdict("ask", true);
    result.reasons = ask.map((rule) => rule.reason ?? rule.id);
    result.grants = ask.map((rule) => grantKey(rule, args));
    return result;
  }

  trace?.({ where: "command", action: fallback, source: { kind: "default", scope: "commands" }, subject: args.program });
  if (fallback === "allow") return verdict("allow", false);

  const result = verdict(fallback, false);
  result.reasons = [`no command rule allows ${args.program}`];
  if (fallback === "ask") result.grants = [fallbackGrant(args)];
  return result;
}

export function mergeVerdicts(left: Verdict, right: Verdict): Verdict {
  const merged: Verdict = { ...left, reasons: [...left.reasons], grants: [...left.grants] };
  mergeInto(merged, right);
  return merged;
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
  /** Whether a bare operand names a file, so `bash build` reads `build`. */
  isFile?: (path: string) => boolean;
  /** The config's fact rules: what an unreadable fact does. */
  facts?: FactRule[];
  /** Directory the command runs in, so `cd sub && bash deploy.sh` reads sub's file. */
  cwd?: string;
  /** Script texts already judged in this call, so a cycle stops instead of repeating. */
  seen?: Set<string>;
  /** Receives every decision as it is made. Never read back. */
  trace?: Trace;
}

export function decide(
  command: string,
  rules: GateRules,
  fallback: Action = "allow",
  depth = 0,
  options: DecideOptions = {},
): Verdict {
  const merged: Verdict = { action: "allow", reasons: [], grants: [], terminate: false, matched: false };

  // A fresh set per top-level call, shared down the recursion: a script that
  // names itself stops instead of repeating, and a repeated verdict adds
  // nothing.
  const seen = options.seen ?? new Set<string>();
  const facts = options.facts ?? [];
  const split = tokenizeDetailed(command);
  let current = options.cwd ?? "";

  for (const simple of split.commands) {
    const inner: DecideOptions = { ...options, seen, cwd: current === "" ? undefined : current };
    const argv = unlayer(simple.argv);
    if (!argv) continue;
    // `FOO=1 "$CMD" x` puts the program one word later than the segment start.
    const wordIndex = programWordIndex(argv);
    const meta = wordIndex === -1 ? undefined : simple.words[simple.argv.length - argv.length + wordIndex];
    if (!isLiteralProgram(meta)) {
      mergeInto(merged, askFact(facts, "program-name", argv.slice(0, 2).join(" "), options.trace) ?? verdict("allow", false));
    }
    mergeInto(merged, decideOne(argv, rules, fallback, options.trace));

    const input = decideInput(simple, argv, rules, fallback, depth, inner);
    if (input) mergeInto(merged, input);

    if (current !== "") current = cwdAfter(simple, current);
    const script = scriptAfterC(argv);
    if (script === undefined) continue;
    // An empty `-c` value is a script the shell built: `bash -c "$(cat p.sh)"`.
    // Arithmetic and variables keep their text, so they are read below instead.
    const built = script === "" && scriptWordExpands(simple, argv);
    const text = built ? argv.join(" ") : script;
    const key = scriptHash(script);
    if (script !== "" && !seen.has(key)) {
      seen.add(key);
      mergeInto(merged, decide(script, rules, fallback, depth + 1, inner));
    }
    if (built || hasRuntimeExpansion(script)) {
      mergeInto(merged, askFact(facts, "script-expansion", scriptHash(text), options.trace) ?? verdict("allow", false));
    }
  }

  return merged;
}
