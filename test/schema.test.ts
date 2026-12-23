import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv/dist/2020";
import { compilePrograms } from "../src/shell/programs";
import { FIELDS } from "../src/validate";
import { FACT_KINDS } from "../src/types";

const root = join(import.meta.dirname, "..");
const schema = JSON.parse(readFileSync(join(root, "schema.json"), "utf8"));
const ajv = new Ajv({ allErrors: true, strict: false });
const validate = ajv.compile(schema);
const validateRuleSet = ajv.compile({ ...schema, $ref: "#/$defs/ruleSet" });

describe("schema", () => {
  test("it compiles", () => {
    expect(() => ajv.compile(schema)).not.toThrow();
    expect(() => ajv.compile({ ...schema, $ref: "#/$defs/ruleSet" })).not.toThrow();
  });

  test("the shipped index validates", () => {
    const doc = JSON.parse(readFileSync(join(root, "rules", "defaults.json"), "utf8"));
    expect([validate(doc), validate.errors]).toEqual([true, null]);
  });

  test("every shipped ruleset file validates", () => {
    for (const file of readdirSync(join(root, "rules", "rulesets"))) {
      if (!file.endsWith(".json")) continue;
      const doc = JSON.parse(readFileSync(join(root, "rules", "rulesets", file), "utf8"));
      expect([file, validateRuleSet(doc), validateRuleSet.errors]).toEqual([file, true, null]);
    }
  });

  test("program syntax is independent of rulesets and does not contain actions", () => {
    const programs = JSON.parse(readFileSync(join(root, "rules", "programs.json"), "utf8"));
    expect([validate({ programs }), validate.errors]).toEqual([true, null]);
    expect(validateRuleSet({ programs })).toBe(false);
    expect(validate({ programs: [{ ...programs[0], action: "allow" }] })).toBe(false);
    expect(validate({ programs: [{ program: "tool", options: [{ names: ["-f"], role: "redd" }] }] })).toBe(false);
    expect(validate({ programs: [{ program: "tool", options: [{ names: ["-x"], role: "text", entry: true }] }] })).toBe(false);
    expect(validate({ programs: [{ program: "tool", stdin: "script", runner: "shell" }] })).toBe(false);
    expect(validate({ programs: [{ program: "tool", operands: [{ rest: "text", filesByKey: { src: "allow" } }] }] })).toBe(false);
  });

  test("execution sources and environment effects only apply to compatible option roles", () => {
    for (const option of [
      { role: "flag", entry: "keep-options" }, { role: "read", modulePath: "path" },
      { role: "value", unlessAny: ["enabled"] }, { role: "shell", repeat: "chain" },
      { role: "flag", envEffect: "unset" }, { role: "text", envEffect: "clear" },
    ]) {
      expect(validate({ programs: [{ program: "example", options: [{ names: ["-a"], ...option }] }] })).toBe(false);
    }
  });

  test("schema and loader reject invalid option and environment conditions", () => {
    for (const syntax of [
      { afterOperand: { dataIfSet: "1BAD" } },
      { runner: "shell", shellEnv: { name: "INIT", unlessEnv: "" } },
      { options: [{ names: ["--file"], role: "read", unlessEnv: "SKIP" }] },
      { options: [{ names: ["--show"], role: "inline", optional: "next", attached: true }] },
      { options: [{ names: ["--mode"], role: "value", ifValue: "wide" }] },
    ]) {
      const programs = [{ program: "example", ...syntax }];
      expect(validate({ programs })).toBe(false);
      expect(() => compilePrograms(programs)).toThrow();
    }
  });

  test("accepts a full user config", () => {
    const doc = {
      $schema: "./schema.json",
      description: "mine",
      rulesets: {
        mine: "./rules/mine.json",
        inline: { description: "x", commands: [{ id: "a", when: { program: "a" }, action: "ask", examples: { match: ["a"] } }], paths: [{ id: "p", when: { patterns: [".env"] }, action: "deny", examples: { match: [{ op: "read", path: ".env" }] } }] },
      },
      preset: { id: "cautious", remove: ["bulk-delete"] },
      include: ["mine", { id: "git-state", remove: ["git-merge"] }],
      defaultPermission: { commands: "ask", paths: "deny" },
      enabled: { commands: true, paths: true },
      commands: [{ id: "git-push", when: { program: "git", args: ["push"] }, action: "ask", reason: "x", terminate: false, examples: { match: ["git push"] } }],
      paths: [{ id: "env", when: { patterns: [".env"], except: [".env.example"], ops: ["read"] }, action: "allow", examples: { match: [{ op: "read", path: ".env" }] } }],
      outsideCwd: { mode: "ask", allowPaths: ["~/work/**"] },
      askTimeoutMs: 120_000,
    };
    expect([validate(doc), validate.errors]).toEqual([true, null]);
  });

  test("editors require examples and reject fields from another kind", () => {
    const rule = { id: "status", action: "ask", when: { program: "git" } };
    expect(validate({ commands: [rule] })).toBe(false);
    for (const examples of [{ match: [] }, { match: [" "] }, { match: ["git", "git"] }, { match: [{}] }]) {
      expect(validate({ commands: [{ ...rule, examples }] })).toBe(false);
    }
    const examples = { match: ["git"], unknown: ["$CMD"] };
    expect(validate({ commands: [{ ...rule, examples }] })).toBe(true);
    for (const when of [
      { program: "git", ignoreArgRegex: "demo" },
      { program: "git", argvRegex: "demo", ignoreArgRegex: "" },
    ]) expect(validate({ commands: [{ ...rule, when, examples }] })).toBe(false);
    for (const unlessPrefix of [[], ["git", "status"], [["git"]], [["git", ""]]]) {
      expect(validate({ commands: [{ ...rule, when: { ...rule.when, unlessPrefix }, examples }] })).toBe(false);
    }
    for (const unlessOnlyFlag of [true, "--help", [], [""]]) {
      expect(validate({ commands: [{ ...rule, when: { ...rule.when, unlessOnlyFlag }, examples }] })).toBe(false);
    }
    expect(validate({ facts: [{ ...rule, when: { fact: "program-name" }, examples }] })).toBe(false);
    expect(validate({ paths: [{ ...rule, when: { patterns: ["git"] }, examples }] })).toBe(false);
  });

  test("only config includes can modify an inherited list", () => {
    const include = { add: ["record", { id: "git-state", remove: ["git-merge"] }], remove: ["unreadable"] };
    expect(validate({ include })).toBe(true);
    expect(validate({ include: { remove: ["unreadable"] } })).toBe(true);
    expect(validate({ presets: { bad: { level: 1, include } } })).toBe(false);
    for (const invalid of [{}, { add: "record" }, { add: [{}] }, { remove: [{ id: "record" }] }, { add: [], typo: [] }]) {
      expect(validate({ include: invalid })).toBe(false);
    }
  });

  test("runtime field lists match the schema", () => {
    function check(fields: readonly string[], schema: { properties?: object }) {
      expect([...fields].sort()).toEqual(Object.keys(schema.properties ?? {}).sort());
    }
    check(FIELDS.config, schema);
    check(FIELDS.enabled, schema.properties.enabled);
    check(FIELDS.outside, schema.$defs.outsideCwd);
    check(FIELDS.defaults, schema.$defs.defaultPermission);
    check(FIELDS.commands, schema.$defs.commandCondition);
    check(FIELDS.rule, schema.$defs.commandRule);
    check(FIELDS.paths, schema.$defs.pathCondition);
    check(FIELDS.pathRule, schema.$defs.pathRule);
    check(FIELDS.facts, schema.$defs.factCondition);
    check(FIELDS.factRule, schema.$defs.factRule);
    check(FIELDS.ruleset, schema.$defs.ruleSet);
    check(FIELDS.preset, schema.$defs.preset);
    check(FIELDS.includeEntry, schema.$defs.includeEntryObject);
    check(FIELDS.includeChanges, schema.$defs.includeChanges);
    expect([...FACT_KINDS].sort()).toEqual([...schema.$defs.factCondition.properties.fact.enum].sort());
  });

  test("rejects typos and wrong values", () => {
    expect(validate({ commands: [{ id: "x", when: { progam: "git" }, action: "ask", examples: { match: ["git"] } }] })).toBe(false);
    expect(validate({ paths: [{ id: "x", when: { patterns: [".env"] }, action: "deny", protection: "deny", examples: { match: [{ op: "read", path: ".env" }] } }] })).toBe(false);
    expect(validate({ paths: [{ id: "x", when: { patterns: [".env"] }, action: "block", examples: { match: [{ op: "read", path: ".env" }] } }] })).toBe(false);
    expect(validate({ outsideCwd: { mode: "maybe" } })).toBe(false);
    expect(validate({ askTimeoutMs: 0 })).toBe(false);
    expect(validate({ askTimeoutMs: "90" })).toBe(false);
    expect(validate({ defaultPermission: { commands: "maybe" } })).toBe(false);
    expect(validate({ commands: [{ id: "x", when: { program: "git", enabled: false }, action: "ask", examples: { match: ["git"] } }] })).toBe(false);
    expect(validate({ unknownKey: true })).toBe(false);
  });

  test("a ruleset file may not carry config fields", () => {
    expect(validateRuleSet({ commands: [{ id: "x", when: { program: "x" }, action: "ask", examples: { match: ["x"] } }] })).toBe(true);
    expect(validateRuleSet({ facts: [{ id: "u", when: { fact: "program-name" }, action: "ask", examples: { match: ["\"$CMD\""] } }] })).toBe(true);
    expect(validateRuleSet({ facts: [{ id: "u", when: { fact: "nope" }, action: "ask", examples: { match: ["example"] } }] })).toBe(false);
    expect(validateRuleSet({ include: ["secrets"] })).toBe(false);
    expect(validateRuleSet({ preset: "standard" })).toBe(false);
    expect(validateRuleSet({ rulesets: { mine: "./mine.json" } })).toBe(false);
  });
});
