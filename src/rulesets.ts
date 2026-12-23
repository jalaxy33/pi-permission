/** Rule files: shipped defaults, user rulesets, presets, and composition. */

import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandTilde } from "./paths";
import { checkFields, isObject, ruleProblem } from "./validate";
import { RULE_KINDS, type RuleKind } from "./types";
import type {
  ActiveRuleSet,
  ConfigFile,
  IncludeRef,
  Preset,
  PresetRef,
  RuleSet,
} from "./types";

export function defaultConfigPath(): string {
  return fileURLToPath(new URL("../rules/defaults.json", import.meta.url));
}

export function resolveRulePath(entry: string, baseDir: string): string {
  const expanded = expandTilde(entry);
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
}

/** A file that exists but cannot be used. A missing file is not one of these. */
export interface ReadFailure {
  path: string;
  reason: string;
}

export function readJson(
  path: string,
  warnings: string[],
  kind: "config" | "ruleset" = "config",
  failures?: ReadFailure[],
): ConfigFile | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    // A missing file is normal; one that exists and cannot be read is not.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    const reason = `cannot be read (${(error as Error).message})`;
    warnings.push(`${path}: ${reason}`);
    failures?.push({ path, reason });
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) {
      warnings.push(`${path}: expected a JSON object`);
      failures?.push({ path, reason: "expected a JSON object" });
      return undefined;
    }
    checkFields(parsed, path, warnings, kind);
    return parsed as ConfigFile;
  } catch (error) {
    const reason = `invalid JSON (${(error as Error).message})`;
    warnings.push(`${path}: ${reason}`);
    failures?.push({ path, reason });
    return undefined;
  }
}

/** Fields only a config file may carry; a ruleset is rules and nothing else. */
const CONFIG_ONLY = [
  "programs",
  "rulesets",
  "presets",
  "preset",
  "include",
  "defaultPermission",
  "outsideCwd",
  "enabled",
  "askTimeoutMs",
] as const;

function forbiddenField(value: Record<string, unknown>): string | undefined {
  return CONFIG_ONLY.find((key) => key in value);
}

/** A ruleset must be a plain object without composition or policy settings. */
export function checkRuleSetShape(value: unknown, label: string): string | undefined {
  if (!isObject(value)) return `${label}: expected a ruleset object`;
  const forbidden = forbiddenField(value);
  if (forbidden) return `${label}: a ruleset must not contain "${forbidden}"`;
  for (const kind of RULE_KINDS) {
    if (value[kind] !== undefined && !Array.isArray(value[kind])) return `${label}: "${kind}" must be an array`;
  }
  return undefined;
}

export interface LoadedRuleSet {
  id: string;
  source?: string;
  ruleset?: RuleSet;
  error?: string;
}

export function loadRuleSetRef(
  id: string,
  ref: RuleSet | string,
  baseDir: string,
  warnings: string[],
): LoadedRuleSet {
  if (typeof ref === "string") {
    const path = resolveRulePath(ref, baseDir);
    const file = readJson(path, warnings, "ruleset");
    if (!file) return { id, source: path, error: `rule file not found or invalid: ${path}` };
    const shape = checkRuleSetShape(file, path);
    if (shape) return { id, source: path, error: shape };
    if (!file.commands && !file.paths && !file.facts) {
      return { id, source: path, error: `${path}: expected "commands", "paths" or "facts"` };
    }
    return {
      id,
      source: path,
      ruleset: { description: file.description, commands: file.commands, paths: file.paths, facts: file.facts },
    };
  }

  const shapeError = checkRuleSetShape(ref, `ruleset "${id}"`);
  if (shapeError) return { id, error: shapeError };
  return { id, ruleset: ref };
}

export interface LoadedPreset {
  id: string;
  preset: Preset;
  source: string;
}

export function loadPresets(file: ConfigFile, source: string, warnings: string[]): Map<string, LoadedPreset> {
  const presets = new Map<string, LoadedPreset>();
  if (file.presets !== undefined && !isObject(file.presets)) {
    warnings.push(`${source}: "presets" must be an object`);
    return presets;
  }
  for (const [id, preset] of Object.entries(file.presets ?? {})) {
    const valid =
      isObject(preset) &&
      typeof preset.level === "number" &&
      Array.isArray(preset.include) &&
      preset.include.every((member) => typeof member === "string");
    if (!valid) {
      warnings.push(`${source}: preset "${id}" needs a numeric level and a string list`);
      continue;
    }
    presets.set(id, { id, preset: preset as Preset, source });
  }
  return presets;
}

export interface IncludeLayer {
  path: string;
  include: NonNullable<ConfigFile["include"]>;
}

export interface SelectionEntry {
  id: string;
  /** Rule ids to drop from this ruleset. */
  remove: string[];
}

export interface Selection {
  entries: SelectionEntry[];
  preset?: { name: string; level: number };
  warnings: string[];
  fatal?: string;
}

function entryOf(ref: IncludeRef | PresetRef, label: string): { id: string; remove: string[] } | string {
  if (typeof ref === "string") return ref.trim() ? { id: ref, remove: [] } : `${label}: empty id`;
  if (!isObject(ref) || typeof ref.id !== "string" || !ref.id) return `${label}: expected an id`;
  if (ref.remove !== undefined) {
    if (!Array.isArray(ref.remove) || !ref.remove.every((value) => typeof value === "string")) {
      return `${label}: remove must be a list of rule ids`;
    }
  }
  return { id: ref.id, remove: (ref.remove as string[] | undefined) ?? [] };
}

/** Compose extras separately so removing one cannot delete a preset member. */
export function resolveSelection(
  presetRef: PresetRef | undefined,
  includes: IncludeLayer[],
  rulesets: Map<string, LoadedRuleSet>,
  presets: Map<string, LoadedPreset>,
): Selection {
  const warnings: string[] = [];
  let fatal: string | undefined;
  const entries = new Map<string, SelectionEntry>();

  const presetName = presetRef === undefined ? undefined : typeof presetRef === "string" ? presetRef : presetRef.id;
  const preset = presetName === undefined ? undefined : presets.get(presetName);
  if (presetName !== undefined && !preset) {
    fatal = `pi-permission: unknown preset "${presetName}"`;
  } else if (preset) {
    const ref = entryOf(presetRef!, `preset "${preset.id}"`);
    if (typeof ref === "string") {
      fatal = ref;
    } else {
      const drop = new Set(ref.remove);
      for (const member of preset.preset.include) {
        if (drop.has(member)) continue;
        if (!rulesets.has(member)) {
          fatal = `pi-permission: preset "${preset.id}" includes unknown ruleset "${member}"`;
          continue;
        }
        entries.set(member, { id: member, remove: [] });
      }
      for (const member of drop) {
        if (!preset.preset.include.includes(member)) {
          warnings.push(`${preset.source}: preset "${preset.id}": remove "${member}" matches no ruleset`);
        }
      }
    }
  }

  const extras = new Map<string, SelectionEntry>();
  for (const { path, include } of includes) {
    const list = Array.isArray(include);
    const add = list ? include : include.add ?? [];
    const seen = new Set<string>();
    const label = list ? "include" : "include.add";
    for (const [index, raw] of add.entries()) {
      const ref = entryOf(raw, `${path}: ${label}[${index}]`);
      if (typeof ref === "string") {
        fatal ??= `pi-permission: ${ref}`;
        continue;
      }
      if (seen.has(ref.id)) {
        fatal ??= `pi-permission: ${path}: ruleset "${ref.id}" is listed twice in ${label}`;
        continue;
      }
      seen.add(ref.id);
      extras.set(ref.id, ref);
    }
    if (list) continue;
    for (const id of new Set(include.remove)) {
      if (seen.has(id)) {
        fatal ??= `pi-permission: ${path}: ruleset "${id}" is in both include.add and include.remove`;
      } else if (!extras.delete(id)) {
        warnings.push(`${path}: include.remove "${id}" matches no extra ruleset`);
      }
    }
  }
  for (const [id, ref] of extras) {
    if (!rulesets.has(id)) {
      fatal ??= `pi-permission: unknown ruleset "${id}"`;
      continue;
    }
    entries.set(id, ref);
  }

  return {
    entries: [...entries.values()],
    preset: preset ? { name: preset.id, level: preset.preset.level } : undefined,
    warnings,
    fatal,
  };
}

type RuleLists = Required<Pick<RuleSet, RuleKind>>;

export function collectRules(
  selection: Selection,
  rulesets: Map<string, LoadedRuleSet>,
  scopes: Array<{ path: string; file: ConfigFile }>,
) {
  const warnings: string[] = [];
  const active: ActiveRuleSet[] = [];
  const selected: RuleLists = { commands: [], paths: [], facts: [] };
  const owners = new Map<string, string>();
  let fatal = selection.fatal;

  // A single id names a single rule in a file, including for include.remove.
  function collect<K extends RuleKind>(
    kind: K,
    file: RuleSet,
    label: string,
    ids: Set<string>,
    accept: (rule: RuleLists[K][number]) => void,
  ) {
    const list = file[kind];
    if (list === undefined) return;
    if (!Array.isArray(list)) {
      fatal ??= `pi-permission: ${label}: "${kind}" must be an array`;
      return;
    }
    for (const rule of list) {
      const problem = ruleProblem(kind, rule);
      if (problem) {
        fatal ??= `pi-permission: ${label}: ${problem}`;
        continue;
      }
      if (ids.has(rule.id)) {
        fatal ??= `pi-permission: ${label} defines rule "${rule.id}" twice`;
        continue;
      }
      ids.add(rule.id);
      accept(rule);
    }
  }

  for (const entry of selection.entries) {
    const loaded = rulesets.get(entry.id);
    if (!loaded?.ruleset || loaded.error) {
      fatal ??= `pi-permission: ${loaded?.error ?? `unknown ruleset "${entry.id}"`}`;
      continue;
    }
    const file = loaded.ruleset;
    const detail: ActiveRuleSet = {
      id: entry.id, source: loaded.source, rules: 0, paths: 0, facts: 0, removed: [],
    };
    const ids = new Set<string>();
    const remove = new Set(entry.remove);
    const append = <K extends RuleKind>(kind: K, list: RuleLists[K][number][]) => {
      collect(kind, file, `ruleset "${entry.id}"`, ids, (rule) => {
        if (remove.has(rule.id)) {
          detail.removed.push(rule.id);
          return;
        }
        const owner = owners.get(rule.id);
        if (owner) {
          fatal ??= `pi-permission: rule "${rule.id}" is defined by both "${owner}" and "${entry.id}"`;
          return;
        }
        owners.set(rule.id, entry.id);
        list.push(rule);
        if (kind === "commands") detail.rules++;
        else if (kind === "facts") detail.facts++;
        else detail.paths++;
      });
    };
    append("commands", selected.commands);
    append("facts", selected.facts);
    append("paths", selected.paths);
    for (const id of remove) {
      if (!ids.has(id)) warnings.push(`ruleset "${entry.id}": remove "${id}" matches no rule`);
    }
    active.push(detail);
  }

  const files = scopes.map((scope) => ({ ...scope, ids: new Set<string>() }));
  function override<K extends RuleKind>(kind: K, bundled: RuleLists[K][number][]) {
    const local = new Map<string, { rule: RuleLists[K][number]; path: string }>();
    for (const { file, path, ids } of files) {
      collect(kind, file, path, ids, (rule) => local.set(rule.id, { rule, path }));
    }
    const result: RuleLists[K][number][] = [];
    for (const rule of bundled) {
      const replacement = local.get(rule.id);
      if (!replacement) {
        result.push(rule);
        continue;
      }
      if (rule.action === "deny" && replacement.rule.action !== "deny") {
        const prefix = kind === "facts" ? "fact " : kind === "paths" ? "path " : "";
        warnings.push(`${prefix}rule "${rule.id}" dropped from deny by ${replacement.path}`);
      }
      // Command overrides follow the other bundled commands, as in the trace.
      if (kind !== "commands") {
        result.push(replacement.rule);
        local.delete(rule.id);
      }
    }
    for (const { rule } of local.values()) result.push(rule);
    return result;
  }
  const commands = override("commands", selected.commands);
  const facts = override("facts", selected.facts);
  const paths = override("paths", selected.paths);
  return { commands, facts, paths, active, warnings, fatal };
}
