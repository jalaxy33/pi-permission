import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv/dist/2020";
import { FIELDS } from "../src/validate";
import { FACT_KINDS } from "../src/types";

const root = new URL("..", import.meta.url).pathname;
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
    const keys = (value: { properties?: object }) => Object.keys(value.properties ?? {}).sort();
    expect([...FIELDS.config].sort()).toEqual(Object.keys(schema.properties).sort());
    expect([...FIELDS.enabled].sort()).toEqual(keys(schema.properties.enabled));
    expect([...FIELDS.outside].sort()).toEqual(keys(schema.$defs.outsideCwd));
    expect([...FIELDS.defaults].sort()).toEqual(keys(schema.$defs.defaultPermission));
    expect([...FIELDS.commands].sort()).toEqual(keys(schema.$defs.commandCondition));
    expect([...FIELDS.rule].sort()).toEqual(keys(schema.$defs.commandRule));
    expect([...FIELDS.paths].sort()).toEqual(keys(schema.$defs.pathCondition));
    expect([...FIELDS.pathRule].sort()).toEqual(keys(schema.$defs.pathRule));
    expect([...FIELDS.facts].sort()).toEqual(keys(schema.$defs.factCondition));
    expect([...FIELDS.factRule].sort()).toEqual(keys(schema.$defs.factRule));
    expect([...FACT_KINDS].sort()).toEqual([...(schema.$defs.factCondition.properties.fact.enum as string[])].sort());
    expect([...FIELDS.ruleset].sort()).toEqual(keys(schema.$defs.ruleSet));
    expect([...FIELDS.preset].sort()).toEqual(keys(schema.$defs.preset));
    expect([...FIELDS.includeEntry].sort()).toEqual(keys(schema.$defs.includeEntryObject));
    expect([...FIELDS.includeChanges].sort()).toEqual(keys(schema.$defs.includeChanges));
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
