import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfigPath, collectContributions, readJson, resolveContributions, resolvePathContributions, resolveRulePath } from "../src/rulesets";
import type { CollectedRules } from "../src/rulesets";
import type { PathRule, Rule, RuleFile, Section } from "../src/types";

const builtinPath = defaultConfigPath();
const builtin = readJson(builtinPath, [])!;
const rulesDir = dirname(builtinPath);
const fixtureDir = fileURLToPath(new URL("./fixtures/", import.meta.url));

function resolve(entries: string[], manifest: RuleFile = builtin, manifestPath = builtinPath) {
  const warnings: string[] = [];
  const collected: CollectedRules = { commands: [], paths: [] };
  collectContributions(collected, entries, manifest, manifestPath, warnings);
  const resolved = resolveContributions(collected.commands);
  const paths = resolvePathContributions(collected.paths);
  return {
    ...resolved.rules,
    pathIds: paths.rules.map((rule) => rule.id),
    ids: {
      deny: resolved.rules.deny.map((rule) => rule.id),
      ask: resolved.rules.ask.map((rule) => rule.id),
      allow: resolved.rules.allow.map((rule) => rule.id),
    },
    sources: [...new Set([...resolved.sources, ...paths.sources])],
    warnings: [...warnings, ...resolved.warnings],
  };
}

describe("builtin manifest", () => {
  test("lists the default sets in order", () => {
    expect(builtin.defaultRules).toEqual(["deny", "basic", "strict"]);
    expect(Object.keys(builtin.sets ?? {})).toEqual(["deny", "basic", "strict"]);
  });

  test("set entries point at sibling rule files", () => {
    const rules = resolve(["deny", "basic", "strict"]);
    expect(rules.warnings).toEqual([]);
    expect(rules.sources).toEqual([
      join(rulesDir, "deny.json"),
      join(rulesDir, "basic.json"),
      join(rulesDir, "strict.json"),
    ]);
  });

  test("defaults cover deny, ask and allow", () => {
    const rules = resolve(builtin.defaultRules ?? []);
    expect(rules.ids.deny).toEqual(["git-history", "git-reflog", "git-gc-prune"]);
    expect(rules.ids.ask).toContain("rm-recursive");
    expect(rules.ids.ask).toContain("git-push");
    expect(rules.ids.allow).toEqual(["git-push-lease"]);
  });
});

describe("set resolution", () => {
  test("basic alone has no git workflow prompts", () => {
    const rules = resolve(["basic"]);
    expect(rules.ids.ask).toContain("rm-recursive");
    expect(rules.ids.ask).not.toContain("git-push");
  });

  test("deny floor is its own set", () => {
    const rules = resolve(["deny"]);
    expect(rules.ids.deny).toEqual(["git-history", "git-reflog", "git-gc-prune"]);
    expect(rules.ids.ask).toEqual([]);
  });

  test("removing a set removes only its rules", () => {
    const rules = resolve(["deny", "basic", "strict", "-basic"]);
    expect(rules.ids.ask).not.toContain("rm-recursive");
    expect(rules.ids.ask).toContain("git-push");
    expect(rules.ids.deny).toEqual(["git-history", "git-reflog", "git-gc-prune"]);
  });

  test("removing the floor leaves no deny rules", () => {
    const rules = resolve(["deny", "-deny", "basic"]);
    expect(rules.ids.deny).toEqual([]);
  });

  test("plus prefix is the same as a plain name", () => {
    expect(resolve(["+basic"]).ids.ask).toEqual(resolve(["basic"]).ids.ask);
  });

  test("unknown set warns instead of failing", () => {
    const rules = resolve(["basic", "nope"]);
    expect(rules.warnings).toContain("unknown rule set: nope");
    expect(rules.ids.ask).toContain("rm-recursive");
  });
});

describe("rule files", () => {
  test("loads a file referenced by path relative to the manifest", () => {
    const rules = resolve(["basic", "./extra-rules.json"], { sets: {} }, join(fixtureDir, "manifest.json"));
    expect(rules.ids.deny).toContain("my-wipe");
    expect(rules.ids.ask).toContain("git-status");
  });

  test("loads a set that points at a file", () => {
    const manifest: RuleFile = { sets: { extra: "./extra-rules.json" } };
    const rules = resolve(["extra"], manifest, join(fixtureDir, "manifest.json"));
    expect(rules.ids.deny).toContain("my-wipe");
    expect(rules.sources).toEqual([join(fixtureDir, "extra-rules.json")]);
  });

  test("missing file warns and keeps the rest", () => {
    const rules = resolve(["basic", join(fixtureDir, "missing.json")]);
    expect(rules.warnings.some((warning) => warning.includes("not found"))).toBe(true);
    expect(rules.ids.ask).toContain("rm-recursive");
  });

  test("later entries win by rule id and warn on deny downgrade", () => {
    const rules = resolve(["deny", "basic", join(fixtureDir, "downgrade.json")]);
    expect(rules.ids.ask).toContain("git-history");
    expect(rules.ids.deny).not.toContain("git-history");
    expect(rules.warnings.some((warning) => warning.includes("dropped from deny"))).toBe(true);
  });

  test("resolves absolute and home paths", () => {
    expect(resolveRulePath("/tmp/x.json", rulesDir)).toBe("/tmp/x.json");
    expect(resolveRulePath("~/x.json", rulesDir).startsWith("/")).toBe(true);
  });
});

describe("path rules in sets", () => {
  test("shipped sets carry path rules", () => {
    const rules = resolve(["deny", "basic", "strict"]);
    expect(rules.pathIds).toEqual(["secrets-env", "private-keys"]);
  });

  test("removing the set removes its path rules", () => {
    const rules = resolve(["deny", "basic", "strict", "-basic"]);
    expect(rules.pathIds).toEqual([]);
  });

  test("a later rule file overrides a shipped path rule by id", () => {
    const manifest: RuleFile = { paths: [{ id: "secrets-env", patterns: [".env"], protection: "read-only" }] };
    const rules = resolve(["./.extra-paths.json"], manifest, join(fixtureDir, "manifest.json"));
    expect(rules.pathIds).toEqual(["secrets-env"]);
  });

  test("a later entry drops a set collected earlier", () => {
    const collected: CollectedRules = { commands: [], paths: [] };
    collectContributions(collected, ["deny", "basic"], builtin, builtinPath, []);
    expect(resolveContributions(collected.commands).rules.ask.length).toBeGreaterThan(0);
    expect(resolvePathContributions(collected.paths).rules.length).toBeGreaterThan(0);

    collectContributions(collected, ["-basic"], {} as RuleFile, builtinPath, []);
    expect(resolveContributions(collected.commands).rules.ask).toEqual([]);
    expect(resolveContributions(collected.commands).rules.deny.length).toBe(3);
    expect(resolvePathContributions(collected.paths).rules).toEqual([]);
  });

  test("inline sets contribute commands and paths", () => {
    const manifest: RuleFile = {
      sets: {
        mine: {
          description: "x",
          ask: [{ id: "mine-ask", program: "x" }],
          paths: [{ id: "mine-path", patterns: [".env"] }],
        },
      },
    };
    const collected: CollectedRules = { commands: [], paths: [] };
    collectContributions(collected, ["mine"], manifest, join(fixtureDir, "permit.json"), []);
    expect(resolveContributions(collected.commands).rules.ask.map((rule) => rule.id)).toEqual(["mine-ask"]);
    expect(resolvePathContributions(collected.paths).rules.map((rule) => rule.id)).toEqual(["mine-path"]);
  });
});

describe("enabled: false", () => {
  const pathEntry = (id: string, enabled: boolean | undefined, file: string) => ({
    set: file,
    source: file,
    rule: (enabled === undefined ? { id, patterns: ["*.env"] } : { id, enabled }) as PathRule,
  });
  const commandEntry = (id: string, section: Section, enabled: boolean | undefined, file: string) => ({
    set: file,
    source: file,
    section,
    rule: (enabled === undefined ? { id, program: "x" } : { id, enabled }) as Rule,
  });

  test("drops a path rule and reports the file that did it", () => {
    const result = resolvePathContributions([pathEntry("secrets-env", undefined, "/a.json"), pathEntry("secrets-env", false, "/b.json")]);
    expect(result.rules).toEqual([]);
    expect(result.disabled).toEqual([{ id: "secrets-env", source: "/b.json" }]);
    expect(result.warnings).toEqual([]);
  });

  test("a later file turns the same rule back on", () => {
    const result = resolvePathContributions([
      pathEntry("secrets-env", undefined, "/a.json"),
      pathEntry("secrets-env", false, "/b.json"),
      pathEntry("secrets-env", true, "/c.json"),
    ]);
    expect(result.rules.map((rule) => rule.id)).toEqual(["secrets-env"]);
    expect(result.disabled).toEqual([]);
  });

  test("disabling a rule that does not exist warns", () => {
    const result = resolvePathContributions([pathEntry("prod-cfg", false, "/b.json")]);
    expect(result.disabled).toEqual([{ id: "prod-cfg", source: "/b.json" }]);
    expect(result.warnings).toEqual(['/b.json: enabled:false rule "prod-cfg" matches no rule']);
  });

  test("drops a command rule and keeps its neighbours", () => {
    const result = resolveContributions([
      commandEntry("git-push", "ask", undefined, "/a.json"),
      commandEntry("rm-recursive", "ask", undefined, "/a.json"),
      commandEntry("git-push", "ask", false, "/b.json"),
    ]);
    expect(result.rules.ask.map((rule) => rule.id)).toEqual(["rm-recursive"]);
    expect(result.disabled).toEqual([{ id: "git-push", source: "/b.json" }]);
    expect(result.warnings).toEqual([]);
  });

  test("turning a disabled deny rule back on clears the warning", () => {
    const result = resolveContributions([
      commandEntry("git-history", "deny", undefined, "/a.json"),
      commandEntry("git-history", "deny", false, "/b.json"),
      commandEntry("git-history", "deny", true, "/c.json"),
    ]);
    expect(result.rules.deny.map((rule) => rule.id)).toEqual(["git-history"]);
    expect(result.warnings).toEqual([]);
  });

  test("a non-boolean enabled value warns and keeps the rule on", () => {
    const paths = resolvePathContributions([
      { set: "/a.json", source: "/a.json", rule: { id: "secrets-env", patterns: [".env"], enabled: "false" as unknown as boolean } },
    ]);
    expect(paths.rules.map((rule) => rule.id)).toEqual(["secrets-env"]);
    expect(paths.disabled).toEqual([]);
    expect(paths.warnings).toEqual(['/a.json: rule "secrets-env": enabled must be true or false, treating it as on']);

    const commands = resolveContributions([
      { set: "/a.json", source: "/a.json", section: "ask", rule: { id: "git-push", program: "git", enabled: 0 as unknown as boolean } },
    ]);
    expect(commands.rules.ask.map((rule) => rule.id)).toEqual(["git-push"]);
    expect(commands.warnings).toHaveLength(1);
  });

  test("disabling a deny rule reports the moved floor", () => {
    const result = resolveContributions([
      commandEntry("git-history", "deny", undefined, "/a.json"),
      commandEntry("git-history", "deny", false, "/b.json"),
    ]);
    expect(result.rules.deny).toEqual([]);
    expect(result.warnings).toEqual(["rule git-history disabled by /b.json"]);
  });
});
