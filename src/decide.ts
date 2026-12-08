import { isAbsolute, resolve } from "node:path";
import { parseArgs, programWordIndex, type Args } from "./argv";
import { matchRule, matchesProgram } from "./match";
import { cwdAfter } from "./ops";
import { optionValue } from "./options";
import {
  commandConfigKey,
  commandInOption,
  isCodeRunner,
  isSyntaxCheck,
  inlineCode,
  looksBinary,
  optionValueIsRead,
  programFile,
  readsFirstOperand,
  runsItsOperands,
  scriptAfterC,
  scriptHash,
  scriptOperand,
  scriptOptionIndex,
  scriptPreview,
  shebangProgram,
  SHELL_FILE_PROGRAMS,
  STDIN_EXECUTORS,
  STDIN_FILES,
  tarMode,
  trapBody,
} from "./scripts";
import { SHELLS } from "./program";
import { tokenizeDetailed, isRuntimeWord, visible, type SimpleCommand, type WordMeta } from "./tokenize";
import { unlayer } from "./unlayer";
import { coversFact } from "./types";
import type { Action, CompiledRule, FactKind, FactsSection, GateRules, Section, Trace, TraceEntry, Verdict } from "./types";

const RANK: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };

/** Records a decision a rule made, next to the code that read it. */
function ruleTrace(trace: Trace | undefined, section: Section, id: string, subject: string): void {
  trace?.({ where: "command", action: section, source: { kind: "rule", section, id }, subject });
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
  fallback: Action | undefined = "allow",
  where: TraceEntry["where"] = "command",
): Verdict | undefined {
  const deny = (facts.deny ?? []).filter((rule) => coversFact(rule.fact, kind));
  const ask = deny.length > 0 ? [] : (facts.ask ?? []).filter((rule) => coversFact(rule.fact, kind));
  if (deny.length === 0 && ask.length === 0) {
    // The item exists whether or not a rule acts on it, so it is recorded. That
    // is what tells "unread" apart from "no rule names this command".
    if (fallback !== undefined) trace?.({ where, action: fallback, source: { kind: "fact", fact: kind }, subject });
    return undefined;
  }
  const action: Action = deny.length > 0 ? "deny" : "ask";
  const rules = deny.length > 0 ? deny : ask;
  const result = verdict(action, true);
  for (const rule of rules) {
    ruleTrace(trace, action, rule.id, subject);
    const reason = rule.reason ?? rule.id;
    if (!result.reasons.includes(reason)) result.reasons.push(reason);
    if (rule.instead !== undefined) result.insteadds.push(rule.instead);
  }
  return result;
}

function verdict(action: Action, matched: boolean): Verdict {
  return { action, reasons: [], insteadds: [], terminate: false, matched };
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

/** A program word that names a file, not a name the shell looks up on PATH. */
function isPathProgram(word: string): boolean {
  return word.includes("/") || word.startsWith(".");
}

/** `git config` fields that read instead of writing the setting. */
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

/** Whether the `-c` word itself was built by the shell, so the text is not the script. */
function scriptWordExpands(simple: SimpleCommand, argv: string[]): boolean {
  const index = scriptOptionIndex(argv);
  if (index < 0) return false;
  const offset = simple.argv.length - argv.length;
  return simple.words[offset + index + 1]?.expansion === true;
}

/**
 * Whether the gate reads the word at `index`. The lost word matters where it
 * could have been the word a rule or a reader needs: the value of an option the
 * gate reads, the first operand of a program that reads one, a flag, or an
 * operand a rule names. Otherwise the command is decided without it.
 */
function readsRuntimeWord(program: string, argv: string[], index: number, rules: GateRules): boolean {
  if (index === 0) return false;
  // The value of an option: read when the gate reads that option.
  for (let at = 1; at < argv.length; at += 1) {
    const option = optionValue(program, argv[at] as string);
    if (option?.takesWord !== true) continue;
    if (at + 1 === index) return optionValueIsRead(program, option.flag);
    at += 1;
  }
  const known = argv.filter((word, at) => at > 0 && !isRuntimeWord(word) && !word.startsWith("-"));
  const firstOperand = argv.findIndex((word, at) => at > 0 && !isRuntimeWord(word) && !word.startsWith("-"));
  const beforeOperands = firstOperand === -1 || index < firstOperand;
  const readsOperands = runsItsOperands(program, known);
  for (const section of [rules.deny, rules.ask, rules.allow]) {
    for (const rule of section) {
      if (!matchesProgram(rule, program)) continue;
      if (rule.args !== undefined || rule.positionalCount !== undefined) return true;
      if (beforeOperands) {
        // The lost word could be the first operand, which a subcommand or flag
        // rule names.
        if (rule.subcommand !== undefined || rule.anyFlag !== undefined || rule.allFlags !== undefined) return true;
        if (rule.unlessFlag !== undefined || rule.argvRegex !== undefined) return true;
      } else if (rule.anyFlag !== undefined || rule.allFlags !== undefined || rule.unlessFlag !== undefined) {
        return true;
      }
    }
  }
  if (readsOperands) return true;
  return beforeOperands && readsFirstOperand(program, known);
}

/** Records every word the shell builds where the gate reads it. */
function runtimeWordFacts(
  simple: SimpleCommand,
  program: string,
  argv: string[],
  rules: GateRules,
  facts: FactsSection,
  fallback: Action,
  trace: Trace | undefined,
): Verdict[] {
  const found: Verdict[] = [];
  let read = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (!isRuntimeWord(argv[index] as string)) continue;
    if (!readsRuntimeWord(program, argv, index, rules)) continue;
    read = true;
  }
  // A redirect target the shell builds is the same loss: the write goes where
  // the gate cannot see.
  if (!read && simple.redirects.some((redirect) => isRuntimeWord(redirect.target))) read = true;
  if (!read) return found;
  const decided = decideFact(facts, "runtime-word", visible(argv).join(" "), trace, fallback);
  if (decided !== undefined) found.push(decided);
  return found;
}

/**
 * The text a command feeds on stdin, when the command holds it: a here-string, a
 * heredoc, or a file it redirects. A pipe carries no text here, so it gets no
 * subject and cannot be approved.
 */
function stdinSubject(simple: SimpleCommand, options: DecideOptions): string {
  if (simple.stdinText !== undefined) return scriptHash(simple.stdinText);
  const redirect = simple.redirects.find((candidate) => candidate.op === "<");
  if (redirect) {
    const text = options.readScript?.(pinned(redirect.target, options.cwd));
    return text === undefined ? "" : scriptHash(text);
  }
  const heredocs = simple.heredocs ?? [];
  return heredocs.length === 0 ? "" : scriptHash(heredocs.join("\n"));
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
  const stdinRunner = STDIN_EXECUTORS.has(args.program);
  const stdinFile = STDIN_FILES.has(args.program);
  if (!shell && !stdinRunner && !stdinFile && !isCodeRunner(args.program)) return undefined;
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
    heredocs.length > 0 ||
    args.flags.has("-") ||
    (shell && args.flags.has("-s")) ||
    simple.redirects.some((redirect) => redirect.op === "<");

  if (stdinFile) {
    // The text is a file in another syntax (a crontab), so it is recorded and
    // left to the default permission instead of being judged as a command line.
    if (!stdinFed) return undefined;
    return decideFact(options.facts ?? {}, "script-stdin", stdinSubject(simple, options), options.trace, fallback);
  }

  if (scriptAfterC(argv) !== undefined) {
    // The inline code is judged by the caller. Its stdin is not.
    if (heredocs.length > 0 || stdinFed) {
      return decideFact(options.facts ?? {}, "script-stdin", stdinSubject(simple, options), options.trace, fallback);
    }
    return undefined;
  }

  if (stdinRunner) {
    if (!stdinFed) return undefined;
    // The program runs what it reads on stdin, so judge that text when it is at
    // hand: a here-string was on screen, a redirect target may be readable.
    const redirect = simple.redirects.find((candidate) => candidate.op === "<");
    const text =
      simple.stdinText ??
      (redirect ? options.readScript?.(pinned(redirect.target, options.cwd)) : undefined) ??
      (heredocs.length > 0 ? heredocs.join("\n") : undefined);
    if (text === undefined) {
      return decideFact(options.facts ?? {}, "script-stdin", stdinSubject(simple, options), options.trace, fallback);
    }
    const key = scriptHash(text);
    if (seen.has(key)) return undefined;
    seen.add(key);
    return decide(text, rules, fallback, depth + 1, options);
  }

  let merged: Verdict | undefined;
  const collect = (verdict: Verdict | undefined) => {
    if (!verdict) return;
    merged = merged === undefined ? verdict : mergeVerdicts(merged, verdict);
  };
  // Code the runner wrote into its own arguments, or loaded from a module, is an
  // unread item of its own. It does not replace the file the runner may also
  // name: `node --require ./p.js app.js` carries both.
  const code = inlineCode(args.program, argv);
  for (const item of code) {
    const kind = item.kind === "inline" ? "script-inline" : "script-module";
    const subject = item.kind === "inline" ? scriptHash(item.text) : item.text;
    collect(decideFact(options.facts ?? {}, kind, subject, options.trace, fallback));
  }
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
        collect(decideFact(options.facts ?? {}, "script-file", file, options.trace, fallback));
      } else if (shell) {
        const key = scriptHash(text);
        if (!seen.has(key)) {
          seen.add(key);
          collect(decide(text, rules, fallback, depth + 1, { ...options, seen }));
        }
      } else {
        const recorded = decideFact(options.facts ?? {}, "script-file", scriptHash(text), options.trace, fallback);
        if (recorded) recorded.detail = scriptPreview(text);
        collect(recorded);
      }
    }
  }
  if (merged) return merged;
  if (operand !== undefined) return undefined;

  // A heredoc is source code written into the command, so it can be approved:
  // the text was on screen. A pipe or a redirect is not, so it cannot.
  if (heredocs.length > 0) {
    return decideFact(options.facts ?? {}, "script-heredoc", scriptHash(heredocs.join("\n")), options.trace, fallback);
  }

  if (stdinFed) {
    return decideFact(options.facts ?? {}, "script-stdin", stdinSubject(simple, options), options.trace, fallback);
  }
  return undefined;
}

function decideOne(argv: string[], rules: GateRules, fallback: Action, trace?: Trace): Verdict {
  const args = parseArgs(argv);
  // A line of assignments has no program; there is nothing to ask about.
  if (!args) return verdict("allow", true);

  const deny = rules.deny.filter((rule) => matchRule(rule, args));
  if (deny.length > 0) {
    for (const rule of deny) ruleTrace(trace, "deny", rule.id, args.program);
    const result = verdict("deny", true);
    result.reasons = deny.map((rule) => rule.reason ?? rule.id);
    result.insteadds = deny.flatMap((rule) => (rule.instead === undefined ? [] : [rule.instead]));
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
    return result;
  }

  trace?.({ where: "command", action: fallback, source: { kind: "default", scope: "commands" }, subject: args.program });
  if (fallback === "allow") return verdict("allow", false);

  const result = verdict(fallback, false);
  result.reasons = [`no command rule allows ${args.program}`];
  return result;
}

export function mergeVerdicts(left: Verdict, right: Verdict): Verdict {
  const merged: Verdict = { ...left, reasons: [...left.reasons], insteadds: [...left.insteadds] };
  mergeInto(merged, right);
  return merged;
}

function mergeInto(target: Verdict, source: Verdict): void {
  for (const reason of source.reasons) {
    if (!target.reasons.includes(reason)) target.reasons.push(reason);
  }
  for (const instead of source.insteadds) {
    if (!target.insteadds.includes(instead)) target.insteadds.push(instead);
  }
  if (RANK[source.action] > RANK[target.action]) target.action = source.action;
  if (source.terminate) target.terminate = true;
  if (source.matched) target.matched = true;
  // The ask shows what it would run; the first detail wins, since one command
  // rarely carries two scripts.
  if (target.detail === undefined && source.detail !== undefined) target.detail = source.detail;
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
  facts?: FactsSection;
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
  const merged: Verdict = { action: "allow", reasons: [], insteadds: [], terminate: false, matched: false };

  // A fresh set per top-level call, shared down the recursion: a script that
  // names itself stops instead of repeating, and a repeated verdict adds
  // nothing.
  const seen = options.seen ?? new Set<string>();
  const facts = options.facts ?? {};
  const split = tokenizeDetailed(command);
  let current = options.cwd ?? "";

  for (const simple of split.commands) {
    const inner: DecideOptions = { ...options, seen, cwd: current === "" ? undefined : current };
    const argv = unlayer(simple.argv);
    if (!argv) continue;
    // `FOO=1 "$CMD" x` puts the program one word later than the segment start.
    const wordIndex = programWordIndex(argv);
    const meta = wordIndex === -1 ? undefined : simple.words[simple.argv.length - argv.length + wordIndex];
    const rawProgram =
      wordIndex === -1 ? undefined : simple.argv[simple.argv.length - argv.length + wordIndex];
    if (rawProgram !== undefined && isPathProgram(rawProgram)) {
      // `./deploy.sh` names a file the shell would run, so the file decides:
      // a shell script (or no shebang, which the shell runs itself) is judged
      // like the command line it is; anything else stays an unread program.
      const file = pinned(rawProgram, options.cwd);
      const text = options.readScript?.(file);
      const interpreter = text === undefined || looksBinary(text) ? undefined : shebangProgram(text);
      const runAsShell = text !== undefined && !looksBinary(text) && (interpreter === undefined || SHELLS.has(interpreter));
      if (runAsShell) {
        const key = scriptHash(text as string);
        if (!seen.has(key)) {
          seen.add(key);
          mergeInto(merged, decide(text as string, rules, fallback, depth + 1, { ...options, seen }));
        }
      } else {
        mergeInto(
          merged,
          decideFact(facts, "program-path", rawProgram, options.trace, fallback) ?? verdict("allow", false),
        );
      }
    }
    if (!isLiteralProgram(meta)) {
      mergeInto(
        merged,
        decideFact(facts, "program-name", visible(argv.slice(0, 2)).join(" "), options.trace, fallback) ?? verdict("allow", false),
      );
    }
    const args = parseArgs(argv);
    for (const decided of runtimeWordFacts(simple, args?.program ?? "", argv, rules, facts, fallback, options.trace)) {
      mergeInto(merged, decided);
    }
    if (args && runsItsOperands(args.program, args.positional)) {
      mergeInto(
        merged,
        decideFact(facts, "runner-operand", visible(argv).join(" "), options.trace, fallback) ?? verdict("allow", false),
      );
    }
    const alias = aliasDefinition(simple, args);
    if (alias !== undefined) {
      mergeInto(
        merged,
        decideFact(facts, "alias-definition", alias, options.trace, fallback) ?? verdict("allow", false),
      );
    }
    if (args) {
      const optionCommand = commandInOption(args.program, simple.argv) ?? configCommand(args);
      if (optionCommand !== undefined) {
        mergeInto(
          merged,
          decideFact(facts, "option-command", optionCommand, options.trace, fallback) ?? verdict("allow", false),
        );
      }
      if (args.program === "tar" && tarMode(simple.argv) === "extract") {
        mergeInto(
          merged,
          decideFact(facts, "archive-extract", visible(simple.argv).join(" "), options.trace, fallback) ?? verdict("allow", false),
        );
      }
      const file = programFile(args.program, simple.argv, args.positional);
      if (file !== undefined) {
        // A scheduler runs the file it names as a shell script, so the text is
        // read and judged; an unreadable file is recorded as script-file.
        const text = SHELL_FILE_PROGRAMS.has(args.program)
          ? options.readScript?.(pinned(file, options.cwd))
          : undefined;
        if (text !== undefined && !looksBinary(text)) {
          const key = scriptHash(text);
          if (!seen.has(key)) {
            seen.add(key);
            mergeInto(merged, decide(text, rules, fallback, depth + 1, { ...options, seen }));
          }
        } else {
          mergeInto(
            merged,
            decideFact(facts, "script-file", pinned(file, options.cwd), options.trace, fallback) ?? verdict("allow", false),
          );
        }
      }
      // `trap 'body' SIGNAL` runs the body when the shell leaves. The body is a
      // command line the gate can read, so it is judged like one.
      const body = args.program === "trap" ? trapBody(simple.argv) : undefined;
      if (body !== undefined) {
        const key = scriptHash(body);
        if (!seen.has(key)) {
          seen.add(key);
          mergeInto(merged, decide(body, rules, fallback, depth + 1, { ...options, seen }));
        }
      }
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
      mergeInto(
        merged,
        decideFact(facts, "script-expansion", scriptHash(text), options.trace, fallback) ?? verdict("allow", false),
      );
    }
  }

  return merged;
}
