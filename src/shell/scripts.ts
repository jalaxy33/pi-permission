/**
 * Programs that run source code, and which of their words is that code.
 *
 * Shell scripts are judged as command lines. Other languages produce facts;
 * the active rules decide whether to ask about them.
 */

import { createHash } from "node:crypto";
import { extname, isAbsolute, sep } from "node:path";
import { onlyFlag, type Args } from "./argv";
import { normalizeProgram } from "./program";
import { tableOf } from "./options";
import { anyActive, type Programs } from "./programs";
import { ASSIGNMENT, isRuntimeWord } from "./tokenize";

export function optionValueIsRead(args: Args, flag: string): boolean {
  const role = args.scope?.options.get(flag)?.role ?? args.syntax?.options.get(flag)?.role;
  // File values count only if they survive conditions and repetition in args.files.
  return !!role && ["inline", "module", "shell-code", "command", "setting"].includes(role);
}

export function readsFirstOperand(args: Args): boolean {
  const syntax = args.syntax;
  return !!syntax && (!!syntax.runner || !!syntax.task || !!args.plan?.fact ||
    args.plan?.rest === "script" || [...syntax.subcommands.values()].some(child => child.task));
}

/**
 * The interpreter a file names on its first line, or undefined when it names
 * none. `env`, `-S` and leading assignments are peeled: `#!/usr/bin/env -S bash -e`
 * names `bash`; a file with no shebang names nothing.
 */
export function shebangProgram(text: string, programs?: Programs): string | undefined {
  if (!text.startsWith("#!")) return undefined;
  const line = (text.slice(2).split("\n")[0] ?? "").replace(/\r$/, "").trim();
  const words = line.split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return undefined;
  let index = 0;
  if (tableOf(words[0], programs)?.wrapper?.assignmentsOnly) {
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
  return name === undefined ? undefined : normalizeProgram(name);
}

/** Whether the text is a binary the gate must not read as a script. */
export function looksBinary(text: string): boolean {
  return text.slice(0, 512).includes("\u0000");
}

function matchesKey(patterns: string[] | undefined, key: string) {
  return patterns?.some(pattern => pattern.startsWith("*") ? key.endsWith(pattern.slice(1))
    : pattern.endsWith("*") ? key.startsWith(pattern.slice(0, -1)) : key === pattern);
}

/** Only bound settings and assignments before the program can supply an execution fact. */
export function executionFacts(args: Args, prefix: string[]) {
  const facts = new Map<"option-command" | "alias-definition", string>();
  const { syntax, scope, flags } = args;
  const setting = (key: string, text: string) => {
    if (matchesKey(syntax?.settings?.commands, key)) facts.set("option-command", text);
    if (matchesKey(syntax?.settings?.aliases, key)) facts.set("alias-definition", text);
  };
  if (syntax?.commandEnv) {
    for (const token of prefix) {
      const match = ASSIGNMENT.exec(token);
      if (match && syntax.commandEnv.includes(match[1]) && token.length > match[0].length) {
        facts.set("option-command", token);
      }
    }
  }
  for (const { flag, value, role } of args.settings) {
    if (role === "command") facts.set("option-command", `${flag} ${value}`);
    else {
      const split = value.indexOf("=");
      if (split > 0) setting(value.slice(0, split), value);
    }
  }
  if (scope?.keyValue && !anyActive(scope, scope.keyValue.unlessAny ?? [], flags)) {
    const [key, value] = args.positional.slice(args.operandStart);
    if (key && value !== undefined) setting(key, `${key} ${value}`);
  }
  if (args.plan?.rest === "alias") {
    const values = args.positional.slice(args.operandStart + (args.plan.skip ?? 0));
    const bindings = values.filter(word => word.indexOf("=") > 0);
    if (bindings.length) facts.set("alias-definition", bindings.join(" "));
  }
  return facts;
}

export function runsItsOperands(args: Args): boolean {
  const { scope, flags } = args;
  const task = scope?.task;
  if (!scope || !task) return false;
  if (task.target && args.positional.length === args.operandStart && args.dynamic.length === args.runtimeOptions.length) return false;
  if (task.unlessAny && anyActive(scope, task.unlessAny, flags)) return false;
  if (task.unlessAll?.every(id => anyActive(scope, [id], flags))) return false;
  const query = onlyFlag(args, args.operandStart);
  return query === undefined || !task.unlessOnly?.some(id => scope.groups.get(id)!.names.includes(query));
}

/** A script operand is relative to the program, not to leading shell assignments. */
export function scriptOperandIndex(args: Args, isFile: (index: number) => boolean): number | undefined {
  const first = args.firstOperand;
  if (first === undefined || args.entry) return undefined;
  const index = first - args.programIndex;
  const token = args.argv[first];
  if (isRuntimeWord(token)) return undefined;
  if (extname(token) || isAbsolute(token) || token.startsWith("./") || token.startsWith("../") ||
    token.startsWith(`.${sep}`) || token.startsWith(`..${sep}`)) {
    return index;
  }
  // `bash build` runs a file called build. A name that is not a file is not a
  // script: bash reports it, and asking about it would be noise.
  return isFile(index) ? index : undefined;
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
