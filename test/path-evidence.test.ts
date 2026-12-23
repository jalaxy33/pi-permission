import { afterAll, expect, test } from "bun:test";
import { globSync } from "node:fs";
import { join } from "node:path";
import { evaluate } from "../src/gate";
import { explain } from "../src/explain";
import { collectTargets } from "../src/shell/ops";
import { cleanup, onlyRulesets, workspace } from "./support";

const item = workspace();
afterAll(() => cleanup(item));
const { project } = item;
const base = item.load();

test("a large glob checks the last match and summarizes only repeated reasons", () => {
  for (let i = 0; i < 60; i++) item.file(`batch/${i}.txt`, "");
  const pattern = "batch/*.txt";
  const names = globSync(pattern, { cwd: project });
  const last = names.at(-1)!.replaceAll("\\", "/");
  const command = `cat ${pattern}`;
  const check = (action: "ask" | "deny") => {
    item.global({
      ...onlyRulesets(), defaultPermission: { paths: "ask" },
      paths: [{ id: "last", action, when: { patterns: [last] }, reason: "review final file",
        examples: { match: [{ path: last, op: "read" }] } }],
    });
    return item.load();
  };
  const ask = check("ask");
  const result = evaluate(ask, "bash", { command }, project);
  if (result.kind !== "prompt") throw new Error("expected prompt");
  expect(result.reason).toContain("review final file");
  expect(result.detail).toContain(JSON.stringify(join(project, last)));
  expect(result.detail).toContain("56 more");
  const { trace } = explain(ask, "bash", { command }, project);
  expect(trace.filter(e => e.where === "paths")).toHaveLength(60);
  expect(evaluate(check("deny"), "bash", { command }, project).kind).toBe("block");
});

test("unknown file arguments honor path defaults without turning text into files", () => {
  item.global({
    ...onlyRulesets(), enabled: { commands: false },
    programs: [{ program: "scan", options: [
      { names: ["-t", "--label"], role: "text", attached: true }, { names: ["--input"], role: "read" },
    ], operands: [{ rest: "read" }] }],
    facts: [{ id: "variable", when: { fact: "path-variable" }, action: "deny", examples: { match: ['cat "$F"'] } }],
  });
  const config = item.load();
  for (const paths of ["allow", "ask", "deny"] as const) {
    const policy = { ...config, defaultPermission: { ...config.defaultPermission, paths } };
    const run = (command: string) => evaluate(policy, "bash", { command }, project).kind;
    for (const command of [
      'cat "$(printf x)"', "echo ok > $(printf x)", 'scan --input="$(printf x)"', 'dd of="$(printf x)"',
      'curl -o$(printf x) URL', "cat missing/*",
    ]) expect(run(command), command).toBe(paths === "deny" ? "block" : paths === "ask" ? "prompt" : "allow");
    expect(run('scan --label "$(printf x)"')).toBe("allow");
    expect(run('scan -t"$(printf x)"')).toBe("allow");
    expect(run('scan --label=part$(printf x)')).toBe("allow");
    expect(run('cat "$F"')).toBe("block");
    expect(run('cat "$F$(printf x)"')).toBe("block");
  }
  expect(collectTargets("cp input $(printf x)", project)).toMatchObject([
    { op: "read", path: "input" }, { op: "write", unresolved: true },
  ]);
  expect(collectTargets("curl -o$(printf x) URL", project)).toMatchObject([{ op: "write", path: "$(…)" }]);
});

test("the position of a substitution determines which part of a path is known", () => {
  const run = (command: string) => evaluate(base, "bash", { command }, project).kind;
  expect(run('cat "docs$(printf x)/.env"')).toBe("block");
  expect(run('cat "docs/$(printf x).env"')).toBe("allow");
  expect(run('cat ".env.$(printf x)"')).toBe("block");
  expect(run('cat "$(printf x).pem"')).toBe("block");
  const outside = { ...base, enabled: { commands: false, paths: false }, outside: { mode: "block" as const, allow: [] } };
  const write = (target: string) => evaluate(outside, "bash", { command: `echo ok > ${target}` }, project).kind;
  expect(write('"../$(printf x)out"')).toBe("block");
  expect(write('"$(printf x)../out"')).toBe("allow");
});

test("a dynamic directory is not the old directory and cannot relocate a shell redirect", () => {
  expect(collectTargets('git -C "$(printf x)" hash-object input > out; cat later', project)).toEqual([
    { path: "out", op: "write" }, { path: "input", op: "read", basenameOnly: true }, { path: "later", op: "read" },
  ]);
  const reads: string[] = [];
  item.global(onlyRulesets("unreadable", "secrets"));
  const scripts = item.load();
  for (const command of ['cd $(printf x) && bash job.sh', 'bash "$(printf x)/job.sh"']) {
    const result = evaluate(scripts, "bash", { command }, project, undefined, {
      readScript(path) { reads.push(path); return "cat .env"; }, isScriptFile: () => true,
    });
    expect(reads).toEqual([]);
    expect(result.kind).toBe("prompt");
  }
  expect(evaluate(base, "bash", { command: 'cd $(printf x) && cat .env' }, project).kind).toBe("block");
  item.global(onlyRulesets("remote-write"));
  const unrelated = 'P="git push"; sh -c "$P" "$(printf x)"';
  expect(evaluate(item.load(), "bash", { command: unrelated }, project).kind).toBe("prompt");
});

test("a file refusal retains an independent command stop without enabling disabled rules", () => {
  const config = { ...base, outside: { mode: "block" as const, allow: [] } };
  for (const target of [".env", "../outside"]) {
    const command = `git update-ref -d refs/heads/topic > ${target}`;
    expect(evaluate(config, "bash", { command }, project)).toMatchObject({ kind: "block", terminate: true });
    const disabled = { ...config, enabled: { commands: false, paths: true } };
    const result = evaluate(disabled, "bash", { command }, project);
    expect(result.kind).toBe("block");
    expect("terminate" in result && result.terminate).toBeFalsy();
  }
});
