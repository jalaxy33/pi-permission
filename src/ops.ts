/** Maps a parsed bash command to the paths it touches and the operation on each. */

import { existsSync } from "node:fs";
import * as fs from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Args } from "./argv";
import { parseCommands, type ParsedCommand, type ScriptReader } from "./commands";
import { expandTilde } from "./paths";
import { tarMode } from "./scripts";
import { SHELLS } from "./program";
import { type SimpleCommand, isRuntimeWord } from "./tokenize";
import type { PathOp, PathTarget } from "./types";
export type { PathTarget } from "./types";

/** Programs whose first operand is a pattern, not a path. */
const PATTERN_PROGRAMS = new Set(["grep", "egrep", "rg", "ag", "awk"]);
const PATTERN_FLAGS = ["-e", "--regexp", "-f", "--file"];

const READ = new Set([
  "cat",
  "bat",
  "head",
  "tail",
  "less",
  "more",
  "grep",
  "egrep",
  "rg",
  "ag",
  "awk",
  "strings",
  "xxd",
  "od",
  "hexdump",
  "file",
  "wc",
  "diff",
  "cmp",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "gpg",
  "jq",
  "yq",
  "column",
  "sort",
  "uniq",
  "cut",
  "envsubst",
]);

const WRITE = new Set([
  "tee",
  "truncate",
  "touch",
  "install",
  "ln",
  "chmod",
  "chown",
  "chgrp",
  "setfacl",
  "patch",
]);

const DELETE = new Set(["rm", "unlink", "shred", "rmdir"]);

/** First operand is the source (read), the rest are written. */
const COPY = new Set(["cp", "mv", "rsync", "scp", "dd"]);

/** Subcommands whose words are not paths at all. */
const NO_PATH_OPERANDS: Record<string, Set<string>> = {
  git: new Set(["config", "help", "version", "tag", "update-ref"]),
};

/** The sed options that name the script, so every positional is a file. */
const SED_SCRIPT_FLAGS = ["-e", "-f", "--expression", "--file"];

/** Programs whose target is a positional word at a fixed place. */
interface PositionalSpec {
  subcommand?: string;
  index: number;
  op: PathOp;
}

const POSITIONAL_PARAMS: Record<string, PositionalSpec[]> = {
  git: [{ subcommand: "clone", index: -1, op: "write" }],
};

const EXTENSION = /\.[A-Za-z0-9_]+$/;
const MAX_GLOB_MATCHES = 50;

/** Conservative heuristic: anything that looks like a filesystem path. */
export function looksLikePath(value: string, cwd: string): boolean {
  if (!value || value.startsWith("-")) return false;
  if (value.includes("://")) return false;
  if (value.includes("$") || value.includes("*") || value.includes("?")) return false;
  if (value.includes("/") || value.startsWith(".") || value.startsWith("~")) return true;
  if (EXTENSION.test(value)) return true;
  const abs = isAbsolute(value) ? value : resolve(cwd, expandTilde(value));
  return existsSync(abs);
}

function hasGlobChars(value: string): boolean {
  return value.includes("*") || value.includes("?") || value.includes("[");
}

/** Expands a shell glob so `cat .env*` cannot slip past the rules. */
function expandGlob(value: string, cwd: string): string[] {
  const fn = (fs as { globSync?: (pattern: string, options?: { cwd?: string }) => string[] }).globSync;
  if (typeof fn !== "function") return [];
  try {
    return fn(expandTilde(value), { cwd });
  } catch {
    return [];
  }
}

/**
 * `$VAR` operands cannot be resolved: keep the literal basename for matching, so
 * `cat "$HOME/.ssh/id_rsa"` still reaches the rule for `id_rsa`.
 */
function unresolvedBasename(value: string): string | undefined {
  const cut = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  const suffix = cut === -1 ? value : value.slice(cut + 1);
  if (!suffix || suffix.startsWith("$")) return undefined;
  return suffix;
}

/** A path by grammar, so no "looks like a path" guess is needed. */
function resolveTarget(value: string, op: PathOp, cwd: string, alwaysPath: boolean, omitted?: PathTarget[]): PathTarget[] {
  if (!value) return [];
  // A word the shell builds has no path to record; the runtime-word fact covers
  // the command that names it.
  if (isRuntimeWord(value)) {
    if (alwaysPath) omitted?.push({ path: "$(…)", op, unresolved: true });
    return [];
  }

  if (hasGlobChars(value)) {
    const matches = expandGlob(value, cwd);
    if (alwaysPath && (!matches.length || matches.length > MAX_GLOB_MATCHES)) {
      omitted?.push({ path: value, op, unresolved: true });
    }
    return matches.slice(0, MAX_GLOB_MATCHES).map((path) => ({ path, op }));
  }

  if (value.includes("$")) {
    const basename = unresolvedBasename(value);
    if (basename) return [{ path: basename, op, basenameOnly: true }];
    // Nothing of the path is literal: record it in a path position so it is not
    // passed over in silence, and leave the decision to the default permission.
    return alwaysPath ? [{ path: value, op, unresolved: true }] : [];
  }

  if (!alwaysPath && !looksLikePath(value, cwd)) return [];
  return [{ path: value, op }];
}

/** Redirect targets are paths by grammar, also in a segment with no program word. */
export function redirectTargets(simple: SimpleCommand, cwd: string, omitted?: PathTarget[]): PathTarget[] {
  const targets: PathTarget[] = [];
  for (const redirect of simple.redirects) {
    const op: PathOp = redirect.op === "<" ? "read" : "write";
    for (const target of resolveTarget(redirect.target, op, cwd, true, omitted)) targets.push(target);
  }
  return targets;
}

/** tar's own grammar: the mode decides the archive, `-C` rebases later words. */
function tarTargets(argv: string[], cwd: string): PathTarget[] {
  const targets: PathTarget[] = [];
  const mode = tarMode(argv);
  const archiveOp: PathOp = mode === "create" || mode === "append" ? "write" : "read";
  const absolute = (value: string, base: string): string => {
    const expanded = expandTilde(value);
    return isAbsolute(expanded) ? expanded : resolve(base, expanded);
  };
  let base = cwd;
  const members: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === "--") {
      members.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      const name = equals < 0 ? token : token.slice(0, equals);
      const value = equals < 0 ? argv[++index] : token.slice(equals + 1);
      if (name === "--directory" && value !== undefined) base = absolute(value, base);
      else if (name === "--file" && value !== undefined) {
        for (const target of resolveTarget(absolute(value, base), archiveOp, cwd, true)) targets.push(target);
      }
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      const letters = token.slice(1);
      for (let position = 0; position < letters.length; position += 1) {
        const letter = letters[position] as string;
        if (letter !== "f" && letter !== "C") continue;
        const rest = letters.slice(position + 1);
        const value = rest !== "" ? rest : argv[++index];
        if (value === undefined) break;
        if (letter === "C") base = absolute(value, base);
        else for (const target of resolveTarget(absolute(value, base), archiveOp, cwd, true)) targets.push(target);
        break;
      }
      continue;
    }
    members.push(token);
  }
  // When creating an archive the words are files to read; on extraction they
  // name members, and the paths they write are only known from the archive.
  if (mode !== "extract" && mode !== "list") {
    for (const member of members) {
      for (const target of resolveTarget(absolute(member, base), "read", cwd, true)) targets.push(target);
    }
  }
  return targets;
}

/** Operation shared by all positional words, even if a name is missing. */
function operandOp(args: Args): PathOp | undefined {
  if (DELETE.has(args.program)) return "delete";
  if (WRITE.has(args.program)) return "write";
  if (!READ.has(args.program)) return undefined;
  if (!PATTERN_PROGRAMS.has(args.program) || PATTERN_FLAGS.some((flag) => args.flags.has(flag))) return "read";
  return undefined;
}

function targetsOf(call: ParsedCommand, args: Args, omitted: PathTarget[]): PathTarget[] {
  const { pathWords: simple, cwd } = call;
  const targets: PathTarget[] = [];
  const add = (value: string | undefined, op: PathOp, alwaysPath = false) => {
    if (!value) return;
    for (const target of resolveTarget(value, op, cwd, alwaysPath, omitted)) {
      targets.push(alwaysPath ? target : { ...target, inferred: true });
    }
  };

  // Redirections: `> file` writes, `>> file` writes, `< file` reads.
  targets.push(...redirectTargets(simple, cwd, omitted));

  // `trap 'cmd' SIGNAL`: the body is walked by collectTargets, and the signal
  // names are not paths.
  if (args.program === "trap") return targets;

  // A program file named by an option is read whatever the program does with
  // it, so a path rule on it still decides: `sed -f rules.sed`, `at -f job.sh`.
  const script = call.programFile;
  if (script !== undefined) add(script, "read", true);

  if (args.program === "tar") {
    for (const target of tarTargets(simple.argv.filter((word) => !isRuntimeWord(word)), cwd)) targets.push(target);
    return targets;
  }

  for (const file of args.files) add(file.path, file.op, true);
  if (NO_PATH_OPERANDS[args.program]?.has(args.positional[0] ?? "")) return targets;
  const positionalParams = POSITIONAL_PARAMS[args.program];
  if (positionalParams) {
    for (const spec of positionalParams) {
      if (spec.subcommand !== undefined && spec.subcommand !== args.positional[0]) continue;
      const value = spec.index < 0 ? args.positional[args.positional.length + spec.index] : args.positional[spec.index];
      if (value !== undefined) {
        for (const target of resolveTarget(value, spec.op, cwd, true)) targets.push(target);
      }
    }
    // The other words of such a command are not paths: `git clone <url> <dir>`.
    if (positionalParams.some((spec) => spec.subcommand === args.positional[0])) return targets;
  }

  // `dd` names its files with `if=`/`of=`; a bare operand is not one.
  if (args.program === "dd") {
    for (const word of args.positional) {
      if (word.startsWith("if=")) add(word.slice(3), "read", true);
      if (word.startsWith("of=")) add(word.slice(3), "write", true);
    }
    return targets;
  }

  if (args.program === "cd" || args.program === "pushd") return targets;

  // The `-c` script is walked by collectTargets; its text is not an operand.
  if (SHELLS.has(args.program)) {
    for (const operand of args.positional) if (operand !== call.inline) add(operand, "read");
    return targets;
  }

  // These programs take paths as operands: the word is a path whatever it looks
  // like, so a bare name in a protected directory cannot slip past a rule.
  const op = operandOp(args);
  if (op) {
    for (const operand of args.positional) add(operand, op, true);
    return targets;
  }

  if (COPY.has(args.program)) {
    const operands = args.positional;
    // A move deletes its source; a copy only reads it.
    const sourceOp: PathOp = args.program === "mv" ? "delete" : "read";
    operands.forEach((operand, index) => {
      add(operand, index === operands.length - 1 ? "write" : sourceOp, true);
    });
    return targets;
  }

  if (args.program === "sed") {
    const inPlace = args.flags.has("-i") || args.flags.has("--in-place");
    // A script named by `-e`/`-f` leaves every positional a file: `sed -e 's/a/b/' f`.
    const scriptInOption = SED_SCRIPT_FLAGS.some((flag) => args.flags.has(flag));
    const files = scriptInOption ? args.positional : args.positional.slice(1);
    for (const operand of files) add(operand, inPlace ? "write" : "read", true);
    return targets;
  }

  if (PATTERN_PROGRAMS.has(args.program)) {
    // Without a pattern flag, the first positional is the pattern itself.
    for (const operand of args.positional.slice(1)) add(operand, "read", true);
    return targets;
  }

  // Unknown program: its operands are paths by position, but a path in one of its
  // options could be read or written, so it is recorded as unread instead of
  // being counted as a read.
  for (const operand of args.positional) add(operand, "read");
  for (const value of args.unclassifiedValues) {
    for (const target of resolveTarget(value, "read", cwd, false)) targets.push({ ...target, unclassified: true });
  }

  return targets;
}

/** A path from a `cd`-relative command is pinned to the directory that command runs in. */
function pin(target: PathTarget, current: string, cwd: string): PathTarget {
  if (current === cwd || target.basenameOnly || isAbsolute(target.path)) return target;
  return { ...target, path: resolve(current, target.path) };
}

function recordTargets(
  call: ParsedCommand,
  args: Args,
  direct: PathTarget[],
  omitted: PathTarget[],
): void {
  // Substitutions inside quotes or attached to a word leave only the literal part.
  const { simple, cwd } = call;
  const fragments = new Set(simple.argv.filter((word, i) =>
    simple.words[i]?.expansion && !word.includes("$") && !isRuntimeWord(word)
  ));
  if (args.dynamic.length > args.runtimeOptions.length || fragments.has("")) {
    const op = operandOp(args);
    if (op) omitted.push({ path: "$(…)", op, unresolved: true });
  }
  if (!direct.length && !omitted.length) return;
  const observed: PathTarget[] = [];
  call.targets = observed;
  for (const target of omitted) observed.push(target);
  for (const target of direct) {
    if (target.unresolved || target.basenameOnly) observed.push(target);
    else if (fragments.has(target.path)) observed.push({ ...target, unresolved: true });
    else {
      const path = resolve(cwd, expandTilde(target.path));
      observed.push(path.includes("$") ? { ...target, path, unresolved: true } : { ...target, path });
    }
  }
}

export function collectTargets(
  input: string | ParsedCommand[],
  cwd: string,
  files: ScriptReader = {},
): PathTarget[] {
  const calls = typeof input === "string" ? parseCommands(input, cwd, files) : input;
  const targets: PathTarget[] = [];
  for (const call of calls) {
    const omitted: PathTarget[] = [];
    const direct = call.pathArgs
      ? targetsOf(call, call.pathArgs, omitted)
      : redirectTargets(call.pathWords, call.cwd);
    // Missing operands belong in the explanation, never in the path checks.
    if (call.pathArgs) recordTargets(call, call.pathArgs, direct, omitted);
    for (const target of direct) targets.push(pin(target, call.cwd, cwd));
  }
  return targets;
}
