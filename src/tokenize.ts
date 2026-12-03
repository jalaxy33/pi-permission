/**
 * Quote-aware command splitter.
 *
 * Turns a raw bash command string into simple commands (argv lists) and
 * throws away text that is not a command: heredoc bodies and comments are
 * skipped, and command and process substitutions are tokenized as their own
 * commands. Text the splitter cannot resolve (an unterminated quote, `$(` or
 * heredoc) is reported as a hazard, so the gate can refuse to guess.
 */

export interface Redirect {
  op: ">" | ">>" | "<";
  target: string;
}

export interface SimpleCommand {
  argv: string[];
  redirects: Redirect[];
}

export interface Tokenized {
  commands: SimpleCommand[];
  /** Parts of the command text the splitter could not resolve. */
  hazards: string[];
}

const BLANK = /\s/;

function isSeparator(ch: string): boolean {
  return ch === ";" || ch === "&" || ch === "|" || ch === "\n";
}

interface Scanned {
  inner: string;
  next: number;
}

/** Reads `(...)` open at `open`; nested parentheses are balanced. */
function scanParen(input: string, open: number): Scanned | undefined {
  let depth = 1;
  let i = open + 1;
  while (i < input.length) {
    const ch = input[i] as string;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return { inner: input.slice(open + 1, i), next: i + 1 };
    }
    i++;
  }
  return undefined;
}

/** Reads a backtick pair open at `open`. */
function scanBacktick(input: string, open: number): Scanned | undefined {
  let i = open + 1;
  while (i < input.length) {
    const ch = input[i] as string;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return { inner: input.slice(open + 1, i), next: i + 1 };
    i++;
  }
  return undefined;
}

interface Quoted {
  text: string;
  next: number;
  /** Substitutions the shell still runs inside the quotes. */
  subs: string[];
  unterminated: boolean;
}

/**
 * Reads a quoted string starting at `start`. Double quotes honour backslash
 * escapes and keep running `$(...)` and `` `...` ``; single quotes keep
 * everything literally, the way the shell does.
 */
function readQuoted(input: string, start: number): Quoted {
  const quote = input[start] as string;
  const subs: string[] = [];
  let text = "";
  let i = start + 1;

  while (i < input.length && input[i] !== quote) {
    const ch = input[i] as string;
    if (quote === '"') {
      if (ch === "\\") {
        // Inside double quotes bash only removes the backslash before these.
        // Everywhere else it stays, which is what keeps `"C:\\repo"` intact.
        const next = input[i + 1];
        if (next !== undefined && "$`\"\\\n".includes(next)) {
          text += next;
          i += 2;
          continue;
        }
        text += ch;
        i++;
        continue;
      }
      if (ch === "`") {
        const found = scanBacktick(input, i);
        if (!found) return { text, next: input.length, subs, unterminated: true };
        subs.push(found.inner);
        i = found.next;
        continue;
      }
      if (ch === "$" && input[i + 1] === "(") {
        const found = scanParen(input, i + 1);
        if (!found) return { text, next: input.length, subs, unterminated: true };
        subs.push(found.inner);
        i = found.next;
        continue;
      }
    }
    text += ch;
    i++;
  }

  if (i >= input.length) return { text, next: input.length, subs, unterminated: true };
  return { text, next: i + 1, subs, unterminated: false };
}

export function tokenizeDetailed(input: string): Tokenized {
  const commands: SimpleCommand[] = [];
  const hazards: string[] = [];
  const subs: string[] = [];
  let argv: string[] = [];
  let redirects: Redirect[] = [];
  let word = "";
  let inWord = false;
  let heredocs: string[] = [];

  const flushWord = () => {
    if (inWord) {
      argv.push(word);
      word = "";
      inWord = false;
    }
  };

  const endCommand = () => {
    flushWord();
    if (argv.length > 0) commands.push({ argv, redirects });
    argv = [];
    redirects = [];
  };

  // Skip to the end of a pending heredoc body.
  const skipHeredoc = (from: number, delimiter: string): { next: number; found: boolean } => {
    let i = from;
    while (i < input.length) {
      const nl = input.indexOf("\n", i);
      const lineEnd = nl === -1 ? input.length : nl;
      if (input.slice(i, lineEnd).replace(/^\t+/, "").trimEnd() === delimiter) {
        return { next: nl === -1 ? input.length : nl + 1, found: true };
      }
      if (nl === -1) return { next: input.length, found: false };
      i = nl + 1;
    }
    return { next: input.length, found: false };
  };

  const readRedirTarget = (from: number): { target: string; next: number } => {
    let i = from;
    while (i < input.length && (input[i] === " " || input[i] === "\t")) i++;
    let target = "";
    while (i < input.length && !BLANK.test(input[i] as string) && !isSeparator(input[i] as string)) {
      const ch = input[i] as string;
      if (ch === "'" || ch === '"') {
        const quoted = readQuoted(input, i);
        target += quoted.text;
        i = quoted.next;
        continue;
      }
      target += ch;
      i++;
    }
    return { target, next: i };
  };

  let i = 0;
  while (i < input.length) {
    const ch = input[i] as string;

    if (ch === "\\") {
      word += input[i + 1] ?? "";
      inWord = true;
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quoted = readQuoted(input, i);
      if (quoted.unterminated) hazards.push("unterminated quote");
      subs.push(...quoted.subs);
      word += quoted.text;
      inWord = true;
      i = quoted.next;
      continue;
    }

    if (ch === "`") {
      const found = scanBacktick(input, i);
      if (!found) {
        hazards.push("unterminated backtick");
        i = input.length;
        continue;
      }
      subs.push(found.inner);
      i = found.next;
      continue;
    }

    if (ch === "$" && input[i + 1] === "(") {
      const found = scanParen(input, i + 1);
      if (!found) {
        hazards.push("unterminated command substitution");
        i = input.length;
        continue;
      }
      subs.push(found.inner);
      i = found.next;
      continue;
    }

    // `<(cmd)` and `>(cmd)` run a command, so their text is checked too.
    if ((ch === "<" || ch === ">") && input[i + 1] === "(") {
      const found = scanParen(input, i + 1);
      if (!found) {
        hazards.push("unterminated process substitution");
        i = input.length;
        continue;
      }
      subs.push(found.inner);
      i = found.next;
      continue;
    }

    if (ch === "<" && input[i + 1] === "<") {
      // `<<<word` is a here string: `word` is data, and it is parsed below as
      // an ordinary argv word, so its substitutions are still checked.
      if (input[i + 2] === "<") {
        i += 3;
        continue;
      }
      let j = i + 2;
      if (input[j] === "-") j++;
      while (input[j] === " " || input[j] === "\t") j++;
      let delimiter = "";
      if (input[j] === "'" || input[j] === '"') {
        const quoted = readQuoted(input, j);
        delimiter = quoted.text;
        j = quoted.next;
      } else {
        while (j < input.length && !BLANK.test(input[j] as string) && !isSeparator(input[j] as string)) {
          delimiter += input[j];
          j++;
        }
      }
      if (delimiter) heredocs.push(delimiter);
      i = j;
      continue;
    }

    if (ch === "&" && input[i + 1] === ">") {
      // `&>file` / `&>>file` redirect both streams; the `&` belongs to the redirect.
      const append = input[i + 2] === ">";
      flushWord();
      const redir = readRedirTarget(i + (append ? 3 : 2));
      redirects.push({ op: append ? ">>" : ">", target: redir.target });
      i = redir.next;
      continue;
    }

    if (ch === ">") {
      const append = input[i + 1] === ">";
      // `>|` overrides noclobber and is the same write.
      const clobber = input[i + 1] === "|";
      flushWord();
      const redir = readRedirTarget(i + (append || clobber ? 2 : 1));
      redirects.push({ op: append ? ">>" : ">", target: redir.target });
      i = redir.next;
      continue;
    }

    if (ch === "<") {
      flushWord();
      const redir = readRedirTarget(i + 1);
      redirects.push({ op: "<", target: redir.target });
      i = redir.next;
      continue;
    }

    if (isSeparator(ch)) {
      endCommand();
      i++;
      if (ch === "\n") {
        for (const delimiter of heredocs) {
          const skipped = skipHeredoc(i, delimiter);
          if (!skipped.found) hazards.push("unterminated heredoc");
          i = skipped.next;
        }
        heredocs = [];
      }
      continue;
    }

    if (ch === "#" && !inWord) {
      const nl = input.indexOf("\n", i);
      i = nl === -1 ? input.length : nl;
      continue;
    }

    if (BLANK.test(ch)) {
      flushWord();
      i++;
      continue;
    }

    word += ch;
    inWord = true;
    i++;
  }

  endCommand();
  if (heredocs.length > 0) hazards.push("unterminated heredoc");

  for (const sub of subs) {
    const inner = tokenizeDetailed(sub);
    commands.push(...inner.commands);
    hazards.push(...inner.hazards);
  }

  return { commands, hazards };
}

export function tokenize(input: string): SimpleCommand[] {
  return tokenizeDetailed(input).commands;
}
