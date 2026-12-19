import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilePathRules, globToRegExp, matchPath, resolveCandidate } from "../src/paths";
import type { PathRule } from "../src/types";

const root = mkdtempSync(join(tmpdir(), "pi-permission-paths-"));
const project = join(root, "project");
mkdirSync(join(project, "config"), { recursive: true });
mkdirSync(join(project, "src"), { recursive: true });
writeFileSync(join(project, ".env"), "SECRET=1\n");
writeFileSync(join(project, ".env.example"), "SECRET=\n");
writeFileSync(join(project, "src", "app.ts"), "export {};\n");
writeFileSync(join(project, "config", "prod.yml"), "a: 1\n");
writeFileSync(join(root, "outside-target.txt"), "x\n");
symlinkSync(join(project, ".env"), join(root, "sneaky"));
symlinkSync(join(root, "outside-target.txt"), join(project, "escape"));
symlinkSync(join(project, ".env"), join(project, "dangling"));

afterAll(() => rmSync(root, { recursive: true, force: true }));

const compile = (rules: PathRule[]) => {
  const result = compilePathRules(rules);
  expect(result.warnings).toEqual([]);
  return result.rules;
};

describe("globToRegExp", () => {
  test("matches basenames and nested paths", () => {
    expect(globToRegExp(".env").test(".env")).toBe(true);
    expect(globToRegExp(".env.*").test(".env.local")).toBe(true);
    expect(globToRegExp("**/*.pem").test("a/b/c.pem")).toBe(true);
    expect(globToRegExp("config/*.yml").test("config/prod.yml")).toBe(true);
    expect(globToRegExp("config/*.yml").test("config/nested/prod.yml")).toBe(false);
  });
});

describe("matchPath", () => {
  const env = compile([{ id: "env", action: "deny", patterns: [".env", ".env.*"], except: [".env.example"] }]);

  test("matches a basename anywhere", () => {
    expect(matchPath(env, ".env", project, "read")[0]?.rule).toBe("env");
    expect(matchPath(env, join(project, ".env"), project, "read")[0]?.rule).toBe("env");
  });

  test("honours exceptions", () => {
    expect(matchPath(env, ".env.example", project, "read")).toEqual([]);
  });

  test("matches relative patterns against the project root", () => {
    const rules = compile([{ id: "prod", action: "deny", patterns: ["config/*.yml"] }]);
    expect(matchPath(rules, "config/prod.yml", project, "read")[0]?.rule).toBe("prod");
    expect(matchPath(rules, "config/nested/prod.yml", project, "read")).toEqual([]);
  });

  test("matches absolute patterns and follows symlinks", () => {
    const rules = compile([{ id: "abs", action: "deny", patterns: [join(project, ".env")] }]);
    expect(matchPath(rules, "sneaky", root, "read")[0]?.rule).toBe("abs");
  });

  test("resolves symlinked ancestors for files that do not exist yet", () => {
    symlinkSync(project, join(root, "link-to-project"));
    const rules = compile([{ id: "abs", action: "deny", patterns: [join(project, "**")] }]);
    expect(matchPath(rules, join(root, "link-to-project", "new.txt"), root, "read")[0]?.rule).toBe("abs");
  });

  test("follows a symlink whose target is outside the project", () => {
    expect(matchPath(env, "../sneaky", project, "read")[0]?.rule).toBe("env");
  });

  test("follows a dangling symlink to a protected name", () => {
    expect(resolveCandidate("dangling", project).real).toBe(join(project, ".env"));
  });

  test("an operation filter can select one or several operations", () => {
    const rules = compile([
      { id: "changes", action: "deny", patterns: [".env"], ops: ["write", "delete"] },
      { id: "removal", action: "ask", patterns: [".env"], ops: ["delete"] },
    ]);
    expect(matchPath(rules, ".env", project, "read")).toEqual([]);
    expect(matchPath(rules, ".env", project, "write").map((hit) => hit.rule)).toEqual(["changes"]);
    expect(matchPath(rules, ".env", project, "delete").map((hit) => hit.rule)).toEqual(["changes", "removal"]);
  });

  test("onlyIfExists skips missing files", () => {
    const rules = compile([{ id: "existing", action: "deny", patterns: ["*.env"], onlyIfExists: true }]);
    expect(matchPath(rules, "missing.env", project, "read")).toEqual([]);
    expect(matchPath(rules, ".env", project, "read")[0]?.rule).toBe("existing");
  });

  test("uses the rule reason when present", () => {
    const rules = compile([{ id: "msg", action: "deny", patterns: [".env"], reason: "hands off" }]);
    expect(matchPath(rules, ".env", project, "read")[0]?.reason).toBe("hands off");
  });

  test("matching preserves every action in declaration order before precedence", () => {
    const rules = compile([
      { id: "first", patterns: [".env"], action: "ask" },
      { id: "second", patterns: [".env"], action: "deny" },
      { id: "third", patterns: [".env"], action: "allow" },
    ]);
    expect(matchPath(rules, ".env", project, "read").map(({ rule, action }) => [rule, action])).toEqual([
      ["first", "ask"], ["second", "deny"], ["third", "allow"],
    ]);
  });

  test("a relative allow rule does not cover a symlink out of the project", () => {
    const rules = compile([{ id: "workspace", patterns: ["**"], action: "allow" }]);
    expect(matchPath(rules, ".env", project, "read")[0]?.rule).toBe("workspace");
    expect(matchPath(rules, "escape", project, "read")).toEqual([]);
  });
});
