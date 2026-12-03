import { afterAll, describe, expect, test } from "bun:test";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { cleanup, workspace } from "./support";

const item = workspace("pi-permission-layers-");
afterAll(() => cleanup(item));

item.config({ preset: "paranoid" });
const config = item.load();

function run(command: string) {
  return decide(command, config.commands, config.defaultPermission.commands, 0, { facts: config.facts.ask });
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
  ])("%s -> %s", (command, expected) => {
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
    const verdict = run(command);
    expect(verdict.action).toBe("ask");
    // Every wrapper is peeled down to the same inner command, so one key.
    expect(verdict.grants).toEqual(run("git push").grants);
  });

  test("a shape the table does not cover stays a wrapper question", () => {
    expect(run("env -i ls").grants[0]).toStartWith("rule:exec-relay:");
    expect(run("env -S 'git push'").action).toBe("ask");
    expect(run("xargs -I {} rm -rf {}").action).toBe("ask");
    expect(run("strace git push").grants[0]).toStartWith("rule:exec-wrapper:");
  });

  test("long forms are peeled too", () => {
    expect(run("timeout --preserve-status 5 git push").grants).toEqual(run("git push").grants);
    expect(run("timeout --signal=KILL 5 git push").grants).toEqual(run("git push").grants);
    expect(action("nice --adjustment=5 ls")).toBe("allow");
    expect(action("setsid --wait ls")).toBe("allow");
    expect(action("stdbuf --output=L ls")).toBe("allow");
    // `time -v` is not a bash keyword option, so it is not peeled.
    expect(action("time -v ls")).toBe("ask");
    expect(action("time -p ls")).toBe("allow");
  });

  test("a wrapper shape the table does not peel falls back to the wrapper rule", () => {
    expect(run("time -o /tmp/x git push").grants[0]).toStartWith("rule:exec-wrapper:");
    expect(run("timeout 5").grants[0]).toMatch(/^rule:exec-wrapper:[0-9a-f]{16}$/);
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

  test("a secret behind a variable still matches", () => {
    expect(gate(`cat "$HOME/.ssh/id_rsa"`)).toBe("block");
    expect(gate("cat ${DIR}/id_rsa")).toBe("block");
    expect(gate(`cat "$HOME/.env"`)).toBe("block");
    expect(gate(`rm "$HOME/.ssh/id_ed25519"`)).toBe("block");
  });

  test("a bare variable is not a path", () => {
    expect(gate("cat ${UNSET}")).toBe("allow");
    expect(gate("echo $UNSET")).toBe("allow");
  });
});
