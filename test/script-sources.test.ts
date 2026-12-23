import { afterAll, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { evaluate } from "../src/gate";
import { cleanup, onlyRulesets, workspace } from "./support";

const work = workspace();
afterAll(() => cleanup(work));
const { project } = work;
const privateFiles = {
  id: "private", action: "deny", when: { patterns: ["private.sh", "-private.py", "my file.cjs", "plugin.cjs"], ops: ["read"] },
  examples: { match: [{ path: "private.sh", op: "read" }] },
};

test("a denied script is never opened, including nested, executable and preview sources", () => {
  work.file("private.sh", "fixture");
  symlinkSync("private.sh", join(project, "alias.sh"), "file");
  work.global({ ...onlyRulesets("irreversible", "unreadable"), paths: [privateFiles] });
  const config = work.load();
  const reads: string[] = [];
  const check = (command: string) => {
    reads.length = 0;
    return evaluate(config, "bash", { command }, project, undefined, {
      isScriptFile: () => true,
      readScript(path) {
        reads.push(basename(path));
        return "bash private.sh";
      },
    });
  };
  for (const command of [
    "bash private.sh", "./private.sh", "bash < private.sh", "bash alias.sh", "./alias.sh",
    "python -- -private.py",
  ]) {
    expect(check(command), command).toMatchObject({ kind: "block", reason: expect.stringContaining("private") });
    expect(reads, command).toEqual([]);
  }
  expect(check("bash entry.sh; bash entry.sh")).toMatchObject({ kind: "block" });
  expect(reads).toEqual(["entry.sh"]);
  expect(check("bash private.sh; git update-ref -d refs/heads/demo")).toMatchObject({ kind: "block", terminate: true });
  expect(reads).toEqual([]);
});

test("a builtin name is not a script path, but its file operands still count", () => {
  work.global({ ...onlyRulesets(), programs: [{ program: ".load", builtin: true, operands: [{ rest: "infer" }] }] });
  const config = work.load();
  const inspect = (command: string) => {
    const paths: string[] = [];
    const reads: string[] = [];
    evaluate(config, "bash", { command }, project, entry => {
      if (entry.where === "paths") paths.push(entry.subject);
    }, {
      isScriptFile: () => false,
      readScript(path) { reads.push(path); return "true"; },
    });
    return { paths, reads };
  };
  const file = join(project, "config.sh");
  for (const name of [".", ".load"]) {
    expect(inspect(`${name} ./config.sh`)).toEqual({ paths: [file], reads: [] });
  }
  const executable = join(project, ".load");
  expect(inspect("./.load")).toEqual({ paths: [executable], reads: [executable] });
});
