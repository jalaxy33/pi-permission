import { afterAll, describe, expect, test } from "bun:test";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { allRulesets, cleanup, onlyRulesets, workspace } from "./support";

const item = workspace("pi-permission-layers-");
afterAll(() => cleanup(item));

item.config(allRulesets);
const config = item.load();

function run(command: string) {
  return decide(command, config.commands, config.defaultPermission.commands, { facts: config.facts });
}
const action = (command: string) => run(command).action;

describe("wrappers are peeled, so the inner command decides", () => {
  test.each([
    ["time ls", "allow"],
    ["timeout 60 ls", "allow"],
    ["timeout -s KILL -k 5 30 ls", "allow"],
    ["nice -n 5 ls", "allow"],
    ["nice -5 ls", "allow"],
    ["nohup ls", "allow"],
    ["setsid -f ls", "allow"],
    ["stdbuf -o0 ls", "allow"],
    ["stdbuf -o 0 ls", "allow"],
    ["command -p ls", "allow"],
    ["env FOO=1 ls", "allow"],
  ] as const)("%s -> %s", (command, expected) => {
    expect(action(command)).toBe(expected);
  });

  test.each([
    "time git push",
    "timeout 60 git push",
    "nice -n 5 git push",
    "nohup git push",
    "setsid -f git push",
    "stdbuf -o0 git push",
    "command git push",
    "env FOO=1 git push",
    "timeout 60 bash -c 'git push'",
  ])("asks about the peeled command, not the wrapper: %s", (command) => {
    expect(run(command).action).toBe("ask");
  });

  test("assignments and nested wrappers preserve the inner command and its default", () => {
    const ws = workspace("pi-permission-wrapped-");
    try {
      ws.config(onlyRulesets("record"));
      const record = ws.load();
      for (const prefix of [
        "LANG=C timeout 5", "X=1 Y=2 env Z=3", "LANG=C command -p", "LC_ALL=C nice -n 5",
        "LANG=C nohup", "LANG=C setsid -f", "LANG=C stdbuf -oL", "nice ".repeat(10),
      ]) {
        const commit = `${prefix} git commit -m demo`;
        expect(evaluate(record, "bash", { command: commit }, ws.project).kind, commit).toBe("prompt");
        const status = `${prefix} git status`;
        expect(run(status).action, status).toBe("allow");
        expect(decide(status, config.commands, "deny"), status).toMatchObject({ action: "deny", matched: false });
      }
    } finally {
      cleanup(ws);
    }
  });

  test("a shape the table does not cover stays a wrapper question", () => {
    expect(run("env -v ls").action).toBe("ask");
    expect(run("env -i ls").action).toBe("allow");
    expect(run("LANG=C timeout -v 5 ls").action).toBe("ask");
    for (const command of ["env -S 'echo hi'", "env -S'echo hi'", "env --split-string='echo hi'"]) {
      expect([command, action(command)]).toEqual([command, "ask"]);
    }
    expect(run("xargs -I {} rm -rf {}").action).toBe("ask");
    expect(run("strace git push").action).toBe("ask");
  });

  test("long forms are peeled too", () => {
    expect(run("timeout --preserve-status 5 git push").action).toBe("ask");
    expect(run("timeout --signal=KILL 5 git push").action).toBe("ask");
    expect(action("nice --adjustment=5 ls")).toBe("allow");
    expect(action("setsid --wait ls")).toBe("allow");
    expect(action("stdbuf --output=L ls")).toBe("allow");
    // `time -v` is not a bash keyword option, so it is not peeled.
    expect(action("time -v ls")).toBe("ask");
    expect(action("time -p ls")).toBe("allow");
  });

  test("a wrapper shape the table does not peel falls back to the wrapper rule", () => {
    expect(run("time -o /tmp/x git push").action).toBe("ask");
    expect(run("timeout 5").action).toBe("ask");
  });
});

describe("shell keywords", () => {
  test.each([
    "if true; then rm -rf junk; fi",
    "for f in *; do rm -rf \"$f\"; done",
    "while true; do git push; done",
    "! rm -rf junk",
    "{ rm -rf junk; }",
    "then git push",
  ])("asks about the command after the keyword: %s", (command) => {
    expect(action(command)).toBe("ask");
  });

  test("keywords are only keywords in command position", () => {
    expect(action("cp a in")).toBe("allow");
    expect(action("grep -w in file.txt")).toBe("allow");
    expect(action(`git commit -m "if then do"`)).toBe("ask");
  });
});

describe("unresolved variables keep their basename", () => {
  // Secrets are path rules, so these go through the gate, not decide().
  const gate = (command: string) =>
    evaluate(config, "bash", { command }, item.project).kind;

  test("file operands and shell scripts use the directory reached before a wrapped call", () => {
    item.file("sub/job.sh", "git commit -m demo");
    expect(gate("LANG=C nice git tag -F.env v1")).toBe("block");
    const result = evaluate(config, "bash", { command: "cd sub && LANG=C timeout 5 bash job.sh" }, item.project);
    expect(result).toMatchObject({ kind: "prompt", reason: "creates a commit" });
  });

  test("a secret behind a variable still matches", () => {
    expect(gate(`cat "$HOME/.ssh/id_rsa"`)).toBe("block");
    expect(gate("cat ${DIR}/id_rsa")).toBe("block");
    expect(gate(`cat "$HOME/.env"`)).toBe("block");
    expect(gate(`cat ".env.$MODE"`)).toBe("block");
    expect(gate(`rm "$HOME/.ssh/id_ed25519"`)).toBe("block");
  });

  test("a bare variable is not a path", () => {
    expect(gate("cat ${UNSET}")).toBe("allow");
    expect(gate("echo $UNSET")).toBe("allow");
  });
});
