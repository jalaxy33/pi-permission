/**
 * Peels the layers between a command string and the program that runs.
 *
 * Two things hide a program from the rule matcher:
 *
 * - shell keywords, which the splitter leaves in front of the command
 *   (`if true; then rm -rf x; fi` puts `then` where the program should be);
 * - wrapper programs whose own argv carries the real command.
 *
 * Only wrappers with a closed option table are peeled here. `env -S`, `xargs`,
 * `find -exec`, `busybox`, `eval` and `source` build or hide their command at
 * runtime, so they stay whole and remain a reason to ask.
 */

import { wrappedCommandIndex } from "./prefixes";
import type { Programs } from "./programs";

/** Segments that never carry a command of their own. */
const SKIP_WORDS = new Set(["for", "in", "case", "fi", "done", "esac", "}"]);

/** Keywords that precede a command; the command follows them. */
const PREFIX_WORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "{", "coproc"]);

/**
 * The innermost command of one simple command, or undefined when the segment
 * holds no command at all. Word-exact, position zero only: `cp a in` keeps `in`
 * as an operand.
 */
export function unlayer(
  argv: string[], programs?: Programs, onWrapper?: (start: number, end: number) => void,
): string[] | undefined {
  // Every step consumes a keyword or at least one wrapper word. Keep an
  // untouched suffix so word metadata still lines up with the original argv.
  let start = 0;
  let wrapped = false;
  while (start < argv.length) {
    const head = argv[start];
    if (!wrapped && SKIP_WORDS.has(head)) return undefined;
    if (!wrapped && PREFIX_WORDS.has(head)) {
      start++;
      continue;
    }
    const inner = wrappedCommandIndex(argv, start, programs);
    if (inner === undefined) break;
    wrapped = true;
    onWrapper?.(start, inner);
    start = inner;
  }
  return start ? argv.slice(start) : argv;
}
