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
      ["git checkout -- src/a.ts", "cautious"],
      ["git restore .", "cautious"],
      ["git restore --staged --worktree src/a.ts", "cautious"],
      ["git merge topic", "paranoid"],
      ["sqlx db drop", "cautious"],
      ["sqlx database reset", "cautious"],
      ["sqlx database create", "paranoid"],
      ["prisma migrate reset", "cautious"],
      ["prisma db push --force-reset", "cautious"],
      ["prisma db push", "paranoid"],
      ["prisma migrate deploy", "paranoid"],
      ["rails db:drop", "cautious"],
      ["rake db:reset", "cautious"],
      ["rails db:migrate", "paranoid"],
      ["flyway clean", "cautious"],
      ["flyway migrate", "paranoid"],
      ["kubectl replace --force -f pod.yaml", "cautious"],
      ["kubectl apply --prune -f deploy/ -l app=demo", "cautious"],
      ["kubectl apply --force -f app.yaml", "cautious"],
      ["kubectl replace -f pod.yaml", "paranoid"],
      ["kubectl apply --force-conflicts -f app.yaml", "paranoid"],
      ["helm upgrade app chart", "paranoid"],
      ["bun x tsx", "paranoid"],
      ["bunx tsx", "paranoid"],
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
      const actions = configs.map((c) => decide(command, c.commands, "allow", { facts: c.facts }).action);
      const expected = levels.map((_, i) => (i < levels.indexOf(first) ? "allow" : "ask"));
      expect([command, ...actions]).toEqual([command, ...expected]);
    }
  });

  test("removing the destructive checks leaves routine migration and deployment checks intact", () => {
    const item = project();
    item.config({ preset: { id: "paranoid", remove: ["database", "infra"] } });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    for (const fallback of ["allow", "ask", "deny"] as const) {
      for (const command of [
        "sqlx db reset", "prisma migrate reset", "prisma db push --force-reset", "rails db:reset",
        "flyway clean", "kubectl apply --prune -f app.yml", "kubectl replace --force -f pod.yml",
      ]) {
        const result = decide(command, config.commands, fallback);
        expect([command, result.action, result.matched]).toEqual([command, fallback, false]);
      }
      for (const command of ["sqlx db setup", "prisma db push", "kubectl replace -f pod.yml", "kubectl apply -f app.yml"]) {
        const result = decide(command, config.commands, fallback);
        expect([command, result.action, result.matched]).toEqual([command, "ask", true]);
      }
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

  test("changing the preset inherits extras unless an array replaces them", () => {
    const item = project();
    const extras = ["record", "unreadable", "migrate"];
    item.global({ preset: "cautious", include: extras });
    const standard = builtin.presets!.standard!.include;
    item.config({ preset: "standard" });
    expect(ids(item.load().rulesets)).toEqual([...standard, ...extras]);
    item.config({ preset: "standard", include: [] });
    expect(ids(item.load().rulesets)).toEqual(standard);
  });

  test("a trusted project changes only the named extras, including after a global update", () => {
    const item = project();
    const extras = ["record", "unreadable", "migrate"];
    item.global({ preset: "cautious", include: extras });
    item.config({ preset: "standard", include: { add: ["git-state"], remove: ["unreadable"] } });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.warnings).toEqual([]);
    const standard = builtin.presets!.standard!.include;
    expect(ids(config.rulesets)).toEqual([...standard, "record", "migrate", "git-state"]);
    expect(ids(config.commands.ask)).toContain("git-merge");
    expect(config.facts.ask).toEqual([]);
    expect(ids(item.load(false).rulesets)).toEqual([...builtin.presets!.cautious!.include, ...extras]);

    item.global({ preset: "cautious", include: [...extras, "deploy"] });
    expect(ids(item.load().rulesets)).toEqual([...standard, "record", "migrate", "deploy", "git-state"]);
  });

  test("adding an inherited id replaces its entry, not the other extras", () => {
    const item = project();
    item.global({ include: { add: [{ id: "git-state", remove: ["git-merge"] }, "record"] } });
    item.config({ include: { add: [{ id: "git-state", remove: ["git-rebase"] }] } });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(ids(config.rulesets).slice(-2)).toEqual(["git-state", "record"]);
    expect(ids(config.commands.ask)).toContain("git-merge");
    expect(ids(config.commands.ask)).not.toContain("git-rebase");
  });

  test("removing an extra restores a preset member and leaves defaults in charge otherwise", () => {
    const item = project();
    item.global({
      preset: "cautious",
      include: [{ id: "remote-write", remove: ["git-push"] }, "record"],
      defaultPermission: { commands: "deny" },
    });
    item.config({ include: { remove: ["remote-write", "record", "privilege"] } });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(ids(config.rulesets)).toEqual(builtin.presets!.cautious!.include);
    expect(config.warnings).toHaveLength(1);
    expect(config.warnings[0]).toContain("privilege");
    expect(decide("git push", config.commands, config.defaultPermission.commands).action).toBe("ask");
    expect(decide("git commit", config.commands, config.defaultPermission.commands)).toMatchObject({
      action: "deny",
      matched: false,
    });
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
          commands: [{ id: "mine-ask", when: { program: "x" }, action: "ask", examples: { match: ["x"] } }],
          paths: [{ id: "mine-path", when: { patterns: [".env"] }, action: "deny", examples: { match: [{ op: "read", path: ".env" }] } }],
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
    item.file(".pi/rules/mine.json", JSON.stringify({ commands: [{ id: "mine-ask", when: { program: "x" }, action: "ask", examples: { match: ["x"] } }] }));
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
      rulesets: { secrets: { paths: [{ id: "only-env", when: { patterns: [".env"] }, action: "deny", examples: { match: [{ op: "read", path: ".env" }] } }] } },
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

  test("invalid or contradictory include changes are fatal", () => {
    const item = project();
    for (const [include, message] of [
      [{}, "include"],
      [{ add: "record" }, "include.add"],
      [{ remove: [null] }, "include.remove"],
      [{ add: [null] }, "include.add[0]"],
      [{ add: ["missing"] }, 'unknown ruleset "missing"'],
      [{ add: ["record", { id: "record" }] }, "listed twice"],
      [{ add: ["record"], remove: ["record"] }, "both"],
    ] as const) {
      item.config({ include });
      expect(item.load().fatal).toContain(message);
    }
  });

  test("one rule id in two selected rulesets is fatal", () => {
    const item = project();
    item.config({
      rulesets: {
        a: { commands: [{ id: "same", when: { program: "a" }, action: "ask", examples: { match: ["a"] } }] },
        b: { commands: [{ id: "same", when: { program: "b" }, action: "ask", examples: { match: ["b"] } }] },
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
          commands: [
            { id: "same", when: { program: "a" }, action: "ask" },
            { id: "same", when: { program: "b" }, action: "allow" },
          ],
        },
      },
      include: ["a"],
    });
    expect(item.load().fatal).toContain('ruleset "a" defines rule "same" twice');
  });

  test("one rule id twice in a config file is fatal", () => {
    const item = project();
    item.config({ commands: [
      { id: "same", when: { program: "a" }, action: "ask" },
      { id: "same", when: { program: "b" }, action: "allow" },
    ] });
    expect(item.load().fatal).toContain('defines rule "same" twice');
  });

  test("a fatal config still reports warnings", () => {
    const item = project();
    item.config({ include: ["nope"], paths: [{ id: "x", when: { patterns: [".env"] }, action: "deny", protect: true, examples: { match: [{ op: "read", path: ".env" }] } }] });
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
      commands: [{ id: "git-push", when: { program: "git", args: ["push"] }, action: "allow", examples: { match: ["git push"] } }],
    });
    const config = item.load();
    expect(ids(config.commands.ask)).not.toContain("git-push");
    expect(ids(config.commands.allow)).toContain("git-push");
  });

  test("dropping a bundled deny rule to ask warns", () => {
    const item = project();
    item.config({ commands: [{ id: "git-history", when: { program: "git", args: ["filter-repo"] }, action: "ask", examples: { match: ["git filter-repo"] } }] });
    const config = item.load();
    expect(config.warnings).toContain(
      `rule "git-history" dropped from deny by ${join(item.project, ".pi", "permission.json")}`,
    );
  });

  test("a config path rule overrides a bundled one by id", () => {
    const item = project();
    item.config({ paths: [{ id: "secrets-env", when: { patterns: [".env"] }, action: "ask", examples: { match: [{ op: "read", path: ".env" }] } }] });
    const config = item.load();
    expect(config.paths.map((rule) => rule.id)).toEqual(["secrets-env", "private-keys"]);
    expect(config.paths[0]?.action).toBe("ask");
  });

  test("a later config file wins by rule id", () => {
    const item = project();
    item.global({ commands: [{ id: "sudo", when: { program: "sudo" }, action: "allow", examples: { match: ["sudo"] } }] });
    item.config({ commands: [{ id: "sudo", when: { program: "sudo" }, action: "ask", examples: { match: ["sudo"] } }] });
    const config = item.load();
    expect(ids(config.commands.ask)).toContain("sudo");
    expect(ids(config.commands.allow)).not.toContain("sudo");
    expect(config.warnings).toEqual([]);
  });
});
