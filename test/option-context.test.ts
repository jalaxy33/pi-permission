import { afterAll, expect, test } from "bun:test";
import { explain } from "../src/explain";
import { evaluate } from "../src/gate";
import { cleanup, onlyRulesets, workspace } from "./support";

const work = workspace();
afterAll(() => cleanup(work));
work.global({
  ...onlyRulesets(),
  paths: [{ id: "label", action: "ask", when: { patterns: ["--help"], ops: ["write"] },
    examples: { match: [{ path: "--help", op: "write" }] } }],
});
const config = work.load();
const check = (command: string) => explain(config, "bash", { command }, work.project);
const facts = (command: string) => check(command).trace.flatMap(t => t.source.kind === "fact" ? [t.source.fact] : []);

test("a print expression is optional and does not consume a preload option", () => {
  expect(facts("node -p -r lib")).toEqual(["script-module"]);
  expect(facts("node -p 42 -r lib")).toEqual(["script-inline", "script-module"]);
  expect(facts("node --print=1 value -r lib")).toEqual(["script-inline", "script-module"]);
  expect(facts("node --print 1 value -r lib")).toEqual(["script-inline"]);
  expect(facts('node -p "$EXPR"')).toEqual(["runtime-word"]);
  expect(facts('node -p "1+$N"')).toContain("script-inline");
});

test("only a binding supplied to the program turns trailing switches into filenames", () => {
  const cmd = "chmod 600 plain --help";
  expect(check(cmd).verdict).toBe("allow");
  expect(check(`POSIXLY_CORRECT= ${cmd}`).verdict).toBe("prompt");
  expect(check(`export POSIXLY_CORRECT=1; env -i ${cmd}`).verdict).toBe("allow");
  expect(check(`env POSIXLY_CORRECT=1 ${cmd}`).verdict).toBe("prompt");
  expect(facts(`POSIXLY_CORRECT=1 env -u "$KEY" ${cmd}`)).toContain("runtime-word");
});

test("an uncertain operand boundary cannot turn a trailing filename into a definite flag", () => {
  work.global({
    ...onlyRulesets(),
    programs: [{ program: "label", afterOperand: { dataIfSet: "LITERAL" } }],
    commands: [{ id: "verbose", action: "ask", when: { program: "label", anyFlag: ["--verbose"] },
      examples: { match: ["label --verbose item"] } }],
  });
  const policy = work.load();
  const run = (args: string) => explain(policy, "bash", { command: `LITERAL=1 env -u "$KEY" label ${args}` }, work.project);
  expect(run("--verbose item").verdict).toBe("prompt");
  expect(run("item --verbose").verdict).toBe("allow");
  expect(run("--verbose item --verbose").verdict).toBe("prompt");
});

test("disabled or uncertain startup sources are not opened for inspection", () => {
  const reads: string[] = [];
  const inspect = (command: string) => evaluate(config, "bash", { command }, work.project, undefined, {
    isScriptFile: () => false,
    readScript(path) { reads.push(path); return "true"; },
  });
  inspect("BASH_ENV=init bash -o posix -c true");
  inspect("POSIXLY_CORRECT=1 bash --rcfile init -ic true");
  const dynamic = 'BASH_ENV=init bash -o "$MODE" -c true';
  inspect(dynamic);
  expect(reads).toEqual([]);
  expect(facts(dynamic)).toContain("runtime-word");
  inspect("BASH_ENV=init bash -o posix +o posix -c true");
  expect(reads).toHaveLength(1);
});

test("conditional file roles preserve the target without assuming a read", () => {
  const options = [
    { names: ["--save"], role: "flag", id: "save" },
    { names: ["--mode"], role: "value", ifValue: "edit", sets: ["save"] },
    { names: ["--item"], role: "read", writeIfAny: ["save"] },
  ];
  work.global({
    ...onlyRulesets(), defaultPermission: { paths: "ask" },
    programs: [
      { program: "render", options, operands: [{ rest: "read", writeIfAny: ["save"] }] },
      { program: "copy", options, operands: [{ ifAny: ["save"], rest: "read", last: "write" }, { rest: "read" }] },
    ],
    paths: [{ id: "inputs", action: "allow", when: { patterns: ["*.txt"], ops: ["read"] },
      examples: { match: [{ path: "note.txt", op: "read" }] } }],
  });
  const policy = work.load();
  expect(policy.fatal).toBeUndefined();
  const run = (command: string) => explain(policy, "bash", { command }, work.project);
  expect(run("render --mode view note.txt").verdict).toBe("allow");
  expect(run("render --mode edit note.txt").verdict).toBe("prompt");
  for (const command of ['render --mode "$MODE" note.txt', 'render --mode "$MODE" --item note.txt',
    'copy --mode "$MODE" input.txt note.txt']) {
    const result = run(command);
    expect(result.verdict, command).toBe("prompt");
    expect(result.trace.flatMap(t => t.source.kind === "fact" ? [t.source.fact] : [])).toEqual(["runtime-word"]);
    expect(result.trace.filter(t => t.where === "paths" && t.action === "ask")).toHaveLength(1);
  }
  const same = run('copy --mode "$MODE" note.txt');
  expect(same.verdict).toBe("allow");
  expect(same.trace.some(t => t.source.kind === "fact")).toBe(false);
});

test("a conditional switch cannot grant access while its value is unresolved", () => {
  work.global({
    ...onlyRulesets(), defaultPermission: { commands: "deny" },
    programs: [{ program: "format", options: [
      { names: ["--wide"], role: "flag", id: "wide" },
      { names: ["--style"], role: "value", ifValue: "wide", sets: ["wide"] },
      { names: ["--reset"], role: "value", ifValue: "wide", clears: ["wide"] },
    ] }],
    commands: [{ id: "wide", action: "allow", when: { program: "format", anyFlag: ["--wide"] },
      examples: { match: ["format --style wide"] } }],
  });
  const policy = work.load();
  expect(policy.fatal).toBeUndefined();
  const run = (command: string) => explain(policy, "bash", { command }, work.project);
  expect(run("format --style wide").verdict).toBe("allow");
  expect(run('STYLE=wide; format --style "$STYLE"').verdict).toBe("allow");
  expect(run('STYLE=wide; format --wide --reset="$STYLE"').verdict).toBe("block");
  const unresolved = run('format --wide --reset "$STYLE"');
  expect(unresolved.verdict).toBe("block");
  expect(unresolved.trace).toContainEqual(expect.objectContaining({ action: null, source: { kind: "fact", fact: "runtime-word" } }));
  expect(run('format --reset "$STYLE" --wide').verdict).toBe("allow");
});
