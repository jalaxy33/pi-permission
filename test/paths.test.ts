import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compilePathRules, createPathResolver, globToRegExp, matchPath } from "../src/paths";
import type { PathRule } from "../src/types";
import { tempDir } from "./support";

const root = tempDir("pi-permission-paths-");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const project = join(root, "project");
mkdirSync(join(project, "config"), { recursive: true });
mkdirSync(join(project, "src"), { recursive: true });
writeFileSync(join(project, ".env"), "SECRET=1\n");
writeFileSync(join(project, ".env.example"), "SECRET=\n");
writeFileSync(join(project, "src", "app.ts"), "export {};\n");
writeFileSync(join(project, "config", "prod.yml"), "a: 1\n");

const fromProject = createPathResolver(project);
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
    expect(matchPath(env, fromProject(".env"), "read")[0]?.rule).toBe("env");
    expect(matchPath(env, fromProject(join(project, ".env")), "read")[0]?.rule).toBe("env");
  });

  test("honours exceptions", () => {
    expect(matchPath(env, fromProject(".env.example"), "read")).toEqual([]);
  });

  test("matches relative patterns against the project root", () => {
    const rules = compile([{ id: "prod", action: "deny", patterns: ["config/*.yml"] }]);
    expect(matchPath(rules, fromProject("config/prod.yml"), "read")[0]?.rule).toBe("prod");
    expect(matchPath(rules, fromProject("config/nested/prod.yml"), "read")).toEqual([]);
  });

  test("an operation filter can select one or several operations", () => {
    const rules = compile([
      { id: "changes", action: "deny", patterns: [".env"], ops: ["write", "delete"] },
      { id: "removal", action: "ask", patterns: [".env"], ops: ["delete"] },
    ]);
    expect(matchPath(rules, fromProject(".env"), "read")).toEqual([]);
    expect(matchPath(rules, fromProject(".env"), "write").map((hit) => hit.rule)).toEqual(["changes"]);
    expect(matchPath(rules, fromProject(".env"), "delete").map((hit) => hit.rule)).toEqual(["changes", "removal"]);
  });

  test("onlyIfExists skips missing files", () => {
    const rules = compile([{ id: "existing", action: "deny", patterns: ["*.env"], onlyIfExists: true }]);
    expect(matchPath(rules, fromProject("missing.env"), "read")).toEqual([]);
    expect(matchPath(rules, fromProject(".env"), "read")[0]?.rule).toBe("existing");
  });

  test("uses the rule reason when present", () => {
    const rules = compile([{ id: "msg", action: "deny", patterns: [".env"], reason: "hands off" }]);
    expect(matchPath(rules, fromProject(".env"), "read")[0]?.reason).toBe("hands off");
  });

  test("matching preserves every action in declaration order before precedence", () => {
    const rules = compile([
      { id: "first", patterns: [".env"], action: "ask" },
      { id: "second", patterns: [".env"], action: "deny" },
      { id: "third", patterns: [".env"], action: "allow" },
    ]);
    expect(matchPath(rules, fromProject(".env"), "read").map(({ rule, action }) => [rule, action])).toEqual([
      ["first", "ask"], ["second", "deny"], ["third", "allow"],
    ]);
  });
});
