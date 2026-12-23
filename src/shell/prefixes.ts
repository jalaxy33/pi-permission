import { programWordIndex } from "./argv";
import { readOption, tableOf } from "./options";
import type { Programs } from "./programs";
import { ASSIGNMENT } from "./tokenize";

/** An unknown option can move the child boundary. Leave that invocation intact. */
export function wrappedCommandIndex(tokens: string[], start: number, programs?: Programs): number | undefined {
  const program = programWordIndex(tokens, start);
  if (program < 0) return;
  const table = tableOf(tokens[program], programs);
  if (!table?.wrapper) return;
  const spec = table.wrapper;
  let skip = spec.positional ?? 0;
  let options = true;
  for (let i = program + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (options && token === "--") {
      options = false;
      continue;
    }
    if (token === "-" && table.options.has("-") && (options || tokens[i - 1] === "--")) {
      options = false;
      continue;
    }
    if (options && token !== "-" && (token.startsWith("-") || (token.startsWith("+") && table.options.has(token)))) {
      if (spec.numericFlag && /^-\d+$/.test(token)) continue;
      if (table.options.get(token)?.role === "flag") continue;
      const option = readOption(table, token);
      const declared = option && table.options.get(option.flag);
      if (!option || !declared || option.letters.some(letter => table.options.get(letter)?.role !== "flag")) return;
      // Only skip known setup options before assignments. An unclassified
      // value or code may supply the command instead of preceding it.
      if (spec.assignmentsOnly && !["text", "read", "write", "cwd"].includes(declared.role)) return;
      if (option.takesWord) i++;
      continue;
    }
    if (spec.assignmentsOnly && ASSIGNMENT.test(token)) {
      options = false;
      continue;
    }
    if (skip > 0) {
      skip--;
      continue;
    }
    return i;
  }
}
