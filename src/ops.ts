/** Maps a parsed bash command to the paths it touches and the operation on each. */

import { existsSync } from "node:fs";
import * as fs from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import type { Args } from "./argv";
import { parseCommands, type ParsedCommand, type PathWord, type ScriptReader } from "./commands";
import { tarMode } from "./scripts";
import { AWK_PROGRAMS, SHELLS } from "./program";
import { isRuntimeWord } from "./tokenize";
import type { PathOp, PathTarget } from "./types";
export type { PathTarget } from "./types";

/** Programs whose first operand is a pattern, not a path. */
const PATTERN_PROGRAMS = new Set(["grep", "egrep", "rg", "ag", ...AWK_PROGRAMS]);
const PATTERN_FLAGS = ["-e", "--regexp", "-f", "--file"];

const READ = new Set([
  "cat",
  "bat",
  "head",
  "tail",
  "less",
  "more",
  ...PATTERN_PROGRAMS,
  "crontab",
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
export function looksLikePath(value: string, cwd?: string): boolean {
  if (!value || value.startsWith("-")) return false;
  if (value.includes("://")) return false;
  if (value.includes("*") || value.includes("?")) return false;
  if (value.includes("/") || value.startsWith(".") || value.startsWith("~")) return true;
  if (EXTENSION.test(value)) return true;
  return cwd !== undefined && existsSync(resolve(cwd, value));
}

/** Expands a shell glob so `cat .env*` cannot slip past the rules. */
function expandGlob(value: string, cwd: string): string[] {
  const fn = (fs as { globSync?: (pattern: string, options?: { cwd?: string }) => string[] }).globSync;
  if (typeof fn !== "function") return [];
  try {
    return fn(value, { cwd });
  } catch {
    return [];
  }
}

/**
 * `$VAR` operands cannot be resolved: keep the literal basename for matching, so
 * `cat "$HOME/.ssh/id_rsa"` still reaches the rule for `id_rsa`.
 */
function unresolvedBasename(value: string): string | undefined {
  const cut = Math.max(value.lastIndexOf("/"), value.lastIndexOf(sep));
  return value.slice(cut + 1) || undefined;
}

/** A path by grammar, so no "looks like a path" guess is needed. */
function resolveTarget(word: PathWord, op: PathOp, cwd: PathWord, alwaysPath: boolean, omitted?: PathTarget[]): PathTarget[] {
  const { text: value, pattern } = word;
  if (!value) return [];
  // A word the shell builds has no path to record; the runtime-word fact covers
  // the command that names it.
  if (isRuntimeWord(value)) {
    if (alwaysPath) omitted?.push({ path: "$(…)", op, unresolved: true });
    return [];
  }

  const variable = word.variable ?? (cwd.variable && !isAbsolute(value) ? "parent" : undefined);
  if (variable) {
    // An unknown cwd does not make every argument a file. Keep a known
    // basename or prefix (e.g. .env.$MODE) available to basename rules.
    if (!word.variable && !alwaysPath && !looksLikePath(value)) return [];
    const basename = !pattern && unresolvedBasename(value);
    if (basename && (variable === "parent" || !basename.startsWith("$"))) {
      return [{ path: basename, op, basenameOnly: true }];
    }
    return alwaysPath ? [{ path: value, op, unresolved: true }] : [];
  }

  if (pattern !== undefined) {
    const matches = expandGlob(pattern, cwd.text);
    if (alwaysPath && (!matches.length || matches.length > MAX_GLOB_MATCHES)) {
      omitted?.push({ path: value, op, unresolved: true });
    }
    return matches.slice(0, MAX_GLOB_MATCHES).map((path) => ({ path, op }));
  }

  if (!alwaysPath && !looksLikePath(value, cwd.text)) return [];
  return [{ path: value, op }];
}

/** Redirect targets are paths by grammar, also in a segment with no program word. */
function redirectTargets(call: ParsedCommand, omitted?: PathTarget[]): PathTarget[] {
  return call.redirects.flatMap(({ op, word }) =>
    resolveTarget(word, op === "<" ? "read" : "write", call.cwd, true, omitted)
  );
}

// A flag can carry a path in the same word, e.g. --output='literal*'.
function suffix(word: PathWord, text: string): PathWord {
  return { text, variable: word.variable, pattern: word.pattern?.slice(word.text.length - text.length) };
}

/** tar's own grammar: the mode decides the archive, `-C` rebases later words. */
function tarTargets(argv: PathWord[], cwd: PathWord): PathTarget[] {
  const targets: PathTarget[] = [];
  const mode = tarMode(argv.map(word => word.text));
  const archiveOp: PathOp = mode === "create" || mode === "append" ? "write" : "read";
  let base = cwd;
  const absolute = ({ text, pattern, variable }: PathWord): PathWord => ({
    text: resolve(base.text, text),
    variable: variable ?? (base.variable && !isAbsolute(text) ? "parent" : undefined),
    pattern: pattern && resolve(base.text, pattern),
  });
  const members: PathWord[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const word = argv[index];
    const token = word.text;
    if (token === "--") {
      members.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      const name = equals < 0 ? token : token.slice(0, equals);
      const value = equals < 0 ? argv[++index] : suffix(word, token.slice(equals + 1));
      if (name === "--directory" && value) base = absolute(value);
      else if (name === "--file" && value) targets.push(...resolveTarget(absolute(value), archiveOp, cwd, true));
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      const letters = token.slice(1);
      for (let position = 0; position < letters.length; position += 1) {
        const letter = letters[position];
        if (letter !== "f" && letter !== "C") continue;
        const rest = letters.slice(position + 1);
        const value = rest ? suffix(word, rest) : argv[++index];
        if (!value) break;
        if (letter === "C") base = absolute(value);
        else targets.push(...resolveTarget(absolute(value), archiveOp, cwd, true));
        break;
      }
      continue;
    }
    members.push(word);
  }
  // When creating an archive the words are files to read; on extraction they
  // name members, and the paths they write are only known from the archive.
  if (mode !== "extract" && mode !== "list") {
    for (const member of members) {
      for (const target of resolveTarget(absolute(member), "read", cwd, true)) targets.push(target);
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
  if (AWK_PROGRAMS.has(args.program) && args.flags.has("--source")) return "read";
  return undefined;
}

function targetsOf(call: ParsedCommand, args: Args, omitted: PathTarget[]): PathTarget[] {
  const { pathWords, cwd } = call;
  const targets = redirectTargets(call, omitted);
  const add = (word: PathWord, op: PathOp, alwaysPath = false) => {
    for (const target of resolveTarget(word, op, cwd, alwaysPath, omitted)) {
      targets.push(alwaysPath ? target : { ...target, inferred: true });
    }
  };

  // `trap 'cmd' SIGNAL`: the body is walked by collectTargets, and the signal
  // names are not paths.
  if (args.program === "trap") return targets;

  if (args.program === "tar") {
    targets.push(...tarTargets(pathWords.filter(word => !isRuntimeWord(word.text)), cwd));
    return targets;
  }

  for (const { path, role, index } of args.files) {
    add(suffix(pathWords[index], path), role === "write" ? "write" : "read", true);
  }
  if (NO_PATH_OPERANDS[args.program]?.has(args.positional[0] ?? "")) return targets;
  const operands = args.positionalIndices.map(index => pathWords[index]);
  const positionalParams = POSITIONAL_PARAMS[args.program];
  if (positionalParams) {
    for (const spec of positionalParams) {
      if (spec.subcommand !== undefined && spec.subcommand !== args.positional[0]) continue;
      const value = operands.at(spec.index);
      if (value) add(value, spec.op, true);
    }
    // The other words of such a command are not paths: `git clone <url> <dir>`.
    if (positionalParams.some((spec) => spec.subcommand === args.positional[0])) return targets;
  }

  // `dd` names its files with `if=`/`of=`; a bare operand is not one.
  if (args.program === "dd") {
    for (const word of operands) {
      if (word.text.startsWith("if=")) add(suffix(word, word.text.slice(3)), "read", true);
      if (word.text.startsWith("of=")) add(suffix(word, word.text.slice(3)), "write", true);
    }
    return targets;
  }

  if (args.program === "cd" || args.program === "pushd") return targets;

  // The `-c` script is walked by collectTargets; its text is not an operand.
  if (SHELLS.has(args.program)) {
    for (const operand of operands) if (operand.text !== call.inline) add(operand, "read");
    return targets;
  }

  // These programs take paths as operands: the word is a path whatever it looks
  // like, so a bare name in a protected directory cannot slip past a rule.
  const op = operandOp(args);
  if (op) {
    for (const operand of operands) add(operand, op, true);
    return targets;
  }

  if (COPY.has(args.program)) {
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
    const files = scriptInOption ? operands : operands.slice(1);
    for (const operand of files) add(operand, inPlace ? "write" : "read", true);
    return targets;
  }

  if (PATTERN_PROGRAMS.has(args.program)) {
    // Without a pattern flag, the first positional is the pattern itself.
    for (const operand of operands.slice(1)) add(operand, "read", true);
    return targets;
  }

  // Unknown program: its operands are paths by position, but a path in one of its
  // options could be read or written, so it is recorded as unread instead of
  // being counted as a read.
  for (const operand of operands) add(operand, "read");
  for (const { value, index } of args.unclassifiedValues) {
    const word = suffix(pathWords[index], value);
    for (const target of resolveTarget(word, "read", cwd, false)) targets.push({ ...target, unclassified: true });
  }

  return targets;
}

export function collectTargets(
  input: string | ParsedCommand[],
  cwd: string,
  files: ScriptReader = {},
): PathTarget[] {
  const calls = typeof input === "string" ? parseCommands(input, cwd, files) : input;
  const targets: PathTarget[] = [];
  for (const call of calls) {
    const { simple, pathArgs: args } = call;
    // Missing operands belong in the explanation, never in the path checks.
    const preview: PathTarget[] = [];
    const direct = args ? targetsOf(call, args, preview) : redirectTargets(call, preview);
    const fragments = new Set(simple.argv.filter((word, i) =>
      simple.words[i]?.expansion && !word.includes("$") && !isRuntimeWord(word)
    ));
    if (args && (args.dynamic.length > args.runtimeOptions.length || fragments.has(""))) {
      const op = operandOp(args);
      if (op) preview.push({ path: "$(…)", op, unresolved: true });
    }
    for (const target of direct) {
      if (target.unresolved || target.basenameOnly) {
        targets.push(target);
        preview.push(target);
        continue;
      }
      const pinned = { ...target, path: resolve(call.cwd.text, target.path) };
      // A leading tilde left after shell expansion is literal. Pin it before
      // the generic path resolver can interpret it as a home prefix again.
      const local = call.cwd.text === cwd && !isAbsolute(target.path) && !target.path.startsWith("~");
      targets.push(local ? target : pinned);
      if (fragments.has(target.path)) preview.push({ ...target, unresolved: true });
      else preview.push(pinned);
    }
    if (args && preview.length) call.targets = preview;
  }
  return targets;
}
