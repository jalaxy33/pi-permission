import { afterAll, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { createPathResolver, matchPath } from "../src/paths";
import { defaultConfigPath } from "../src/rulesets";
import type { CommandDeclaration, FactExample, MatchResult, PathExample, ResolvedConfig, TraceEntry } from "../src/types";
import { audit, auditSet, failed } from "./audit";
import { allRulesets, builtin, cleanup, onlyRulesets, workspace } from "./support";

const item = workspace("pi-permission-audit-");
afterAll(() => cleanup(item));
const reports = audit(undefined, { conditions: true });

test("every shipped declaration passes its own examples, including unselected rulesets", () => {
  const files = readdirSync(join(dirname(defaultConfigPath()), "rulesets"))
    .filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
  expect(reports.map((report) => report.name).sort()).toEqual(files.sort());
  expect(reports.flatMap((set) => set.rules.filter(failed))).toEqual([]);
});

test("preset membership and actions are independent of matching examples", () => {
  const levels = {
    minimal: ["irreversible", "secrets"],
    standard: ["privilege", "remote-exec"],
    cautious: ["database", "infra", "remote-write", "publish"],
    paranoid: ["bulk-delete", "record", "git-state", "migrate", "deploy", "dynamic-exec", "runtime-args", "unreadable"],
  };
  expect(Object.keys(builtin.presets ?? {}).sort()).toEqual(Object.keys(levels).sort());
  const denied = new Set(["git-history", "git-reflog", "git-update-ref", "git-gc-prune", "secrets-env", "private-keys"]);
  const active = new Set<string>();
  for (const [i, [preset, added]] of Object.entries(levels).entries()) {
    item.config({ preset });
    const config = item.load();
    expect(config.preset).toEqual({ name: preset, level: i + 1 });
    for (const name of added) active.add(name);
    expect(config.rulesets.map((set) => set.id).sort()).toEqual([...active].sort());
    const expected = reports.filter((set) => active.has(set.name)).flatMap((set) =>
      set.rules.map(({ kind, id }) => `${kind}:${id}:${denied.has(id) ? "deny" : "ask"}`));
    const actual = [
      ...(["deny", "ask", "allow"] as const).flatMap((action) =>
        config.commands[action].map(({ id }) => `commands:${id}:${action}`)),
      ...Object.entries(config.facts).flatMap(([action, rules]) => rules.map(({ id }) => `facts:${id}:${action}`)),
      ...config.paths.map(({ id, action }) => `paths:${id}:${action}`),
    ];
    expect(actual.sort()).toEqual(expected.sort());
  }
  expect([...active].sort()).toEqual(reports.map((set) => set.name).sort());
});

// Another ruleset can legitimately cover the same operation. Within one
// ruleset, require an example for which removing the rule actually matters.
test("each shipped rule contributes a distinct check within its own ruleset", () => {
  const base = {
    ...onlyRulesets(),
    defaultPermission: { commands: "allow", paths: "allow" },
  };
  const resolvePath = createPathResolver(item.project);
  function covered(config: ResolvedConfig, input: FactExample | PathExample) {
    if (typeof input === "object" && "op" in input) {
      return matchPath(config.paths, resolvePath(input.path), input.op).length > 0;
    }
    const { tool, command } = typeof input === "string" ? { tool: "bash", command: input } : input;
    return evaluate(config, tool, { command }, item.project, undefined, {
      readScript: () => undefined, isScriptFile: () => false,
    }).kind !== "allow";
  }

  const missing: string[] = [];
  for (const { name, rules } of reports) {
    item.config({ ...base, include: [name] });
    const full = item.load();
    expect(full.fatal).toBeUndefined();
    for (const { id, cases } of rules) {
      item.config({ ...base, include: [{ id: name, remove: [id] }] });
      const without = item.load();
      expect(without.fatal).toBeUndefined();
      const distinct = cases.some(({ input, expected }) =>
        expected === "match" && covered(full, input) && !covered(without, input)
      );
      if (!distinct) missing.push(`${name}/${id}`);
    }
  }
  expect(missing).toEqual([]);
});

test("removing one rule leaves every other shipped declaration intact", () => {
  const all = reports.flatMap((set) => set.rules.map(({ id }) => id)).sort();
  for (const { name, rules } of reports) {
    for (const { id } of rules) {
      item.config({
        ...allRulesets,
        include: allRulesets.include.map((entry) => entry === name ? { id: name, remove: [id] } : entry),
      });
      const c = item.load();
      expect(c.warnings).toEqual([]);
      const rest = [...Object.values(c.commands).flat(), ...Object.values(c.facts).flat(), ...c.paths];
      expect(rest.map((rule) => rule.id).sort()).toEqual(all.filter((other) => other !== id));
    }
  }
});

const review: CommandDeclaration = {
  id: "review", action: "ask", when: { program: "git", subcommand: ["status"] },
  examples: { match: ["git status --short"], noMatch: ["git log"], unknown: ["git $(printf status)"] },
};

test("an explicit grant wins without hiding a match; a separate path can still ask", () => {
  item.config({
    commands: [review, { ...review, id: "short", action: "allow", when: { ...review.when, anyFlag: ["--short"] } }],
    paths: [{ id: "report", action: "ask", when: { patterns: ["report.txt"] } }],
  });
  const config = item.load();
  const matches = new Map<string, MatchResult>();
  const verdict = decide("git status --short", config.commands, "deny", {
    observeMatch: (id, state) => matches.set(id, state),
  });
  expect([matches.get("review"), matches.get("short"), verdict.action]).toEqual(["match", "match", "allow"]);
  expect(evaluate(config, "bash", { command: "git status --short > report.txt" }, item.project).kind).toBe("prompt");
});

test("unknown never grants access and remains visible under every fallback", () => {
  item.config({ commands: [{ ...review, action: "allow" }] });
  const { commands } = item.load();
  for (const fallback of ["allow", "ask", "deny"] as const) {
    const trace: TraceEntry[] = [];
    const result = decide("git $(printf status)", commands, fallback, { trace: (entry) => trace.push(entry) });
    expect(result.action).toBe(fallback);
    expect(trace.some(({ source }) => source.kind === "fact" && source.fact === "runtime-word")).toBe(true);
    expect(trace.some(({ source }) => source.kind === "rule" && source.id === "review")).toBe(false);
  }
});

test("a missing or contradictory example fails audit, not enforcement", () => {
  for (const examples of [undefined, { match: [] }, { match: ["git log"], noMatch: ["git log"] }]) {
    item.config({ commands: [{ ...review, action: "deny", examples }] });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.warnings.join(" ")).toContain("review");
    expect(decide("git status", config.commands).action).toBe("deny");
    expect(config.commands.deny.find(({ id }) => id === "review")).not.toHaveProperty("examples");
    const [set] = audit(item.projectPath);
    expect(set!.rules.filter(failed)).toHaveLength(1);
  }
});

test("a wrong expectation reports the actual match instead of changing it", () => {
  const wrong = { ...review, examples: { ...review.examples, noMatch: ["bash -c 'git status'"] } };
  const report = auditSet("mine", { commands: [wrong] }, item.project);
  expect(report.rules.filter(failed)).toHaveLength(1);
  expect(report.rules[0]!.cases.filter((c) => c.actual !== c.expected)).toEqual([
    { input: "bash -c 'git status'", expected: "noMatch", actual: "match" },
  ]);
});

test("invalid policy fields block instead of silently dropping or widening a rule", () => {
  for (const input of [
    { commands: { deny: [] } },
    { commands: [{ ...review, action: "maybe" }] },
    { commands: [{ ...review, when: { program: "git", subcomand: ["status"] } }] },
    { commands: [{ ...review, when: { program: "git", unlessPrefix: [["git"]] } }] },
    { commands: [{ ...review, when: { program: "git", argvRegex: "[" } }] },
    { commands: [{ ...review, when: { program: "demo", firstArgRegex: "[" } }] },
    { commands: [{ ...review, when: { program: "git", ignoreArgRegex: "demo" } }] },
    { commands: [{ ...review, when: { program: "git", argvRegex: "demo", ignoreArgRegex: "[" } }] },
    { facts: [{ id: "bad", action: "allow", when: { fact: "script-file" } }] },
    { paths: [{ id: "bad", action: "deny", patterns: [".env"] }] },
    { paths: [{ id: "missing-action", when: { patterns: ["report.txt"] } }] },
  ]) {
    item.config(input);
    expect(item.load().fatal).toBeDefined();
  }
});
