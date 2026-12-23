import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { compilePolicy } from "../src/config";
import { loadPrograms, type Programs } from "../src/shell/programs";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { createPathResolver, matchPath } from "../src/paths";
import { defaultConfigPath, loadRuleSetRef, readJson } from "../src/rulesets";
import { RULE_KINDS, type RuleKind } from "../src/types";
import type { CommandCondition, CommandDeclaration, ConfigFile, FactExample, MatchResult, PathExample, RuleSet } from "../src/types";
import { exampleProblem, ruleProblem } from "../src/validate";

type Input = FactExample | PathExample;

interface ConditionReport {
  fields: number;
  members: number;
  gaps: string[];
  unchanged: string[];
}

interface RuleReport {
  kind: RuleKind;
  id: string;
  action: string;
  problem?: string;
  conditions?: ConditionReport;
  cases: { input: Input; expected: MatchResult; actual: MatchResult }[];
}

interface SetReport {
  name: string;
  rules: RuleReport[];
}

interface Filter {
  programs?: Programs;
  rule?: string;
  ruleset?: string;
  conditions?: boolean;
}

// Audit a declaration in isolation. Neither a higher priority rule nor the
// caller's default permission can turn a miss into a passing example.
function check(kind: RuleKind, declaration: NonNullable<RuleSet[RuleKind]>[number], cwd: string, programs: Programs): RuleReport {
  const report: RuleReport = { kind, id: declaration?.id, action: declaration?.action, cases: [] };
  const problem = ruleProblem(kind, declaration) ?? exampleProblem(kind, declaration.examples);
  if (problem) return { ...report, problem };
  const policy = compilePolicy({ [kind]: [declaration] });
  if (policy.warnings.length) return { ...report, problem: policy.warnings.join("; ") };

  const resolvePath = createPathResolver(cwd);
  function observe(input: Input): MatchResult {
    if (typeof input === "object" && "op" in input) {
      return matchPath(policy.paths, resolvePath(input.path), input.op).length ? "match" : "noMatch";
    }
    if (kind === "commands" && typeof input === "string") {
      let result: MatchResult = "noMatch";
      decide(input, policy.commands, "allow", {
        cwd, programs,
        observeMatch: (_, state) => {
          if (state === "match" || result === "noMatch") result = state;
        },
      });
      return result;
    }

    // Only the fact under test can produce a rule trace. Never read scripts
    // named by examples, or let the host's files decide whether code is opaque.
    const { tool, command } = typeof input === "string" ? { tool: "bash", command: input } : input;
    let found = false;
    evaluate({
      ...policy, programs,
      enabled: { commands: true, paths: true },
      defaultPermission: { commands: "allow", paths: "allow" },
      outside: { mode: "allow", allow: [] },
      askTimeoutMs: 0, rulesets: [], sources: [],
    }, tool, { command }, cwd, ({ source }) => {
      if (source.kind === "rule" && source.id === declaration.id) found = true;
    }, { readScript: () => undefined, isScriptFile: () => false });
    return found ? "match" : "noMatch";
  }

  for (const [expected, inputs] of Object.entries(declaration.examples)) {
    for (const input of inputs) {
      report.cases.push({ input, expected: expected as MatchResult, actual: observe(input) });
    }
  }
  return report;
}

// Hold the examples fixed and change only the selector. A failed baseline
// or invalid mutation is not evidence that a condition makes a difference.
function checkConditions(rule: CommandDeclaration, cwd: string, programs: Programs): ConditionReport {
  const result: ConditionReport = { fields: 0, members: 0, gaps: [], unchanged: [] };
  function agrees(when: CommandCondition) {
    const trial = check("commands", { ...rule, when }, cwd, programs);
    if (trial.problem) throw new Error(`${rule.id}: ${trial.problem}`);
    return !failed(trial);
  }

  for (const key of Object.keys(rule.when) as (keyof CommandCondition)[]) {
    if (key !== "program") {
      const when = { ...rule.when };
      delete when[key];
      if (key === "argvRegex") delete when.ignoreArgRegex;
      result.fields++;
      if (agrees(when)) result.gaps.push(key);
    }

    const values = rule.when[key];
    if (!Array.isArray(values) || values.length < 2) continue;
    // Some program and flag spellings are aliases after parsing. Report
    // those for review instead of demanding examples that separate them.
    const required = ["subcommand", "args", "unlessPrefix", "allFlags"].includes(key);
    for (const [i, value] of values.entries()) {
      result.members++;
      const remaining = values.filter((_, j) => j !== i);
      if (agrees({ ...rule.when, [key]: remaining })) {
        const list = required ? result.gaps : result.unchanged;
        list.push(`${key} ${JSON.stringify(value)}`);
      }
    }
  }
  return result;
}

export function auditSet(name: string, file: ConfigFile, cwd: string, filter: Filter = {}): SetReport {
  // Isolate permission rules, not the syntax needed to evaluate their examples.
  const programs = filter.programs ?? loadPrograms(file.programs);
  const rules: RuleReport[] = [];
  const ids = new Set<string>();
  for (const kind of RULE_KINDS) {
    const list = file[kind] ?? [];
    if (!Array.isArray(list)) throw new Error(`${name}: ${kind} must be an array`);
    for (const rule of list) {
      if (filter.rule && rule?.id !== filter.rule) continue;
      const report = check(kind, rule, cwd, programs);
      if (ids.has(report.id)) report.problem = "duplicate rule id";
      ids.add(report.id);
      if (filter.conditions && kind === "commands" && !failed(report)) {
        report.conditions = checkConditions(rule as CommandDeclaration, cwd, programs);
      }
      rules.push(report);
    }
  }
  return { name, rules };
}

export function audit(file = defaultConfigPath(), filter: Filter = {}): SetReport[] {
  const warnings: string[] = [];
  const index = readJson(file, warnings);
  if (!index) throw new Error(warnings.join("; ") || `Cannot read ${file}`);
  const reports: SetReport[] = [];
  const programs = filter.programs ?? loadPrograms(index.programs);
  const add = (name: string, set: RuleSet) => {
    const report = auditSet(name, set, process.cwd(), { ...filter, programs });
    if (report.rules.length) reports.push(report);
    else if (!filter.rule) throw new Error(`${name}: no rules`);
  };
  const name = basename(file, ".json");
  if ((!filter.ruleset || filter.ruleset === name) && RULE_KINDS.some((kind) => kind in index)) add(name, index);
  for (const [id, ref] of Object.entries(index.rulesets ?? {})) {
    if (filter.ruleset && id !== filter.ruleset) continue;
    const loaded = loadRuleSetRef(id, ref, dirname(file), warnings);
    if (!loaded.ruleset) throw new Error(loaded.error);
    add(id, loaded.ruleset);
  }
  if (!reports.length) throw new Error("No matching declarations");
  return reports;
}

export function failed(rule: RuleReport): boolean {
  return !!rule.problem || !!rule.conditions?.gaps.length || rule.cases.some(({ expected, actual }) => expected !== actual);
}

function print(reports: SetReport[], onlyFailed: boolean) {
  let total = 0, failures = 0, cases = 0;
  let fields = 0, members = 0, gaps = 0, unchanged = 0;
  for (const { name, rules } of reports) {
    const count = rules.filter(failed).length;
    total += rules.length;
    failures += count;
    if (!onlyFailed || count) console.log(`${name}: ${rules.length - count}/${rules.length} passed`);
    for (const rule of rules) {
      cases += rule.cases.length;
      if (rule.conditions) {
        fields += rule.conditions.fields;
        members += rule.conditions.members;
        gaps += rule.conditions.gaps.length;
        unchanged += rule.conditions.unchanged.length;
      }
      if (onlyFailed && !failed(rule)) continue;
      console.log(`  ${failed(rule) ? "FAIL" : "PASS"} ${rule.id} (${rule.action}, ${rule.cases.length} cases)`);
      if (rule.problem) console.log("    " + rule.problem);
      for (const gap of rule.conditions?.gaps ?? []) console.log(`    No example distinguishes removing ${gap}`);
      for (const note of rule.conditions?.unchanged ?? []) console.log(`    Review: unchanged without ${note}`);
      for (const { input, expected, actual } of rule.cases) {
        if (actual !== expected) console.log(`    ${JSON.stringify(input)}: expected ${expected}, got ${actual}`);
      }
    }
  }
  if (fields || members) {
    console.log(`Conditions: ${fields} fields, ${members} members; ${gaps} gaps, ${unchanged} unchanged alternatives for review`);
  }
  console.log(`Sets: ${reports.length}  Rules: ${total}  Cases: ${cases}  Failed rules: ${failures}`);
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      file: { type: "string" }, ruleset: { type: "string" }, rule: { type: "string" },
      conditions: { type: "boolean" }, failed: { type: "boolean" }, json: { type: "boolean" },
    } });
    const reports = audit(values.file ? resolve(values.file) : undefined, values);
    if (values.json) {
      const output = reports.map(({ name, rules }) => ({
        name,
        passed: rules.filter((rule) => !failed(rule)).length,
        total: rules.length,
        rules: rules.filter((rule) => !values.failed || failed(rule)).map((rule) => ({ ...rule, passed: !failed(rule) })),
      }));
      console.log(JSON.stringify(output, null, 2));
    } else print(reports, !!values.failed);
    if (reports.some((r) => r.rules.some(failed))) process.exitCode = 1;
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
