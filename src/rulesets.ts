/** Rule files: shipped defaults, user sets, and set resolution order. */

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandTilde } from "./paths";
import { checkFields, isObject } from "./validate";
import {
  SECTIONS,
  type CommandsSection,
  type DisabledRule,
  type PathRule,
  type Rule,
  type RuleFile,
  type Section,
} from "./types";

export interface Contribution {
  /** Logical name from `defaultRules` (set name or the path entry itself). */
  set: string;
  section: Section;
  rule: Rule;
  /** File the rule was loaded from, when known. */
  source?: string;
}

export interface ResolvedRules {
  deny: Rule[];
  ask: Rule[];
  allow: Rule[];
}

export interface PathContribution {
  set: string;
  rule: PathRule;
  source?: string;
}

export interface CollectedRules {
  commands: Contribution[];
  paths: PathContribution[];
}

export function defaultConfigPath(): string {
  return fileURLToPath(new URL("../policy/manifest.json", import.meta.url));
}

export function resolveRulePath(entry: string, baseDir: string): string {
  const expanded = expandTilde(entry);
  return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
}

export function readJson(path: string, warnings: string[]): RuleFile | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed)) {
      warnings.push(`${path}: expected a JSON object`);
      return undefined;
    }
    checkFields(parsed, path, warnings);
    return parsed as RuleFile;
  } catch (error) {
    warnings.push(`${path}: invalid JSON (${(error as Error).message})`);
    return undefined;
  }
}

function fromFile(
  entry: string,
  baseDir: string,
  warnings: string[],
): { commands?: CommandsSection; paths?: PathRule[]; path: string } | undefined {
  const path = resolveRulePath(entry, baseDir);
  const file = readJson(path, warnings);
  if (!file) {
    warnings.push(`rule file not found or invalid: ${path}`);
    return undefined;
  }
  if (!file.commands && !file.paths) {
    warnings.push(`${path}: expected "commands" or "paths", nothing loaded`);
    return undefined;
  }
  return { commands: file.commands, paths: file.paths, path };
}

function push(
  collected: CollectedRules,
  set: string,
  rules: { commands?: CommandsSection; paths?: PathRule[] },
  source: string | undefined,
): void {
  for (const section of SECTIONS) {
    for (const rule of rules.commands?.[section] ?? []) {
      collected.commands.push({ set, section, rule, source });
    }
  }
  for (const rule of rules.paths ?? []) collected.paths.push({ set, rule, source });
}

/**
 * Expands `defaultRules` entries into ordered contributions, appended to `collected`.
 * `name` adds a set, `-name` removes one already collected, `+name` is the same as
 * `name`, and `*.json` loads a rule file that uses the `commands` shape.
 */
export function collectContributions(
  collected: CollectedRules,
  entries: string[],
  manifest: RuleFile,
  manifestPath: string,
  warnings: string[],
): void {
  const baseDir = dirname(manifestPath);
  const drop = (set: string) => {
    collected.commands = collected.commands.filter((item) => item.set !== set);
    collected.paths = collected.paths.filter((item) => item.set !== set);
  };

  for (const raw of entries) {
    if (typeof raw !== "string" || raw.trim() === "") {
      warnings.push(`ignore empty defaultRules entry: ${JSON.stringify(raw)}`);
      continue;
    }
    const remove = raw.startsWith("-");
    const name = (remove ? raw.slice(1) : raw.replace(/^\+/, "")).trim();

    if (name.endsWith(".json")) {
      if (remove) {
        drop(name);
        continue;
      }
      const loaded = fromFile(name, baseDir, warnings);
      if (loaded) push(collected, name, loaded, loaded.path);
      continue;
    }

    if (remove) {
      drop(name);
      continue;
    }
    const ref = manifest.sets?.[name];
    if (!ref) {
      warnings.push(`unknown rule set: ${name}`);
      continue;
    }
    drop(name);
    if (typeof ref === "string") {
      const loaded = fromFile(ref, baseDir, warnings);
      if (loaded) push(collected, name, loaded, loaded.path);
      continue;
    }
    push(collected, name, { commands: ref, paths: ref.paths }, manifestPath);
  }
}

function addSource(sources: string[], source: string | undefined): void {
  if (source && !sources.includes(source)) sources.push(source);
}

/**
 * `"enabled": false` switches a rule off; anything else keeps it on.
 * A string like `"false"` is a common typo and would read as on, so it warns.
 */
function isOff(rule: { id: string; enabled?: unknown }, source: string, warnings: string[]): boolean {
  if (rule.enabled === undefined || typeof rule.enabled === "boolean") return rule.enabled === false;
  warnings.push(`${source}: rule "${rule.id}": enabled must be true or false, treating it as on`);
  return false;
}

/** Path rules: later ones win by id. `"enabled": false` removes a rule after the merge. */
export function resolvePathContributions(contributions: PathContribution[]): {
  rules: PathRule[];
  disabled: DisabledRule[];
  warnings: string[];
  sources: string[];
} {
  const warnings: string[] = [];
  const sources: string[] = [];
  const byId = new Map<string, PathRule>();
  const sourceById = new Map<string, string>();
  /** Ids that had a real definition, so a disable with no rule behind it can be reported. */
  const declared = new Set<string>();

  for (const contribution of contributions) {
    addSource(sources, contribution.source);
    const id = contribution.rule?.id;
    if (!id) {
      warnings.push(`ignore rule without id from ${contribution.set}`);
      continue;
    }
    const source = contribution.source ?? contribution.set;
    const off = isOff(contribution.rule, source, warnings);
    if (!off) declared.add(id);
    byId.set(id, off ? contribution.rule : { ...contribution.rule, enabled: true });
    sourceById.set(id, source);
  }

  const rules: PathRule[] = [];
  const disabled: DisabledRule[] = [];
  for (const [id, rule] of byId) {
    if (rule.enabled !== false) {
      rules.push(rule);
      continue;
    }
    const source = sourceById.get(id) ?? id;
    disabled.push({ id, source });
    if (!declared.has(id)) warnings.push(`${source}: enabled:false rule "${id}" matches no rule`);
  }

  return { rules, disabled, warnings, sources };
}

/** Command rules: later ones win by id, across sections. `"enabled": false` drops one. */
export function resolveContributions(contributions: Contribution[]): {
  rules: ResolvedRules;
  disabled: DisabledRule[];
  warnings: string[];
  sources: string[];
} {
  const warnings: string[] = [];
  const sources: string[] = [];
  const byId = new Map<string, { section: Section; rule: Rule; source: string }>();
  /** Ids that were ever a deny rule, so a moved safety floor is reported once, on the final state. */
  const everDeny = new Set<string>();
  /** Ids that had a real definition, so a disable with no rule behind it can be reported. */
  const declared = new Set<string>();

  for (const contribution of contributions) {
    addSource(sources, contribution.source);
    const id = contribution.rule?.id;
    if (!id) {
      warnings.push(`ignore rule without id from ${contribution.set}`);
      continue;
    }
    const source = contribution.source ?? contribution.set;
    const off = isOff(contribution.rule, source, warnings);
    if (!off) {
      declared.add(id);
      if (contribution.section === "deny") everDeny.add(id);
    }
    byId.set(id, {
      section: contribution.section,
      rule: off ? contribution.rule : { ...contribution.rule, enabled: true },
      source,
    });
  }

  const rules: ResolvedRules = { deny: [], ask: [], allow: [] };
  const disabled: DisabledRule[] = [];
  for (const [id, entry] of byId) {
    const wasDeny = everDeny.has(id);
    if (entry.rule.enabled === false) {
      disabled.push({ id, source: entry.source });
      if (!declared.has(id)) warnings.push(`${entry.source}: enabled:false rule "${id}" matches no rule`);
      else if (wasDeny) warnings.push(`rule ${id} disabled by ${entry.source}`);
      continue;
    }
    if (wasDeny && entry.section !== "deny") warnings.push(`rule ${id} dropped from deny by ${entry.source}`);
    rules[entry.section].push(entry.rule);
  }

  return { rules, disabled, warnings, sources };
}
