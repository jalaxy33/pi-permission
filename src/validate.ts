import { SECTIONS } from "./types";

/**
 * Field names the loader reads. The lists mirror schema.json;
 * test/schema.test.ts compares both sides.
 */
export const FIELDS = {
  config: [
    "$schema",
    "description",
    "rulesets",
    "presets",
    "preset",
    "include",
    "defaultPermission",
    "outsideCwd",
    "askTimeoutMs",
    "enabled",
    "commands",
    "paths",
    "facts",
  ],
  ruleset: ["$schema", "description", "commands", "paths", "facts"],
  preset: ["description", "level", "include"],
  includeEntry: ["id", "remove"],
  defaults: ["commands", "paths"],
  enabled: ["commands", "paths"],
  outside: ["mode", "allowPaths"],
  commands: SECTIONS,
  rule: [
    "id",
    "program",
    "args",
    "subcommand",
    "anyFlag",
    "allFlags",
    "unlessFlag",
    "positionalCount",
    "argvRegex",
    "reason",
    "instead",
    "terminate",
  ],
  facts: ["deny", "ask"],
  factRule: ["id", "fact", "reason", "instead"],
  pathRule: ["id", "patterns", "except", "action", "ops", "onlyIfExists", "message"],
} as const;

export type ConfigKind = "config" | "ruleset";

type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reportUnknown(
  value: unknown,
  allowed: readonly string[],
  path: string,
  label: string,
  warnings: string[],
): void {
  if (!isObject(value)) return;
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    warnings.push(`${path}: unknown field "${label ? `${label}.` : ""}${key}"`);
  }
}

function checkList(
  value: unknown,
  allowed: readonly string[],
  path: string,
  label: string,
  warnings: string[],
): void {
  if (!Array.isArray(value)) return;
  value.forEach((item, index) => reportUnknown(item, allowed, path, `${label}[${index}]`, warnings));
}

function checkCommands(value: unknown, path: string, label: string, warnings: string[]): void {
  if (!isObject(value)) return;
  reportUnknown(value, FIELDS.commands, path, label, warnings);
  for (const section of SECTIONS) {
    checkList(value[section], FIELDS.rule, path, `${label}.${section}`, warnings);
  }
}

function checkFacts(value: unknown, path: string, label: string, warnings: string[]): void {
  if (!isObject(value)) return;
  reportUnknown(value, FIELDS.facts, path, label, warnings);
  for (const section of FIELDS.facts) {
    checkList(value[section], FIELDS.factRule, path, `${label}.${section}`, warnings);
  }
}

function checkRuleSet(value: unknown, path: string, label: string, warnings: string[]): void {
  if (!isObject(value)) return;
  reportUnknown(value, FIELDS.ruleset, path, label, warnings);
  checkCommands(value.commands, path, `${label}.commands`, warnings);
  checkFacts(value.facts, path, `${label}.facts`, warnings);
  checkList(value.paths, FIELDS.pathRule, path, `${label}.paths`, warnings);
}

function checkEntry(value: unknown, path: string, label: string, warnings: string[]): void {
  if (typeof value === "string") return;
  reportUnknown(value, FIELDS.includeEntry, path, label, warnings);
}

/** Warns once per field name the loader would silently drop. */
export function checkFields(
  file: unknown,
  path: string,
  warnings: string[],
  kind: ConfigKind = "config",
): void {
  if (!isObject(file)) return;

  reportUnknown(file, kind === "config" ? FIELDS.config : FIELDS.ruleset, path, "", warnings);
  if (kind === "ruleset") {
    checkCommands(file.commands, path, "commands", warnings);
    checkFacts(file.facts, path, "facts", warnings);
    checkList(file.paths, FIELDS.pathRule, path, "paths", warnings);
    return;
  }

  reportUnknown(file.enabled, FIELDS.enabled, path, "enabled", warnings);
  reportUnknown(file.outsideCwd, FIELDS.outside, path, "outsideCwd", warnings);
  reportUnknown(file.defaultPermission, FIELDS.defaults, path, "defaultPermission", warnings);

  checkCommands(file.commands, path, "commands", warnings);
  checkFacts(file.facts, path, "facts", warnings);
  checkList(file.paths, FIELDS.pathRule, path, "paths", warnings);

  if (isObject(file.rulesets)) {
    for (const [name, value] of Object.entries(file.rulesets)) {
      if (typeof value === "string") continue;
      checkRuleSet(value, path, `rulesets.${name}`, warnings);
    }
  }

  if (isObject(file.presets)) {
    for (const [name, value] of Object.entries(file.presets)) {
      reportUnknown(value, FIELDS.preset, path, `presets.${name}`, warnings);
    }
  }

  checkEntry(file.preset, path, "preset", warnings);
  if (Array.isArray(file.include)) {
    file.include.forEach((entry, index) => checkEntry(entry, path, `include[${index}]`, warnings));
  }
}
