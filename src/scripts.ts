/**
 * Programs that run source code, and which of their words is that code.
 *
 * A shell script can be read and judged like the command line it is. Every
 * other language is a program the gate cannot parse, so its script becomes an
 * opaque ask: once per file, or once per heredoc body, never for a pipe.
 */

import { createHash } from "node:crypto";
import { parseArgs } from "./argv";
import { optionValue, takesNextWord, valueFlags } from "./options";
import { normalizeProgram, programFamily, SHELLS } from "./program";
import { isRuntimeWord } from "./tokenize";

export { programFamily };

/** Programs whose first non-flag argument is source code. */
const INTERPRETERS =
  /^(python[0-9.]*|pypy[0-9.]*|node|nodejs|bun|deno|perl|ruby|php|lua|rscript|osascript|pwsh|powershell|groovy|tclsh|wish)$/;

export function isCodeRunner(program: string): boolean {
  return INTERPRETERS.test(normalizeProgram(program).toLowerCase());
}

/**
 * Whether the gate reads the value of one option: a file it runs, a command it
 * starts, code written into the command. Syntax, like the tables it reads.
 */
export function optionValueIsRead(program: string, flag: string): boolean {
  const name = normalizeProgram(program).toLowerCase();
  const family = programFamily(program);
  if (PROGRAM_FILE_FLAGS[name]?.has(flag) === true) return true;
  if (COMMAND_FLAGS[name]?.has(flag) === true) return true;
  if (INLINE_CODE_FLAGS[family]?.has(flag) === true) return true;
  if (INLINE_CODE_FLAGS[name]?.has(flag) === true) return true;
  if (MODULE_CODE_FLAGS[family]?.has(flag) === true) return true;
  if (MODULE_CODE_FLAGS[name]?.has(flag) === true) return true;
  // A shell runs the text `-c` names and sources the file the other two name.
  return SHELLS.has(name) && (flag === "-c" || flag === "--init-file" || flag === "--rcfile");
}

/**
 * Whether the first operand is something the gate reads: a script, code, the
 * entrypoint of a runner, tar's mode.
 */
export function readsFirstOperand(program: string, operands: string[]): boolean {
  const name = normalizeProgram(program).toLowerCase();
  if (SHELLS.has(name) || isCodeRunner(name)) return true;
  if (RUNNERS.has(name) || RUNNER_ARGS[name] !== undefined) return true;
  if (name === "tar") return true;
  return runsItsOperands(name, operands);
}

/** Options whose value is code written into the command, by family or program. */
const INLINE_CODE_FLAGS: Record<string, Set<string>> = {
  python: new Set(["-c"]),
  node: new Set(["-e", "--eval", "-p", "--print"]),
  bun: new Set(["-e", "--eval", "-p"]),
  nodejs: new Set(["-e", "--eval", "-p", "--print"]),
  perl: new Set(["-e", "-E"]),
  ruby: new Set(["-e"]),
  php: new Set(["-r"]),
  lua: new Set(["-e"]),
  pwsh: new Set(["-Command", "-EncodedCommand"]),
  powershell: new Set(["-Command", "-EncodedCommand"]),
  osascript: new Set(["-e"]),
};

/** Options whose value names code that is loaded from a module. */
const MODULE_CODE_FLAGS: Record<string, Set<string>> = {
  python: new Set(["-m"]),
  perl: new Set(["-M"]),
  ruby: new Set(["-r"]),
  node: new Set(["-r", "--require", "--import", "--loader"]),
  nodejs: new Set(["-r", "--require", "--import", "--loader"]),
};

/** Subcommands that take their code as the next word (`deno eval '…'`). */
const INLINE_CODE_SUBCOMMANDS: Record<string, Set<string>> = {
  deno: new Set(["eval"]),
};

/** Code a code runner wrote into its own command line or named as a module. */
export interface InlineCode {
  kind: "inline" | "module";
  /** The code itself, or the module that carries it. */
  text: string;
}

/**
 * The code a runner wrote into its own arguments: `python3 -c'…'`,
 * `node --require ./x.js`, `deno eval '…'`. This is syntax: it says the code is
 * there and that no file names it. One command can carry both a module and
 * inline code (`ruby -rjson -e'…'`), so every match is reported.
 */
export function inlineCode(program: string, argv: string[]): InlineCode[] {
  const family = programFamily(program);
  const name = normalizeProgram(program).toLowerCase();
  const inline = INLINE_CODE_FLAGS[family] ?? INLINE_CODE_FLAGS[name];
  const module = MODULE_CODE_FLAGS[family] ?? MODULE_CODE_FLAGS[name];
  const subcommands = INLINE_CODE_SUBCOMMANDS[family] ?? INLINE_CODE_SUBCOMMANDS[name];
  const found: InlineCode[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (subcommands?.has(token)) {
      const text = argv.slice(index + 1).join(" ");
      if (text !== "") found.push({ kind: "inline", text });
      continue;
    }
    const option = optionValue(program, token);
    if (!option) continue;
    const value = option.takesWord ? argv[index + 1] : option.inline;
    if (value === undefined || isRuntimeWord(value)) continue;
    if (inline?.has(option.flag)) found.push({ kind: "inline", text: value });
    else if (module?.has(option.flag)) found.push({ kind: "module", text: value });
    if (option.takesWord) index += 1;
  }
  return found;
}

/** Options that name code inline or a module, so no script file is read. */
const MODULE_FLAGS: Record<string, Set<string>> = {
  python: new Set(["-m", "-c"]),
  node: new Set(["-e", "--eval", "-p", "--print", "--test"]),
  bun: new Set(["-e", "--eval"]),
  poppler: new Set(),
};

/** Subcommands that run a project task instead of a named script. */
const RUNNER_SUBCOMMANDS: Record<string, Set<string>> = {
  bun: new Set(["test", "run", "x", "build", "install", "add", "remove", "pm", "create"]),
  deno: new Set(["task", "test", "bench", "fmt", "lint", "check", "doc", "publish"]),
};

/**
 * Programs that run something the gate did not read: a downloaded tool, a task
 * from a project file, an image's entrypoint. This is syntax, like the value
 * tables above: it says an unread item exists, not what to do about it.
 */
const RUNNERS = new Set([
  "npx",
  "pnpx",
  "bunx",
  "uvx",
  "pipx",
  "just",
  "make",
  "nix",
  "gradle",
  "mvn",
  "rake",
  "tox",
  "mise",
  "task",
]);

const RUNNER_ARGS: Record<string, Set<string>> = {
  npm: new Set(["run", "exec", "x"]),
  pnpm: new Set(["run", "exec", "dlx"]),
  yarn: new Set(["run", "exec", "dlx"]),
  bun: new Set(["run", "exec", "x"]),
  docker: new Set(["run", "exec"]),
  podman: new Set(["run", "exec"]),
  nerdctl: new Set(["run", "exec"]),
  cargo: new Set(["run"]),
  go: new Set(["run"]),
  deno: new Set(["run", "task"]),
  uv: new Set(["run"]),
  poetry: new Set(["run"]),
  kubectl: new Set(["exec"]),
  "docker-compose": new Set(["run", "exec"]),
};

/** Object words that sit between a container program and its verb. */
const OBJECT_WORDS: Record<string, Set<string>> = {
  docker: new Set(["container", "image", "volume", "system", "network", "builder"]),
  podman: new Set(["container", "image", "volume", "system", "network", "pod"]),
  nerdctl: new Set(["container", "image", "volume", "system", "network"]),
};

/** Programs that run the code arriving on stdin: a shell is one of them. */
export const STDIN_EXECUTORS = new Set(["ssh", "mosh", "at", "batch"]);

/**
 * Programs whose stdin is a file in a syntax the gate does not read: cron lines
 * are not shell, so the text is recorded as unread instead of judged as a
 * command line. Putting one of these in `STDIN_EXECUTORS` would read every
 * schedule as a shell command whose name is the first time field.
 */
export const STDIN_FILES = new Set(["crontab"]);

/**
 * Options whose value is a command the program will run, and the variables and
 * config keys that carry one. This is syntax: it says the text is there, not
 * whether it runs or what to do about it.
 */
const COMMAND_FLAGS: Record<string, Set<string>> = {
  tar: new Set(["--to-command", "--use-compress-program", "-I"]),
  rsync: new Set(["-e", "--rsh", "--rsync-path"]),
};

export const COMMAND_CONFIG_KEYS = new Set([
  "core.pager",
  "core.editor",
  "core.sshCommand",
  "core.fsmonitor",
  "core.askPass",
  "credential.helper",
  "diff.external",
  "interactive.diffFilter",
  "sequence.editor",
]);

const COMMAND_VARIABLES = new Set(["GIT_PAGER", "PAGER", "GIT_SSH_COMMAND", "GIT_EDITOR", "EDITOR"]);

/**
 * Programs whose option or positional names a program file: a file the gate
 * can see but not read as one of its own commands.
 */
const PROGRAM_FILE_FLAGS: Record<string, Set<string>> = {
  at: new Set(["-f"]),
  batch: new Set(["-f"]),
  awk: new Set(["-f", "--file"]),
  gawk: new Set(["-f", "--file"]),
  mawk: new Set(["-f", "--file"]),
  nawk: new Set(["-f", "--file"]),
  sed: new Set(["-f", "--file"]),
  vim: new Set(["-S"]),
  nvim: new Set(["-S"]),
};

/**
 * The body `trap` will run, when the shell reads one. `trap -`, `trap ''`,
 * `trap -l` and `trap -p` carry no command.
 */
export function trapBody(argv: string[]): string | undefined {
  const first = argv[1];
  if (first === undefined || first === "" || first === "-") return undefined;
  if (first === "-l" || first === "-p" || first === "--") return undefined;
  return first;
}

/**
 * Programs that run the file they name as a shell script. The file is read and
 * judged like a command line; `script-file` only describes a file that cannot
 * be read.
 */
export const SHELL_FILE_PROGRAMS = new Set(["at", "batch"]);

/** The program file flags, as data: a test holds the option table to them. */
export function programFileFlags(): Array<{ program: string; flags: string[] }> {
  return Object.entries(PROGRAM_FILE_FLAGS).map(([program, flags]) => ({ program, flags: [...flags] }));
}

/** The program file a command names, if it names one. */
export function programFile(program: string, argv: string[], positionals: string[]): string | undefined {
  const name = normalizeProgram(program).toLowerCase();
  const flags = PROGRAM_FILE_FLAGS[name];
  if (flags !== undefined) {
    for (let index = 1; index < argv.length; index += 1) {
      const token = argv[index] as string;
      const option = optionValue(program, token);
      if (!option || !flags.has(option.flag)) continue;
      const file = option.inline ?? argv[index + 1];
      if (file !== undefined && !isRuntimeWord(file)) return file;
    }
  }
  if (name === "crontab") {
    const operand = positionals[0];
    if (operand !== undefined && operand !== "-") return operand;
  }
  return undefined;
}

/**
 * The interpreter a file names on its first line, or undefined when it names
 * none. `env`, `-S` and leading assignments are peeled: `#!/usr/bin/env -S bash -e`
 * names `bash`; a file with no shebang names nothing.
 */
export function shebangProgram(text: string): string | undefined {
  if (!text.startsWith("#!")) return undefined;
  const line = (text.slice(2).split("\n")[0] ?? "").replace(/\r$/, "").trim();
  const words = line.split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return undefined;
  let index = 0;
  if (normalizeProgram(words[0] as string) === "env") {
    index = 1;
    // `env -S bash -e`, `env -i FOO=1 bash`: skip options and assignments.
    while (index < words.length) {
      const word = words[index] as string;
      if (word.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        index += 1;
        continue;
      }
      break;
    }
  }
  const name = words[index];
  return name === undefined ? undefined : normalizeProgram(name).toLowerCase();
}

/** Whether the text is a binary the gate must not read as a script. */
export function looksBinary(text: string): boolean {
  return text.slice(0, 512).includes("\u0000");
}

/** tar's mode letter, which decides whether the archive is read or written. */
export type TarMode = "create" | "extract" | "list" | "append";
export function tarMode(argv: string[]): TarMode | undefined {
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === "--") break;
    if (token.startsWith("--")) {
      if (token === "--create") return "create";
      if (token === "--extract" || token === "--get") return "extract";
      if (token === "--list") return "list";
      if (token === "--append" || token === "--update") return "append";
      continue;
    }
    if (!token.startsWith("-") || token === "-") continue;
    for (const letter of token.slice(1)) {
      if (letter === "c") return "create";
      if (letter === "x") return "extract";
      if (letter === "t") return "list";
      if (letter === "r" || letter === "u") return "append";
      if (letter === "f" || letter === "C") break;
    }
  }
  return undefined;
}

/** Whether a config key names a command the tool will run. */
export function commandConfigKey(key: string): boolean {
  return COMMAND_CONFIG_KEYS.has(key) || key.startsWith("pager.") || key.endsWith(".command");
}

/** The command hidden in an option value or a variable, if there is one. */
export function commandInOption(program: string, argv: string[]): string | undefined {
  const name = normalizeProgram(program).toLowerCase();
  const flags = COMMAND_FLAGS[name];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(token);
    if (assignment && COMMAND_VARIABLES.has(assignment[1] as string)) return token;
    if (name === "git" && token === "-c") {
      const value = argv[index + 1] ?? "";
      const equals = value.indexOf("=");
      if (COMMAND_CONFIG_KEYS.has(equals < 0 ? value : value.slice(0, equals))) return value;
    }
    if (flags === undefined) continue;
    if (flags.has(token) && index + 1 < argv.length) {
      const value = argv[index + 1] as string;
      return isRuntimeWord(value) ? undefined : `${token} ${value}`;
    }
    for (const flag of flags) {
      if (token.startsWith(`${flag}=`)) {
        return isRuntimeWord(token) ? undefined : token;
      }
    }
  }
  return undefined;
}

/** Whether this program runs code that came from its own arguments. */
export function runsItsOperands(program: string, positionals: string[]): boolean {
  const name = normalizeProgram(program).toLowerCase();
  if (RUNNERS.has(name)) return true;
  const subcommands = RUNNER_ARGS[name];
  if (subcommands === undefined) return false;
  const words = OBJECT_WORDS[name];
  let index = 0;
  while (words?.has(positionals[index] ?? "")) index += 1;
  const verb = positionals[index];
  if (verb !== undefined && subcommands.has(verb)) return true;
  // `docker compose run` and its siblings: the verb is one word deeper.
  return verb === "compose" && positionals[index + 1] !== undefined && subcommands.has(positionals[index + 1]);
}

const SCRIPT_NAME = /\.(sh|bash|zsh|ksh|dash|fish|py|pyw|js|mjs|cjs|ts|pl|rb|php|lua|ps1|tcl)$/i;

/** Whether this flag's value is code, so a rule matched on it is line-specific. */
export function flagCarriesCode(program: string, flag: string): boolean {
  return valueFlags(program).has(flag);
}

/** Whether this option consumes the word after it. */
export function optionTakesValue(program: string, token: string): boolean {
  if (token === "--" || !token.startsWith("-") || token === "-") return false;
  if (token.includes("=")) return false;
  return takesNextWord(program, token);
}

/** Index of the first word that is not the program and not an option. */
export function firstOperandIndex(program: string, argv: string[]): number {
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (token === "--") continue;
    if (optionTakesValue(program, token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("-") && token !== "-") continue;
    return i;
  }
  return -1;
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
  const script = option?.takesWord === false ? option.inline : argv[index + 1];
  // A script the shell builds at runtime has no text to read; the runtime-word
  // fact covers it.
  return script === undefined || isRuntimeWord(script) ? undefined : script;
}

/** Index of the option that names inline code (`-c`, `-lc`), or -1. */
export function scriptOptionIndex(argv: string[]): number {
  const args = parseArgs(argv);
  if (!args || !SHELLS.has(args.program)) return -1;
  const index = argv.findIndex((token, position) => position > 0 && optionValue(args.program, token)?.flag === "-c");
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

/**
 * The positional that names source code. `bash --init-file safe.sh danger.sh`
 * names `danger.sh`; `bun test x.ts` and `python -m pytest x.py` name none.
 */
export function scriptOperand(
  program: string,
  argv: string[],
  isFile?: (path: string) => boolean,
): string | undefined {
  const index = firstOperandIndex(program, argv);
  if (index === -1) return undefined;
  const moduleFlags = MODULE_FLAGS[programFamily(program)];
  if (moduleFlags && argv.slice(1, index).some((token) => moduleFlags.has(token))) return undefined;
  const token = argv[index] as string;
  if (RUNNER_SUBCOMMANDS[programFamily(program)]?.has(token) === true) return undefined;
  if (SCRIPT_NAME.test(token) || token.startsWith("./") || token.startsWith("../") || token.startsWith("/")) {
    return token;
  }
  // `bash build` runs a file called build. A name that is not a file is not a
  // script: bash reports it, and asking about it would be noise.
  return isFile?.(token) === true ? token : undefined;
}

export function scriptHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/**
 * What an ask shows of a script it would run: the first lines, and how many it
 * did not show. Two lines do not approve a file, so the count is part of it.
 */
export function scriptPreview(text: string, max = 12): string {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const shown = lines
    .slice(0, max)
    .map((line, index) => `${String(index + 1).padStart(3)}  ${line}`)
    .join("\n");
  return lines.length > max ? `${shown}\n     … ${lines.length - max} more lines` : shown;
}
