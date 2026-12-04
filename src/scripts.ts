/**
 * Programs that run source code, and which of their words is that code.
 *
 * A shell script can be read and judged like the command line it is. Every
 * other language is a program the gate cannot parse, so its script becomes an
 * opaque ask: once per file, or once per heredoc body, never for a pipe.
 */

import { createHash } from "node:crypto";
import { normalizeProgram } from "./program";

/** Shells whose `-c` script and `-o` values the gate understands. */
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/** Programs whose first non-flag argument is source code. */
const INTERPRETERS =
  /^(python[0-9.]*|pypy[0-9.]*|node|nodejs|bun|deno|perl|ruby|php|lua|rscript|osascript|pwsh|powershell|groovy|tclsh|wish)$/;

export function isCodeRunner(program: string): boolean {
  return INTERPRETERS.test(normalizeProgram(program).toLowerCase());
}

export function programFamily(program: string): string {
  const name = normalizeProgram(program).toLowerCase();
  if (SHELLS.has(name)) return "shell";
  if (name.startsWith("python") || name.startsWith("pypy")) return "python";
  if (name.startsWith("node")) return "node";
  return name;
}

/**
 * Options that consume the next word. `-c` is here too: its value is inline
 * code, not an operand.
 */
const VALUE_FLAGS: Record<string, Set<string>> = {
  shell: new Set(["-o", "+o", "-O", "+O", "-c", "--init-file", "--rcfile"]),
  python: new Set(["-m", "-c", "-W", "-X", "-Q", "--check-hash-based-pycs"]),
  node: new Set(["-r", "--require", "--loader", "--import", "-e", "--eval", "-p", "--print", "--inspect-port"]),
  bun: new Set(["-e", "--eval", "-p", "--print"]),
  perl: new Set(["-I", "-M", "-e"]),
  ruby: new Set(["-I", "-r", "-e"]),
};

/** Last letter of a clustered short option that still takes a value (`-euo pipefail`, `-lc '…'`). */
const CLUSTER_VALUE_LETTERS: Record<string, Set<string>> = {
  shell: new Set(["o", "O", "c"]),
  python: new Set(["m", "W", "X", "Q"]),
};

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
};

/** Object words that sit between a container program and its verb. */
const OBJECT_WORDS: Record<string, Set<string>> = {
  docker: new Set(["container", "image", "volume", "system", "network", "builder"]),
  podman: new Set(["container", "image", "volume", "system", "network", "pod"]),
  nerdctl: new Set(["container", "image", "volume", "system", "network"]),
};

/** Programs that run the code arriving on stdin: a shell is one of them. */
export const STDIN_EXECUTORS = new Set(["ssh", "mosh", "at", "batch"]);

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

function valueFlags(program: string): Set<string> {
  return VALUE_FLAGS[programFamily(program)] ?? new Set<string>();
}

/** Whether this flag's value is code, so a rule matched on it is line-specific. */
export function flagCarriesCode(program: string, flag: string): boolean {
  return valueFlags(program).has(flag);
}

/** Whether this option consumes the word after it. */
export function optionTakesValue(program: string, token: string): boolean {
  if (token === "--" || !token.startsWith("-") || token === "-") return false;
  const table = valueFlags(program);
  if (token.includes("=")) return false;
  if (table.has(token)) return true;
  if (token.startsWith("--")) return false;
  if (token.length === 2) return false;
  const letters = CLUSTER_VALUE_LETTERS[programFamily(program)];
  return letters?.has(token[token.length - 1] as string) === true;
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
