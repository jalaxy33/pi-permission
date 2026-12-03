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
        mine: { description: "x", commands: { deny: [{ id: "a", program: "a" }] }, paths: [{ id: "p", patterns: ["x"] }] },
      },
      presets: { mine: { level: 1, include: ["mine"] } },
      preset: { id: "cautious", remove: ["bulk-delete"] },
      include: ["mine", { id: "mine", remove: ["a"] }],
      defaultPermission: { commands: "ask", paths: "deny" },
      enabled: { commands: true, paths: false },
      commands: { allow: [{ id: "git-add", program: "git", args: ["add"] }] },
      paths: [{ id: "p", patterns: [".env"], except: ["x"], action: "allow", ops: ["read"], onlyIfExists: true, message: "no" }],
      outsideCwd: { mode: "ask", allowPaths: ["~/shared/**"] },
    });
    expect(warnings).toEqual([]);
  });

  test("accepts a ruleset file", () => {
    const warnings: string[] = [];
    checkFields({ description: "x", commands: { ask: [{ id: "a", program: "a" }] } }, path, warnings, "ruleset");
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
    expect(warningsFor({ commands: { alow: [] } })).toEqual([`${path}: unknown field "commands.alow"`]);
    expect(warningsFor({ commands: { allow: [{ id: "a", program: "a", argz: [] }] } })).toEqual([
      `${path}: unknown field "commands.allow[0].argz"`,
    ]);
    expect(warningsFor({ paths: [{ id: "p", patterns: ["x"], protect: true }] })).toEqual([
      `${path}: unknown field "paths[0].protect"`,
    ]);
  });

  test("descends into rulesets, presets and include entries", () => {
    expect(warningsFor({ rulesets: { mine: { alow: [] } } })).toEqual([`${path}: unknown field "rulesets.mine.alow"`]);
    expect(warningsFor({ rulesets: { mine: { commands: { allow: [{ id: "a", program: "a", arg: [] }] } } } })).toEqual([
      `${path}: unknown field "rulesets.mine.commands.allow[0].arg"`,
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

  test("loadConfig reports a misspelled section as a warning", () => {
    writeFileSync(
      item.projectPath,
      JSON.stringify({
        $schema: "./schema.json",
        commands: { alow: [], allow: [{ id: "git-add", program: "git", args: ["add"] }] },
      }),
    );
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.warnings).toContain(`${item.projectPath}: unknown field "commands.alow"`);
    expect(config.commands.allow.map((rule) => rule.id)).toContain("git-add");
  });
});
