import { afterEach, beforeEach, expect, test } from "bun:test";
import { explain } from "../src/explain";
import { evaluate } from "../src/gate";
import type { ProgramDeclaration } from "../src/shell/programs";
import type { CommandDeclaration } from "../src/types";
import { audit, auditSet, failed } from "./audit";
import { cleanup, onlyRulesets, workspace, type Workspace } from "./support";

let work: Workspace;
beforeEach(() => { work = workspace("programs-"); });
afterEach(() => cleanup(work));

const family: ProgramDeclaration = {
  program: ["dispatch", "relay"], versioned: true,
  options: [
    { names: ["--profile"], role: "text" },
    { names: ["--input", "-i"], role: "read", stream: "-", attached: true },
  ],
};
const variant: ProgramDeclaration = { program: "dispatch3", options: [{ names: ["--format"], role: "text" }] };
const rule: CommandDeclaration = {
  id: "ship", action: "ask", when: { program: "dispatch3", subcommand: ["ship"] },
  examples: {
    match: ["dispatch3 --format plain --profile lab ship"],
    noMatch: ["dispatch3 --profile ship show", "dispatch3 --profile lab show", "relay3 ship"],
  },
};

test("adding a version-specific option preserves family syntax in the gate, diagnostics and audits", () => {
  for (const programs of [[family, variant], [variant, family]]) {
    work.global({ ...onlyRulesets(), programs, commands: [rule] });
    const config = work.load();
    expect(config.fatal).toBeUndefined();
    for (const command of [...rule.examples.match, ...rule.examples.noMatch!]) {
      const verdict = command === rule.examples.match[0] ? "prompt" : "allow";
      expect(evaluate(config, "bash", { command }, work.project).kind).toBe(verdict);
      expect(explain(config, "bash", { command }, work.project).verdict).toBe(verdict);
    }
    const [report] = audit(work.globalPath, { conditions: true });
    expect(report.rules.filter(failed)).toEqual([]);
    const direct = auditSet("direct", { programs, commands: [rule] }, work.project, { conditions: true });
    expect(direct.rules).toEqual(report.rules);
    const isolated = auditSet("isolated", { commands: [rule] }, work.project, { programs: config.programs });
    expect(isolated.rules.filter(failed)).toEqual([]);
  }
});

test("file options survive policy removal, wrappers and reload without leaking to lookalike names", () => {
  const paths = [{ id: "protect", action: "deny", when: { patterns: ["private", "-"], ops: ["read"] },
    examples: { match: [{ op: "read", path: "private" }] } }];
  work.global({ ...onlyRulesets(), programs: [family, variant], paths });
  const config = work.load();
  const check = (command: string) => evaluate(config, "bash", { command }, work.project).kind;
  for (const command of [
    "dispatch3 --input private", "relay3.12.exe -iprivate", "env X=a dispatch --input=private",
    "bash -c 'dispatch3 --input private'", "dispatch3 --input ./-",
  ]) expect(check(command), command).toBe("block");
  for (const command of ["dispatch3 --input -", "dispatch3-config -iprivate", "relayish -iprivate"]) {
    expect(check(command), command).toBe("allow");
  }
  work.global({ ...onlyRulesets(), paths });
  expect(evaluate(work.load(), "bash", { command: "relay3 -iprivate" }, work.project).kind).toBe("allow");
  expect(check("relay3 -iprivate")).toBe("block");
});

test("a local spelling changes meaning at a verb without clearing other file options", () => {
  work.global({ programs: [
    { program: "tool", options: [
      { names: ["--file"], role: "read" },
      { names: ["-m"], local: true, role: "text" },
    ] },
    { program: "tool", subcommand: ["run", ["task", "run"]], options: [{ names: ["-m"], role: "read" }] },
  ] });
  const c = work.load();
  const check = (command: string) => evaluate(c, "bash", { command }, work.project).kind;
  expect(check("tool -m .env run")).toBe("allow");
  expect(check("tool run -m .env")).toBe("block");
  expect(check("tool task run --file=.env")).toBe("block");
});

test("interpreter settings stop at the child argument boundary", () => {
  work.global({ preset: "paranoid", programs: [
    { program: "interpreter", runner: "shell", noexec: ["parse"], options: [
      { names: ["--parse"], id: "parse", role: "flag" }, { names: ["--run"], role: "shell-code" },
    ] },
    { program: "engine", runner: "script", versioned: true, afterOperand: "forward",
      options: [{ names: ["--code"], role: "inline" }, { names: ["--module"], role: "module" }] },
  ] });
  const config = work.load();
  const check = (command: string) => explain(config, "bash", { command }, work.project);
  expect(check("interpreter --parse --run 'git push'").verdict).toBe("allow");
  expect(check("interpreter --run 'git push' --parse").verdict).toBe("prompt");
  expect(check("engine3.4 --code body").verdict).toBe("prompt");
  expect(check("engine3-config --code body").verdict).toBe("allow");
  expect(check("engine3.4 --module mod").trace.some(t => t.source.kind === "fact" && t.source.fact === "script-module")).toBe(true);
  const ids = check("engine job.py --code body").trace.flatMap(t => t.source.kind === "rule" ? [t.source.id] : []);
  expect(ids).toEqual(["unreadable-script-file"]);
});

test("program lookup never interprets inherited object properties as declarations", () => {
  work.global({ programs: [{ program: "constructor", options: [{ names: ["--input"], role: "read" }] }] });
  const config = work.load();
  expect(config.fatal).toBeUndefined();
  expect(evaluate(config, "bash", { command: "constructor --input .env" }, work.project).kind).toBe("block");
  expect(evaluate(config, "bash", { command: "toString --help" }, work.project).kind).toBe("allow");
});

test("a wrapper does not grant the payload or borrow its flags, and keeps its own output", () => {
  work.global({ ...onlyRulesets("secrets", "remote-write"),
    programs: [{ program: "relay", wrapper: { positional: 1 }, options: [{ names: ["--log"], role: "write" }] }],
    commands: [
      { id: "outer", action: "deny", when: { program: "relay", args: ["deploy"] },
        examples: { match: ["relay 4 deploy"] } },
      { id: "timed", action: "deny", when: { program: "timeout" }, examples: { match: ["timeout 4 git status"] } },
      { id: "forward", action: "allow", when: { program: "relay" }, examples: { match: ["relay 4 git status"] } },
    ],
  });
  const c = work.load();
  expect(c.fatal).toBeUndefined();
  const check = (command: string) => evaluate(c, "bash", { command }, work.project).kind;
  expect(check("relay 4 deploy")).toBe("block");
  expect(check("relay 4 git push")).toBe("prompt");
  expect(check("bash +o pipefail -c 'git push'")).toBe("prompt");
  const log = explain(c, "bash", { command: "relay --log GIT_PAGER=tool 4 git status" }, work.project);
  expect(log.trace.some(t => t.source.kind === "fact" && t.source.fact === "option-command")).toBe(false);
  expect(check("relay --log .env 4 git status")).toBe("block");
  expect(check("relay 4 git status --log .env.example")).toBe("allow");
  expect(check("timeout 4 git status")).toBe("block");
});

test("a wrapper directory reaches nested calls but not shell redirections or the next command", () => {
  work.global({
    programs: [
      { program: "relay", wrapper: {}, options: [{ names: ["-C"], role: "cwd" }] },
      { program: "job", caseInsensitiveVerb: true, beforeVerb: { first: ["sqlite"], count: 2 } },
      { program: "job", subcommand: ["run"], options: [{ names: ["--input"], role: "read" }] },
    ],
    paths: [{ id: "protected", action: "deny", when: { patterns: ["docs/input"], ops: ["read"] },
      examples: { match: [{ path: "docs/input", op: "read" }] } }],
  });
  const c = work.load();
  const check = (command: string) => evaluate(c, "bash", { command }, work.project).kind;
  expect(check("relay -C docs job sqlite demo.db RUN --input input")).toBe("block");
  expect(check("job sqlite .env RUN --input public")).toBe("block");
  expect(check("relay -C docs bash -c 'cat input'")).toBe("block");
  expect(check("relay -C docs cat public < input; cat input")).toBe("allow");
  expect(check("relay -C docs git -C .. hash-object input")).toBe("allow");
});

test("execution facts use the actual source, not matching text in a message", () => {
  work.global(onlyRulesets());
  const c = work.load();
  const facts = (command: string) => explain(c, "bash", { command }, work.project).trace
    .flatMap(t => t.source.kind === "fact" ? [t.source.fact] : []);
  expect(facts("env GIT_PAGER=tool git log")).toContain("option-command");
  expect(facts("git config set alias.job show")).toContain("alias-definition");
  expect(facts("git commit -m EDITOR=tool")).not.toContain("option-command");
  expect(facts("printf '%s' -c alias.job=show")).not.toContain("alias-definition");
  expect(facts("alias job")).not.toContain("alias-definition");
  work.file("docs/status", "not an operand");
  const { trace } = explain(c, "bash", { command: "git -C docs status" }, work.project);
  expect(trace.some(t => t.where === "paths")).toBe(false);
});

test("conflicts and misplaced declarations fail visibly rather than partially loading", () => {
  for (const programs of [
    [family, { program: "dispatch3", options: [{ names: ["--profile"], role: "read" }] }],
    [{ program: "git", subcommand: ["commit"], options: [{ names: ["-F"], role: "text" }] }],
    [{ program: "demo", options: [{ names: ["-z"], role: "flag", clears: ["absent"] }] }],
    [{ program: "demo", options: [{ names: ["--file"], role: "redd" }] }],
    [{ program: "demo", wrapper: { assignmentsOnly: "false" } }],
    [{ program: "demo", options: [{ names: ["-p"], role: "read", entry: true }] }],
    [{ program: "demo", shellEnv: { name: "INIT" } }],
    [{ program: "demo", options: [{ names: ["--file"], role: "shell", unlessAny: ["absent"] }] }],
    [{ program: "demo", options: [{ names: ["--reset"], role: "flag", envEffect: "clear" }] }],
    [{ program: "demo", dashOperands: "x", options: [{ names: ["-x"], role: "flag" }] }],
    [{ program: "demo", stdin: "shell", runner: "script" }],
    [{ program: "demo", operands: [{ rest: "read", writeIfAny: ["absent"] }] }],
    [{ program: "demo", operands: [{ first: "cwd", rest: "text" }] }],
    [{ program: "demo", wrapper: {} }, { program: "demo", task: {} }],
    [{ program: "demo", options: [
      { id: "left", names: ["-l"], role: "flag", sets: ["right"] },
      { id: "right", names: ["-r"], role: "flag", sets: ["left"] },
    ] }],
  ]) {
    work.global({ programs });
    const c = work.load();
    expect(c.fatal).toBeDefined();
    expect(evaluate(c, "bash", { command: "date" }, work.project).kind).toBe("block");
  }
  work.global({});
  work.config({ programs: [family] });
  expect(work.load(true).fatal).toContain("global");
  expect(work.load(false).fatal).toBeUndefined();
});
