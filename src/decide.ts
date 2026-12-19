import { parseArgs, type Args } from "./shell/argv";
import { parseCommands, type ParsedCommand, type ScriptReader } from "./shell/commands";
import { matchCommands, type ObserveMatch } from "./match";
import {
  commandConfigKey, commandInOption, optionValueIsRead, readsFirstOperand,
  runsItsOperands, scriptPreview, tarMode,
} from "./shell/scripts";
import { isRuntimeWord, RUNTIME_WORD, visible, type SimpleCommand, type WordMeta } from "./shell/tokenize";
import type { Action, FactKind, FactsSection, GateRules, Trace, TraceEntry, Verdict } from "./types";

const RANK: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };

/** Records a decision a rule made, next to the code that read it. */
function ruleTrace(
  trace: Trace | undefined,
  section: Action,
  id: string,
  subject: string,
  where: TraceEntry["where"] = "command",
): void {
  trace?.({ where, action: section, source: { kind: "rule", section, id }, subject });
}

/**
 * The config's rules for one fact, or undefined when no rule names it. The
 * fact carries its own subject, so an approval covers one file, one text or
 * one command, never every command the gate could not read.
 *
 * A fact both lists name is refused: refusing is the stricter answer, and a
 * gate that let the ask win would silently loosen on a config edit.
 */
export function decideFact(
  facts: FactsSection,
  kind: FactKind,
  subject: string,
  trace?: Trace,
  where: TraceEntry["where"] = "command",
): Verdict | undefined {
  const deny = (facts.deny ?? []).filter((rule) => rule.fact === kind);
  const ask = deny.length > 0 ? [] : (facts.ask ?? []).filter((rule) => rule.fact === kind);
  if (deny.length === 0 && ask.length === 0) {
    // The item exists whether or not a rule acts on it, so it is recorded. That
    // is what tells "unread" apart from "no rule names this command".
    trace?.({ where, action: null, source: { kind: "fact", fact: kind }, subject });
    return undefined;
  }
  const action: Action = deny.length > 0 ? "deny" : "ask";
  const rules = deny.length > 0 ? deny : ask;
  const result = verdict(action, true);
  for (const rule of rules) {
    ruleTrace(trace, action, rule.id, subject, where);
    const reason = rule.reason?.trim() || rule.id;
    if (!result.reasons.includes(reason)) result.reasons.push(reason);
  }
  return result;
}

function verdict(action: Action, matched: boolean): Verdict {
  return { action, reasons: [], terminate: false, matched };
}

const CONFIG_QUERY_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--list",
  "-l",
  "--unset",
  "--unset-all",
  "--edit",
  "-e",
]);

/** `git config <key> <value>` when the key names a command the tool will run. */
function configCommand(args: Args): string | undefined {
  if (args.program !== "git" || args.positional[0] !== "config") return undefined;
  for (const flag of CONFIG_QUERY_FLAGS) if (args.flags.has(flag)) return undefined;
  const key = args.positional[1];
  const value = args.positional[2];
  if (key === undefined || value === undefined || !commandConfigKey(key)) return undefined;
  return `${key} ${value}`;
}

/**
 * An alias defined in the command text runs a command the gate never sees:
 * `git -c alias.x='…'`, `git config alias.x …`, or the shell's `alias`.
 */
function aliasDefinition(simple: SimpleCommand, args: Args | undefined): string | undefined {
  const words = simple.argv;
  for (let index = 0; index + 1 < words.length; index += 1) {
    if (words[index] === "-c" && /^alias\.[^=]+=/.test(words[index + 1] as string)) return words[index + 1];
  }
  if (args === undefined) return undefined;
  if (args.program === "alias") return words.slice(1).join(" ") || undefined;
  if (args.program === "git" && args.positional[0] === "config" && (args.positional[1] ?? "").startsWith("alias.")) {
    return args.positional.slice(1).join(" ");
  }
  return undefined;
}

/** A program name built from a substitution, escape or glob is not a name. */
function isLiteralProgram(meta: WordMeta | undefined): boolean {
  if (!meta) return true;
  return !(meta.expansion || meta.escape || meta.glob);
}

/** Only the matcher needs gaps for variable operands. Script and path readers
 * still need the original spellings, e.g. the file in `python "$SCRIPT"`. */
function selectorArgs(simple: SimpleCommand, argv: string[], args: Args, index: number): Args {
  const offset = simple.argv.length - argv.length;
  let words: string[] | undefined;
  for (let i = index + 1; i < argv.length; i++) {
    if (!simple.words[offset + i]?.expansion) continue;
    const word = argv[i];
    // A built option value cannot supply another flag or displace the verb.
    const option = /^(-{1,2}[^=]+=)(?:\$.*)?$/.exec(word);
    if (!option && word !== "" && !word.startsWith("$")) continue;
    words ??= argv.slice();
    words[i] = (option?.[1] ?? "") + RUNTIME_WORD;
  }
  return words ? parseArgs(words)! : args;
}

/** An unknown option value cannot stand in for a flag or a subcommand. */
function readsRuntimeWord(args: Args): boolean {
  const { program, prefix, dynamic, runtimeOptions } = args;
  if (dynamic.length === 0) return false;
  if (runtimeOptions.some((flag) => optionValueIsRead(program, flag)) || args.files.some((file) => isRuntimeWord(file.path))) {
    return true;
  }
  if (runtimeOptions.length === dynamic.length) return false;
  return runsItsOperands(args) || (prefix[0] === RUNTIME_WORD && readsFirstOperand(program));
}

function decideOne(args: Args, hits: GateRules, fallback: Action, trace?: Trace): Verdict {
  const { deny, ask } = hits;
  if (deny.length > 0) {
    for (const rule of deny) ruleTrace(trace, "deny", rule.id, args.program);
    const result = verdict("deny", true);
    result.reasons = deny.map((rule) => rule.reason?.trim() || rule.id);
    result.terminate = deny.some((rule) => rule.terminate === true);
    return result;
  }

  const allow = hits.allow[0];
  if (allow) {
    ruleTrace(trace, "allow", allow.id, args.program);
    return verdict("allow", true);
  }

  if (ask.length > 0) {
    for (const rule of ask) ruleTrace(trace, "ask", rule.id, args.program);
    const result = verdict("ask", true);
    result.reasons = ask.map((rule) => rule.reason?.trim() || rule.id);
    return result;
  }

  trace?.({ where: "command", action: fallback, source: { kind: "default", scope: "commands" }, subject: args.program });
  if (fallback === "allow") return verdict("allow", false);

  const result = verdict(fallback, false);
  result.reasons = [`no command rule allows ${args.program}`];
  return result;
}

function mergeInto(target: Verdict, source: Verdict): void {
  for (const reason of source.reasons) {
    if (!target.reasons.includes(reason)) target.reasons.push(reason);
  }
  if (RANK[source.action] > RANK[target.action]) {
    target.action = source.action;
    target.matched = source.matched;
  } else if (source.action === target.action && source.matched) {
    target.matched = true;
  }
  if (source.terminate) target.terminate = true;
}

export interface DecideOptions extends ScriptReader {
  facts?: FactsSection;
  cwd?: string;
  /** Rule-level observations for audits, independent of the winning action. */
  observeMatch?: ObserveMatch;
  trace?: Trace;
}

/** Fold all commands, including nested scripts, into the strictest verdict. */
export function decide(
  input: string | ParsedCommand[],
  rules: GateRules,
  fallback: Action = "allow",
  options: DecideOptions = {},
): Verdict {
  const calls = typeof input === "string" ? parseCommands(input, options.cwd ?? "", options) : input;
  const merged = verdict("allow", false);
  const { facts = {}, trace, observeMatch } = options;
  const previews = new Map<string, () => string | undefined>();
  const record = (kind: FactKind, subject: string, readText?: () => string | undefined) => {
    const decision = decideFact(facts, kind, subject, trace);
    if (!decision) return;
    if (readText && decision.action === "ask") previews.set(subject, readText);
    mergeInto(merged, decision);
  };

  for (const { simple, argv, args, targets, inputs } of calls) {
    if (!argv) continue;
    const index = args?.programIndex ?? -1;
    const meta = index < 0 ? undefined : simple.words[simple.argv.length - argv.length + index];
    if (!isLiteralProgram(meta)) record("program-name", visible(argv.slice(0, 2)).join(" "));

    // An unknown parent directory does not hide a literal program basename.
    const unknownProgram = !!(meta?.glob || (meta?.expansion && (!args?.program ||
      args.program.includes("$") || isRuntimeWord(args.program))));
    const matches = args && matchCommands(rules, args, unknownProgram, selectorArgs(simple, argv, args, index), observeMatch);
    if (matches?.unread || (args && readsRuntimeWord(args)) || simple.redirects.some((r) => isRuntimeWord(r.target))) {
      record("runtime-word", visible(argv).join(" "));
    }
    if (args && runsItsOperands(args)) record("runner-operand", visible(argv).join(" "));
    const alias = aliasDefinition(simple, args);
    if (alias !== undefined) record("alias-definition", alias);
    if (!args || !matches) continue;
    const option = commandInOption(args.program, simple.argv) ?? configCommand(args);
    if (option !== undefined) record("option-command", option);
    if (args.program === "tar" && tarMode(argv) === "extract") record("archive-extract", visible(argv).join(" "));

    const commandTrace: Trace | undefined = trace && targets
      ? (entry) => trace({ ...entry, targets })
      : trace;
    mergeInto(merged, decideOne(args, matches.hits, fallback, commandTrace));
    for (const { kind, subject, readText } of inputs) record(kind, subject, readText);
  }
  // A later denial can still cancel the prompt. Opaque files are for display only.
  if (merged.action === "ask" && previews.size) {
    const details: string[] = [];
    for (const [path, read] of previews) {
      const text = read();
      if (text !== undefined) details.push(`${JSON.stringify(path)}\n${scriptPreview(text)}`);
    }
    if (details.length) merged.detail = details.join("\n");
  }
  return merged;
}
