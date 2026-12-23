/** One execution order and working directory for both the command and path checks. */
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { groupState, parseArgs, programWordIndex, type Args } from "./argv";
import { tableOf } from "./options";
import { anyActive, type Programs } from "./programs";
import { looksBinary, scriptHash, scriptOperandIndex, shebangProgram } from "./scripts";
import { ASSIGNMENT, isRuntimeWord, RUNTIME_WORD, tokenize, type Redirect, type SimpleCommand, type WordMeta } from "./tokenize";
import type { FactKind, PathTarget } from "../types";
import { unlayer } from "./unlayer";

export interface ScriptReader {
  programs?: Programs;
  /** Check a concrete script source before inspection or scheduling a preview. */
  canRead?: (path: string) => boolean;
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
  /** First unknown span and last unresolved shell parameter, after local assignments.
   * A substitution can obscure the path without introducing a variable. */
  variable?: { first: number; lastParameter?: number };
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
  /** A wrapper may change its child's directory, but not the shell redirect base. */
  entryCwd?: PathWord;
  /** Effective command bindings, never wrapper option values. */
  environment?: string[];
  /** Option/operand paths use the program's base; redirects always use the shell's. */
  bases?: PathWord[];
  shellInput?: PathWord;
  inputs: ScriptFact[];
  targets?: PathTarget[];
}

// Flags and assignments can share a word with a path. Keep offsets relative to the value.
export function pathSuffix(word: PathWord, text: string): PathWord {
  const offset = word.text.length - text.length;
  const { variable } = word;
  return {
    text,
    variable: variable && {
      first: variable.first - offset,
      lastParameter: variable.lastParameter === undefined ? undefined : variable.lastParameter - offset,
    },
    pattern: word.pattern?.slice(offset),
  };
}

export function absoluteWord(base: PathWord, word: PathWord): PathWord {
  const pattern = word.pattern && resolve(base.text, word.pattern);
  if (!word.variable && (!base.variable || isAbsolute(word.text))) return { text: resolve(base.text, word.text), pattern };
  if (isAbsolute(word.text)) return word;

  // Normalizing an unknown segment (e.g. $DIR/..) would erase its position.
  const prefix = base.text.endsWith(sep) ? base.text : base.text + sep;
  const variable = word.variable ? {
    first: base.variable?.first ?? prefix.length + word.variable.first,
    lastParameter: word.variable.lastParameter === undefined ? base.variable?.lastParameter : prefix.length + word.variable.lastParameter,
  } : base.variable;
  return { text: prefix + word.text, variable, pattern };
}

function cwdAfter({ pathArgs: args, pathWords, cwd }: ParsedCommand): PathWord {
  if (args?.plan?.first !== "cwd" || args.firstOperand === undefined) return cwd;
  const target = pathWords[args.firstOperand];
  if (!target?.text || target.text === "-") return cwd;
  return absoluteWord(cwd, target);
}

// Quote removal loses which parts of a mixed word are glob syntax. Build the
// literal path and the optional filesystem pattern together, before parsing flags.
function pathWord(word: string, meta: WordMeta, vars: Map<string, PathWord>): PathWord {
  word = meta.pathText ?? word;
  const mixedGlob = meta.glob && meta.quoted;
  if (meta.home === undefined && !mixedGlob && !meta.expansion) {
    return meta.glob ? { text: word, pattern: word } : { text: word };
  }
  let text = "";
  let pattern = "";
  let glob = false;
  let variable: PathWord["variable"];
  const append = (part: string, literal: boolean) => {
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
      const parameter = value ? value.variable?.lastParameter : 0;
      if (parameter !== undefined) {
        variable = { first: variable?.first ?? text.length + (value?.variable?.first ?? 0), lastParameter: text.length + parameter };
      }
      append(value?.text ?? match[0], quoted);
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
  const gap = text.indexOf(RUNTIME_WORD);
  if (gap >= 0 && (!variable || gap < variable.first)) variable = { first: gap, lastParameter: variable?.lastParameter };
  return { text, variable, pattern: glob ? pattern : undefined };
}

function directoryBases(args: Args, words: PathWord[], cwd: PathWord): PathWord[] | undefined {
  if (!args.directories.length) return;
  let initial = cwd;
  for (const dir of args.directories) {
    if (dir.command) initial = absoluteWord(dir.chain ? initial : cwd, pathSuffix(words[dir.index], dir.path));
  }
  // The extra entry is the base inherited by a child after the last option.
  const bases = Array<PathWord>(words.length + 1);
  let at = 0, base = initial;
  for (const dir of args.directories) {
    if (dir.command) continue;
    bases.fill(base, at, dir.index + 1);
    at = dir.index + 1;
    base = absoluteWord(dir.chain ? base : initial, pathSuffix(words[dir.index], dir.path));
  }
  return bases.fill(base, at);
}

interface ShellState {
  vars: Map<string, PathWord>;
  exported: Set<string>;
}

function updateBindings(state: ShellState, args: Args | undefined, words: PathWord[], start: number) {
  const effect = args?.plan?.rest;
  if (args && effect !== "assignments" && effect !== "export" && effect !== "unexport" && effect !== "unset") return;
  const indices = args?.operandIndices.slice(args.operandStart + (args.plan?.skip ?? 0));
  const bindings = indices ? indices.map(i => words[start + i]) : words.slice(start);
  for (const word of bindings) {
    const match = ASSIGNMENT.exec(word.text);
    const name = match?.[1] ?? word.text;
    if (match) state.vars.set(name, pathSuffix(word, word.text.slice(match[0].length)));
    if (effect === "export") state.exported.add(name);
    if (effect === "unset" || effect === "unexport") state.exported.delete(name);
    if (effect === "unset") state.vars.delete(name);
  }
}

/** Follow only explicitly supplied names that this program reads. Never import the host environment. */
function suppliedEnvironment(
  argv: string[], programs: Programs | undefined, pathWords: PathWord[],
  state: ShellState, layers: ParsedCommand[], start: number,
) {
  const index = programWordIndex(argv);
  if (index < 0 || (!index && start === layers.length && !state.exported.size)) return;
  const syntax = tableOf(argv[index], programs);
  const keys = syntax?.envNames;
  if (!keys) return;
  const values = new Map<string, PathWord>();
  // A dynamic unset makes presence unknown. An assignment of an unknown value still sets the name.
  const maybeUnset = { text: RUNTIME_WORD, variable: { first: 0 } };
  const inherit = (key: string) => {
    const value = state.vars.get(key);
    if (value && state.exported.has(key)) values.set(key, value);
  };
  keys.forEach(inherit);

  const bind = (word: PathWord) => {
    const match = ASSIGNMENT.exec(word.text);
    if (match && keys.includes(match[1])) {
      values.set(match[1], pathSuffix(word, word.text.slice(match[0].length)));
    }
  };
  for (let i = start; i < layers.length; i++) {
    const { pathArgs: outer, pathWords: words } = layers[i];
    if (!outer) continue;
    for (let j = 0; j < outer.programIndex; j++) bind(words[j]);
    if (!outer.syntax?.wrapper?.assignmentsOnly) continue;
    for (const flag of outer.flags) {
      if (outer.syntax.options.get(flag)?.envEffect === "clear") values.clear();
    }
    for (const unset of outer.unsetEnv ?? []) {
      if (words[unset.index].variable) {
        // Any inherited binding may have been removed. Do not open its old path.
        for (const key of values.keys()) values.set(key, maybeUnset);
      } else values.delete(unset.name);
    }
    for (const j of outer.operandIndices) bind(words[j]);
  }
  for (let i = 0; i < index; i++) bind(pathWords[i]);
  const active = syntax.modeNames?.filter(key => values.has(key));
  const bound = active?.length ? new Map(active.map(key =>
    [key, values.get(key) === maybeUnset ? "unknown" as const : "set" as const])) : undefined;
  return { values, bound };
}

function bindEnvironment(call: ParsedCommand, values: Map<string, PathWord>) {
  const { args } = call;
  if (!args) return;
  const source = args.scope?.shellEnv;
  const keys = args.syntax?.commandEnv;
  const input = source && values.get(source.name);
  const parsed = call.pathArgs?.program === args.program ? call.pathArgs : args;
  if (input && input.text && source && parsed.scope) {
    const binding = source.unlessEnv ? parsed.bound?.get(source.unlessEnv) : undefined;
    const skip = groupState(parsed.scope, source.unlessAny, parsed.flags, parsed.uncertainFlags, binding);
    if (skip === "unknown") parsed.uncertain = true;
    else if (!skip) call.shellInput = input;
  }
  if (keys) call.environment = [...values].filter(([key]) => keys.includes(key))
    .map(([key, value]) => `${key}=${value.text.replaceAll(RUNTIME_WORD, "$(…)")}`);
}

function parseCommand(
  simple: SimpleCommand, cwd: PathWord, state: ShellState, programs: Programs | undefined,
  layers: ParsedCommand[],
): ParsedCommand {
  const { vars } = state;
  const layerStart = layers.length;
  const words = simple.argv.map((word, i) => pathWord(word, simple.words[i], vars));
  const wrappers: { start: number; end: number; outer: Args }[] = [];
  function parseInvocation(tokens: string[]) {
    let inShell = true;
    const argv = unlayer(tokens, programs, (start, end) => {
      const outer = parseArgs(tokens.slice(start, end), programs, inShell)!;
      if (tokens === simple.argv) wrappers.push({ start, end, outer });
      inShell = inShell && !!outer.syntax?.builtin;
    });
    return { argv, inShell };
  }
  const invocation = parseInvocation(simple.argv);
  const { argv, inShell } = invocation;
  const redirects = simple.redirects.map(({ op, target, meta }) => ({ op, word: pathWord(target, meta, vars) }));
  const changed = words.some((word, i) => word.text !== simple.argv[i]);
  let entryCwd = cwd;
  for (const { start, end, outer } of wrappers) {
    const prefix = simple.argv.slice(start, end);
    const pathWords = words.slice(start, end);
    const pathArgs = changed ? parseArgs(pathWords.map(word => word.text), programs) ?? outer : outer;
    outer.child = pathArgs.child = { words: simple.argv, start: end };
    const bases = directoryBases(pathArgs, pathWords, entryCwd);
    // The payload and the redirects belong to the innermost call, not to every wrapper.
    layers.push({
      simple: { ...simple, argv: prefix, words: simple.words.slice(start, end), redirects: [] },
      argv: prefix, args: outer, pathWords, pathArgs, cwd, entryCwd, bases,
      redirects: [], inputs: [],
    });
    entryCwd = bases?.at(-1) ?? entryCwd;
  }
  const lookup = changed ? parseInvocation(words.map(word => word.text)) : invocation;
  const pathWords = lookup.argv && lookup.argv.length !== words.length ? words.slice(words.length - lookup.argv.length) : words;
  const env = argv && suppliedEnvironment(argv, programs, pathWords, state, layers, layerStart);
  const args = argv && parseArgs(argv, programs, inShell, env?.bound, pathWords);
  if (argv && inShell) updateBindings(state, args, words, words.length - argv.length);
  const pathArgs = changed && lookup.argv ? parseArgs(lookup.argv, programs, lookup.inShell, env?.bound, pathWords) : args;
  const bases = pathArgs && directoryBases(pathArgs, pathWords, entryCwd);
  const call = { simple, cwd, argv, args, entryCwd, pathWords, pathArgs, bases, redirects, inputs: [] };
  if (env) bindEnvironment(call, env.values);
  return call;
}

interface ScriptAccess {
  isFile?: ScriptReader["isFile"];
  readScript(path: string): string | undefined;
  preview(path: string): ScriptFact["readText"];
}

function followScripts(
  call: ParsedCommand,
  reader: ScriptAccess,
  walk: (body: string, dir: PathWord, file?: string) => PathWord,
): void {
  const { simple, argv, args, cwd, inputs } = call;
  if (!args || !argv) return;
  // Startup code runs in the child shell. Its cwd must not move the caller's redirects or next command.
  const initialCwd = call.entryCwd ?? cwd;
  let bodyCwd = initialCwd;
  const visit = (body: string, file?: string) => walk(body, bodyCwd, file);
  // Never open a literal namesake of a runtime path for inspection or preview.
  const here = (path: string, word?: PathWord, base = initialCwd) => {
    if (word?.variable || isRuntimeWord(path) || (base.variable && !isAbsolute(path))) return undefined;
    return base.text ? resolve(base.text, path) : path;
  };
  // Resolve a known script name without replacing the literal command used by rules.
  const resolved = call.pathArgs?.program === args.program ? call.pathArgs : undefined;
  const parsed = resolved ?? args;
  args.uncertain = parsed.uncertain;
  const { programIndex, files, scope } = parsed;
  const words = parsed.argv.slice(programIndex);
  const program = words[0].replaceAll(RUNTIME_WORD, "$(…)");
  const fileAt = (index: number) => {
    const base = index === 0 || bodyCwd !== initialCwd ? bodyCwd : call.bases?.[programIndex + index];
    return here(words[index], call.pathWords[programIndex + index], base);
  };

  if (!scope?.builtin && (program.includes("/") || program.includes(sep) || program.startsWith("."))) {
    const file = fileAt(0);
    const text = file && reader.readScript(file);
    if (text === undefined || looksBinary(text)) {
      inputs.push({ kind: "program-path", subject: program });
    } else {
      const interpreter = shebangProgram(text, args.programs);
      if (interpreter === undefined || tableOf(interpreter, args.programs)?.runner === "shell") {
        visit(text, file);
      } else inputs.push({ kind: "program-path", subject: program });
    }
  }
  const shell = scope?.runner === "shell";
  const inspectScript = (word: PathWord, shellCode: boolean, base?: PathWord) => {
    const file = here(word.text, word, base);
    const text = shellCode && file ? reader.readScript(file) : undefined;
    if (text !== undefined && !looksBinary(text)) {
      const after = visit(text, file);
      if (shell) bodyCwd = after;
    } else inputs.push({ kind: "script-file", subject: file ?? word.text.replaceAll(RUNTIME_WORD, "$(…)") });
  };
  for (const { path, role, index, initial } of files) {
    if (role !== "script" && role !== "shell") continue;
    inspectScript(pathSuffix(call.pathWords[index], path), role === "shell", initial ? call.entryCwd : call.bases?.[index]);
  }
  if (call.shellInput) inspectScript(call.shellInput, true);
  const streamMode = parsed.scriptStream ?? scope?.stdin;
  // Path placeholders are not code. Keep a substituted script's command view.
  const offset = simple.argv.length - argv.length;
  const code = args.code.some(item => simple.words[offset + item.index]?.pathText) ? args.code : parsed.code;
  if (!scope?.runner && !streamMode && !code.length) return;
  if (scope?.noexec && anyActive(scope, scope.noexec, parsed.flags)) return;

  const redirect = call.redirects.find((r) => r.op === "<")?.word;
  const heredocs = simple.stdinText === undefined ? simple.heredocs ?? [] : [];
  const explicitStdin = scope?.stdinIfAny && anyActive(scope, scope.stdinIfAny, parsed.flags);
  const stream = parsed.plan?.stream;
  const fed = !!parsed.scriptStream || simple.stdinPiped || simple.processSubstitution || simple.stdinText !== undefined ||
    heredocs.length > 0 || parsed.flags.has("-") || !!explicitStdin || !!redirect ||
    (stream !== undefined && parsed.positional.slice(parsed.operandStart).includes(stream));
  const inputFile = redirect && here(redirect.text, redirect, cwd);
  const stdin = () => simple.stdinText ?? (inputFile && reader.readScript(inputFile)) ??
    (heredocs.length ? heredocs.join("\n") : undefined);
  const recordStdin = () => {
    const text = stdin();
    inputs.push({ kind: "script-stdin", subject: text === undefined ? "" : scriptHash(text) });
  };
  const command = code.find(item => item.role === "shell-code");
  if (command) {
    if (fed && shell) recordStdin();
    if (command.text) visit(command.text);
    const expansion = simple.words[offset + command.index]?.expansion;
    const built = !command.text && expansion;
    // Literal handler bodies are parsed when visited, not expanded by the declaring command.
    const literalBody = !shell && parsed.plan?.first === "shell-code" &&
      command.index === parsed.firstOperand && !expansion;
    if (built || (!literalBody && /\$(?!\()/.test(command.text))) {
      inputs.push({ kind: "script-expansion", subject: scriptHash(built ? argv.join(" ") : command.text) });
    }
    return;
  }
  for (const item of code) {
    if (item.role === "inline") inputs.push({ kind: "script-inline", subject: scriptHash(item.text) });
    if (item.role === "module") inputs.push({ kind: "script-module", subject: item.text });
  }
  if (streamMode) {
    if (!fed) return;
    const text = streamMode === "shell" ? stdin() : undefined;
    if (text !== undefined) visit(text, inputFile);
    else recordStdin();
    return;
  }
  if (shell) for (const body of heredocs) visit(body);
  // Keep a recognizable script operand even if its directory is computed.
  const scriptArgs = parsed.firstOperand !== undefined && isRuntimeWord(parsed.argv[parsed.firstOperand]) ? args : parsed;
  const operand = scope?.runner && !explicitStdin ? scriptOperandIndex(scriptArgs, (index) => {
    const file = fileAt(index);
    return file !== undefined && reader.isFile?.(file) === true;
  }) : undefined;
  if (operand !== undefined) {
    // The shell opens its script after startup. Path checks must use that same base.
    if (bodyCwd !== initialCwd) (call.bases ??= [])[programIndex + operand] = bodyCwd;
    const file = fileAt(operand);
    if (file === undefined) {
      inputs.push({ kind: "script-file", subject: words[operand].replaceAll(RUNTIME_WORD, "$(…)") });
      return;
    }
    if (!shell) {
      inputs.push({ kind: "script-file", subject: file, readText: reader.preview(file) });
      return;
    }
    const text = reader.readScript(file);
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
  const cache = new Map<string, ScriptFact["readText"]>();
  // Register a source at discovery time, even when opening it is deferred
  // until the final prompt. Both paths share the same per-call result.
  function preview(path: string): ScriptFact["readText"] {
    if (!cache.has(path)) {
      const allowed = files.canRead?.(path) !== false;
      let text: string | undefined;
      let opened = false;
      cache.set(path, allowed ? () => {
        if (!opened) text = files.readScript?.(path);
        opened = true;
        return text;
      } : undefined);
    }
    return cache.get(path);
  }
  const reader = { isFile: files.isFile, preview, readScript: (path: string) => preview(path)?.() };

  // Reusing a startup script must replay its final directory, not just skip the body.
  // Only an active recursive call is a cycle across different directories.
  const finalDirs = new Map<string, PathWord>();
  const activeFiles = new Set<string>();
  function walk(body: string, dir: PathWord, file?: string): PathWord {
    const key = (dir.variable?.first ?? "=") + "\u0000" + dir.text + "\u0000" + body;
    if (file && activeFiles.has(file)) return dir;
    const previous = finalDirs.get(key);
    if (previous) return previous;
    finalDirs.set(key, dir);
    if (file) activeFiles.add(file);
    const state: ShellState = { vars: new Map(), exported: new Set() };
    let current = dir;
    for (const simple of tokenize(body)) {
      const start = commands.length;
      const call = parseCommand(simple, current, state, files.programs, commands);
      commands.push(call);
      const end = commands.length;
      for (let i = start; i < end; i++) {
        const layer = commands[i];
        const first = layer.args?.operandIndices[0];
        if (layer.args && first !== undefined) {
          const offset = layer.simple.argv.length - layer.args.argv.length;
          if (layer.simple.words[offset + first]?.expansion) layer.args.firstArgUnknown = true;
        }
        followScripts(layer, reader, walk);
      }
      current = cwdAfter(call);
    }
    if (file) activeFiles.delete(file);
    finalDirs.set(key, current);
    return current;
  }
  walk(text, { text: cwd });
  return commands;
}
