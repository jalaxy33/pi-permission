import { afterAll, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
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
    "python -- -private.py", "bash --rcfile private.sh -ic true", "BASH_ENV=private.sh bash -c true",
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

test("a module is an execution source independently of a local path", () => {
  work.file("plugin.cjs", "fixture");
  work.global({ ...onlyRulesets(), paths: [privateFiles], enabled: { commands: false } });
  const paths = work.load();
  work.global({ ...onlyRulesets(), enabled: { paths: false }, facts: [
    { id: "module", when: { fact: "script-module" }, action: "deny", examples: { match: ["node -r pkg main.js"] } },
  ] });
  const modules = work.load();
  const check = (command: string) => [paths, modules].map(c => evaluate(c, "bash", { command }, project).kind);
  for (const option of [
    "-r ./plugin.cjs", "--require=./plugin.cjs", '--import "./plugin.cjs?v=1"',
    "--import " + pathToFileURL(join(project, "my file.cjs")).href,
    "--experimental-loader ./plugin.cjs", "--experimental-loader=./plugin.cjs",
  ]) {
    expect(check(`node ${option} -e 0`), option).toEqual(["block", "block"]);
    expect(check(`node -e 0 ${option}`), option).toEqual(["block", "block"]);
  }
  expect(check('node --import "./plugin.cjs?v=$VERSION" -e 0')).toEqual(["block", "block"]);
  expect(check('node --import "./$DIR/plugin.cjs?v=1" -e 0')).toEqual(["block", "block"]);
  expect(check('node --import="./$DIR/my%20file.cjs#part" -e 0')).toEqual(["block", "block"]);
  expect(check('node --require "./$DIR/plugin.cjs?v=1" -e 0')).toEqual(["allow", "block"]);
  work.file("plugin.cjsXv=1", "matched by the shell");
  expect(check("node --import ./plugin.cjs?v=1 -e 0")).toEqual(["allow", "block"]);
  for (const name of ["plugin.cjs", "node:path", "@org/package", "$(printf x)"]) {
    expect(check("node -e 0 -r " + name)).toEqual(["allow", "block"]);
  }
  for (const text of ["node main.js", "node -e 0 --", "node -e 0 data.js"]) {
    expect(check(text + " -r pkg")).toEqual(["allow", "allow"]);
  }
  expect(check("node -e 0 plugin.cjs")).toEqual(["block", "allow"]);
});

test("startup cd applies to the shell body and main script, not the caller", () => {
  work.global({ ...onlyRulesets(), paths: [
    { id: "notes", action: "ask", when: { patterns: ["docs/note.txt"] },
      examples: { match: [{ path: "docs/note.txt", op: "read" }] } },
  ] });
  const config = work.load();
  const reads: string[] = [];
  const check = (command: string) => evaluate(config, "bash", { command }, project, undefined, {
    isScriptFile: () => false,
    readScript(path) {
      reads.push(path);
      if (path === join(project, "init")) return "cd docs";
      if (path === join(project, "docs/main.sh")) return "cat note.txt";
    },
  }).kind;
  expect(check("bash --rcfile init -ic 'cat note.txt'")).toBe("prompt");
  expect(check("BASH_ENV=init bash -c 'cat note.txt'")).toBe("prompt");
  expect(check("BASH_ENV=init bash -c true > note.txt; cat note.txt")).toBe("allow");
  reads.length = 0;
  expect(check("BASH_ENV=init bash -c true; BASH_ENV=init bash main.sh")).toBe("prompt");
  expect(reads).toEqual([join(project, "init"), join(project, "docs/main.sh")]);
});

test("only the active startup file runs; it cannot disable the main command", () => {
  work.file("startup", "git push");
  work.file("quiet", "true");
  work.global({ ...onlyRulesets("remote-write"), paths: [privateFiles] });
  const config = work.load();
  const check = (command: string) => evaluate(config, "bash", { command }, project).kind;
  work.global(onlyRulesets("unreadable"));
  const unreadable = work.load();
  expect(evaluate(unreadable, "bash", { command: 'bash --rcfile "$(printf x)" -ic true' }, project).kind).toBe("prompt");
  expect(evaluate(unreadable, "bash", { command: "bash --norc --rcfile $(printf x) -ic true" }, project).kind).toBe("allow");
  for (const command of [
    "bash --rcfile quiet --init-file startup -ic true", "bash --norc --rcfile quiet -ic 'git push'",
    "BASH_ENV=startup bash --norc -c true", "BASH_ENV=quiet env -i BASH_ENV=startup bash -c true",
    "export BASH_ENV=startup; env -u OTHER bash -c true",
    "BASH_ENV=startup bash -p +p -c true", "export -p BASH_ENV=startup; bash -c true",
  ]) expect(check(command), command).toBe("prompt");
  for (const command of [
    "bash --init-file private.sh --rcfile quiet -ic true", "bash --norc --rcfile private.sh -ic true",
    "bash --rcfile private.sh --norc -ic true", "bash --rcfile private.sh -c true",
    "BASH_ENV=private.sh bash -ic true", "BASH_ENV=startup env -i bash -c true",
    "BASH_ENV=private.sh bash -pc true", "export -pn BASH_ENV=private.sh; bash -c true",
    "BASH_ENV=startup env -u BASH_ENV bash -c true", "BASH_ENV=startup; bash -c true",
    "export BASH_ENV=startup; export -n BASH_ENV; bash -c true", "export BASH_ENV=startup; unset BASH_ENV; bash -c true",
  ]) expect(check(command), command).toBe("allow");
});
