import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { compileOutside } from "./outside";
import { compilePathRules } from "./paths";
import { compileRules } from "./match";
import { loadPrograms } from "./shell/programs";
import { isObject } from "./validate";
import {
  collectRules,
  defaultConfigPath,
  loadPresets,
  loadRuleSetRef,
  readJson,
  resolveSelection,
  type IncludeLayer,
  type LoadedRuleSet,
  type ReadFailure,
} from "./rulesets";
import type {
  Action,
  ConfigFile,
  GateRules,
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
  for (const key of ["enabled", "outsideCwd", "defaultPermission"] as const) {
    if (file[key] !== undefined && !isObject(file[key])) return `${path}: "${key}" must be an object`;
  }
  for (const key of ["commands", "paths"] as const) {
    const value = file.enabled?.[key];
    if (value !== undefined && typeof value !== "boolean") return `${path}: "enabled.${key}" must be a boolean`;
  }
  const { mode, allowPaths } = file.outsideCwd ?? {};
  if (mode !== undefined && mode !== "allow" && mode !== "ask" && mode !== "block") {
    return `${path}: "outsideCwd.mode" must be allow, ask or block`;
  }
  if (allowPaths !== undefined && (!Array.isArray(allowPaths) || allowPaths.some((entry) => typeof entry !== "string"))) {
    return `${path}: "outsideCwd.allowPaths" must be a list of strings`;
  }
  const { include } = file;
  if (include !== undefined && !Array.isArray(include)) {
    if (!isObject(include) || (include.add === undefined && include.remove === undefined)) {
      return `${path}: "include" must be an array or an object with add or remove`;
    }
    const { add, remove } = include;
    if (add !== undefined && !Array.isArray(add)) return `${path}: "include.add" must be an array`;
    if (remove !== undefined && (!Array.isArray(remove) || remove.some((id) => typeof id !== "string" || !id.trim()))) {
      return `${path}: "include.remove" must be a list of ruleset ids`;
    }
  }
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

/** Only executable conditions and explanations reach the gate, never example inputs. */
export function compilePolicy(file: RuleSet) {
  const warnings: string[] = [];
  const commands: GateRules = { deny: [], ask: [], allow: [] };
  const facts: ResolvedConfig["facts"] = { deny: [], ask: [] };
  for (const { id, action, when, reason, terminate } of file.commands ?? []) {
    const result = compileRules([{ ...when, id, reason, terminate }]);
    commands[action].push(...result.rules);
    warnings.push(...result.warnings);
  }
  for (const { id, action, when, reason } of file.facts ?? []) {
    facts[action].push({ id, fact: when.fact, reason });
  }
  const paths = compilePathRules((file.paths ?? []).map(({ id, action, when, reason }) => ({
    ...when, id, action, reason,
  })));
  warnings.push(...paths.warnings);
  return { commands, facts, paths: paths.rules, warnings };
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

  let programs: ResolvedConfig["programs"];
  try {
    const global = scopes.find(scope => scope.path === scopePaths[0]);
    programs = loadPrograms(global?.file.programs);
  } catch (error) {
    return emptyConfig(fatal ?? `pi-permission: ${scopePaths[0]}: ${String(error)}`, warnings);
  }

  let presetRef: PresetRef | undefined;
  const includes: IncludeLayer[] = [];
  const rulesets = new Map<string, LoadedRuleSet>();
  for (const scope of scopes) {
    if (scope.path === scopePaths[1] && scope.file.programs !== undefined) {
      return emptyConfig(fatal ?? `pi-permission: ${scope.path}: programs belong in the global config`, warnings);
    }
    const shape = shapeError(scope.file, scope.path);
    if (shape) return emptyConfig(fatal ?? `pi-permission: ${shape}`, warnings);
    const { preset, include } = scope.file;
    if (preset !== undefined) presetRef = preset;
    if (include !== undefined) {
      // A replacement also discards any earlier changes and their references.
      if (Array.isArray(include)) includes.length = 0;
      includes.push({ path: scope.path, include });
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

  const selection = resolveSelection(presetRef, includes, rulesets, presets);
  warnings.push(...selection.warnings);

  const selected = collectRules(selection, rulesets, scopes);
  const policy = compilePolicy(selected);
  warnings.push(...selected.warnings, ...policy.warnings);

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

  fatal ??= selected.fatal;
  if (policy.warnings.length) fatal ??= `pi-permission: ${policy.warnings[0]}`;

  return {
    enabled,
    programs,
    commands: policy.commands,
    paths: policy.paths,
    facts: policy.facts,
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
