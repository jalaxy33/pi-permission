/** One execution order and working directory for both the command and path checks. */
import { isAbsolute, resolve } from "node:path";
import { parseArgs, programWordIndex, type Args } from "./argv";
import { expandTilde } from "./paths";
import { SHELLS } from "./program";
import {
  inlineCode, isCodeRunner, isSyntaxCheck, looksBinary, scriptHash, scriptOperand,
  shellCommand, shebangProgram, STDIN_EXECUTORS, STDIN_FILES, trapBody,
} from "./scripts";
import { isRuntimeWord, tokenize, type SimpleCommand } from "./tokenize";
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

export interface ParsedCommand {
  simple: SimpleCommand;
  cwd: string;
  argv?: string[];
  args?: Args;
  /** Only path resolution substitutes earlier assignments. */
  pathWords: SimpleCommand;
  pathArgs?: Args;
  inline?: string;
  inputs: ScriptFact[];
  targets?: PathTarget[];
}

function cwdAfter(args: Args, cwd: string): string {
  if (args.program !== "cd" && args.program !== "pushd") return cwd;
  const target = args.positional[0];
  if (!target || target === "-") return cwd;
  const expanded = expandTilde(target);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** `$NAME` and `${NAME}` replaced by a value assigned in the same command text. */
function substitute(value: string, vars: Map<string, string>): string {
  if (!value.includes("$") || vars.size === 0) return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced, bare) => {
    const found = vars.get((braced ?? bare) as string);
    return found === undefined ? whole : found;
  });
}

/** Builtins that keep an assignment for the rest of the command text. */
const ASSIGNMENT_BUILTINS = new Set(["export", "declare", "typeset", "readonly", "local"]);

/** `X=value` words, which stay valid for the rest of the command string. */
function assignments(argv: string[]): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  for (const word of argv) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word);
    if (match) found.push([match[1] as string, match[2] as string]);
  }
  return found;
}

function parseCommand(simple: SimpleCommand, cwd: string, vars: Map<string, string>): ParsedCommand {
  const argv = unlayer(simple.argv);
  const args = argv && parseArgs(argv);
  const program = argv === simple.argv ? args?.programIndex ?? -1 : programWordIndex(simple.argv);
  // Prefix assignments are not visible while the shell expands this command.
  if (program === -1 || ASSIGNMENT_BUILTINS.has(simple.argv[program].toLowerCase())) {
    for (const [name, value] of assignments(simple.argv)) vars.set(name, value);
  }
  let pathArgv = argv;
  let pathArgs = args;
  let redirects = simple.redirects;
  if (vars.size) {
    const expanded = simple.argv.map((word, i) => simple.words[i]?.expansion ? substitute(word, vars) : word);
    if (expanded.some((word, i) => word !== simple.argv[i])) {
      pathArgv = unlayer(expanded);
      pathArgs = pathArgv && parseArgs(pathArgv);
    }
    redirects = redirects.map((r) => ({ ...r, target: substitute(r.target, vars) }));
  }
  const pathWords = { ...simple, redirects, argv: pathArgv ?? [] };
  return { simple, cwd, argv, args, pathWords, pathArgs, inputs: [] };
}

function followScripts(
  call: ParsedCommand,
  reader: ScriptReader,
  visit: (body: string, file?: string) => void,
): void {
  const { simple, argv, args, cwd, inputs } = call;
  if (!args || !argv) return;
  const here = (path: string) => !cwd || isAbsolute(path) || path.startsWith("~") ? path : resolve(cwd, path);
  // Resolve a known script name without replacing the literal command used by rules.
  const resolved = call.pathArgs?.program === args.program ? call.pathArgs : undefined;
  const source = resolved ? call.pathWords.argv : argv;
  const { programIndex, files, positional } = resolved ?? args;
  const words = programIndex === 0 ? source : source.slice(programIndex);
  const program = words[0];

  if (program.includes("/") || program.startsWith(".")) {
    const file = here(program);
    const text = reader.readScript?.(file);
    if (text === undefined || looksBinary(text)) {
      inputs.push({ kind: "program-path", subject: program });
    } else {
      const interpreter = shebangProgram(text);
      if (interpreter === undefined || SHELLS.has(interpreter)) visit(text, file);
      else inputs.push({ kind: "program-path", subject: program });
    }
  }
  for (const { path, role } of files) {
    if ((role !== "script" && role !== "shell") || isRuntimeWord(path)) continue;
    const file = here(path);
    const text = role === "shell" ? reader.readScript?.(file) : undefined;
    if (text !== undefined && !looksBinary(text)) visit(text, file);
    else inputs.push({ kind: "script-file", subject: file });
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

  const redirect = simple.redirects.find((r) => r.op === "<");
  const heredocs = simple.stdinText === undefined ? simple.heredocs ?? [] : [];
  const fed = simple.stdinPiped || simple.processSubstitution || simple.stdinText !== undefined ||
    heredocs.length > 0 || args.flags.has("-") || (shell && args.flags.has("-s")) || !!redirect;
  const stdin = () => simple.stdinText ?? (redirect && reader.readScript?.(here(redirect.target))) ??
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
    if (stdinFile && operand && operand !== "-") inputs.push({ kind: "script-file", subject: here(operand) });
    if (!fed) return;
    const text = stdinRunner ? stdin() : undefined;
    if (text !== undefined) visit(text, redirect && here(redirect.target));
    else recordStdin();
    return;
  }

  const code = inlineCode(args.program, words);
  for (const item of code) {
    if (item.kind === "inline") inputs.push({ kind: "script-inline", subject: scriptHash(item.text) });
    else inputs.push({ kind: "script-module", subject: item.text });
  }
  if (shell) for (const body of heredocs) visit(body);
  const operand = scriptOperand(args.program, words, (path) => reader.isFile?.(here(path)) === true);
  if (operand !== undefined) {
    const file = here(operand);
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
      const key = expandTilde(path);
      if (!cache.has(key)) cache.set(key, files.readScript?.(path));
      return cache.get(key);
    },
  };

  // File content is reusable, but its relative references depend on cwd.
  // Only an active recursive call is a cycle across different directories.
  const seen = new Set<string>();
  const activeFiles = new Set<string>();
  function walk(body: string, dir: string, file?: string) {
    const key = dir + "\u0000" + body;
    if (seen.has(key) || (file && activeFiles.has(file))) return;
    seen.add(key);
    if (file) activeFiles.add(file);
    const vars = new Map<string, string>();
    let current = dir;
    for (const simple of tokenize(body)) {
      const call = parseCommand(simple, current, vars);
      commands.push(call);
      followScripts(call, reader, (text, source) => walk(text, call.cwd, source));
      if (call.pathArgs) current = cwdAfter(call.pathArgs, current);
    }
    if (file) activeFiles.delete(file);
  }
  walk(text, cwd);
  return commands;
}
