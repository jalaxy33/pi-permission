/** Maps a parsed bash command to the paths it touches and the operation on each. */

import { existsSync } from "node:fs";
import * as fs from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { parseArgs, programWordIndex, type Args } from "./argv";
import { optionValue } from "./options";
import { expandTilde } from "./paths";
import { firstOperandIndex, scriptHash, SHELLS, scriptOperand, STDIN_EXECUTORS, tarMode } from "./scripts";

export { SHELLS };
import { type SimpleCommand, tokenize } from "./tokenize";
import { unlayer } from "./unlayer";
import type { PathOp } from "./types";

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

/**
 * Targets that live in a parameter rather than a positional word: `dd of=`,
 * `curl -o`, `openssl -out`. This is syntax, like the value tables.
 */
interface ParamSpec {
  op: PathOp;
  keys?: string[];
  flags?: string[];
}

const PARAMS: Record<string, ParamSpec[]> = {
  dd: [
    { op: "read", keys: ["if"] },
    { op: "write", keys: ["of"] },
  ],
  curl: [{ op: "write", flags: ["-o", "--output"] }],
  openssl: [
    { op: "read", flags: ["-in"] },
    { op: "write", flags: ["-out"] },
  ],
  unzip: [{ op: "write", flags: ["-d"] }],
  sort: [{ op: "write", flags: ["-o", "--output"] }],
};

/** Subcommands whose words are not paths at all. */
const NO_PATH_OPERANDS: Record<string, Set<string>> = {
  git: new Set(["config"]),
};

/** The sed options that name the script, so every positional is a file. */
const SED_SCRIPT_FLAGS = new Set(["-e", "-f", "--expression", "--file"]);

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
    return fn(expandTilde(value), { cwd }).slice(0, MAX_GLOB_MATCHES);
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

function flagValueOf(token: string): string | undefined {
  const eq = token.indexOf("=");
  return token.startsWith("-") && eq > 0 ? token.slice(eq + 1) : undefined;
}

function cwdAfterArgs(args: Args, cwd: string): string {
  if (args.program !== "cd" && args.program !== "pushd") return cwd;
  const target = args.positional[0];
  if (!target || target === "-") return cwd;
  const expanded = expandTilde(target);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** cwd for the next command in the chain (`cd dir`, `pushd dir`). */
export function cwdAfter(simple: SimpleCommand, cwd: string): string {
  const args = parseArgs(simple.argv);
  return args ? cwdAfterArgs(args, cwd) : cwd;
}

export interface PathTarget {
  path: string;
  op: PathOp;
  /** Set when only the literal basename is known (e.g. `${HOME}/.env`). */
  basenameOnly?: boolean;
  /** Set when nothing about the path is known: it is a variable and no literal remains. */
  unresolved?: boolean;
  /**
   * Set when the operation is not known either: an option value of a program
   * whose options the gate does not read (`git archive --output=x`). `op` is
   * then only the guess a rule must not rely on.
   */
  unclassified?: boolean;
}

export function extractTargets(simple: SimpleCommand, cwd: string): PathTarget[] {
  const args = parseArgs(simple.argv);
  return args ? targetsOf(args, simple, cwd) : [];
}

/** A path by grammar, so no "looks like a path" guess is needed. */
function resolveTarget(value: string, op: PathOp, cwd: string, alwaysPath: boolean): PathTarget[] {
  if (!value) return [];

  if (hasGlobChars(value)) return expandGlob(value, cwd).map((path) => ({ path, op }));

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
export function redirectTargets(simple: SimpleCommand, cwd: string): PathTarget[] {
  const targets: PathTarget[] = [];
  for (const redirect of simple.redirects) {
    const op: PathOp = redirect.op === "<" ? "read" : "write";
    for (const target of resolveTarget(redirect.target, op, cwd, true)) targets.push(target);
  }
  return targets;
}

/** Targets named by a parameter: `dd of=`, `curl -o`, `openssl -out`. */
function parameterTargets(program: string, argv: string[], cwd: string): PathTarget[] {
  const specs = PARAMS[program];
  if (!specs) return [];
  const targets: PathTarget[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] as string;
    const option = optionValue(program, token);
    for (const spec of specs) {
      for (const key of spec.keys ?? []) {
        if (token.startsWith(`${key}=`)) {
          for (const target of resolveTarget(token.slice(key.length + 1), spec.op, cwd, true)) targets.push(target);
        }
      }
      for (const flag of spec.flags ?? []) {
        if (option?.flag !== flag) continue;
        // `-o out` and `-oout` name the same target; so do `--output out` and
        // `--output=out`.
        const value = option.takesWord ? argv[index + 1] : option.inline;
        if (value === undefined) continue;
        for (const target of resolveTarget(value, spec.op, cwd, true)) targets.push(target);
        if (option.takesWord) index += 1;
      }
    }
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

function targetsOf(args: Args, simple: SimpleCommand, cwd: string): PathTarget[] {
  const targets: PathTarget[] = [];
  const add = (value: string | undefined, op: PathOp, alwaysPath = false) => {
    if (!value) return;
    for (const target of resolveTarget(value, op, cwd, alwaysPath)) targets.push(target);
  };

  // Redirections: `> file` writes, `>> file` writes, `< file` reads.
  targets.push(...redirectTargets(simple, cwd));

  if (NO_PATH_OPERANDS[args.program]?.has(args.positional[0] ?? "")) return targets;

  if (args.program === "tar") {
    for (const target of tarTargets(simple.argv, cwd)) targets.push(target);
    return targets;
  }

  // A target can live in a parameter: `dd of=`, `curl -o`, `openssl -out`.
  targets.push(...parameterTargets(args.program, simple.argv, cwd));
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
  if (args.program === "dd") return targets;

  if (args.program === "cd" || args.program === "pushd") return targets;

  // The `-c` script is walked by collectTargets; its text is not an operand.
  if (SHELLS.has(args.program)) {
    const script = scriptAfterC(simple.argv);
    for (const operand of args.positional) if (operand !== script) add(operand, "read");
    return targets;
  }

  // These programs take paths as operands: the word is a path whatever it looks
  // like, so a bare name in a protected directory cannot slip past a rule.
  if (DELETE.has(args.program)) {
    for (const operand of args.positional) add(operand, "delete", true);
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
    const scriptInOption = simple.argv.some((token) => {
      const option = optionValue(args.program, token);
      return option !== undefined && SED_SCRIPT_FLAGS.has(option.flag);
    });
    const files = scriptInOption ? args.positional : args.positional.slice(1);
    for (const operand of files) add(operand, inPlace ? "write" : "read", true);
    return targets;
  }

  if (WRITE.has(args.program)) {
    for (const operand of args.positional) add(operand, "write", true);
    return targets;
  }

  if (READ.has(args.program)) {
    // grep and awk take a pattern first, unless the pattern came in by flag.
    const patternFirst =
      PATTERN_PROGRAMS.has(args.program) && !PATTERN_FLAGS.some((flag) => args.flags.has(flag));
    const operands = patternFirst ? args.positional.slice(1) : args.positional;
    for (const operand of operands) add(operand, "read", true);
    return targets;
  }

  // Unknown program: its operands are paths by position, but a path in one of its
  // options could be read or written, so it is recorded as unread instead of
  // being counted as a read.
  for (const operand of args.positional) add(operand, "read");
  for (const token of simple.argv) {
    const value = flagValueOf(token);
    if (!value) continue;
    for (const target of resolveTarget(value, "read", cwd, false)) targets.push({ ...target, unclassified: true });
  }

  return targets;
}

/**
 * Script text of `sh -c "..."`, so nested commands are checked too.
 * Reads the token after `-c`, not the first positional: `bash -o pipefail -c '...'`.
 * A `-c` after the script name is the script's own argument, not a shell option.
 */
export function scriptAfterC(argv: string[]): string | undefined {
  const index = scriptOptionIndex(argv);
  if (index < 0) return undefined;
  const program = parseArgs(argv)?.program;
  const option = program === undefined ? undefined : optionValue(program, argv[index] as string);
  return option?.takesWord === false ? option.inline : argv[index + 1];
}

/** Index of the option that names inline code (`-c`, `-lc`), or -1. */
export function scriptOptionIndex(argv: string[]): number {
  const args = parseArgs(argv);
  if (!args || !SHELLS.has(args.program)) return -1;
  const index = argv.findIndex(
    (token, position) => position > 0 && optionValue(args.program, token)?.flag === "-c",
  );
  if (index <= 0) return -1;
  const firstOperand = firstOperandIndex(args.program, argv);
  if (firstOperand !== -1 && index > firstOperand) return -1;
  return index;
}

/** Whether a shell only parses its script (`-n`) instead of running it. */
export function isSyntaxCheck(program: string, argv: string[]): boolean {
  if (!SHELLS.has(program)) return false;
  const firstOperand = firstOperandIndex(program, argv);
  const options = firstOperand === -1 ? argv.slice(1) : argv.slice(1, firstOperand);
  return options.includes("-n") || options.includes("--noexec");
}

/** A path from a `cd`-relative command is pinned to the directory that command runs in. */
function pin(target: PathTarget, current: string, cwd: string): PathTarget {
  if (current === cwd || target.basenameOnly || isAbsolute(target.path)) return target;
  return { ...target, path: resolve(current, target.path) };
}

export interface TargetOptions {
  /** Reads a script file named by a command. Undefined when it cannot be read. */
  readScript?: (path: string) => string | undefined;
  /** Whether a bare operand names a file, so `bash build` reads `build`. */
  isFile?: (path: string) => boolean;
  /** Script texts already judged, keyed by directory and content, so a cycle stops. */
  seen?: Set<string>;
}

/** All path targets of a command string, including `cd` tracking and `sh -c`. */
/** `$NAME` and `${NAME}` replaced by a value assigned in the same command text. */
function substitute(value: string, vars: Map<string, string>): string {
  if (!value.includes("$") || vars.size === 0) return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced, bare) => {
    const found = vars.get((braced ?? bare) as string);
    return found === undefined ? whole : found;
  });
}

/** Builtins that keep an assignment for the rest of the command text. */
const ASSIGNMENT_BUILTINS = new Set(["export", "declare", "typeset", "readonly", "local"]);

/** `X=value` words, which stay valid for the rest of the command string. */
function assignments(argv: string[]): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  for (const word of argv) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word);
    if (match) found.push([match[1] as string, match[2] as string]);
  }
  return found;
}

export function collectTargets(command: string, cwd: string, options: TargetOptions = {}): PathTarget[] {
  const targets: PathTarget[] = [];
  const seen = options.seen ?? new Set<string>();
  const vars = new Map<string, string>();
  let current = cwd;

  for (const simple of tokenize(command)) {
    // `X=v` on its own, or through `export`, is visible to later segments. A
    // prefix assignment is not: the shell expands `$X` before it applies.
    const program = programWordIndex(simple.argv);
    const keeps = program === -1 || ASSIGNMENT_BUILTINS.has((simple.argv[program] as string).toLowerCase());
    if (keeps) for (const [name, value] of assignments(simple.argv)) vars.set(name, value);
    // A word the shell expands carries the value assigned above; a quoted literal
    // stays literal, which is what the word metadata records.
    const expand = (word: string, index: number) =>
      simple.words[index]?.expansion === true ? substitute(word, vars) : word;
    const expanded: typeof simple = {
      ...simple,
      argv: simple.argv.map(expand),
      redirects: simple.redirects.map((redirect) => ({ ...redirect, target: substitute(redirect.target, vars) })),
    };
    const argv = unlayer(expanded.argv);
    const args = argv === undefined ? undefined : parseArgs(argv);
    if (argv === undefined || args === undefined) {
      // A segment with no program word can still write: `> .env`.
      for (const target of redirectTargets(expanded, current)) targets.push(pin(target, current, cwd));
      continue;
    }
    const peeled: SimpleCommand = { ...expanded, argv };
    for (const target of targetsOf(args, peeled, current)) targets.push(pin(target, current, cwd));
    const script = scriptAfterC(argv);
    const scriptKey = script === undefined ? "" : `${current}\u0000${scriptHash(script)}`;
    if (script !== undefined && !seen.has(scriptKey)) {
      seen.add(scriptKey);
      for (const target of collectTargets(script, current, { ...options, seen })) targets.push(pin(target, current, cwd));
    }

    // A program's script input touches paths too; read it when the gate can. The
    // command layer judges the same text, so both layers read the same words.
    if (!isSyntaxCheck(args.program, argv) && (SHELLS.has(args.program) || STDIN_EXECUTORS.has(args.program))) {
      const bodies = simple.heredocs ?? [];
      // The reader resolves against the session directory, so hand it the path
      // this command actually runs: `cd sub && bash build` reads sub/build.
      const here = (path: string) => (isAbsolute(path) || path.startsWith("~") ? path : resolve(current, path));
      const operand = scriptOperand(args.program, argv, (path) => options.isFile?.(here(path)) === true);
      const file = operand === undefined ? undefined : options.readScript?.(here(operand));
      for (const text of file === undefined ? bodies : [...bodies, file]) {
        const key = `${current}\u0000${scriptHash(text)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        for (const target of collectTargets(text, current, { ...options, seen })) targets.push(pin(target, current, cwd));
      }
    }
    current = cwdAfterArgs(args, current);
  }

  return targets;
}
