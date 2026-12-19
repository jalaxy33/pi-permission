/** One execution order and working directory for both the command and path checks. */
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { parseArgs, programWordIndex, type Args } from "./argv";
import { SHELLS } from "./program";
import {
  inlineCode, isCodeRunner, isSyntaxCheck, looksBinary, scriptHash, scriptOperandIndex,
  shellCommand, shebangProgram, STDIN_EXECUTORS, STDIN_FILES, trapBody,
} from "./scripts";
import { ASSIGNMENT, isRuntimeWord, tokenize, type Redirect, type SimpleCommand, type WordMeta } from "./tokenize";
import type { FactKind, PathTarget } from "./types";
import { unlayer } from "./unlayer";

export interface ScriptReader {
  readScript?: (path: string) => string | undefined;
  isFile?: (path: string) => boolean;
}

interface ScriptFact {
  kind: FactKind;
  subject: string;
  /** An opaque script does not need to be opened before the path decision. */
  readText?: () => string | undefined;
}

export interface PathWord {
  text: string;
  /** Location of the last unknown parameter after substituting local assignments. */
  variable?: "parent" | "name";
  /** Present only when this shell word performs pathname expansion. */
  pattern?: string;
}

export interface ParsedCommand {
  simple: SimpleCommand;
  cwd: PathWord;
  argv?: string[];
  args?: Args;
  /** Only path resolution substitutes earlier assignments. */
  pathWords: PathWord[];
  redirects: { op: Redirect["op"]; word: PathWord }[];
  pathArgs?: Args;
  inline?: string;
  inputs: ScriptFact[];
  targets?: PathTarget[];
}

function cwdAfter({ pathArgs: args, pathWords, cwd }: ParsedCommand): PathWord {
  if (args?.program !== "cd" && args?.program !== "pushd") return cwd;
  const target = pathWords[args.positionalIndices[0]];
  if (!target?.text || target.text === "-") return cwd;
  return {
    text: resolve(cwd.text, target.text),
    variable: target.variable ?? (isAbsolute(target.text) ? undefined : cwd.variable),
  };
}

// Quote removal loses which parts of a mixed word are glob syntax. Build the
// literal path and the optional filesystem pattern together, before parsing flags.
function pathWord(word: string, meta: WordMeta, vars: Map<string, PathWord>): PathWord {
  const mixedGlob = meta.glob && meta.quoted;
  if (meta.home === undefined && !mixedGlob && !meta.expansion) {
    return meta.glob ? { text: word, pattern: word } : { text: word };
  }
  let text = "";
  let pattern = "";
  let glob = false;
  let variable: PathWord["variable"];
  const append = (part: string, literal: boolean) => {
    if (variable && (part.includes("/") || part.includes(sep))) variable = "parent";
    text += part;
    if (!literal && /[*?\[]/.test(part)) glob = true;
    pattern += literal ? part.replace(/[*?\[\]]/g, "[$&]") : part;
  };

  // Insert values once: a dollar in an assigned literal is not a new reference.
  const expand = (part: string, quoted: boolean) => {
    let start = 0;
    for (const match of part.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|\$[0-9@*#?$!{-]/g)) {
      append(part.slice(start, match.index), quoted);
      const value = vars.get(match[1] ?? match[2]);
      append(value?.text ?? match[0], quoted);
      if (!value) variable = "name";
      else if (value.variable) variable = value.variable;
      start = match.index + match[0].length;
    }
    append(part.slice(start), quoted);
  };

  let start = 0;
  if (meta.home !== undefined) {
    append(word.slice(0, meta.home), false);
    append(homedir(), true);
    start = meta.home + 1;
  }
  for (const quoted of meta.quoted ?? []) {
    expand(word.slice(start, quoted.start), false);
    const part = word.slice(quoted.start, quoted.end);
    if (quoted.expansion) expand(part, true);
    else append(part, true);
    start = quoted.end;
  }
  expand(word.slice(start), false);
  return { text, variable, pattern: glob ? pattern : undefined };
}

/** Builtins that keep an assignment for the rest of the command text. */
const ASSIGNMENT_BUILTINS = new Set(["export", "declare", "typeset", "readonly", "local"]);

function parseCommand(simple: SimpleCommand, cwd: PathWord, vars: Map<string, PathWord>): ParsedCommand {
  const argv = unlayer(simple.argv);
  const args = argv && parseArgs(argv);
  const program = argv === simple.argv ? args?.programIndex ?? -1 : programWordIndex(simple.argv);
  const words = simple.argv.map((word, i) => pathWord(word, simple.words[i], vars));
  const redirects = simple.redirects.map(({ op, target, meta }) => ({ op, word: pathWord(target, meta, vars) }));
  // Prefix assignments are not visible while the shell expands this command.
  if (program === -1 || ASSIGNMENT_BUILTINS.has(simple.argv[program].toLowerCase())) {
    for (const { text, variable } of words) {
      const match = ASSIGNMENT.exec(text);
      if (match) vars.set(match[1], { text: text.slice(match[0].length), variable });
    }
  }
  const changed = words.some((word, i) => word.text !== simple.argv[i]);
  const pathArgv = changed ? unlayer(words.map(word => word.text)) : argv;
  const pathArgs = changed ? pathArgv && parseArgs(pathArgv) : args;
  const offset = words.length - (pathArgv?.length ?? 0);
  const pathWords = offset ? words.slice(offset) : words;
  return { simple, cwd, argv, args, pathWords, pathArgs, redirects, inputs: [] };
}

function followScripts(
  call: ParsedCommand,
  reader: ScriptReader,
  visit: (body: string, file?: string) => void,
): void {
  const { simple, argv, args, cwd, inputs } = call;
  if (!args || !argv) return;
  // Never open a literal namesake of a runtime path for inspection or preview.
  const here = (path: string, word?: PathWord) => {
    if (word?.variable || (cwd.variable && !isAbsolute(path))) return undefined;
    return cwd.text ? resolve(cwd.text, path) : path;
  };
  // Resolve a known script name without replacing the literal command used by rules.
  const resolved = call.pathArgs?.program === args.program ? call.pathArgs : undefined;
  const { programIndex, files, positional } = resolved ?? args;
  const words = (resolved?.argv ?? argv).slice(programIndex);
  const program = words[0];
  const fileAt = (index: number) => here(words[index], call.pathWords[programIndex + index]);

  if (program.includes("/") || program.startsWith(".")) {
    const file = fileAt(0);
    const text = file && reader.readScript?.(file);
    if (text === undefined || looksBinary(text)) {
      inputs.push({ kind: "program-path", subject: program });
    } else {
      const interpreter = shebangProgram(text);
      if (interpreter === undefined || SHELLS.has(interpreter)) visit(text, file);
      else inputs.push({ kind: "program-path", subject: program });
    }
  }
  for (const { path, role, index } of files) {
    if ((role !== "script" && role !== "shell") || isRuntimeWord(path)) continue;
    const file = here(path, call.pathWords[index]);
    const text = role === "shell" && file ? reader.readScript?.(file) : undefined;
    if (text !== undefined && !looksBinary(text)) visit(text, file);
    else inputs.push({ kind: "script-file", subject: file ?? path });
  }
  if (args.program === "trap") {
    const body = trapBody(words);
    if (body !== undefined) visit(body);
  }

  const shell = SHELLS.has(args.program);
  const stdinRunner = STDIN_EXECUTORS.has(args.program);
  const stdinFile = STDIN_FILES.has(args.program);
  if (!shell && !stdinRunner && !stdinFile && !isCodeRunner(args.program)) return;
  if (isSyntaxCheck(args.program, words)) return;

  const redirect = call.redirects.find((r) => r.op === "<")?.word;
  const heredocs = simple.stdinText === undefined ? simple.heredocs ?? [] : [];
  const fed = simple.stdinPiped || simple.processSubstitution || simple.stdinText !== undefined ||
    heredocs.length > 0 || args.flags.has("-") || (shell && args.flags.has("-s")) || !!redirect;
  const inputFile = redirect && here(redirect.text, redirect);
  const stdin = () => simple.stdinText ?? (inputFile && reader.readScript?.(inputFile)) ??
    (heredocs.length ? heredocs.join("\n") : undefined);
  const recordStdin = () => {
    const text = stdin();
    inputs.push({ kind: "script-stdin", subject: text === undefined ? "" : scriptHash(text) });
  };
  const command = shell && shellCommand(args.program, words);
  if (command) {
    if (fed) recordStdin();
    call.inline = command.text;
    if (command.text) visit(command.text);
    const built = !command.text && simple.words[simple.argv.length - words.length + command.index]?.expansion;
    if (built || /\$(?!\()/.test(command.text)) {
      inputs.push({ kind: "script-expansion", subject: scriptHash(built ? argv.join(" ") : command.text) });
    }
    return;
  }
  if (stdinRunner || stdinFile) {
    const operand = positional[0];
    if (stdinFile && operand && operand !== "-") inputs.push({ kind: "script-file", subject: here(operand) ?? operand });
    if (!fed) return;
    const text = stdinRunner ? stdin() : undefined;
    if (text !== undefined) visit(text, inputFile);
    else recordStdin();
    return;
  }

  const code = inlineCode(args.program, words);
  for (const item of code) {
    if (item.kind === "inline") inputs.push({ kind: "script-inline", subject: scriptHash(item.text) });
    else inputs.push({ kind: "script-module", subject: item.text });
  }
  if (shell) for (const body of heredocs) visit(body);
  const operand = scriptOperandIndex(args.program, words, (index) => {
    const file = fileAt(index);
    return file !== undefined && reader.isFile?.(file) === true;
  });
  if (operand !== undefined) {
    const file = fileAt(operand);
    if (file === undefined) {
      inputs.push({ kind: "script-file", subject: words[operand] });
      return;
    }
    if (!shell) {
      inputs.push({ kind: "script-file", subject: file, readText: () => reader.readScript?.(file) });
      return;
    }
    const text = reader.readScript?.(file);
    if (text === undefined) inputs.push({ kind: "script-file", subject: file });
    else visit(text, file);
  } else if (!code.length) {
    if (heredocs.length) {
      if (!shell) inputs.push({ kind: "script-heredoc", subject: scriptHash(heredocs.join("\n")) });
    } else if (fed) recordStdin();
  }
}

export function parseCommands(text: string, cwd: string, files: ScriptReader = {}): ParsedCommand[] {
  const commands: ParsedCommand[] = [];
  const cache = new Map<string, string | undefined>();
  const reader: ScriptReader = {
    isFile: files.isFile,
    readScript(path) {
      if (!cache.has(path)) cache.set(path, files.readScript?.(path));
      return cache.get(path);
    },
  };

  // File content is reusable, but its relative references depend on cwd.
  // Only an active recursive call is a cycle across different directories.
  const seen = new Set<string>();
  const activeFiles = new Set<string>();
  function walk(body: string, dir: PathWord, file?: string) {
    const key = (dir.variable ? "?" : "=") + dir.text + "\u0000" + body;
    if (seen.has(key) || (file && activeFiles.has(file))) return;
    seen.add(key);
    if (file) activeFiles.add(file);
    const vars = new Map<string, PathWord>();
    let current = dir;
    for (const simple of tokenize(body)) {
      const call = parseCommand(simple, current, vars);
      commands.push(call);
      followScripts(call, reader, (text, source) => walk(text, call.cwd, source));
      current = cwdAfter(call);
    }
    if (file) activeFiles.delete(file);
  }
  walk(text, { text: cwd });
  return commands;
}
