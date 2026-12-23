import { afterAll, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { explain } from "../src/explain";
import { evaluate } from "../src/gate";
import { compilePathRules } from "../src/paths";
import { cleanup, onlyRulesets, workspace } from "./support";

const item = workspace("pi-permission-targets-");
afterAll(() => cleanup(item));
const { project } = item;
const report = join(project, "report #1.txt");
item.file("report #1.txt", "demo");
item.file("sub/notes.txt", "demo");
item.file("editor\u2019s.md", "demo");
item.config({
  ...onlyRulesets(),
  defaultPermission: { commands: "allow", paths: "allow" },
  outsideCwd: { mode: "allow" },
});
const base = item.load();
const review = {
  ...base,
  paths: compilePathRules([{ id: "review", action: "ask", patterns: [report, "editor\u2019s.md"] }]).rules,
};

// A Pi file argument and a Bash word need not denote the same file.
test("a Pi file rule does not rename a literal Bash operand or survive removal", () => {
  expect(evaluate(review, "read", { path: report }, project)).toMatchObject({ kind: "prompt", label: `read ${report}` });
  expect(evaluate(review, "bash", { command: "cat '@report #1.txt'" }, project).kind).toBe("allow");
  expect(evaluate(base, "read", { path: report }, project).kind).toBe("allow");
});

test("edit checks and names the decoded file URL", () => {
  const decision = evaluate(review, "edit", { path: pathToFileURL(report).href }, project);
  expect(decision).toMatchObject({ kind: "prompt", label: `write ${report}` });
});

test("write checks the spelling Pi creates, even when a plain-space name exists", async () => {
  const { createWriteTool } = await import("@earendil-works/pi-coding-agent");
  let selected = "";
  const write = createWriteTool(project, { operations: {
    mkdir: async () => {},
    writeFile: async (path) => { selected = path; },
  } });
  for (const path of ["@report #1.txt", "report\u00a0#1.txt"]) {
    selected = "";
    await write.execute("fixture", { path, content: "demo" });
    expect(selected).not.toBe("");
    const paths = compilePathRules([{ id: "target", action: "ask", patterns: [selected] }]).rules;
    const decision = evaluate({ ...base, paths }, "write", { path }, project);
    expect(decision, path).toMatchObject({ kind: "prompt", label: `write ${selected}` });
  }
});

if (process.platform !== "win32") {
  test("a trailing space distinguishes POSIX file names", () => {
    const spaced = evaluate(review, "write", { path: "report #1.txt " }, project);
    expect(spaced.kind).toBe("allow");
  });
}

test("write does not use read's alternate spellings", () => {
  expect(evaluate(review, "write", { path: "editor's.md" }, project).kind).toBe("allow");
});

const ask = { ...base, defaultPermission: { ...base.defaultPermission, paths: "ask" as const } };

for (const tool of ["ls", "find", "grep"]) {
  test(`${tool} with an implicit directory still uses the path default`, () => {
    const { verdict, trace } = explain(ask, tool, tool === "ls" ? {} : { pattern: "demo" }, project);
    expect({ verdict, trace }).toMatchObject({
      verdict: "prompt",
      trace: [{ where: "paths", subject: project, source: { kind: "default", scope: "paths" } }],
    });
  });
}

test("outside checks use the decoded file target even with path rules off", () => {
  const config = { ...base, enabled: { commands: false, paths: false }, outside: { mode: "ask" as const, allow: [] } };
  const outside = join(item.root, "out #1.txt");
  const write = (file: string) => evaluate(config, "write", { path: pathToFileURL(file).href }, project);
  expect(write(report).kind).toBe("allow");
  expect(write(outside)).toMatchObject({ kind: "prompt", label: `write ${outside}` });
});

test("a rejected file URL uses the path default without inventing a local file or a Bash variable", () => {
  const path = "file:///bad%2Fname";
  const { verdict, trace } = explain(ask, "write", { path }, project);
  expect(verdict).toBe("prompt");
  expect(trace).toMatchObject([{
    source: { kind: "default", scope: "paths" }, subject: path, targets: [{ path, unresolved: true }],
  }]);
});

test("file existence is checked again on the next call and a read cannot authorize a write", () => {
  const paths = compilePathRules([
    { id: "overwrite", patterns: ["draft.txt"], ops: ["write"], onlyIfExists: true, action: "deny" },
  ]).rules;
  const check = () => evaluate({ ...base, paths }, "bash", { command: "cat draft.txt && echo done > ./draft.txt" }, project);
  expect(check().kind).toBe("allow");
  item.file("draft.txt", "demo");
  expect(check().kind).toBe("block");
});

test("after cd both the checked path and the preview respect the tilde's own quoting", () => {
  const home = join(homedir(), "report.txt");
  const local = join(project, "sub", "~", "report.txt");
  const paths = compilePathRules([{ id: "local", action: "ask", patterns: ["sub/~/report.txt"] }]).rules;
  for (const [operand, target] of [
    ["~/report.txt", home], ['~/"report.txt"', home],
    ["'~/report.txt'", local], ['"~"/report.txt', local], ["\\~/report.txt", local],
  ]) {
    const command = `cd sub && cat ${operand}`;
    const { verdict, trace } = explain({ ...base, paths }, "bash", { command }, project);
    expect(verdict, command).toBe(target === local ? "prompt" : "allow");
    expect(trace.find(entry => entry.where === "paths")?.subject).toBe(target);
    expect(trace.flatMap(entry => entry.targets ?? [])).toEqual([{ op: "read", path: target }]);
  }
});

test("a quoted star does not extend review to unrelated files or override the path default", () => {
  const command = "cat '*.txt'";
  expect(evaluate(review, "bash", { command: "cat *.txt" }, project).kind).toBe("prompt");
  expect(evaluate(review, "bash", { command }, project).kind).toBe("allow");
  expect(evaluate(ask, "bash", { command }, project)).toMatchObject({
    kind: "prompt", detail: `read ${JSON.stringify(join(project, "*.txt"))}`,
  });
});

test("literal dollars name a file; only a variable can trigger the path-variable rule", () => {
  const file = join(project, "cost$day.txt");
  const settings = {
    ...base,
    paths: compilePathRules([{ id: "price", action: "ask", patterns: [file] }]).rules,
    facts: { ask: [], deny: [{ id: "dynamic", fact: "path-variable" as const }] },
  };
  const run = (command: string) => explain(settings, "bash", { command }, project);
  for (const command of ["cat 'cost$day.txt'", "echo ok > cost\\$day.txt", 'curl -o "cost\\$day.txt"']) {
    const { trace, verdict } = run(command);
    expect(verdict, command).toBe("prompt");
    expect(trace.flatMap(entry => entry.targets ?? [])).toEqual([{ path: file, op: command.startsWith("cat") ? "read" : "write" }]);
  }
  expect(run("cat '$UNSET'").verdict).toBe("allow");
  expect(run('cat "$UNSET"').verdict).toBe("block");
  const targets = (command: string) => run(command).trace.flatMap(entry => entry.targets ?? []);
  expect(targets("cd '$DIR' && cat notes")).toEqual([{ op: "read", path: join(project, "$DIR", "notes") }]);
  expect(targets('cd "$DIR" && cat notes')).toEqual([{ op: "read", path: "notes", basenameOnly: true }]);
  expect(evaluate(ask, "bash", { command: 'cd "$DIR" && git status' }, project).kind).toBe("allow");
});

test("a basename rule cannot invent the parent in a prompt or trace", () => {
  const paths = compilePathRules([{ id: "review", action: "ask", patterns: ["*.txt"] }]).rules;
  const input = { command: 'cat "$DIR/notes.txt"' };
  const settings = { ...base, paths };
  expect(evaluate(settings, "bash", input, project)).toMatchObject({
    kind: "prompt", detail: 'read (basename only) "notes.txt"',
  });
  const { trace } = explain(settings, "bash", input, project);
  expect(trace.find(entry => entry.where === "paths")?.subject).toBe("notes.txt");
});

test("a substitution in a redirect is not a write to its literal fragment", () => {
  for (const target of ["out$(name)", '"out$(name)"']) {
    const { trace } = explain(base, "bash", { command: `echo ok > ${target}` }, project);
    expect(trace.filter(entry => entry.where === "paths")).toMatchObject([
      { source: { kind: "default", scope: "paths" }, subject: "out$(…)" },
    ]);
    expect(trace).toContainEqual(expect.objectContaining({ source: { kind: "fact", fact: "runtime-word" } }));
    expect(trace.flatMap(entry => entry.targets ?? [])).toEqual([{ path: "out$(…)", op: "write", unresolved: true }]);
  }
});

test("Windows path rules and outside exceptions", () => {
  // Module mocks must not change the filesystem or path API of another test.
  const fixture = fileURLToPath(new URL("./fixtures/windows-paths.ts", import.meta.url));
  const result = Bun.spawnSync([process.execPath, "test", fixture]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});
