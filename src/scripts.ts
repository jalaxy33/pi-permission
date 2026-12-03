/**
 * Programs that run source code, and how to name that code in a session grant.
 *
 * A shell script can be read and judged like the command line it is. Every
 * other language is a program the gate cannot parse, so its script becomes an
 * opaque ask: once per file (by content), never for stdin.
 */

import { createHash } from "node:crypto";
import { normalizeProgram } from "./program";

/** Programs whose first non-flag argument is source code. */
const INTERPRETERS =
  /^(python[0-9.]*|pypy[0-9.]*|node|nodejs|bun|deno|perl|ruby|php|lua|rscript|osascript|pwsh|powershell|groovy|tclsh|wish)$/;

export function isCodeRunner(program: string): boolean {
  return INTERPRETERS.test(normalizeProgram(program).toLowerCase());
}

const SCRIPT_NAME = /\.(sh|bash|zsh|ksh|dash|fish|py|pyw|js|mjs|cjs|ts|pl|rb|php|lua|ps1|tcl)$/i;

/** Shell options whose value follows the option; used to find the first operand. */
export const SHELL_VALUE_FLAGS = new Set(["-o", "+o", "-O", "+O", "--init-file", "--rcfile"]);

/** Options whose value is not the script, per program family. */
const VALUE_FLAGS: Record<string, Set<string>> = {
  shell: new Set(["-o", "+o", "--init-file", "--rcfile", "-O", "+O"]),
  python: new Set(["-m", "-W", "-X", "-Q", "--check-hash-based-pycs"]),
  node: new Set(["-r", "--require", "--loader", "--import", "--inspect-port"]),
  perl: new Set(["-I", "-M"]),
  ruby: new Set(["-I", "-r"]),
};

/** Options that name code inline or a module, so no script file is read. */
const MODULE_FLAGS: Record<string, Set<string>> = {
  python: new Set(["-m", "-c"]),
  node: new Set(["-e", "--eval", "-p", "--print", "--test"]),
  bun: new Set(["-e", "--eval"]),
};

/** Subcommands that run a project task instead of a named script. */
const RUNNER_SUBCOMMANDS: Record<string, Set<string>> = {
  bun: new Set(["test", "run", "x", "build", "install", "add", "remove", "pm", "create"]),
  deno: new Set(["task", "test", "bench", "fmt", "lint", "check", "doc", "publish"]),
  python: new Set(),
};

function family(program: string): string {
  const name = normalizeProgram(program).toLowerCase();
  if (name.startsWith("python") || name.startsWith("pypy")) return "python";
  if (name.startsWith("node")) return "node";
  return name;
}

/**
 * The positional that names source code, skipping option values and runner
 * subcommands. `bash --init-file safe.sh danger.sh` names `danger.sh`, and
 * `bun test x.ts` names no script at all.
 */
export function scriptOperand(program: string, argv: string[]): string | undefined {
  const name = normalizeProgram(program).toLowerCase();
  const familyName = family(program);
  const valueFlags = VALUE_FLAGS[familyName] ?? VALUE_FLAGS.shell ?? new Set<string>();
  const moduleFlags = MODULE_FLAGS[familyName];
  const runners = RUNNER_SUBCOMMANDS[familyName];

  let seenProgram = false;
  let firstPositional: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (!seenProgram) {
      seenProgram = true;
      continue;
    }
    if (token === "--") continue;
    if (token.startsWith("-") && token !== "-") {
      if (valueFlags.has(token)) i += 1;
      if (moduleFlags?.has(token)) return undefined;
      continue;
    }
    firstPositional ??= token;
    if (runners?.has(token)) return undefined;
    if (firstPositional !== token) return undefined;
    if (SCRIPT_NAME.test(token) || token.startsWith("./") || token.startsWith("../") || token.startsWith("/")) {
      return token;
    }
    return undefined;
  }
  return undefined;
}

export function scriptHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}
