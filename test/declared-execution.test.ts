import { afterAll, expect, test } from "bun:test";
import { explain } from "../src/explain";
import { cleanup, onlyRulesets, workspace } from "./support";

const work = workspace("entrypoints-");
afterAll(() => cleanup(work));
work.global({
  ...onlyRulesets("remote-write", "secrets"),
  programs: [
    {
      program: "engine", versioned: true, runner: "script", afterOperand: "forward",
      options: [
        { names: ["-x", "--run"], role: "module", entry: true, attached: true },
        { names: ["-p"], role: "module" },
        { names: ["-t", "--test"], role: "flag", boolean: true, equivalent: true, entry: true },
      ],
    },
    { program: "engine", versioned: true, subcommand: ["eval"], operands: [{ first: "inline", rest: "infer" }] },
    { program: "submit", stdin: "shell" },
    { program: "schedule", stdin: "script", operands: [{ rest: "script", stream: "-" }] },
  ],
});
const config = work.load();
const inspect = (command: string) => explain(config, "bash", { command }, work.project);
const facts = (command: string) => inspect(command).trace.flatMap(t => t.source.kind === "fact" ? [t.source.fact] : []);

test("a bound entry point consumes the invocation; preloading still leaves a main script", () => {
  expect(config.fatal).toBeUndefined();
  for (const command of [
    "python3 -m demo job.py", "python3 -mdemo job.py", "pypy3.10 -mdemo job.py",
    "engine3 -xmain job.py", "engine3 --run=main job.py", "engine -x main -p extra job.py",
  ]) expect(facts(command), command).toEqual(["script-module"]);
  for (const command of ["node --require lib job.js", "engine3 -p lib job.py"]) {
    expect(facts(command), command).toEqual(["script-module", "script-file"]);
  }
  expect(facts("python3 -W -m job.py")).toEqual(["script-file"]);
  expect(facts("node job.js --test")).toEqual(["script-file"]);
  expect(facts("engine -vt job.py")).toEqual([]);
  expect(facts("engine --test --test=false job.py")).toEqual(["script-file"]);
  expect(facts("engine job.py --test")).toEqual(["script-file"]);
  expect(facts("lua -e 'print(1)' job.lua")).toEqual(["script-inline", "script-file"]);
});

test("an expression is code, not a filename, and a missing expression cannot consume a later file", () => {
  for (const command of ["deno eval .env", "engine3 eval .env"]) {
    expect(facts(command), command).toEqual(["script-inline"]);
    expect(inspect(command).verdict).toBe("allow");
  }
  expect(facts("engine3 eval $(printf expr) arg.js")).toEqual(["runtime-word"]);
  expect(inspect("engine3 eval $(printf expr) .env").verdict).toBe("block");
});

test("a schedule is opaque even if its input happens to look like a shell command", () => {
  expect(inspect("submit <<< 'git push'").verdict).toBe("prompt");
  expect(inspect("schedule <<< 'git push'").verdict).toBe("allow");
  expect(facts("schedule <<< 'git push'")).toEqual(["script-stdin"]);
  expect(facts("schedule -")).toEqual(["script-stdin"]);
  expect(facts("schedule ./-")).toEqual(["script-file"]);
  expect(facts("sed -f - notes")).toEqual(["script-stdin"]);
  expect(facts("grep -f - notes")).toEqual([]);
});

test("only shell invocations can install handlers or change later path resolution", () => {
  work.file("sub/action", "git push");
  for (const command of ["cd sub", "command cd sub", "pushd sub", "export D=sub; cd \"$D\""]) {
    expect(inspect(command + "; bash action").verdict, command).toBe("prompt");
  }
  for (const command of ["./cd sub", "env cd sub", "timeout 2 cd sub", "env export D=sub; cd \"$D\""]) {
    expect(inspect(command + "; bash action").verdict, command).toBe("allow");
  }
  expect(inspect("bash --rcfile .env -c true").verdict).toBe("allow");
  expect(inspect("bash --rcfile .env -ic true").verdict).toBe("block");
  expect(inspect("trap -- 'git push' EXIT").verdict).toBe("prompt");
  expect(inspect("trap -p 'git push'").verdict).toBe("allow");
  expect(inspect("env trap 'git push' EXIT").verdict).toBe("allow");
  expect(facts("echo hi | trap 'echo ok' EXIT")).toEqual([]);
});
