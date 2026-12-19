import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { evaluate } from "../src/gate";
import { compileOutside } from "../src/outside";
import { compilePathRules, createPathResolver } from "../src/paths";
import { cleanup, onlyRulesets, workspace, type Workspace } from "./support";

// Create links inside tests: missing privileges must not prevent discovery or cleanup.
let item: Workspace;
beforeEach(() => { item = workspace("pi-permission-links-"); });
afterEach(() => cleanup(item));

test("file links retain both basename and absolute protection", () => {
  item.config(onlyRulesets("secrets"));
  item.file("sub/.env", "fixture");
  const target = join(item.project, "sub", ".env");
  const config = item.load();
  const paths = compilePathRules([{ id: "absolute", action: "ask", patterns: [target] }]).rules;
  for (const path of ["link", "../link"]) {
    symlinkSync(target, join(item.project, path), "file");
    expect(evaluate(config, "read", { path }, item.project).kind).toBe("block");
    expect(evaluate({ ...config, paths }, "read", { path }, item.project).kind).toBe("prompt");
  }
});

test("a missing file under a linked ancestor still has a real destination", () => {
  const link = join(item.root, "alias");
  symlinkSync(item.project, link, "junction");
  const paths = compilePathRules([{ id: "absolute", action: "deny", patterns: [join(item.project, "**")] }]).rules;
  const input = { path: join(link, "new.txt") };
  expect(evaluate({ ...item.load(), paths }, "write", input, item.root).kind).toBe("block");
});

test("a dangling link is missing but its destination name is protected", () => {
  item.config(onlyRulesets("secrets"));
  const target = join(item.project, ".env");
  symlinkSync(target, join(item.project, "dangling"), "file");
  expect(createPathResolver(item.project)("dangling")).toMatchObject({ exists: false, real: target });
  expect(evaluate(item.load(), "write", { path: "dangling" }, item.project).kind).toBe("block");
});

test("a file link out of the project is outside for writes, not reads", () => {
  item.config({ ...onlyRulesets(), outsideCwd: { mode: "ask", allowPaths: [] } });
  const path = join(item.project, "external");
  symlinkSync(join(item.root, "missing.txt"), path, "file");
  const config = item.load();
  expect(evaluate(config, "write", { path }, item.project)).toMatchObject({ kind: "prompt", label: `write ${path}` });
  expect(evaluate(config, "read", { path }, item.project).kind).toBe("allow");
});

test("workspace rules recognize both roots without granting unrelated links", () => {
  const alias = join(item.root, "alias");
  const other = join(item.root, "other");
  symlinkSync(item.project, alias, "junction");
  symlinkSync(item.project, other, "junction");
  symlinkSync(item.home, join(item.project, "external"), "junction");
  const config = {
    ...item.load(),
    paths: compilePathRules([
      { id: "workspace", action: "allow", patterns: ["**"] },
      { id: "restricted", action: "deny", patterns: ["sub/*.key"] },
    ]).rules,
    defaultPermission: { commands: "allow", paths: "ask" } as const,
    outside: compileOutside({ mode: "ask" }),
  };
  const write = (path: string) => evaluate(config, "write", { path }, alias);
  for (const dir of [".", alias, item.project]) {
    expect(write(join(dir, "sub/new.txt")).kind).toBe("allow");
    expect(write(join(dir, "sub/new.key")).kind).toBe("block");
  }
  const noGuard = { ...config, outside: compileOutside() };
  expect(evaluate(noGuard, "write", { path: "external/new.txt" }, alias).kind).toBe("prompt");
  expect(write(join(other, "sub/new.txt")).kind).toBe("prompt");
});

test("relative exceptions start at the real workspace and match the real destination", () => {
  const links = join(item.root, "links");
  const alias = join(links, "project");
  mkdirSync(links);
  symlinkSync(item.project, alias, "junction");
  symlinkSync(item.home, join(links, "shortcut"), "junction");
  const config = {
    ...item.load(),
    outside: compileOutside({ mode: "ask", allowPaths: [join("..", "other", "**"), join(links, "shortcut", "**")] }),
  };
  const write = (path: string) => evaluate(config, "write", { path }, alias).kind;
  expect(write(join(item.root, "other", "out.txt"))).toBe("allow");
  expect(write(join(links, "other", "out.txt"))).toBe("prompt");
  expect(write(join(links, "shortcut", "out.txt"))).toBe("prompt");
});
