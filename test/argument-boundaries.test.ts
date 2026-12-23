import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { explain } from "../src/explain";
import { collectTargets } from "../src/shell/ops";
import { cleanup, onlyRulesets, workspace } from "./support";

const work = workspace();
afterAll(() => cleanup(work));
work.global({
  ...onlyRulesets("remote-write", "irreversible", "remote-exec", "secrets"),
  programs: [
    { program: "client", subcommand: ["run"], afterOperand: "data", options: [
      { names: ["--preview"], role: "flag" }, { names: ["--label"], role: "text" },
    ] },
    { program: "relay", wrapper: { assignmentsOnly: true }, options: [
      { names: ["--log"], role: "text" }, { names: ["--build"], role: "value" },
    ] },
  ],
  commands: [
    { id: "run", action: "ask", when: { program: "client", subcommand: ["run"], unlessFlag: ["--preview"] },
      examples: { match: ["client run job"] } },
    { id: "outer", action: "deny", when: { program: "relay", anyFlag: ["--log"] },
      examples: { match: ["relay --log file task"] } },
  ],
  paths: [{ id: "local", action: "deny", when: { patterns: ["app/config"] },
    examples: { match: [{ op: "read", path: "app/config" }] } }],
});
const config = work.load();
const inspect = (command: string) => explain(config, "bash", { command }, work.project);
const ids = (command: string) => inspect(command).trace.flatMap(t => t.source.kind === "rule" ? [t.source.id] : []);

test("a dynamic operand cannot turn a payload argument into a client preview", () => {
  expect(config.fatal).toBeUndefined();
  for (const program of ["docker compose", "docker-compose"]) {
    for (const verb of ["run", "exec"]) {
      const prefix = `${program} ${verb}`;
      expect(inspect(`${prefix} $(printf app) $(printf tool) --dry-run`).verdict).toBe("prompt");
      expect(inspect(`${prefix} $(printf app) --help`).verdict).toBe("prompt");
      expect(inspect(`${prefix} -u $(printf name) --dry-run app tool`).verdict).toBe("allow");
    }
  }
  const dynamic = inspect("client run $(printf job) --preview");
  expect(dynamic.verdict).toBe("prompt");
  expect(dynamic.trace).toContainEqual(expect.objectContaining({ action: null, source: { kind: "fact", fact: "runtime-word" } }));
  expect(ids("client run --label $(printf value) --preview job")).toEqual([]);
});

test("shell options may precede the code operand but script arguments cannot change shell mode", () => {
  for (const command of [
    "bash -c -- 'git push'", "bash -c -e 'git push'", "bash -ec -- 'git push'",
    "bash -c -o pipefail -- 'git push'", "bash -n +n -c 'git push'", "bash -c 'git push' -n",
  ]) expect(ids(command), command).toEqual(["git-push"]);
  for (const command of ["bash -c -n 'git push'", "bash -n +n -n -c 'git push'", "bash -c true -c 'git push'", "fish -c -- 'git push'"]) {
    expect(ids(command), command).toEqual([]);
  }
  expect(ids("bash -c -- 'cat .env'")).toEqual(["secrets-env"]);
});

test("wrapper values are neither commands nor assignments, and both layers retain their rules", () => {
  expect(ids("env -iu LANG git push")).toEqual(["git-push"]);
  expect(ids("env - git push")).toEqual(["git-push"]);
  expect(ids("env -- - git push")).toEqual(["git-push"]);
  expect(ids("env --unset=LANG git update-ref -d refs/heads/topic")).toEqual(["git-update-ref"]);
  expect(ids("env -i -S 'printf x' git push")).toEqual([]);
  expect(ids("relay --build 'printf x' git push")).toEqual([]);
  expect(ids("relay --log report A=1 git push")).toEqual(["outer", "git-push"]);
  const facts = (command: string) => inspect(command).trace.flatMap(t => t.source.kind === "fact" ? [t.source.fact] : []);
  expect(facts("env -i GIT_PAGER=tool git log")).toContain("option-command");
  expect(facts("env --argv0 GIT_PAGER=tool git log")).not.toContain("option-command");
});

test("the wrapper's directory belongs to its child, not the shell", () => {
  expect(ids("env -C app cat config")).toEqual(["local"]);
  expect(ids("env --chdir=app cat safe > config; cat config")).toEqual([]);
  expect(ids("env --env0-from=.env git status")).toEqual(["secrets-env"]);
  expect(collectTargets("env -C app --env0-from=vars cat input", work.project)).toEqual([
    { path: join(work.project, "vars"), op: "read" }, { path: join(work.project, "app/input"), op: "read" },
  ]);
});

test("ownership is not a file and --reference leaves all operands as targets", () => {
  expect(collectTargets("chown --from=old new file", work.project)).toEqual([{ path: "file", op: "write" }]);
  expect(collectTargets("chown -R --reference=owner file", work.project)).toEqual([
    { path: "owner", op: "read" }, { path: "file", op: "write" },
  ]);
});
