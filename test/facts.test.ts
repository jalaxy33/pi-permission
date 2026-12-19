import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { evaluate } from "../src/gate";
import type { TraceEntry } from "../src/types";
import { cleanup, onlyRulesets, workspace } from "./support";

const created: Array<ReturnType<typeof workspace>> = [];
afterAll(() => {
  for (const item of created) cleanup(item);
});

/** A project with no shipped ruleset: only the facts this test declares are loaded. */
function project(extra: Record<string, unknown>) {
  const item = workspace("pi-permission-facts-");
  created.push(item);
  item.config({ ...onlyRulesets(), ...extra });
  return item;
}

const inputs: Record<string, string> = {
  "program-name": '"$CMD"',
  "script-file": "python job.py",
  "script-heredoc": "python - <<'PY'\nprint(1)\nPY",
  "path-variable": 'cat "$FILE"',
  "option-path": "oddprogram --output=build/x.tar",
  "script-inline": "python -c 'print(1)'",
};
const fact = (id: string, kind: string, action = "ask") => ({
  id, when: { fact: kind }, action, examples: { match: [inputs[kind] ?? "invalid"] },
});

describe("facts are data like any other rule", () => {
  test("a ruleset file with only facts loads", () => {
    const item = project({ rulesets: { mine: "./rules/mine.json" }, include: ["mine"] });
    item.file(".pi/rules/mine.json", JSON.stringify({ facts: [fact("mine-hazard", "program-name")] }));
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.warnings).toEqual([]);
    expect(config.facts.ask).toEqual([{ id: "mine-hazard", fact: "program-name" }]);
    expect(config.rulesets.find((entry) => entry.id === "mine")).toMatchObject({ rules: 0, paths: 0, facts: 1 });
  });

  test("an inline ruleset may carry facts", () => {
    const item = project({
      rulesets: { mine: { facts: [fact("mine-fact", "script-file")] } },
      include: ["mine"],
    });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.facts.ask.map((rule) => rule.id)).toEqual(["mine-fact"]);
  });

  test("a config rule overrides a bundle rule by id", () => {
    const item = project({
      rulesets: { mine: { facts: [{ id: "u", when: { fact: "program-name" }, action: "ask", reason: "bundled", examples: { match: ["\"$CMD\""] } }] } },
      include: ["mine"],
      facts: [{ id: "u", when: { fact: "script-file" }, action: "ask", reason: "mine", examples: { match: ["python job.py"] } }],
    });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.facts.ask).toEqual([{ id: "u", fact: "script-file", reason: "mine" }]);
  });

  test("an include entry removes one fact rule by id", () => {
    const item = project({
      rulesets: { mine: { facts: [fact("keep", "program-name"), fact("drop", "script-file")] } },
      include: [{ id: "mine", remove: ["drop"] }],
    });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.facts.ask.map((rule) => rule.id)).toEqual(["keep"]);
    expect(config.rulesets.find((entry) => entry.id === "mine")?.removed).toEqual(["drop"]);
  });

  test("an empty config has no fact rules", () => {
    expect(project({}).load().facts.ask).toEqual([]);
  });
});

describe("a fact rule the loader cannot honor is fatal", () => {
  test("an unknown fact kind", () => {
    const item = project({ rulesets: { mine: { facts: [fact("u", "made-up")] } }, include: ["mine"] });
    expect(item.load().fatal).toContain("unknown fact");
  });

  test("a missing id", () => {
    const item = project({ rulesets: { mine: { facts: [{ when: { fact: "program-name" }, action: "ask", examples: { match: ["\"$CMD\""] } }] } }, include: ["mine"] });
    expect(item.load().fatal).toContain("a fact rule needs an id");
  });

  test("the same id twice in one ruleset", () => {
    const item = project({
      rulesets: { mine: { facts: [fact("u", "program-name"), fact("u", "script-file")] } },
      include: ["mine"],
    });
    expect(item.load().fatal).toContain('defines rule "u" twice');
  });

  test("the same id in two selected rulesets", () => {
    const item = project({
      rulesets: { a: { facts: [fact("u", "program-name")] }, b: { facts: [fact("u", "script-file")] } },
      include: ["a", "b"],
    });
    expect(item.load().fatal).toContain('is defined by both "a" and "b"');
  });

  test("a facts entry that is not an array", () => {
    const item = project({ rulesets: { mine: "./rules/mine.json" }, include: ["mine"] });
    item.file(".pi/rules/mine.json", JSON.stringify({ facts: { ask: [] } }));
    expect(item.load().fatal).toContain('"facts" must be an array');
  });
});

describe("a fact can be refused", () => {
  test("a deny rule loads beside the ask list", () => {
    const item = project({
      rulesets: { mine: { facts: [fact("mine-heredoc", "script-heredoc", "deny")] } },
      include: ["mine"],
    });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.facts.deny).toEqual([{ id: "mine-heredoc", fact: "script-heredoc" }]);
    expect(config.facts.ask).toEqual([]);
  });

  test("a config deny wins over a bundled ask with the same id", () => {
    const item = project({
      rulesets: { mine: { facts: [fact("u", "script-heredoc")] } },
      include: ["mine"],
      facts: [fact("u", "script-heredoc", "deny")],
    });
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.facts.deny.map((rule) => rule.id)).toEqual(["u"]);
    expect(config.facts.ask).toEqual([]);
  });

  test("a config that turns a deny fact into an ask is reported", () => {
    const item = project({
      rulesets: { mine: { facts: [fact("u", "script-heredoc", "deny")] } },
      include: ["mine"],
      facts: [fact("u", "script-heredoc")],
    });
    const config = item.load();
    expect(config.warnings.some((warning) => warning.includes('fact rule "u" dropped from deny'))).toBe(true);
    expect(config.facts.ask.map((rule) => rule.id)).toEqual(["u"]);
  });
});

describe("a path fact is decided like any other fact", () => {
  test("a path built from a variable is asked when a rule names it", () => {
    const item = project({ facts: [fact("ask-var", "path-variable")] });
    const config = item.load();
    const decide = (command: string) => evaluate(config, "bash", { command }, item.project);
    expect(decide(`cat "$F"`)).toMatchObject({ kind: "prompt", reason: "ask-var" });
    expect(decide(`echo x > "$F"`)).toMatchObject({ kind: "prompt" });
  });

  test("with no rule the item is recorded and the default permission decides", () => {
    const item = project({});
    const config = item.load();
    const seen: TraceEntry[] = [];
    const decision = evaluate(config, "bash", { command: `cat "$F"` }, item.project, (entry) => seen.push(entry));
    expect(decision).toEqual({ kind: "allow" });
    expect(seen).toContainEqual(
      expect.objectContaining({ where: "paths", source: { kind: "fact", fact: "path-variable" } }),
    );
  });
});

describe("a path in an option the gate cannot classify", () => {
  const command = "oddprogram --output=build/x.tar .";

  test.each([["allow", "allow"], ["ask", "prompt"], ["deny", "block"]] as const)(
    "records the %s path default once when no rule names it",
    (paths, expected) => {
      const item = project({ defaultPermission: { paths } });
      const config = item.load();
      for (const input of [command, "git other --output=build/x.tar"]) {
        const seen: TraceEntry[] = [];
        const decision = evaluate(config, "bash", { command: input }, item.project, (entry) => seen.push(entry));
        expect(decision.kind).toBe(expected);
        expect(seen.filter((entry) => entry.source.kind === "fact")).toEqual([
          { where: "paths", action: null, source: { kind: "fact", fact: "option-path" }, subject: "build/x.tar" },
        ]);
        expect(seen.filter((entry) => entry.subject === join(item.project, "build/x.tar"))).toMatchObject([
          { action: paths, source: { kind: "default", scope: "paths" } },
        ]);
      }
    },
  );

  test("a rule that names it asks where the path shows up", () => {
    const item = project({ facts: [fact("ask-opt", "option-path")] });
    const config = item.load();
    expect(evaluate(config, "bash", { command }, item.project)).toMatchObject({ kind: "prompt", reason: "ask-opt" });
  });

  test("a rule written for one operation does not decide it", () => {
    const item = project({ paths: [{ id: "reads-only", when: { patterns: ["build/x.tar"], ops: ["read"] }, action: "deny", examples: { match: [{ op: "read", path: "build/x.tar" }] } }] });
    const config = item.load();
    expect(evaluate(config, "bash", { command }, item.project)).toEqual({ kind: "allow" });
  });

  test("an all-operations denial wins even when the unknown option asks", () => {
    const item = project({
      paths: [{ id: "all-ops", when: { patterns: ["build/x.tar"] }, action: "deny", examples: { match: [{ op: "read", path: "build/x.tar" }] } }],
      facts: [fact("ask-opt", "option-path")],
    });
    expect(evaluate(item.load(), "bash", { command }, item.project)).toMatchObject({ kind: "block" });
  });
});

describe("individual unreadable facts", () => {
  test("each fact follows the switch for the check that reads it", () => {
    const item = project({
      facts: [fact("var", "path-variable"), fact("option", "option-path"), fact("inline", "script-inline")],
    });
    const config = item.load();
    for (const paths of [true, false]) {
      const enabled = { paths, commands: !paths };
      const run = (command: string) => evaluate({ ...config, enabled }, "bash", { command }, item.project).kind;
      expect(run('cat "$INPUT"')).toBe(paths ? "prompt" : "allow");
      expect(run("oddprogram --output=build/out.tar")).toBe(paths ? "prompt" : "allow");
      expect(run("python -c 'print(1)'")).toBe(paths ? "allow" : "prompt");
    }
  });

  test("a built word is recorded without unreadable and asks with it", () => {
    const item = project({ include: ["remote-write"] });
    const input = { command: "git $(printf status)" };
    const trace: TraceEntry[] = [];
    expect(evaluate(item.load(), "bash", input, item.project, (entry) => trace.push(entry)).kind).toBe("allow");
    expect(trace).toContainEqual(expect.objectContaining({ source: { kind: "fact", fact: "runtime-word" } }));
    item.config(onlyRulesets("remote-write", "unreadable"));
    expect(evaluate(item.load(), "bash", input, item.project).kind).toBe("prompt");
  });

  test("dropping the file rule keeps stdin and inline checks independent", () => {
    const item = project({ include: [{ id: "unreadable", remove: ["unreadable-script-file"] }] });
    const config = item.load();
    expect(config.warnings).toEqual([]);
    const run = (command: string) => evaluate(config, "bash", { command }, item.project).kind;
    expect(run("python job.py")).toBe("allow");
    expect(run("python -c 'print(1)'")).toBe("prompt");
    expect(run("echo text | bash")).toBe("prompt");
  });
});
