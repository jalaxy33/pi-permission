import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv/dist/2020";
import { FIELDS } from "../src/validate";
import { FACT_SELECTORS } from "../src/types";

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
        inline: { description: "x", commands: { ask: [{ id: "a", program: "a" }] }, paths: [{ id: "p", patterns: [".env"] }] },
      },
      preset: { id: "cautious", remove: ["bulk-delete"] },
      include: ["mine", { id: "git-local", remove: ["git-commit"] }],
      defaultPermission: { commands: "ask", paths: "deny" },
      enabled: { commands: true, paths: true },
      commands: { ask: [{ id: "git-push", program: "git", args: ["push"], reason: "x", terminate: false }] },
      paths: [{ id: "env", patterns: [".env"], except: [".env.example"], action: "allow", ops: ["read"] }],
      outsideCwd: { mode: "ask", allowPaths: ["~/work/**"] },
      askTimeoutMs: 120_000,
    };
    expect([validate(doc), validate.errors]).toEqual([true, null]);
  });

  test("runtime field lists match the schema", () => {
    const keys = (value: { properties?: object }) => Object.keys(value.properties ?? {}).sort();
    expect([...FIELDS.config].sort()).toEqual(Object.keys(schema.properties).sort());
    expect([...FIELDS.enabled].sort()).toEqual(keys(schema.properties.enabled));
    expect([...FIELDS.outside].sort()).toEqual(keys(schema.$defs.outsideCwd));
    expect([...FIELDS.defaults].sort()).toEqual(keys(schema.$defs.defaultPermission));
    expect([...FIELDS.commands].sort()).toEqual(keys(schema.$defs.commands));
    expect([...FIELDS.rule].sort()).toEqual(keys(schema.$defs.commandRule));
    expect([...FIELDS.pathRule].sort()).toEqual(keys(schema.$defs.pathRule));
    expect([...FIELDS.facts].sort()).toEqual(keys(schema.$defs.facts));
    expect([...FIELDS.factRule].sort()).toEqual(keys(schema.$defs.factRule));
    expect([...FACT_SELECTORS].sort()).toEqual([...(schema.$defs.factRule.properties.fact.enum as string[])].sort());
    expect([...FIELDS.ruleset].sort()).toEqual(keys(schema.$defs.ruleSet));
    expect([...FIELDS.preset].sort()).toEqual(keys(schema.$defs.preset));
    expect([...FIELDS.includeEntry].sort()).toEqual(keys(schema.$defs.includeEntryObject));
  });

  test("rejects typos and wrong values", () => {
    expect(validate({ commands: { ask: [{ id: "x", progam: "git" }] } })).toBe(false);
    expect(validate({ paths: [{ id: "x", patterns: [".env"], protection: "deny" }] })).toBe(false);
    expect(validate({ paths: [{ id: "x", patterns: [".env"], action: "block" }] })).toBe(false);
    expect(validate({ outsideCwd: { mode: "maybe" } })).toBe(false);
    expect(validate({ askTimeoutMs: 0 })).toBe(false);
    expect(validate({ askTimeoutMs: "90" })).toBe(false);
    expect(validate({ defaultPermission: { commands: "maybe" } })).toBe(false);
    expect(validate({ commands: { ask: [{ id: "x", program: "git", enabled: false }] } })).toBe(false);
    expect(validate({ unknownKey: true })).toBe(false);
  });

  test("a ruleset file may not carry config fields", () => {
    expect(validateRuleSet({ commands: { ask: [{ id: "x", program: "x" }] } })).toBe(true);
    expect(validateRuleSet({ facts: { ask: [{ id: "u", fact: "program-name" }] } })).toBe(true);
    expect(validateRuleSet({ facts: { ask: [{ id: "u", fact: "nope" }] } })).toBe(false);
    expect(validateRuleSet({ include: ["secrets"] })).toBe(false);
    expect(validateRuleSet({ preset: "standard" })).toBe(false);
    expect(validateRuleSet({ rulesets: { mine: "./mine.json" } })).toBe(false);
  });
});
