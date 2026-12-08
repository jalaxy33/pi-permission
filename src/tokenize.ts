/**
 * Quote-aware command splitter.
 *
 * Turns a raw bash command string into simple commands (argv lists) and
 * throws away text that is not a command: heredoc bodies and comments are
 * skipped, and command and process substitutions are tokenized as their own
 * commands. Text the splitter cannot resolve (an unterminated quote, `$(` or
 * heredoc) is reported as a hazard, so the gate can refuse to guess.
 *
 * Every word carries what it lost on the way here: an expansion, a quote, an
 * escape or a glob. A program name that came from one of those is not a name,
 * and the gate treats it as unreadable rather than matching on a guess.
 */

export interface Redirect {
  op: ">" | ">>" | "<";
  target: string;
}

/** What a word went through before it became text. */
export interface WordMeta {
  /** `$(...)`, backticks, process substitution, `$VAR`, `$((...))`, `$'...'`. */
  expansion: boolean;
  quote: boolean;
  escape: boolean;
  /** Unquoted `*`, `?` or `[`. */
  glob: boolean;
}

export interface SimpleCommand {
  argv: string[];
  /** Parallel to `argv`. */
  words: WordMeta[];
  redirects: Redirect[];
  /** Bodies of the heredocs this command reads (`bash <<EOF`). */
  heredocs?: string[];
  /** Text fed on stdin by a here string (`bash <<< "..."`). */
  stdinText?: string;
  /** Stdin comes from a pipe, so it is not visible in the command text. */
  stdinPiped?: boolean;
  /** A `<(…)` or `>(…)` word fed this command, so its input is not in the text. */
  processSubstitution?: boolean;
}

export interface Tokenized {
  commands: SimpleCommand[];
  /** Parts of the command text the splitter could not resolve. */
  hazards: string[];
}

/**
 * The word a substitution leaves behind. The shell builds the word at runtime,
 * so the gate has no text for it; the slot stays so every word after it keeps
 * its position. NUL never survives execve, so no command can spell this word.
 */
export const RUNTIME_WORD = "\u0000runtime-word\u0000";

export function isRuntimeWord(word: string): boolean {
  return word.includes(RUNTIME_WORD);
}

/** The words as a person reads them, with a runtime word shown as `$(…)`. */
export function visible(argv: string[]): string[] {
  return argv.map((word) => (isRuntimeWord(word) ? "$(…)" : word));
}

const BLANK = /\s/;

function isSeparator(ch: string): boolean {
  return ch === ";" || ch === "&" || ch === "|" || ch === "\n";
}

/** Subshell and group operators end a command without starting a new one. */
function isGrouping(ch: string): boolean {
  return ch === "(" || ch === ")";
}

function blankMeta(): WordMeta {
  return { expansion: false, quote: false, escape: false, glob: false };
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
    if (ch === "'" || ch === '"') {
      const quoted = readQuoted(input, i);
      i = quoted.next;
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
  /** The quoted text holds an expansion, so its value is not literal. */
  expansion: boolean;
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
  let expansion = false;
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
        if (!found) return { text, next: input.length, subs, expansion: true, unterminated: true };
        subs.push(found.inner);
        expansion = true;
        i = found.next;
        continue;
      }
      if (ch === "$" && input[i + 1] === "(") {
        // `$((...))` is arithmetic: a value, not a command.
        if (input[i + 2] === "(") {
          const arithmetic = scanArithmetic(input, i + 1);
          if (arithmetic === undefined) {
            return { text, next: input.length, subs, expansion: true, unterminated: true };
          }
          expansion = true;
          i = arithmetic;
          continue;
        }
        const found = scanParen(input, i + 1);
        if (!found) return { text, next: input.length, subs, expansion: true, unterminated: true };
        subs.push(found.inner);
        expansion = true;
        i = found.next;
        continue;
      }
      if (ch === "$") expansion = true;
    }
    text += ch;
    i++;
  }

  if (i >= input.length) return { text, next: input.length, subs, expansion: true, unterminated: true };
  return { text, next: i + 1, subs, expansion, unterminated: false };
}

const ANSI_C: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  a: "\u0007",
  b: "\b",
  f: "\f",
  v: "\v",
  e: "\u001b",
  E: "\u001b",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

/** Reads `$'...'` opened at the quote; the value is what bash would produce. */
function readAnsiC(input: string, open: number): { text: string; next: number } | undefined {
  let text = "";
  let i = open + 1;
  while (i < input.length) {
    const ch = input[i] as string;
    if (ch === "'") return { text, next: i + 1 };
    if (ch !== "\\") {
      text += ch;
      i++;
      continue;
    }
    const code = input[i + 1] ?? "";
    const simple = ANSI_C[code];
    if (simple !== undefined) {
      text += simple;
      i += 2;
      continue;
    }
    const hex = /^x([0-9A-Fa-f]{1,2})/.exec(input.slice(i + 1));
    if (hex) {
      text += String.fromCharCode(Number.parseInt(hex[1] as string, 16));
      i += 1 + hex[0].length;
      continue;
    }
    const octal = /^([0-7]{1,3})/.exec(input.slice(i + 1));
    if (octal) {
      text += String.fromCharCode(Number.parseInt(octal[1] as string, 8));
      i += 1 + octal[0].length;
      continue;
    }
    text += code;
    i += 2;
  }
  return undefined;
}

/**
 * Index after the closing `))` of an arithmetic expansion. `open` points at the
 * first of the two opening parentheses.
 */
function scanArithmetic(input: string, open: number): number | undefined {
  let depth = 2;
  let i = open + 2;
  while (i < input.length) {
    const ch = input[i] as string;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return undefined;
}

export function tokenizeDetailed(input: string): Tokenized {
  const commands: SimpleCommand[] = [];
  const hazards: string[] = [];
  const subs: string[] = [];
  let argv: string[] = [];
  let words: WordMeta[] = [];
  let redirects: Redirect[] = [];
  let word = "";
  let meta = blankMeta();
  let inWord = false;
  let piped = false;
  let processSub = false;
  let pendingStdin: string | undefined;
  let heredocs: Array<{ delimiter: string; owner?: SimpleCommand }> = [];

  const flushWord = () => {
    if (inWord) {
      // `[ -f x ]` starts with the test builtin, not a brace expression.
      if (word === "[" || word === "[[") meta.glob = false;
      argv.push(word);
      words.push(meta);
      word = "";
      meta = blankMeta();
      inWord = false;
    }
  };

  // A whole-word substitution has no text: the slot keeps its place so the
  // words after it are read where they are written.
  const pushRuntimeWord = () => {
    flushWord();
    argv.push(RUNTIME_WORD);
    words.push({ ...blankMeta(), expansion: true });
  };

  // `2>file` names a descriptor; that digit is not an argument.
  const dropFileDescriptor = () => {
    if (inWord && /^\d+$/.test(word)) {
      word = "";
      meta = blankMeta();
      inWord = false;
    }
  };

  const endCommand = () => {
    flushWord();
    // A segment can carry only a redirect (`> .env`); it still touches a path.
    if (argv.length > 0 || redirects.length > 0) {
      const command: SimpleCommand = { argv, words, redirects };
      if (piped) command.stdinPiped = true;
      if (processSub) command.processSubstitution = true;
      if (pendingStdin !== undefined) command.stdinText = pendingStdin;
      pendingStdin = undefined;
      commands.push(command);
      piped = false;
      // A heredoc body belongs to the command that declared it, which is the
      // one just pushed — not to whatever runs later on the same line.
      for (const heredoc of heredocs) heredoc.owner ??= command;
    }
    argv = [];
    words = [];
    redirects = [];
    processSub = false;
    // A substitution that ended the segment leaves no word behind: without
    // this, its expansion mark lands on the next command's first word.
    word = "";
    meta = blankMeta();
    inWord = false;
  };

  // Skip to the end of a pending heredoc body, keeping the body text.
  const skipHeredoc = (from: number, delimiter: string): { next: number; found: boolean; body: string } => {
    let i = from;
    while (i < input.length) {
      const nl = input.indexOf("\n", i);
      const lineEnd = nl === -1 ? input.length : nl;
      if (input.slice(i, lineEnd).replace(/^\t+/, "").trimEnd() === delimiter) {
        return {
          next: nl === -1 ? input.length : nl + 1,
          found: true,
          body: input.slice(from, i),
        };
      }
      if (nl === -1) return { next: input.length, found: false, body: input.slice(from) };
      i = nl + 1;
    }
    return { next: input.length, found: false, body: input.slice(from) };
  };

  const readRedirTarget = (from: number): { target: string; next: number; subs: string[] } => {
    let i = from;
    while (i < input.length && (input[i] === " " || input[i] === "\t")) i++;
    let target = "";
    const found: string[] = [];
    while (i < input.length && !BLANK.test(input[i] as string) && !isSeparator(input[i] as string)) {
      const ch = input[i] as string;
      if (ch === "'" || ch === '"') {
        const quoted = readQuoted(input, i);
        target += quoted.text;
        found.push(...quoted.subs);
        i = quoted.next;
        continue;
      }
      // `> $(cmd)` writes wherever the shell decides: the target is not readable
      // text, but the command inside it still runs.
      const sub = ch === "$" && input[i + 1] === "(" && input[i + 2] !== "(" ? scanParen(input, i + 1) : undefined;
      if (sub) {
        found.push(sub.inner);
        target += RUNTIME_WORD;
        i = sub.next;
        continue;
      }
      const backtick = ch === "`" ? scanBacktick(input, i) : undefined;
      if (backtick) {
        found.push(backtick.inner);
        target += RUNTIME_WORD;
        i = backtick.next;
        continue;
      }
      target += ch;
      i++;
    }
    return { target, next: i, subs: found };
  };

  let i = 0;
  while (i < input.length) {
    const ch = input[i] as string;

    if (ch === "\\") {
      // `\` at end of line joins the lines and contributes no character.
      if (input[i + 1] === "\n") {
        i += 2;
        continue;
      }
      word += input[i + 1] ?? "";
      meta.escape = true;
      inWord = true;
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quoted = readQuoted(input, i);
      if (quoted.unterminated) hazards.push("unterminated quote");
      subs.push(...quoted.subs);
      word += quoted.text;
      meta.quote = true;
      if (quoted.expansion) meta.expansion = true;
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
      if (inWord) meta.expansion = true;
      else pushRuntimeWord();
      i = found.next;
      continue;
    }

    if (ch === "$" && input[i + 1] === "'") {
      const found = readAnsiC(input, i + 1);
      if (!found) {
        hazards.push("unterminated quote");
        i = input.length;
        continue;
      }
      word += found.text;
      meta.quote = true;
      inWord = true;
      i = found.next;
      continue;
    }

    if (ch === "$" && input[i + 1] === "(") {
      // `$((...))` is arithmetic: a value, not a command.
      if (input[i + 2] === "(") {
        const next = scanArithmetic(input, i + 1);
        if (next === undefined) {
          hazards.push("unterminated arithmetic expansion");
          i = input.length;
          continue;
        }
        meta.expansion = true;
        i = next;
        continue;
      }
      const found = scanParen(input, i + 1);
      if (!found) {
        hazards.push("unterminated command substitution");
        i = input.length;
        continue;
      }
      subs.push(found.inner);
      if (inWord) meta.expansion = true;
      else pushRuntimeWord();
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
      if (inWord) meta.expansion = true;
      else pushRuntimeWord();
      processSub = true;
      i = found.next;
      continue;
    }

    if (ch === "$" && input[i + 1] === "{") {
      // `${x:-a)b}` is one word; `)` and `}` inside it are data.
      let depth = 1;
      let j = i + 2;
      while (j < input.length && depth > 0) {
        const inner = input[j] as string;
        if (inner === "\\") {
          j += 2;
          continue;
        }
        if (inner === "{") depth++;
        else if (inner === "}") depth--;
        j++;
      }
      meta.expansion = true;
      word += input.slice(i, j);
      inWord = true;
      i = j;
      continue;
    }

    if (ch === "$") {
      // `$VAR` and `$'...'`: the word's value is decided at runtime.
      if (/[A-Za-z_@*#?$!'-]/.test(input[i + 1] ?? "")) meta.expansion = true;
      word += ch;
      inWord = true;
      i++;
      continue;
    }

    if (ch === "<" && input[i + 1] === "<") {
      // `<<<word` feeds `word` on stdin. It is not an operand, so it is read
      // here and attached to the command as data.
      if (input[i + 2] === "<") {
        const redir = readRedirTarget(i + 3);
        subs.push(...redir.subs);
        pendingStdin = redir.target;
        i = redir.next;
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
      if (delimiter) heredocs.push({ delimiter });
      i = j;
      continue;
    }

    if (ch === "&" && input[i + 1] === ">") {
      // `&>file` / `&>>file` redirect both streams; the `&` belongs to the redirect.
      const append = input[i + 2] === ">";
      flushWord();
      const redir = readRedirTarget(i + (append ? 3 : 2));
      subs.push(...redir.subs);
      redirects.push({ op: append ? ">>" : ">", target: redir.target });
      i = redir.next;
      continue;
    }

    if (ch === ">") {
      const append = input[i + 1] === ">";
      // `>|` overrides noclobber and is the same write.
      const clobber = input[i + 1] === "|";
      dropFileDescriptor();
      flushWord();
      const redir = readRedirTarget(i + (append || clobber ? 2 : 1));
      subs.push(...redir.subs);
      redirects.push({ op: append ? ">>" : ">", target: redir.target });
      i = redir.next;
      continue;
    }

    if (ch === "<") {
      dropFileDescriptor();
      flushWord();
      const redir = readRedirTarget(i + 1);
      subs.push(...redir.subs);
      redirects.push({ op: "<", target: redir.target });
      i = redir.next;
      continue;
    }

    if (isGrouping(ch)) {
      endCommand();
      i++;
      continue;
    }

    if (isSeparator(ch)) {
      const pushedTo = commands.length;
      endCommand();
      if (ch === "|") {
        // `||` is logical or; only a single `|` feeds the next command.
        if (input[i + 1] === "|") i += 1;
        else if (commands.length >= pushedTo) piped = true;
      }
      i++;
      if (ch === "\n") {
        for (const heredoc of heredocs) {
          const skipped = skipHeredoc(i, heredoc.delimiter);
          if (!skipped.found) hazards.push("unterminated heredoc");
          const owner = heredoc.owner;
          if (owner) {
            owner.heredocs ??= [];
            owner.heredocs.push(skipped.body);
          }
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

    if (ch === "*" || ch === "?" || ch === "[") meta.glob = true;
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
