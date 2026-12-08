/** Turns the argv of one simple command into the pieces rules match on. */

import { optionValue } from "./options";
import { normalizeProgram } from "./program";
import { isRuntimeWord, visible } from "./tokenize";

export interface Args {
  program: string;
  positional: string[];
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
  let afterDoubleDash = false;

  for (let i = head.index + 1; i < argv.length; i++) {
    const token = argv[i] as string;
    if (isRuntimeWord(token)) dynamic.push(i);
    if (afterDoubleDash) {
      if (!isRuntimeWord(token)) positional.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith("-")) {
      const option = optionValue(head.program, token);
      flags.add(token);
      if (token.startsWith("--")) flags.add(token.slice(2));
      if (option) {
        flags.add(option.flag);
        // `--flag=value` also answers to its flag name, so a rule can name it
        // whatever value the caller attaches.
        if (option.flag.startsWith("--")) flags.add(option.flag.slice(2));
        for (const letter of option.letters) flags.add(letter);
        // The value is the next word; the word after an attached value is an
        // operand like any other.
        if (option.takesWord) {
          if (isRuntimeWord(argv[i + 1] ?? "")) dynamic.push(i + 1);
          i += 1;
        }
        continue;
      }
      if (/^-[A-Za-z0-9]+$/.test(token)) {
        for (const letter of token.slice(1)) flags.add(`-${letter}`);
      }
      continue;
    }
    if (!isRuntimeWord(token)) positional.push(token);
  }

  return { program: head.program, positional, flags, joined: visible(argv).join(" "), dynamic };
}
