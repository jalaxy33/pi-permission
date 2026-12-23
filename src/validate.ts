import { FACT_KINDS, RULE_KINDS, type RuleKind } from "./types";

const RULE_FIELDS = ["id", "when", "action", "reason", "examples"] as const;

/**
 * Field names the loader reads. The lists mirror schema.json;
 * test/schema.test.ts compares both sides.
 */
export const FIELDS = {
  config: [
    "$schema",
    "description",
    "programs",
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
  includeChanges: ["add", "remove"],
  includeEntry: ["id", "remove"],
  defaults: ["commands", "paths"],
  enabled: ["commands", "paths"],
  outside: ["mode", "allowPaths"],
  rule: [...RULE_FIELDS, "terminate"],
  factRule: RULE_FIELDS,
  pathRule: RULE_FIELDS,
  commands: [
    "program", "args", "subcommand", "unlessPrefix", "anyFlag", "allFlags", "unlessFlag",
    "unlessLeadingFlag", "unlessOnlyFlag", "unlessChildParsed", "positionalCount", "argvRegex", "ignoreArgRegex", "firstArgRegex",
  ],
  facts: ["fact"],
  paths: ["patterns", "except", "ops", "onlyIfExists"],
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

const OPS = ["read", "write", "delete"];

function present(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(present);
}

function invalidCondition(kind: RuleKind, when: Json): string | undefined {
  const fields: readonly string[] = FIELDS[kind];
  const extra = Object.keys(when).find((key) => !fields.includes(key));
  if (extra) return `unknown condition "${extra}"`;
  if (kind === "facts") {
    if (!FACT_KINDS.some((fact) => fact === when.fact)) return `unknown fact "${String(when.fact)}"`;
  } else if (kind === "paths") {
    if (!strings(when.patterns)) return "invalid patterns";
    if (when.except !== undefined && !strings(when.except)) return "invalid except";
    if (when.ops !== undefined && (!strings(when.ops) || !when.ops.every((op) => OPS.includes(op)))) return "invalid ops";
    if (when.onlyIfExists !== undefined && typeof when.onlyIfExists !== "boolean") return "invalid onlyIfExists";
  } else {
    if (!present(when.program) && !strings(when.program)) return "invalid program";
    for (const key of ["args", "anyFlag", "allFlags", "unlessFlag", "unlessLeadingFlag", "unlessOnlyFlag"]) {
      if (when[key] !== undefined && !strings(when[key])) return `invalid ${key}`;
    }
    if (when.unlessChildParsed !== undefined && typeof when.unlessChildParsed !== "boolean") return "invalid unlessChildParsed";
    const { subcommand, unlessPrefix, positionalCount, argvRegex } = when;
    if (unlessPrefix !== undefined && (!Array.isArray(unlessPrefix) || !unlessPrefix.length ||
      !unlessPrefix.every((v) => strings(v) && v.length >= 2))) return "invalid unlessPrefix";
    if (subcommand !== undefined && (!Array.isArray(subcommand) || !subcommand.length ||
      !subcommand.every((v) => present(v) || (strings(v) && v.length >= 2)))) return "invalid subcommand";
    if (positionalCount !== undefined && (!isObject(positionalCount) || !Object.keys(positionalCount).length ||
      !Object.entries(positionalCount).every(([k, v]) => (k === "min" || k === "max") &&
        typeof v === "number" && Number.isInteger(v) && v >= 0))) return "invalid positionalCount";
    if (argvRegex !== undefined && !present(argvRegex)) return "invalid argvRegex";
    if (when.firstArgRegex !== undefined && !present(when.firstArgRegex)) return "invalid firstArgRegex";
    if (when.ignoreArgRegex !== undefined && (!present(when.ignoreArgRegex) || !present(argvRegex))) {
      return "ignoreArgRegex needs a pattern and argvRegex";
    }
  }
}

/** Malformed selectors must not silently turn a narrow allow into a broad one. */
export function ruleProblem(kind: RuleKind, rule: unknown): string | undefined {
  const label = kind === "facts" ? "fact" : kind === "paths" ? "path" : "command";
  if (!isObject(rule) || !present(rule.id)) return `a ${label} rule needs an id`;
  const prefix = `${label} rule "${rule.id}":`;
  if (rule.action !== "deny" && rule.action !== "ask" && !(kind !== "facts" && rule.action === "allow")) {
    return `${prefix} invalid or missing action`;
  }
  if (rule.reason !== undefined && typeof rule.reason !== "string") return `${prefix} invalid reason`;
  if (rule.terminate !== undefined && (kind !== "commands" || typeof rule.terminate !== "boolean")) {
    return `${prefix} invalid terminate`;
  }
  const misplaced = FIELDS[kind].find((key) => key in rule);
  if (misplaced) return `${prefix} put "${misplaced}" inside when`;
  const problem = isObject(rule.when) ? invalidCondition(kind, rule.when) : "missing when";
  if (problem) return `${prefix} ${problem}`;
}

function exampleKey(kind: RuleKind, input: unknown): string | undefined {
  if (present(input) && kind !== "paths") return JSON.stringify(["bash", input]);
  if (!isObject(input) || Object.keys(input).length !== 2) return;
  if (kind === "facts" && input.tool === "powershell" && present(input.command)) {
    return JSON.stringify([input.tool, input.command]);
  }
  if (kind === "paths" && present(input.path) && present(input.op) && OPS.includes(input.op)) {
    return JSON.stringify([input.op, input.path]);
  }
}

/** A typo in an example cannot disable protection. */
export function exampleProblem(kind: RuleKind, examples: unknown): string | undefined {
  if (!isObject(examples) || !Array.isArray(examples.match) || !examples.match.length) {
    return "examples.match needs at least one input";
  }
  const seen = new Map<string, string>();
  for (const [result, inputs] of Object.entries(examples)) {
    if (result !== "match" && result !== "noMatch" && !(kind === "commands" && result === "unknown")) {
      return `unknown examples field "${result}"`;
    }
    if (!Array.isArray(inputs)) return `examples.${result} must be an array`;
    for (const input of inputs) {
      const key = exampleKey(kind, input);
      if (!key) return `invalid examples.${result} input`;
      if (seen.has(key)) return `duplicate example in ${seen.get(key)} and ${result}: ${key}`;
      seen.set(key, result);
    }
  }
}

function checkRules(file: Json, path: string, prefix: string, warnings: string[]): void {
  const missing: string[] = [];
  for (const kind of RULE_KINDS) {
    const list = file[kind];
    if (!Array.isArray(list)) continue;
    const fields = kind === "commands" ? FIELDS.rule : RULE_FIELDS;
    list.forEach((rule, i) => {
      if (!isObject(rule)) return;
      const label = `${prefix}${kind}[${i}]`;
      reportUnknown(rule, fields, path, label, warnings);
      reportUnknown(rule.when, FIELDS[kind], path, `${label}.when`, warnings);
      if (rule.examples === undefined) {
        missing.push(typeof rule.id === "string" ? rule.id : label);
        return;
      }
      const issue = exampleProblem(kind, rule.examples);
      if (issue) warnings.push(`${path}: ${label} (${rule.id}): ${issue}`);
    });
  }
  if (missing.length) warnings.push(`${path}: ${prefix}missing examples: ${missing.join(", ")}`);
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
  checkRules(file, path, "", warnings);
  if (kind === "ruleset") return;

  reportUnknown(file.enabled, FIELDS.enabled, path, "enabled", warnings);
  reportUnknown(file.outsideCwd, FIELDS.outside, path, "outsideCwd", warnings);
  reportUnknown(file.defaultPermission, FIELDS.defaults, path, "defaultPermission", warnings);

  if (isObject(file.rulesets)) {
    for (const [name, value] of Object.entries(file.rulesets)) {
      if (!isObject(value)) continue;
      reportUnknown(value, FIELDS.ruleset, path, `rulesets.${name}`, warnings);
      checkRules(value, path, `rulesets.${name}.`, warnings);
    }
  }

  if (isObject(file.presets)) {
    for (const [name, value] of Object.entries(file.presets)) {
      reportUnknown(value, FIELDS.preset, path, `presets.${name}`, warnings);
    }
  }

  reportUnknown(file.preset, FIELDS.includeEntry, path, "preset", warnings);
  if (isObject(file.include)) {
    reportUnknown(file.include, FIELDS.includeChanges, path, "include", warnings);
    checkList(file.include.add, FIELDS.includeEntry, path, "include.add", warnings);
  } else {
    checkList(file.include, FIELDS.includeEntry, path, "include", warnings);
  }
}
