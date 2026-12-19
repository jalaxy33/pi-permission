/** Turns the argv of one simple command into the pieces rules match on. */

import { expandOption, readOption, tableOf, type FileRole } from "./options";
import { normalizeProgram } from "./program";
import { ASSIGNMENT, isRuntimeWord, RUNTIME_WORD } from "./tokenize";

export interface Args {
  program: string;
  programIndex: number;
  positional: string[];
  /** Keep each operand tied to its own shell word, even for identical spellings. */
  positionalIndices: number[];
  /** Leading positionals, ending at a separator or with the first unknown word. */
  prefix: string[];
  files: { path: string; role: FileRole; index: number }[];
  /** Values written as flag=value whose role is unknown. */
  unclassifiedValues: { value: string; index: number }[];
  /** Flags whose values the shell builds, not unknown positional words. */
  runtimeOptions: string[];
  /** A runtime word in option position, not an option value or a forwarded argument. */
  couldBeFlag: boolean;
  flags: Set<string>;
  /** Final literal flag directly after the last positional (or the program). */
  trailingFlag?: string;
  /** Preserve word boundaries for rules that inspect argument text. */
  argv: readonly string[];
  /**
   * Positions of the words the shell builds at runtime. A rule that reads text
   * (`argvRegex`) cannot see across one, so the gate does not match it there.
   */
  dynamic: number[];
}

/** Index of the word that names the program; -1 for a line of assignments only. */
export function programWordIndex(argv: string[], start = 0): number {
  for (let i = start; i < argv.length; i++) {
    if (!ASSIGNMENT.test(argv[i] as string)) return i;
  }
  return -1;
}

function readSwitch(groups: string[][], token: string, flags: Set<string>): boolean {
  const equals = token.indexOf("=");
  const name = equals < 0 ? token : token.slice(0, equals);
  const group = groups.find((names) => names.includes(name));
  if (!group) return false;
  const enabled = equals < 0 || group.includes(token) || /^(?:true|t|1)$/i.test(token.slice(equals + 1));
  for (const alias of group) {
    if (alias.includes("=")) continue;
    for (const flag of flags) {
      if (flag === alias || flag.startsWith(alias + "=")) flags.delete(flag);
    }
    if (alias.startsWith("--")) flags.delete(alias.slice(2));
    if (enabled) {
      flags.add(alias);
      if (alias.startsWith("--")) flags.add(alias.slice(2));
    }
  }
  if (equals >= 0) flags.add(token);
  return true;
}

/** Options before a verb may have values, but no operand may follow the verb. */
export function onlyFlag(args: Args, verbLength: number): string | undefined {
  return args.positional.length === verbLength && args.dynamic.length === args.runtimeOptions.length
    ? args.trailingFlag
    : undefined;
}

export function parseArgs(argv: string[]): Args | undefined {
  const programIndex = programWordIndex(argv);
  if (programIndex === -1) return undefined;
  const program = normalizeProgram(argv[programIndex]);

  const positional: string[] = [];
  const positionalIndices: number[] = [];
  const operand = (value: string, index: number) => {
    positional.push(value);
    positionalIndices.push(index);
  };
  const flags = new Set<string>();
  const dynamic: number[] = [];
  const runtimeOptions: string[] = [];
  const files: Args["files"] = [];
  const unclassifiedValues: Args["unclassifiedValues"] = [];
  let prefix: string[] | undefined;
  let lastOperand = programIndex;
  let trailingFlag: string | undefined;
  let afterDoubleDash = false;
  let couldBeFlag = false;
  let table = tableOf(program);
  let subcommands = table?.subcommands;

  for (let i = programIndex + 1; i < argv.length; i++) {
    const token = argv[i] as string;
    if (isRuntimeWord(token)) {
      dynamic.push(i);
      if (!afterDoubleDash && token.startsWith("-") && token.endsWith("=" + RUNTIME_WORD)) {
        runtimeOptions.push(token.slice(0, token.indexOf("=")));
        continue;
      }
      if (!afterDoubleDash) couldBeFlag = true;
      prefix ??= [...positional, RUNTIME_WORD];
      subcommands = undefined;
      continue;
    }
    if (afterDoubleDash) {
      operand(token, i);
      continue;
    }
    if (token === "--") {
      if (table?.expressionAfterSeparator) continue;
      if (positional.length > 0) prefix ??= positional.slice();
      afterDoubleDash = true;
      continue;
    }
    if (token.startsWith("-")) {
      // A flag used as an option value was consumed by the previous iteration.
      if (i === argv.length - 1 && i === lastOperand + 1 && token !== "-") trailingFlag = token;
      const verb = table?.verbFlags?.[token];
      if (verb && !prefix && positional.length === 0) {
        flags.add(token);
        if (token.startsWith("--")) flags.add(token.slice(2));
        operand(verb, i);
        afterDoubleDash = true;
        continue;
      }
      const expanded = expandOption(table, token);
      if (table?.switches && readSwitch(table.switches, expanded, flags)) continue;
      const option = readOption(table, expanded);
      const role = option && table?.files?.[option.flag];
      const text = option && table?.text?.includes(option.flag);
      if (!role && !text) {
        const equals = token.indexOf("=");
        if (equals > 0) unclassifiedValues.push({ value: token.slice(equals + 1), index: i });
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
        if (role && value !== undefined) files.push({ path: value, role, index: i });
        if (text && value !== undefined && !isRuntimeWord(value)) flags.add(`${option.flag}=${value}`);
        if (option.takesWord && value !== undefined && isRuntimeWord(value)) {
          dynamic.push(i);
          runtimeOptions.push(option.flag);
        }
        continue;
      }
      if (/^-[A-Za-z0-9]+$/.test(token)) {
        for (const letter of token.slice(1)) {
          flags.add(`-${letter}`);
          for (const implied of table?.implies?.[`-${letter}`] ?? []) flags.add(implied);
        }
      }
      continue;
    }
    lastOperand = i;
    operand(token, i);
    if (subcommands && Object.hasOwn(subcommands, token)) {
      table = subcommands[token];
      subcommands = table.subcommands;
    } else {
      subcommands = undefined;
      if (table?.stopAtOperand) afterDoubleDash = true;
    }
  }

  return {
    program,
    programIndex,
    positional,
    positionalIndices,
    prefix: prefix ?? positional,
    flags,
    trailingFlag,
    files,
    unclassifiedValues,
    argv,
    dynamic,
    runtimeOptions,
    couldBeFlag,
  };
}
