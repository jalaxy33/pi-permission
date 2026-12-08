/** Rule files: shipped defaults, user rulesets, presets, and composition. */

import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandTilde } from "./paths";
import { checkFields, isObject } from "./validate";
import {
  FACT_SECTIONS,
  FACT_SELECTORS,
  SECTIONS,
  type ActiveRuleSet,
  type ConfigFile,
  type FactRule,
  type FactSection,
  type IncludeRef,
  type PathRule,
  type Preset,
  type PresetRef,
  type Rule,
  type RuleSet,
  type Section,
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
  if (value.commands !== undefined && !isObject(value.commands)) return `${label}: "commands" must be an object`;
  if (value.paths !== undefined && !Array.isArray(value.paths)) return `${label}: "paths" must be an array`;
  if (value.facts !== undefined && !isObject(value.facts)) return `${label}: "facts" must be an object`;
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
    const shape = checkRuleSetShape({ commands: file.commands, paths: file.paths, facts: file.facts }, path);
    if (shape) return { id, source: path, error: shape };
    const forbidden = forbiddenField(file as unknown as Record<string, unknown>);
    if (forbidden) return { id, source: path, error: `${path}: a ruleset must not contain "${forbidden}"` };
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

/**
 * Expands the active preset and include list into an ordered set of rulesets.
 * Duplicate ids inside the include list are an error: the list is a set.
 */
export function resolveSelection(
  presetRef: PresetRef | undefined,
  includeList: IncludeRef[],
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

  const seen = new Set<string>();
  for (const [index, raw] of includeList.entries()) {
    const ref = entryOf(raw, `include[${index}]`);
    if (typeof ref === "string") {
      fatal ??= `pi-permission: ${ref}`;
      continue;
    }
    if (!rulesets.has(ref.id)) {
      fatal ??= `pi-permission: unknown ruleset "${ref.id}"`;
      continue;
    }
    if (seen.has(ref.id)) {
      fatal ??= `pi-permission: ruleset "${ref.id}" is listed twice in include`;
      continue;
    }
    seen.add(ref.id);
    entries.set(ref.id, ref);
  }

  return {
    entries: [...entries.values()],
    preset: preset ? { name: preset.id, level: preset.preset.level } : undefined,
    warnings,
    fatal,
  };
}

export interface CommandContribution {
  ruleset: string;
  section: Section;
  rule: Rule;
  source?: string;
}

export interface PathContribution {
  ruleset: string;
  rule: PathRule;
  source?: string;
}

export interface FactContribution {
  ruleset: string;
  section: FactSection;
  rule: FactRule;
  source?: string;
}

export interface SelectedRules {
  commands: CommandContribution[];
  paths: PathContribution[];
  facts: FactContribution[];
  active: ActiveRuleSet[];
  warnings: string[];
  fatal?: string;
}

function ruleList(ruleset: RuleSet): Array<{ section: Section; rule: Rule }> {
  const out: Array<{ section: Section; rule: Rule }> = [];
  for (const section of SECTIONS) {
    const list = ruleset.commands?.[section];
    if (!Array.isArray(list)) continue;
    for (const rule of list) out.push({ section, rule });
  }
  return out;
}

function factList(ruleset: RuleSet): Array<{ section: FactSection; rule: FactRule }> {
  const out: Array<{ section: FactSection; rule: FactRule }> = [];
  for (const section of FACT_SECTIONS) {
    const list = ruleset.facts?.[section];
    if (!Array.isArray(list)) continue;
    for (const rule of list) out.push({ section, rule });
  }
  return out;
}

/** A fact rule the loader cannot use. Silently dropping one would loosen the gate. */
function factProblem(rule: FactRule): string | undefined {
  if (!rule || typeof rule !== "object" || typeof rule.id !== "string" || rule.id === "") {
    return "a fact rule needs an id";
  }
  if (!FACT_SELECTORS.includes(rule.fact as never)) {
    return `fact rule "${rule.id}": unknown fact "${String(rule.fact)}"`;
  }
  return undefined;
}

/**
 * Collects the rules of every selected ruleset, applying each entry's removals.
 * A rule id shared by two selected rulesets is an error: composition never
 * relies on load order to pick a winner.
 */
export function collectSelected(
  selection: Selection,
  rulesets: Map<string, LoadedRuleSet>,
): SelectedRules {
  const commands: CommandContribution[] = [];
  const paths: PathContribution[] = [];
  const facts: FactContribution[] = [];
  const active: ActiveRuleSet[] = [];
  const warnings: string[] = [];
  let fatal: string | undefined = selection.fatal;
  const commandOwner = new Map<string, string>();
  const pathOwner = new Map<string, string>();
  const factOwner = new Map<string, string>();

  for (const entry of selection.entries) {
    const loaded = rulesets.get(entry.id);
    if (!loaded) {
      fatal ??= `pi-permission: unknown ruleset "${entry.id}"`;
      continue;
    }
    if (loaded.error || !loaded.ruleset) {
      fatal ??= `pi-permission: ${loaded.error ?? `ruleset "${entry.id}" is empty`}`;
      continue;
    }

    const remove = new Set(entry.remove);
    const seen = new Set<string>();
    const removed = new Set<string>();
    const contributed: CommandContribution[] = [];
    const contributedPaths: PathContribution[] = [];
    const contributedFacts: FactContribution[] = [];

    for (const { section, rule } of ruleList(loaded.ruleset)) {
      if (!rule?.id) {
        warnings.push(`ruleset "${entry.id}": ignore rule without id`);
        continue;
      }
      if (seen.has(rule.id)) {
        fatal ??= `pi-permission: ruleset "${entry.id}" defines rule "${rule.id}" twice`;
        continue;
      }
      seen.add(rule.id);
      if (remove.has(rule.id)) {
        removed.add(rule.id);
        continue;
      }
      const owner = commandOwner.get(rule.id);
      if (owner) {
        fatal ??= `pi-permission: rule "${rule.id}" is defined by both "${owner}" and "${entry.id}"`;
        continue;
      }
      commandOwner.set(rule.id, entry.id);
      contributed.push({ ruleset: entry.id, section, rule, source: loaded.source });
    }

    for (const { section, rule } of factList(loaded.ruleset)) {
      const problem = factProblem(rule);
      if (problem) {
        fatal ??= `pi-permission: ruleset "${entry.id}": ${problem}`;
        continue;
      }
      if (seen.has(rule.id)) {
        fatal ??= `pi-permission: ruleset "${entry.id}" defines rule "${rule.id}" twice`;
        continue;
      }
      seen.add(rule.id);
      if (remove.has(rule.id)) {
        removed.add(rule.id);
        continue;
      }
      const owner = factOwner.get(rule.id);
      if (owner) {
        fatal ??= `pi-permission: rule "${rule.id}" is defined by both "${owner}" and "${entry.id}"`;
        continue;
      }
      factOwner.set(rule.id, entry.id);
      contributedFacts.push({ ruleset: entry.id, section, rule, source: loaded.source });
    }

    const pathList = Array.isArray(loaded.ruleset.paths) ? loaded.ruleset.paths : [];
    for (const rule of pathList) {
      if (!rule?.id) {
        warnings.push(`ruleset "${entry.id}": ignore path rule without id`);
        continue;
      }
      if (seen.has(rule.id)) {
        fatal ??= `pi-permission: ruleset "${entry.id}" defines rule "${rule.id}" twice`;
        continue;
      }
      seen.add(rule.id);
      if (remove.has(rule.id)) {
        removed.add(rule.id);
        continue;
      }
      const owner = pathOwner.get(rule.id);
      if (owner) {
        fatal ??= `pi-permission: path rule "${rule.id}" is defined by both "${owner}" and "${entry.id}"`;
        continue;
      }
      pathOwner.set(rule.id, entry.id);
      contributedPaths.push({ ruleset: entry.id, rule, source: loaded.source });
    }

    for (const id of remove) {
      if (!seen.has(id)) warnings.push(`ruleset "${entry.id}": remove "${id}" matches no rule`);
    }

    commands.push(...contributed);
    paths.push(...contributedPaths);
    facts.push(...contributedFacts);
    active.push({
      id: entry.id,
      source: loaded.source,
      rules: contributed.length,
      paths: contributedPaths.length,
      facts: contributedFacts.length,
      removed: [...removed],
    });
  }

  return { commands, paths, facts, active, warnings, fatal };
}

export interface OwnRules {
  commands: Map<string, CommandContribution>;
  paths: Map<string, PathContribution>;
  facts: Map<string, FactContribution>;
  warnings: string[];
  fatal?: string;
}

/** Rules written in config files. Later files win by id; duplicates in one file are errors. */
export function collectOwn(scopes: Array<{ path: string; file: ConfigFile }>): OwnRules {
  const commands = new Map<string, CommandContribution>();
  const paths = new Map<string, PathContribution>();
  const facts = new Map<string, FactContribution>();
  const warnings: string[] = [];
  let fatal: string | undefined;

  for (const scope of scopes) {
    const local = new Set<string>();
    for (const { section, rule } of ruleList(scope.file)) {
      if (!rule?.id) {
        warnings.push(`${scope.path}: ignore rule without id`);
        continue;
      }
      if (local.has(`rule:${rule.id}`)) {
        fatal ??= `pi-permission: ${scope.path} defines rule "${rule.id}" twice`;
        continue;
      }
      local.add(`rule:${rule.id}`);
      commands.set(rule.id, { ruleset: scope.path, section, rule, source: scope.path });
    }
    for (const { section, rule } of factList(scope.file)) {
      const problem = factProblem(rule);
      if (problem) {
        fatal ??= `pi-permission: ${scope.path}: ${problem}`;
        continue;
      }
      if (local.has(`rule:${rule.id}`)) {
        fatal ??= `pi-permission: ${scope.path} defines rule "${rule.id}" twice`;
        continue;
      }
      local.add(`rule:${rule.id}`);
      facts.set(rule.id, { ruleset: scope.path, section, rule, source: scope.path });
    }

    const pathList = Array.isArray(scope.file.paths) ? scope.file.paths : [];
    for (const rule of pathList) {
      if (!rule?.id) {
        warnings.push(`${scope.path}: ignore path rule without id`);
        continue;
      }
      if (local.has(`path:${rule.id}`)) {
        fatal ??= `pi-permission: ${scope.path} defines path rule "${rule.id}" twice`;
        continue;
      }
      local.add(`path:${rule.id}`);
      paths.set(rule.id, { ruleset: scope.path, rule, source: scope.path });
    }
  }

  return { commands, paths, facts, warnings, fatal };
}

export interface MergedRules {
  commands: { deny: Rule[]; ask: Rule[]; allow: Rule[] };
  paths: PathRule[];
  facts: { deny: FactRule[]; ask: FactRule[] };
  warnings: string[];
}

/**
 * Config rules override selected rulesets by id (a more specific layer wins).
 * A selected deny rule that a config turns into ask or allow is reported.
 */
export function mergeRules(selected: SelectedRules, own: OwnRules): MergedRules {
  const warnings: string[] = [];
  const commands: MergedRules["commands"] = { deny: [], ask: [], allow: [] };
  const bundled = new Map<string, CommandContribution>();
  for (const contribution of selected.commands) bundled.set(contribution.rule.id, contribution);

  for (const contribution of selected.commands) {
    if (own.commands.has(contribution.rule.id)) continue;
    commands[contribution.section].push(contribution.rule);
  }

  for (const [id, entry] of own.commands) {
    const previous = bundled.get(id);
    if (previous && previous.section === "deny" && entry.section !== "deny") {
      warnings.push(`rule "${id}" dropped from deny by ${entry.source}`);
    }
    commands[entry.section].push(entry.rule);
  }

  const pathIds = new Set(selected.paths.map((contribution) => contribution.rule.id));
  const paths = selected.paths.map((contribution) => own.paths.get(contribution.rule.id)?.rule ?? contribution.rule);
  for (const [id, entry] of own.paths) if (!pathIds.has(id)) paths.push(entry.rule);

  const facts: MergedRules["facts"] = { deny: [], ask: [] };
  const bundledFacts = new Map(selected.facts.map((contribution) => [contribution.rule.id, contribution]));
  for (const contribution of selected.facts) {
    const own_ = own.facts.get(contribution.rule.id);
    const rule = own_?.rule ?? contribution.rule;
    const section = own_?.section ?? contribution.section;
    if (own_ && contribution.section === "deny" && section !== "deny") {
      warnings.push(`fact rule "${rule.id}" dropped from deny by ${own_.source ?? own_.ruleset}`);
    }
    facts[section].push(rule);
  }
  for (const [id, entry] of own.facts) if (!bundledFacts.has(id)) facts[entry.section].push(entry.rule);

  return { commands, paths, facts, warnings };
}
