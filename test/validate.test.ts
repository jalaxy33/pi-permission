import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkFields } from "../src/validate";
import { cleanup, workspace } from "./support";

const path = "/home/user/.pi/agent/permission.json";

const warningsFor = (file: unknown) => {
  const warnings: string[] = [];
  checkFields(file, path, warnings);
  return warnings;
};

describe("checkFields", () => {
  test("accepts a full config", () => {
    const warnings = warningsFor({
      $schema: "./schema.json",
      description: "mine",
      rulesets: {
        mine: { description: "x", commands: [{ id: "a", when: { program: "a" }, action: "deny", examples: { match: ["a"] } }], paths: [{ id: "p", when: { patterns: ["x"] }, action: "deny", examples: { match: [{ op: "read", path: "x" }] } }] },
      },
      presets: { mine: { level: 1, include: ["mine"] } },
      preset: { id: "cautious", remove: ["bulk-delete"] },
      include: ["mine", { id: "mine", remove: ["a"] }],
      defaultPermission: { commands: "ask", paths: "deny" },
      enabled: { commands: true, paths: false },
      commands: [{ id: "git-add", when: { program: "git", args: ["add"] }, action: "allow", examples: { match: ["git add"] } }],
      paths: [{ id: "p", when: { patterns: [".env"], except: ["x"], ops: ["read"], onlyIfExists: true }, action: "allow", reason: "no", examples: { match: [{ op: "read", path: ".env" }] } }],
      outsideCwd: { mode: "ask", allowPaths: ["~/shared/**"] },
    });
    expect(warnings).toEqual([]);
  });

  test("accepts a ruleset file", () => {
    const warnings: string[] = [];
    checkFields({ description: "x", commands: [{ id: "a", when: { program: "a" }, action: "ask", examples: { match: ["a"] } }] }, path, warnings, "ruleset");
    expect(warnings).toEqual([]);
  });

  test("a ruleset file rejects config fields", () => {
    const warnings: string[] = [];
    checkFields({ include: ["secrets"] }, path, warnings, "ruleset");
    expect(warnings).toEqual([`${path}: unknown field "include"`]);
  });

  test("names the file and the field that is wrong", () => {
    expect(warningsFor({ alow: [] })).toEqual([`${path}: unknown field "alow"`]);
    expect(warningsFor({ enabled: { path: false } })).toEqual([`${path}: unknown field "enabled.path"`]);
    expect(warningsFor({ outsideCwd: { modes: "ask" } })).toEqual([`${path}: unknown field "outsideCwd.modes"`]);
    expect(warningsFor({ defaultPermission: { command: "ask" } })).toEqual([
      `${path}: unknown field "defaultPermission.command"`,
    ]);
  });

  test("descends into command and path rules", () => {
    expect(warningsFor({ commands: [{ id: "a", when: { program: "a", argz: [] }, action: "allow", examples: { match: ["a"] } }] })).toEqual([
      `${path}: unknown field "commands[0].when.argz"`,
    ]);
    expect(warningsFor({ paths: [{ id: "p", when: { patterns: ["x"] }, action: "deny", protect: true, examples: { match: [{ op: "read", path: "x" }] } }] })).toEqual([
      `${path}: unknown field "paths[0].protect"`,
    ]);
  });

  test("descends into rulesets, presets and include entries", () => {
    expect(warningsFor({ rulesets: { mine: { alow: [] } } })).toEqual([`${path}: unknown field "rulesets.mine.alow"`]);
    expect(warningsFor({ rulesets: { mine: { commands: [{ id: "a", when: { program: "a", arg: [] }, action: "allow", examples: { match: ["a"] } }] } } })).toEqual([
      `${path}: unknown field "rulesets.mine.commands[0].when.arg"`,
    ]);
    expect(warningsFor({ rulesets: { mine: { allow: [] } } })).toEqual([
      `${path}: unknown field "rulesets.mine.allow"`,
    ]);
    expect(warningsFor({ presets: { mine: { level: 1, include: ["a"], lever: 2 } } })).toEqual([
      `${path}: unknown field "presets.mine.lever"`,
    ]);
    expect(warningsFor({ include: [{ id: "a", remove: ["x"], extra: true }] })).toEqual([
      `${path}: unknown field "include[0].extra"`,
    ]);
    expect(warningsFor({ include: { add: [{ id: "a", removes: [] }], drop: [] } })).toEqual([
      `${path}: unknown field "include.drop"`,
      `${path}: unknown field "include.add[0].removes"`,
    ]);
    expect(warningsFor({ preset: { id: "a", removes: [] } })).toEqual([
      `${path}: unknown field "preset.removes"`,
    ]);
  });

  test("ignores string references and non-objects", () => {
    expect(warningsFor({ rulesets: { mine: "./mine.json" }, include: ["secrets"], preset: "standard" })).toEqual([]);
    expect(warningsFor([])).toEqual([]);
  });
});

describe("warnings reach the user", () => {
  const item = workspace("pi-permission-fields-");
  afterAll(() => cleanup(item));

  test("loadConfig warns about an unknown rule field", () => {
    writeFileSync(
      item.projectPath,
      JSON.stringify({
        $schema: "./schema.json",
        commands: [{ id: "git-add", when: { program: "git", args: ["add"] }, action: "allow", label: "add", examples: { match: ["git add"] } }],
      }),
    );
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.warnings).toContain(`${item.projectPath}: unknown field "commands[0].label"`);
    expect(config.commands.allow.map((rule) => rule.id)).toContain("git-add");
  });
});
