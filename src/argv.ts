/** Turns the argv of one simple command into the pieces rules match on. */

import { expandOption, readOption, tableOf } from "./options";
import { normalizeProgram } from "./program";
import { isRuntimeWord, RUNTIME_WORD, visible } from "./tokenize";

export interface Args {
  program: string;
  positional: string[];
  /** Leading positionals, ending at a separator or with the first unknown word. */
  prefix: string[];
  files: { path: string; op: "read" | "write" }[];
  /** Values written as flag=value whose role is unknown. */
  unclassifiedValues: string[];
  /** Flags whose values the shell builds, not unknown positional words. */
  runtimeOptions: string[];
  /** A runtime word before -- that is not a known option's value. */
  couldBeFlag: boolean;
  flags: Set<string>;
  /** The argv as text, with a runtime word written `$(…)`. */
  joined: string;
  /**
   * Positions of the words the shell builds at runtime. A rule that reads text
   * (`argvRegex`) cannot see across one, so the gate does not match it there.
   */
  dynamic: number[];
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Index of the word that names the program; -1 for a line of assignments only. */
export function programWordIndex(argv: string[]): number {
  for (let i = 0; i < argv.length; i++) {
    if (!ASSIGNMENT.test(argv[i] as string)) return i;
  }
  return -1;
}

function programOf(argv: string[]): { program: string; index: number } | undefined {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (ASSIGNMENT.test(token)) continue;
    return { program: normalizeProgram(token), index: i };
  }
  return undefined;
}

export function parseArgs(argv: string[]): Args | undefined {
  const head = programOf(argv);
  if (!head) return undefined;

  const positional: string[] = [];
  const flags = new Set<string>();
  const dynamic: number[] = [];
  const runtimeOptions: string[] = [];
  const files: Args["files"] = [];
  const unclassifiedValues: string[] = [];
  let prefix: string[] | undefined;
  let afterDoubleDash = false;
  let couldBeFlag = false;

  for (let i = head.index + 1; i < argv.length; i++) {
    const token = argv[i] as string;
    if (isRuntimeWord(token)) {
      dynamic.push(i);
      if (!afterDoubleDash) couldBeFlag = true;
      prefix ??= [...positional, RUNTIME_WORD];
      continue;
    }
    if (afterDoubleDash) {
      positional.push(token);
      continue;
    }
    if (token === "--") {
      if (positional.length > 0) prefix ??= positional.slice();
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith("-")) {
      const table = tableOf(head.program, (prefix ?? positional)[0]);
      const expanded = expandOption(table, token);
      const option = readOption(table, expanded);
      const op = option && table?.files?.[option.flag];
      const text = option && table?.text?.includes(option.flag);
      if (!op && !text) {
        const equals = token.indexOf("=");
        if (equals > 0) unclassifiedValues.push(token.slice(equals + 1));
      }
      for (const flag of table?.cancels?.[expanded] ?? []) {
        flags.delete(flag);
        if (flag.startsWith("--")) flags.delete(flag.slice(2));
      }
      flags.add(token);
      if (token.startsWith("--")) flags.add(token.slice(2));
      if (option) {
        flags.add(option.flag);
        // `--flag=value` also answers to its flag name, so a rule can name it
        // whatever value the caller attaches.
        if (option.flag.startsWith("--")) flags.add(option.flag.slice(2));
        for (const letter of option.letters) flags.add(letter);
        const value = option.takesWord ? argv[++i] : option.inline;
        if (op && value !== undefined) files.push({ path: value, op });
        if (option.takesWord && value !== undefined && isRuntimeWord(value)) {
          dynamic.push(i);
          runtimeOptions.push(option.flag);
        }
        continue;
      }
      if (/^-[A-Za-z0-9]+$/.test(token)) {
        for (const letter of token.slice(1)) flags.add(`-${letter}`);
      }
      continue;
    }
    positional.push(token);
  }

  return {
    program: head.program,
    positional,
    prefix: prefix ?? positional,
    flags,
    files,
    unclassifiedValues,
    joined: visible(argv).join(" "),
    dynamic,
    runtimeOptions,
    couldBeFlag,
  };
}
