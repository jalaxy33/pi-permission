import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { compileOutside } from "./outside";
import { compilePathRules } from "./paths";
import { compileRules } from "./match";
import { isObject } from "./validate";
import {
  collectOwn,
  collectSelected,
  defaultConfigPath,
  loadPresets,
  loadRuleSetRef,
  mergeRules,
  readJson,
  resolveSelection,
  type LoadedRuleSet,
  type ReadFailure,
} from "./rulesets";
import type {
  Action,
  ConfigFile,
  IncludeRef,
  PresetRef,
  ResolvedConfig,
  RuleSet,
} from "./types";

export function globalConfigPath(): string {
  const home = process.env.PI_PERMISSION_HOME ?? homedir();
  return join(home, ".pi", "agent", "permission.json");
}

export function projectConfigPath(cwd: string): string {
  return join(cwd, ".pi", "permission.json");
}

/** Test and tooling hook: point the loader at explicit files instead of the real home. */
export interface LoadConfigOptions {
  globalPath?: string;
  projectPath?: string;
}

const ACTIONS: Action[] = ["allow", "ask", "deny"];

/** Fallback when no config sets `askTimeoutMs`, including when the shipped config cannot be read. */
export const DEFAULT_ASK_TIMEOUT_MS = 90_000;

function isAction(value: unknown): value is Action {
  return typeof value === "string" && (ACTIONS as string[]).includes(value);
}

function shapeError(file: ConfigFile, path: string): string | undefined {
  if (file.rulesets !== undefined && !isObject(file.rulesets)) return `${path}: "rulesets" must be an object`;
  if (file.include !== undefined && !Array.isArray(file.include)) return `${path}: "include" must be an array`;
  if (file.commands !== undefined && !isObject(file.commands)) return `${path}: "commands" must be an object`;
  if (file.paths !== undefined && !Array.isArray(file.paths)) return `${path}: "paths" must be an array`;
  if (
    file.preset !== undefined &&
    typeof file.preset !== "string" &&
    !(isObject(file.preset) && typeof file.preset.id === "string")
  ) {
    return `${path}: "preset" must be a name or an { id, remove } object`;
  }
  return undefined;
}

function pickOutside(scopes: ConfigFile[]) {
  const merged: { mode?: "allow" | "ask" | "block"; allowPaths?: string[] } = {};
  for (const scope of scopes) {
    if (scope.outsideCwd?.mode) merged.mode = scope.outsideCwd.mode;
    if (scope.outsideCwd?.allowPaths) merged.allowPaths = scope.outsideCwd.allowPaths;
  }
  return merged.mode || merged.allowPaths ? merged : undefined;
}

function emptyConfig(fatal: string, warnings: string[]): ResolvedConfig {
  return {
    enabled: { commands: true, paths: false },
    commands: { deny: [], ask: [], allow: [] },
    paths: [],
    facts: { deny: [], ask: [] },
    outside: compileOutside(undefined),
    defaultPermission: { commands: "allow", paths: "allow" },
    askTimeoutMs: DEFAULT_ASK_TIMEOUT_MS,
    rulesets: [],
    sources: [],
    fatal,
    warnings,
  };
}

export function loadConfig(
  cwd: string,
  trusted: boolean,
  options: LoadConfigOptions = {},
): ResolvedConfig {
  const warnings: string[] = [];
  const sources: string[] = [];

  const builtinPath = defaultConfigPath();
  const builtin = readJson(builtinPath, warnings, "config");
  if (!builtin) return emptyConfig(`pi-permission: cannot read ${builtinPath}`, warnings);
  sources.push(builtinPath);

  const scopes: Array<{ path: string; baseDir: string; file: ConfigFile }> = [
    { path: builtinPath, baseDir: dirname(builtinPath), file: builtin },
  ];

  const scopePaths = [options.globalPath ?? globalConfigPath()];
  if (trusted) scopePaths.push(options.projectPath ?? projectConfigPath(cwd));
  let fatal: string | undefined;
  for (const path of scopePaths) {
    const failures: ReadFailure[] = [];
    const file = readJson(path, warnings, "config", failures);
    for (const failure of failures) fatal ??= `pi-permission: ${failure.path}: ${failure.reason}`;
    if (!file) continue;
    sources.push(path);
    scopes.push({ path, baseDir: dirname(path), file });
  }

  const rulesets = new Map<string, LoadedRuleSet>();
  for (const scope of scopes) {
    const shape = shapeError(scope.file, scope.path);
    if (shape) {
      fatal ??= `pi-permission: ${shape}`;
      continue;
    }
    for (const [id, ref] of Object.entries(scope.file.rulesets ?? {})) {
      const previous = rulesets.get(id);
      if (previous) {
        warnings.push(`${scope.path}: ruleset "${id}" redefines ${previous.source ?? "an earlier definition"}`);
      }
      rulesets.set(id, loadRuleSetRef(id, ref as RuleSet | string, scope.baseDir, warnings));
    }
  }

  const presets = loadPresets(builtin, builtinPath, warnings);
  for (const scope of scopes.slice(1)) {
    if (scope.file.presets) warnings.push(`${scope.path}: presets are shipped only, ignored`);
  }

  let presetRef: PresetRef | undefined;
  let includeList: IncludeRef[] = [];
  for (const scope of scopes) {
    if (shapeError(scope.file, scope.path)) continue;
    if (scope.file.preset !== undefined) presetRef = scope.file.preset;
    if (scope.file.include !== undefined) includeList = scope.file.include;
  }

  const selection = resolveSelection(presetRef, includeList, rulesets, presets);
  warnings.push(...selection.warnings);

  const selected = collectSelected(selection, rulesets);
  warnings.push(...selected.warnings);

  const own = collectOwn(scopes);
  warnings.push(...own.warnings);

  const merged = mergeRules(selected, own);
  warnings.push(...merged.warnings);

  const compile = (rules: typeof merged.commands.deny) => {
    const result = compileRules(rules);
    warnings.push(...result.warnings);
    return result.rules;
  };

  const compiledPaths = compilePathRules(merged.paths);
  warnings.push(...compiledPaths.warnings);

  const defaults: { commands: Action; paths: Action } = { commands: "allow", paths: "allow" };
  for (const scope of scopes) {
    const value = scope.file.defaultPermission;
    if (!value) continue;
    if (value.commands !== undefined) {
      if (isAction(value.commands)) defaults.commands = value.commands;
      else warnings.push(`${scope.path}: defaultPermission.commands must be allow, ask or deny`);
    }
    if (value.paths !== undefined) {
      if (isAction(value.paths)) defaults.paths = value.paths;
      else warnings.push(`${scope.path}: defaultPermission.paths must be allow, ask or deny`);
    }
  }

  const enabled = { commands: true, paths: true };
  for (const scope of scopes) {
    if (scope.file.enabled?.commands !== undefined) enabled.commands = scope.file.enabled.commands;
    if (scope.file.enabled?.paths !== undefined) enabled.paths = scope.file.enabled.paths;
  }

  let askTimeoutMs = DEFAULT_ASK_TIMEOUT_MS;
  for (const scope of scopes) {
    const value = scope.file.askTimeoutMs;
    if (value === undefined) continue;
    if (typeof value === "number" && Number.isInteger(value) && value > 0) askTimeoutMs = value;
    else warnings.push(`${scope.path}: askTimeoutMs must be a positive integer`);
  }

  fatal ??= selection.fatal ?? selected.fatal ?? own.fatal;

  return {
    enabled,
    commands: {
      deny: compile(merged.commands.deny),
      ask: compile(merged.commands.ask),
      allow: compile(merged.commands.allow),
    },
    paths: compiledPaths.rules,
    facts: { deny: merged.facts.deny, ask: merged.facts.ask },
    outside: compileOutside(pickOutside(scopes.map((scope) => scope.file))),
    defaultPermission: defaults,
    askTimeoutMs,
    preset: selection.preset,
    rulesets: selected.active,
    sources,
    fatal,
    warnings,
  };
}
