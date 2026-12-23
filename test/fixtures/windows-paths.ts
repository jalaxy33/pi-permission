import { expect, mock, test } from "bun:test";
import { win32 } from "node:path";
// Load the host SDK before replacing the platform and filesystem.
import "@earendil-works/pi-coding-agent";

import type { ResolvedConfig } from "../../src/types";

// Test Windows path syntax, not NTFS. Never probe a real drive or network share.
Object.defineProperty(process, "platform", { value: "win32" });
mock.module("node:path", () => win32);
mock.module("node:fs", () => ({
  existsSync: () => true,
  realpathSync: win32.normalize,
  lstatSync: () => ({ isSymbolicLink: () => false }),
  readlinkSync: () => { throw new Error("No links in this fixture"); },
  readFileSync: () => { throw new Error("No file contents in this fixture"); },
  statSync: () => ({ isFile: () => false }),
}));
const { evaluate } = await import("../../src/gate");
const { compilePathRules, createPathResolver, matchPath } = await import("../../src/paths");
const { checkOutside, compileOutside } = await import("../../src/outside");

const cwd = "C:\\project";
const { rules } = compilePathRules([{ id: "workspace", action: "allow", patterns: ["**"] }]);
const fromProject = createPathResolver(cwd);
const covered = (path: string) => matchPath(rules, fromProject(path), "write").length > 0;

function asks(pattern: string, path: string) {
  const rule = compileOutside({ mode: "ask", allowPaths: [pattern] });
  return checkOutside(rule, fromProject(path), "write")?.mode === "ask";
}

test("workspace and outside exceptions distinguish siblings on the same drive", () => {
  expect(covered("C:/project/report.txt")).toBe(true);
  expect(covered("C:/project-copy/report.txt")).toBe(false);
  expect(checkOutside(compileOutside({ mode: "ask" }), fromProject("c:/PROJECT/report.txt"), "write")).toBeUndefined();
  expect(asks("C:\\shared\\*.txt", "C:/shared/report.txt")).toBe(false);
  expect(asks("C:\\shared\\*.txt", "C:/shared-copy/report.txt")).toBe(true);
});

test("Windows path rules accept either separator but a single star stops at a directory", () => {
  for (const pattern of ["docs/*.txt", "docs\\*.txt"]) {
    const rules = compilePathRules([{ id: "docs", action: "ask", patterns: [pattern] }]).rules;
    expect(matchPath(rules, fromProject("docs\\report.txt"), "read")).toHaveLength(1);
    expect(matchPath(rules, fromProject("docs/sub/report.txt"), "read")).toHaveLength(0);
  }
});

test("a workspace grant excludes other drives and UNC shares", () => {
  for (const path of ["D:/project/report.txt", "//server/share/report.txt"]) {
    expect(covered(path)).toBe(false);
    expect(asks("**", path)).toBe(true);
  }
});

test("relative exceptions cannot cross between shares on the same server", () => {
  const fromShare = createPathResolver("//server/team/project");
  const rule = compileOutside({ mode: "ask", allowPaths: ["../**"] });
  expect(checkOutside(rule, fromShare("//server/team/docs/a.txt"), "write")).toBeUndefined();
  expect(checkOutside(rule, fromShare("//server/other/docs/a.txt"), "write")?.mode).toBe("ask");
});

test("both separators preserve the scope of absolute and relative exceptions", () => {
  for (const pattern of ["C:/shared/*.txt", "C:\\shared\\*.txt", "../shared/*.txt", "..\\shared\\*.txt"]) {
    expect(asks(pattern, "C:\\shared\\report.txt"), pattern).toBe(false);
    expect(asks(pattern, "C:/shared/nested/report.txt"), pattern).toBe(true);
  }
  expect(asks("//server/share/*.txt", "\\\\server\\share\\report.txt")).toBe(false);
  expect(asks("C:/shared/**", "C:/shared/nested/report.txt")).toBe(false);
});

const report = win32.join(cwd, "report.txt");
const review: ResolvedConfig = {
  paths: compilePathRules([{ id: "review", action: "ask", patterns: [report] }]).rules,
  outside: compileOutside(),
  enabled: { paths: true, commands: false },
  defaultPermission: { commands: "allow", paths: "allow" },
  commands: { deny: [], ask: [], allow: [] },
  facts: { deny: [], ask: [] },
  askTimeoutMs: 1000, rulesets: [], sources: [], warnings: [],
};

test("the review rule applies to one native drive, not to the same name on every drive", () => {
  expect(evaluate(review, "read", { path: report }, cwd).kind).toBe("prompt");
  expect(evaluate(review, "read", { path: "D:/project/report.txt" }, cwd).kind).toBe("allow");
});

for (const drive of ["/c", "/mnt/c", "/cygdrive/c"]) {
  test(`Pi file arguments under ${drive} select the native C: target`, () => {
    const decision = evaluate(review, "read", { path: `${drive}/project/report.txt` }, cwd);
    expect(decision).toMatchObject({ kind: "prompt", label: `read ${report}` });
  });
}
