/** Bind option values once for command, file and script checks. */
import { normalizeProgram } from "./program";
import { loadPrograms, type OptionTable, type Programs } from "./programs";

// Standalone parsing has no configuration owner. A live gate always passes its own snapshot.
let standalone: Programs | undefined;

export function tableOf(program: string, programs?: Programs): OptionTable | undefined {
  return (programs ?? (standalone ??= loadPrograms()))(normalizeProgram(program));
}

export interface OptionValue {
  /** The option this token names: `-c`, `-o`, `--output`. */
  flag: string;
  /** The value written against the option; absent when the value is the next word. */
  inline?: string;
  /** Whether the word after the option is its value. */
  takesWord: boolean;
  /** Letters of a cluster before the value-taking one: `-lc` also names `-l`. */
  letters: string[];
}

/**
 * Reads one token as an option with a value, in every spelling: the word after
 * it (`-o out`), the value against it (`-oout`), the value at the end of a
 * cluster (`-sSLo out`), or the long form (`--output=out`).
 */
export function optionValue(program: string, token: string, programs?: Programs): OptionValue | undefined {
  return readOption(tableOf(program, programs), token);
}

/** Expand only a unique declared value-taking option or cancellation. */
export function expandOption(table: OptionTable | undefined, token: string): string {
  if (!table?.abbreviate || !token.startsWith("--")) return token;
  const equals = token.indexOf("=");
  const name = equals < 0 ? token : token.slice(0, equals);
  if (table.options.has(name)) return token;
  const matches: string[] = [];
  for (const [spelling, option] of table.options) {
    if (spelling.startsWith(name) && (option.role !== "flag" || option.clears)) matches.push(spelling);
  }
  return matches.length === 1 ? matches[0] + token.slice(name.length) : token;
}

export function readOption(table: OptionTable | undefined, token: string): OptionValue | undefined {
  if (!table || token === "-" || token === "--" || (!token.startsWith("-") && !table.options.has(token))) return undefined;
  const takesValue = (flag: string) => {
    const spec = table.options.get(flag);
    return spec && spec.role !== "flag" && !spec.optional;
  };

  if (token.startsWith("--")) {
    const equals = token.indexOf("=");
    if (equals > 2) return { flag: token.slice(0, equals), inline: token.slice(equals + 1), takesWord: false, letters: [] };
    return takesValue(token) ? { flag: token, takesWord: true, letters: [] } : undefined;
  }
  if (table.options.has(token)) {
    if (takesValue(token)) return { flag: token, takesWord: true, letters: [] };
    if (!table.options.get(token)?.optional) return undefined;
  }

  const body = token.slice(1);
  const letters: string[] = [];
  for (let at = 0; at < body.length; at += 1) {
    const letter = body[at] as string;
    const flag = `-${letter}`;
    const attached = table.options.get(flag)?.attached ?? false;
    // An attached value may also sit in a cluster: `-ni.bak`, `-lc '…'`.
    const takes = takesValue(flag) || attached;
    if (!takes) {
      // `-name` and friends are clusters of letters, not options with values;
      // any other punctuation is not an option this table can speak about.
      if (!/^[A-Za-z0-9]$/.test(letter)) return undefined;
      letters.push(flag);
      continue;
    }
    const rest = body.slice(at + 1);
    if (rest !== "") {
      // The value is written against the option. Where the table does not say
      // that this flag accepts one, the token is not a shape the gate can read,
      // and it stays opaque (`openssl -inkey`, `git -ccore.pager=cat`).
      return attached ? { flag, inline: rest, takesWord: false, letters } : undefined;
    }
    // Nothing against it: a value-taking flag reads the next word (`-o out`),
    // an option whose value is optional does not (`sed -i`).
    return { flag, takesWord: !!takesValue(flag), letters };
  }
  return undefined;
}

/** Whether this token takes its value from the word after it. */
export function takesNextWord(program: string, token: string, programs?: Programs): boolean {
  return optionValue(program, token, programs)?.takesWord === true;
}
