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

/** A positional that names source code rather than a data operand. */
export function scriptOperand(positional: string[]): string | undefined {
  return positional.find(
    (token) => SCRIPT_NAME.test(token) || token.startsWith("./") || token.startsWith("../") || token.startsWith("/"),
  );
}

export function scriptHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}
