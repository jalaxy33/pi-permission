import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { decide } from "../src/decide";
import { defaultConfigPath, readJson } from "../src/rulesets";
import { cleanup, workspace } from "./support";

const builtinPath = defaultConfigPath();
const builtin = readJson(builtinPath, [])!;
const created: Array<ReturnType<typeof workspace>> = [];

afterAll(() => {
  for (const item of created) cleanup(item);
});

function project() {
  const item = workspace("pi-permission-rules-");
  created.push(item);
  return item;
}

const ids = (rules: Array<{ id: string }>) => rules.map((rule) => rule.id);

describe("shipped index", () => {
  test("defines the four levels and the shipped rulesets", () => {
    expect(Object.keys(builtin.presets ?? {})).toEqual(["minimal", "standard", "cautious", "paranoid"]);
    expect(Object.values(builtin.presets ?? {}).map((preset) => preset.level)).toEqual([1, 2, 3, 4]);
    expect(Object.keys(builtin.rulesets ?? {})).toEqual([
      "irreversible",
      "secrets",
      "privilege",
      "bulk-delete",
      "publish",
      "database",
      "infra",
      "unreadable",
      "dynamic-exec",
      "remote-exec",
      "runtime-args",
      "record",
      "git-state",
      "migrate",
      "deploy",
      "remote-write",
      "opaque",
      "no-inplace",
    ]);
    expect(builtin.preset).toBe("standard");
  });

  test("each level is a superset of the one below it", () => {
    const presets = builtin.presets ?? {};
    const members = (name: string) => new Set(presets[name]!.include);
    const levels = ["minimal", "standard", "cautious", "paranoid"];
    for (let index = 1; index < levels.length; index += 1) {
      const lower = members(levels[index - 1]!);
      const higher = members(levels[index]!);
      for (const member of lower) expect([levels[index], higher.has(member)]).toEqual([levels[index], true]);
    }
  });

  test("presets reference rulesets, never presets", () => {
    const rulesets = new Set(Object.keys(builtin.rulesets ?? {}));
    for (const preset of Object.values(builtin.presets ?? {})) {
      for (const member of preset.include) expect([member, rulesets.has(member)]).toEqual([member, true]);
    }
  });

  test("execution, deletion and remote access start at different levels", () => {
    const levels = ["minimal", "standard", "cautious", "paranoid"];
    const configs = levels.map((preset) => {
      const item = project();
      item.config({ preset });
      return item.load();
    });
    for (const [command, first] of [
      ["docker exec app pwd", "standard"],
      ["git reset --hard", "cautious"],
      ["git merge topic", "paranoid"],
      ["git commit -m msg", "paranoid"],
      ["gh pr create --fill", "cautious"],
      ["gh pr merge 12", "cautious"],
      ["gh release create v1", "cautious"],
      ["find . -delete", "cautious"],
      ["gfind . -delete", "cautious"],
      ["find . -exec echo {} +", "paranoid"],
      ["xargs echo", "paranoid"],
      ["eval echo", "paranoid"],
      ["python job.py", "paranoid"],
      ["echo text | bash", "paranoid"],
    ] as const) {
      const actions = configs.map((c) => decide(command, c.commands, "allow", 0, { facts: c.facts }).action);
      const expected = levels.map((_, i) => (i < levels.indexOf(first) ? "allow" : "ask"));
      expect([command, ...actions]).toEqual([command, ...expected]);
    }
  });

  test("the default preset is quiet during normal work", () => {
    const item = project();
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.warnings).toEqual([]);
    expect(config.preset).toEqual({ name: "standard", level: 2 });
    expect(ids(config.commands.deny)).toEqual([
      "git-history",
      "git-update-ref",
      "git-reflog",
      "git-gc-prune",
    ]);
    expect(ids(config.commands.ask)).toContain("sudo");
    expect(ids(config.commands.ask)).not.toContain("rm-recursive");
    expect(ids(config.commands.ask)).not.toContain("git-push");
    expect(ids(config.commands.ask)).not.toContain("git-commit");
    expect(ids(config.paths)).toEqual(["secrets-env", "private-keys"]);
    expect(config.rulesets.map((entry) => entry.id)).toEqual([
      "irreversible",
      "secrets",
      "privilege",
      "remote-exec",
    ]);
  });
});

describe("composition", () => {
  test("a higher preset adds rulesets without repeating rules", () => {
    const item = project();
    item.config({ preset: "cautious" });
    const config = item.load();
    expect(config.warnings).toEqual([]);
    expect(ids(config.commands.ask)).toContain("git-push");
    expect(ids(config.commands.ask)).toContain("rm-recursive");
    expect(ids(config.commands.ask)).not.toContain("git-commit");
  });

  test("no shipped ruleset grants command permission", () => {
    const item = project();
    item.config({ include: Object.keys(builtin.rulesets ?? {}) });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.commands.allow).toEqual([]);
  });

  test("paranoid adds local git state changes", () => {
    const item = project();
    item.config({ preset: "paranoid" });
    const config = item.load();
    expect(ids(config.commands.ask)).toContain("git-commit");
    expect(ids(config.commands.ask)).toContain("git-merge");
    // Staging and committing are separate checkpoints, each approved per line.
    expect(ids(config.commands.ask)).toContain("git-add");
  });

  test("a preset entry can drop a ruleset", () => {
    const item = project();
    item.config({ preset: { id: "cautious", remove: ["bulk-delete"] } });
    const config = item.load();
    expect(config.warnings).toEqual([]);
    expect(ids(config.commands.ask)).not.toContain("rm-recursive");
    expect(ids(config.commands.ask)).toContain("git-push");
    expect(config.rulesets.map((entry) => entry.id)).not.toContain("bulk-delete");
  });

  test("dropping a ruleset that is not in the preset warns", () => {
    const item = project();
    item.config({ preset: { id: "standard", remove: ["git-state"] } });
    const config = item.load();
    expect(config.warnings.some((warning) => warning.includes('remove "git-state" matches no ruleset'))).toBe(true);
  });

  test("runtime arguments and deletion can be selected independently", () => {
    const item = project();
    item.config({ preset: "standard", include: ["runtime-args"] });
    const config = item.load();
    expect(decide("find . -delete", config.commands).matched).toBe(false);
    expect(decide("find . -exec echo {} +", config.commands).action).toBe("ask");
  });

  test("an include entry adds a ruleset and removes rules from it", () => {
    const item = project();
    item.config({ include: [{ id: "git-state", remove: ["git-merge"] }] });
    const config = item.load();
    expect(config.warnings).toEqual([]);
    expect(ids(config.commands.ask)).not.toContain("git-merge");
    expect(ids(config.commands.ask)).toContain("git-rebase");
    expect(ids(config.commands.ask)).not.toContain("git-reset-hard");
    expect(config.rulesets.find((entry) => entry.id === "git-state")?.removed).toEqual(["git-merge"]);
  });

  test("removing a rule that is not in the ruleset warns", () => {
    const item = project();
    item.config({ include: [{ id: "git-state", remove: ["git-merge", "nope"] }] });
    const config = item.load();
    expect(config.warnings).toEqual(['ruleset "git-state": remove "nope" matches no rule']);
  });

  test("include replaces the list from a lower scope", () => {
    const item = project();
    item.global({ include: ["git-state"] });
    item.config({ include: ["secrets"] });
    const config = item.load();
    expect(config.rulesets.map((entry) => entry.id)).not.toContain("git-state");
    expect(config.rulesets.map((entry) => entry.id)).toContain("secrets");
    expect(ids(config.commands.ask)).not.toContain("git-merge");
  });

  test("preset replaces the value from a lower scope", () => {
    const item = project();
    item.global({ preset: "cautious" });
    item.config({ preset: "minimal" });
    const config = item.load();
    expect(config.preset).toEqual({ name: "minimal", level: 1 });
    expect(ids(config.commands.ask)).not.toContain("sudo");
  });

  test("an include list adds to the active preset", () => {
    const item = project();
    item.config({ include: ["remote-write"] });
    const config = item.load();
    expect(config.rulesets.map((entry) => entry.id)).toEqual([
      "irreversible",
      "secrets",
      "privilege",
      "remote-exec",
      "remote-write",
    ]);
    expect(ids(config.commands.ask)).toContain("sudo");
  });
});

describe("ruleset files and definitions", () => {
  test("an inline ruleset contributes commands and paths", () => {
    const item = project();
    item.config({
      preset: { id: "minimal", remove: ["irreversible", "secrets"] },
      rulesets: {
        mine: {
          description: "x",
          commands: { ask: [{ id: "mine-ask", program: "x" }] },
          paths: [{ id: "mine-path", patterns: [".env"] }],
        },
      },
      include: ["mine"],
    });
    const config = item.load();
    expect(config.warnings).toEqual([]);
    expect(ids(config.commands.ask)).toEqual(["mine-ask"]);
    expect(ids(config.paths)).toEqual(["mine-path"]);
  });

  test("a ruleset file resolves from the file that names it", () => {
    const item = project();
    item.file(".pi/rules/mine.json", JSON.stringify({ commands: { ask: [{ id: "mine-ask", program: "x" }] } }));
    item.config({
      preset: { id: "minimal", remove: ["irreversible", "secrets"] },
      rulesets: { mine: "./rules/mine.json" },
      include: ["mine"],
    });
    const config = item.load();
    expect(config.warnings).toEqual([]);
    expect(ids(config.commands.ask)).toEqual(["mine-ask"]);
    expect(config.rulesets.find((entry) => entry.id === "mine")?.source).toBe(
      join(item.project, ".pi", "rules", "mine.json"),
    );
  });

  test("a ruleset cannot include another ruleset", () => {
    const item = project();
    item.config({ rulesets: { mine: { include: ["secrets"] } }, include: ["mine"] });
    const config = item.load();
    expect(config.fatal).toContain("a ruleset must not contain");
  });

  test("a ruleset file cannot carry config fields", () => {
    const item = project();
    item.file(".pi/rules/mine.json", JSON.stringify({ include: ["secrets"] }));
    item.config({
      preset: { id: "minimal", remove: ["irreversible", "secrets"] },
      rulesets: { mine: "./rules/mine.json" },
      include: ["mine"],
    });
    const config = item.load();
    expect(config.fatal).toContain("a ruleset must not contain");
  });

  test("a ruleset cannot carry askTimeoutMs", () => {
    const item = project();
    item.config({ rulesets: { mine: { askTimeoutMs: 10_000 } as never }, include: ["mine"] });
    const config = item.load();
    expect(config.fatal).toContain("a ruleset must not contain");
  });

  test("redefining a shipped ruleset warns and replaces it", () => {
    const item = project();
    item.config({
      rulesets: { secrets: { paths: [{ id: "only-env", patterns: [".env"] }] } },
      include: ["secrets"],
    });
    const config = item.load();
    expect(config.warnings.some((warning) => warning.includes('ruleset "secrets" redefines'))).toBe(true);
    expect(ids(config.paths)).toEqual(["only-env"]);
  });

  test("a ruleset file that is missing is fatal when selected", () => {
    const item = project();
    item.config({ rulesets: { mine: "./rules/missing.json" }, include: ["mine"] });
    const config = item.load();
    expect(config.fatal).toContain("rule file not found or invalid");
  });
});

describe("errors", () => {
  test("an unknown ruleset is fatal", () => {
    const item = project();
    item.config({ include: ["nope"] });
    expect(item.load().fatal).toContain('unknown ruleset "nope"');
  });

  test("an unknown preset is fatal", () => {
    const item = project();
    item.config({ preset: "nope" });
    expect(item.load().fatal).toContain('unknown preset "nope"');
  });

  test("a ruleset listed twice is fatal", () => {
    const item = project();
    item.config({ include: ["secrets", { id: "secrets", remove: ["secrets-env"] }] });
    expect(item.load().fatal).toContain("listed twice");
  });

  test("one rule id in two selected rulesets is fatal", () => {
    const item = project();
    item.config({
      rulesets: {
        a: { commands: { ask: [{ id: "same", program: "a" }] } },
        b: { commands: { ask: [{ id: "same", program: "b" }] } },
      },
      include: ["a", "b"],
    });
    expect(item.load().fatal).toContain('rule "same" is defined by both "a" and "b"');
  });

  test("one rule id twice in a ruleset is fatal", () => {
    const item = project();
    item.config({
      rulesets: {
        a: {
          commands: {
            ask: [{ id: "same", program: "a" }],
            allow: [{ id: "same", program: "b" }],
          },
        },
      },
      include: ["a"],
    });
    expect(item.load().fatal).toContain('ruleset "a" defines rule "same" twice');
  });

  test("one rule id twice in a config file is fatal", () => {
    const item = project();
    item.config({ commands: { ask: [{ id: "same", program: "a" }], allow: [{ id: "same", program: "b" }] } });
    expect(item.load().fatal).toContain('defines rule "same" twice');
  });

  test("a fatal config still reports warnings", () => {
    const item = project();
    item.config({ include: ["nope"], paths: [{ id: "x", patterns: [".env"], protect: true }] });
    const config = item.load();
    expect(config.fatal).toBeDefined();
    expect(config.warnings.some((warning) => warning.includes('unknown field "paths[0].protect"'))).toBe(true);
  });
});

describe("config rules", () => {
  test("a config rule overrides a bundled rule by id", () => {
    const item = project();
    item.config({
      preset: "cautious",
      commands: { allow: [{ id: "git-push", program: "git", args: ["push"] }] },
    });
    const config = item.load();
    expect(ids(config.commands.ask)).not.toContain("git-push");
    expect(ids(config.commands.allow)).toContain("git-push");
  });

  test("dropping a bundled deny rule to ask warns", () => {
    const item = project();
    item.config({ commands: { ask: [{ id: "git-history", program: "git", args: ["filter-repo"] }] } });
    const config = item.load();
    expect(config.warnings).toContain(
      `rule "git-history" dropped from deny by ${join(item.project, ".pi", "permission.json")}`,
    );
  });

  test("a config path rule overrides a bundled one by id", () => {
    const item = project();
    item.config({ paths: [{ id: "secrets-env", patterns: [".env"], action: "ask" }] });
    const config = item.load();
    expect(config.paths.map((rule) => rule.id)).toEqual(["secrets-env", "private-keys"]);
    expect(config.paths[0]?.action).toBe("ask");
  });

  test("a later config file wins by rule id", () => {
    const item = project();
    item.global({ commands: { allow: [{ id: "sudo", program: "sudo" }] } });
    item.config({ commands: { ask: [{ id: "sudo", program: "sudo" }] } });
    const config = item.load();
    expect(ids(config.commands.ask)).toContain("sudo");
    expect(ids(config.commands.allow)).not.toContain("sudo");
    expect(config.warnings).toEqual([]);
  });
});

describe("the refusing rulesets are opt-in", () => {
  test("opaque refuses code written into a command, and leaves a file alone", () => {
    const bare = project();
    bare.config({ preset: "paranoid" });
    const before = bare.load();
    const verdict = (config: ReturnType<typeof bare.load>, command: string) =>
      decide(command, config.commands, config.defaultPermission.commands, 0, { facts: config.facts }).action;
    expect(verdict(before, "python3 -c'print(1)'")).toBe("ask");
    expect(verdict(before, "python3 job.py")).toBe("ask");

    const strict = project();
    strict.config({ preset: "paranoid", include: ["opaque"] });
    const after = strict.load();
    expect(after.warnings).toEqual([]);
    expect(verdict(after, "python3 -c'print(1)'")).toBe("deny");
    expect(verdict(after, "python3 - <<'PY'\nprint(1)\nPY")).toBe("deny");
    // The file is still covered by paranoid's unreadable rules.
    expect(verdict(after, "python3 job.py")).toBe("ask");
    // Work behind a program has no readable form; it is not refused.
    expect(verdict(after, "npx cowsay hi")).toBe("allow");
  });

  test("no-inplace refuses the tools that rewrite a file unseen", () => {
    const item = project();
    item.config({ preset: "paranoid", include: ["no-inplace"] });
    const config = item.load();
    expect(config.warnings).toEqual([]);
    for (const command of ["sed -i 's/a/b/' f", "perl -i -pe 's/a/b/' f", "vim -c 'wq' f", "ed f"]) {
      expect(decide(command, config.commands, config.defaultPermission.commands, 0, { facts: config.facts }).action).toBe(
        "deny",
      );
    }
    expect(decide("sed -n 'p' f", config.commands, config.defaultPermission.commands, 0, { facts: config.facts }).action).toBe(
      "allow",
    );
  });
});
