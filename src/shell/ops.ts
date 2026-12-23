/** Maps a parsed bash command to the paths it touches and the operation on each. */

import { existsSync } from "node:fs";
import * as fs from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { absoluteWord, parseCommands, pathSuffix, type ParsedCommand, type PathWord, type ScriptReader } from "./commands";
import { isRuntimeWord, RUNTIME_WORD } from "./tokenize";
import type { PathOp, PathTarget } from "../types";
export type { PathTarget } from "../types";

const EXTENSION = /\.[A-Za-z0-9_]+$/;

/** Conservative heuristic: anything that looks like a filesystem path. */
export function looksLikePath(value: string, cwd?: string): boolean {
  if (!value || value.startsWith("-")) return false;
  if (value.includes("://")) return false;
  if (value.includes("*") || value.includes("?")) return false;
  if (value.includes("/") || value.startsWith(".") || value.startsWith("~")) return true;
  if (EXTENSION.test(value)) return true;
  return cwd !== undefined && existsSync(resolve(cwd, value));
}

/** Expands a shell glob so `cat .env*` cannot slip past the rules. */
function expandGlob(value: string, cwd: string): string[] {
  const fn = (fs as { globSync?: (pattern: string, options?: { cwd?: string }) => string[] }).globSync;
  if (typeof fn !== "function") return [];
  try {
    return fn(value, { cwd });
  } catch {
    return [];
  }
}

function nameStart(value: string): number {
  return 1 + Math.max(value.lastIndexOf("/"), value.lastIndexOf(sep));
}

/** A path by grammar, so no "looks like a path" guess is needed. */
function resolveTarget(word: PathWord, op: PathOp, cwd: PathWord, alwaysPath: boolean): PathTarget[] {
  const { text: value, pattern } = word;
  if (!value) return [];
  if (!alwaysPath && isRuntimeWord(value) && !looksLikePath(value)) return [];

  if (word.variable || (cwd.variable && !isAbsolute(value))) {
    // An unknown cwd does not make every argument a file. Keep a known
    // basename or prefix (e.g. .env.$MODE) available to basename rules.
    if (!word.variable && !alwaysPath && !looksLikePath(value)) return [];
    const start = nameStart(value);
    const basename = value.slice(start);
    const parameter = word.variable?.lastParameter;
    const literal = basename.replaceAll(RUNTIME_WORD, "");
    const variableName = parameter !== undefined && parameter >= start && literal.startsWith("$");
    const partial = !pattern && basename && !variableName && !isRuntimeWord(basename);
    if (!partial && !alwaysPath) return [];
    const target: PathTarget = partial
      ? { path: basename, op, basenameOnly: true }
      : { path: value.replaceAll(RUNTIME_WORD, "$(…)"), op, unresolved: true };
    if (target.unresolved && (isRuntimeWord(value) || (!isAbsolute(value) && isRuntimeWord(cwd.text)))) {
      if (parameter === undefined || (literal && !pattern && !variableName)) target.unresolvedBy = "substitution";
      if (!pattern && literal && isRuntimeWord(basename)) target.nameParts = basename.split(RUNTIME_WORD);
    }
    // Only the directory before the first expansion can be resolved on disk.
    const full = op === "read" ? undefined : absoluteWord(cwd, word);
    if (full?.variable) {
      const cut = nameStart(full.text.slice(0, full.variable.first));
      target.prefix = { directory: full.text.slice(0, cut), rest: full.text.slice(cut).replaceAll(RUNTIME_WORD, "$(…)") };
    }
    return [target];
  }

  if (pattern !== undefined) {
    const matches = expandGlob(pattern, cwd.text);
    if (matches.length || !alwaysPath) return matches.map((path) => ({ path, op }));
    // An unmatched pattern may be passed literally. Do not resolve an invented match.
    const target: PathTarget = { path: value, op, unresolved: true, unresolvedBy: "glob" };
    if (op !== "read") {
      const cut = nameStart(value.slice(0, value.search(/[*?\[]/)));
      target.prefix = { directory: resolve(cwd.text, value.slice(0, cut)), rest: value.slice(cut) };
    }
    return [target];
  }

  if (!alwaysPath && !looksLikePath(value, cwd.text)) return [];
  return [{ path: value, op }];
}

/** Redirect targets are paths by grammar, also in a segment with no program word. */
function targetsOf(call: ParsedCommand): PathTarget[] {
  const { pathWords, cwd, pathArgs: args } = call;
  const targets = call.redirects.flatMap(({ op, word }) =>
    resolveTarget(word, op === "<" ? "read" : "write", cwd, true)
  );
  if (!args) return targets;
  const add = (word: PathWord, op: PathOp, alwaysPath = false, index?: number, initial = false) => {
    const entry = call.entryCwd ?? cwd;
    const base = initial || index === undefined ? entry : call.bases?.[index] ?? entry;
    for (const target of resolveTarget(word, op, base, alwaysPath)) {
      if ((initial || base !== cwd) && !target.unresolved && !target.basenameOnly) target.path = resolve(base.text, target.path);
      targets.push(alwaysPath ? target : { ...target, inferred: true });
    }
  };

  for (const { path, role, index, initial } of args.files) {
    add(pathSuffix(pathWords[index], path), role === "write" ? "write" : "read", true, index, initial);
  }
  if (args.child) return targets;
  // Leading arguments can name a file (e.g. a local database). Only the verb is syntax.
  const leading = args.operandStart - (args.scope?.depth ?? 0);
  for (const index of args.operandIndices.slice(0, leading)) add(pathWords[index], "read", false, index);
  // An unclassified option value is not a positional or a confirmed read.
  for (const { value, index } of args.unclassifiedValues) {
    const word = pathSuffix(pathWords[index], value);
    const base = call.bases?.[index] ?? call.entryCwd ?? cwd;
    for (const target of resolveTarget(word, "read", base, false)) {
      if (base !== cwd && !target.unresolved && !target.basenameOnly) target.path = resolve(base.text, target.path);
      targets.push({ ...target, unclassified: true });
    }
  }
  const plan = args.plan;
  if (plan) {
    const start = args.operandStart + (plan.skip ?? 0);
    const end = args.operandIndices.length;
    for (let i = start; i < end; i++) {
      const index = args.operandIndices[i];
      const word = pathWords[index];
      if (word.text === plan.stream) continue;
      if (plan.first && index === args.firstOperand) continue;
      if (plan.filesByKey) {
        const equals = word.text.indexOf("=");
        const key = word.text.slice(0, equals);
        if (equals > 0 && Object.hasOwn(plan.filesByKey, key)) {
          add(pathSuffix(word, word.text.slice(equals + 1)), plan.filesByKey[key], true, index);
        }
      }
      const role = plan.last && end - start > 1 && i === end - 1 ? plan.last : plan.rest;
      // Script operands were already bound alongside script options.
      if (role === "text" || role === "alias" || role === "assignments" || role === "script") continue;
      if (role === "infer") add(word, "read", false, index);
      else add(word, role, true, index);
    }
    return targets;
  }
  for (const index of args.operandIndices.slice(args.operandStart)) add(pathWords[index], "read", false, index);
  return targets;
}

export function collectTargets(
  input: string | ParsedCommand[],
  cwd: string,
  files: ScriptReader = {},
): PathTarget[] {
  const calls = typeof input === "string" ? parseCommands(input, cwd, files) : input;
  const targets: PathTarget[] = [];
  for (const call of calls) {
    const preview: PathTarget[] = [];
    for (const target of targetsOf(call)) {
      if (target.unresolved || target.basenameOnly) {
        targets.push(target);
        const { prefix, unresolvedBy, nameParts, ...visible } = target;
        preview.push(visible);
        continue;
      }
      const pinned = { ...target, path: resolve(call.cwd.text, target.path) };
      // A leading tilde left after shell expansion is literal. Pin it before
      // the generic path resolver can interpret it as a home prefix again.
      const local = call.cwd.text === cwd && !isAbsolute(target.path) && !target.path.startsWith("~");
      targets.push(local ? target : pinned);
      preview.push(pinned);
    }
    if (call.pathArgs && preview.length) call.targets = preview;
  }
  return targets;
}
