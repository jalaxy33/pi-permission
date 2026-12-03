import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { evaluate } from "../src/gate";
import { compilePathRules } from "../src/paths";
import type { PathRule, ResolvedConfig } from "../src/types";
import { cleanup, workspace } from "./support";

const item = workspace("pi-permission-gate-");
afterAll(() => cleanup(item));

writeFileSync(join(item.project, ".env"), "SECRET=1\n");
writeFileSync(join(item.project, "notes.txt"), "notes\n");
const outside = "/pi-permission-gate-outside.txt";
const outsideDir = dirname(outside);

item.config({ preset: "cautious" });
const config = item.load();

const run = (toolName: string, input: Record<string, unknown>, grants: string[] = []) =>
  evaluate(config, toolName, input, item.project, (key) => grants.includes(key));

const withConfig = (patch: Partial<ResolvedConfig>): ResolvedConfig => ({ ...config, ...patch });

/** The keys an approval of this command would remember. */
function promptKeys(command: string): string[] {
  const decision = run("bash", { command });
  if (decision.kind !== "prompt") throw new Error(`${command} did not prompt: ${decision.kind}`);
  return decision.grantKeys;
}
const pathRules = (rules: PathRule[]) => compilePathRules(rules).rules;

describe("command gate", () => {
  test("allows safe commands", () => {
    expect(run("bash", { command: "git status" })).toEqual({ kind: "allow" });
  });

  test("blocks history rewriting and asks to terminate", () => {
    const decision = run("bash", { command: "git filter-repo --path x" });
    expect(decision.kind).toBe("block");
    expect(decision).toMatchObject({ terminate: true });
  });

  test("prompts for ask-tier commands", () => {
    expect(run("bash", { command: "git push origin main" })).toMatchObject({
      kind: "prompt",
      title: "Dangerous command",
      label: "git push origin main",
    });
  });

  test("session grants skip the prompt for that command line", () => {
    const keys = promptKeys("git push origin main");
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^rule:git-push:[0-9a-f]{16}$/);
    expect(run("bash", { command: "git push origin main" }, keys)).toEqual({ kind: "allow" });
  });

  test("a grant covers the same command line only", () => {
    const keys = promptKeys("git push --force origin main");
    expect(run("bash", { command: "git push origin main" }, keys)).toMatchObject({ kind: "prompt" });
    expect(run("bash", { command: "git push --force origin main" }, keys)).toEqual({ kind: "allow" });
  });

  test("prompts carry the grant keys of every matched rule", () => {
    const keys = promptKeys("rm -r build");
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^rule:rm-recursive:[0-9a-f]{16}$/);
  });

  test("a granted ask rule does not lift a deny rule elsewhere in the chain", () => {
    const keys = promptKeys("git push");
    expect(run("bash", { command: "git push && git filter-repo --force" }, keys)).toMatchObject({ kind: "block" });
  });

  test("commands can be disabled wholesale", () => {
    const off = withConfig({ enabled: { commands: false, paths: true } });
    expect(evaluate(off, "bash", { command: "git push" }, item.project)).toEqual({ kind: "allow" });
  });
});

describe("command fallback", () => {
  test("allow by default", () => {
    expect(run("bash", { command: "mytool --x" })).toEqual({ kind: "allow" });
  });

  test("ask turns unmatched programs into prompts with a grant for that line", () => {
    const ask = withConfig({ defaultPermission: { commands: "ask", paths: "allow" } });
    const decision = evaluate(ask, "bash", { command: "mytool --x a" }, item.project);
    expect(decision).toMatchObject({
      kind: "prompt",
      title: "Unmatched command",
      reason: "no command rule allows mytool",
    });
    const keys = decision.kind === "prompt" ? decision.grantKeys : [];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^default:[0-9a-f]{16}$/);
    const granted = (key: string) => keys.includes(key);
    expect(evaluate(ask, "bash", { command: "mytool --x a" }, item.project, granted)).toEqual({ kind: "allow" });
    // Another line is another decision.
    expect(evaluate(ask, "bash", { command: "mytool --x b" }, item.project, granted)).toMatchObject({ kind: "prompt" });
  });

  test("deny blocks everything without an allow rule", () => {
    const deny = withConfig({ defaultPermission: { commands: "deny", paths: "allow" } });
    const decision = evaluate(deny, "bash", { command: "mytool --x" }, item.project);
    expect(decision).toMatchObject({ kind: "block" });
    expect(decision.kind === "block" && decision.reason).toContain("no command rule allows mytool");
  });

  test("an unmatched command is blocked by a deny fallback", () => {
    const deny = withConfig({ defaultPermission: { commands: "deny", paths: "allow" } });
    expect(evaluate(deny, "bash", { command: "git status" }, item.project)).toMatchObject({
      kind: "block",
    });
  });

  test("a rule still wins over an ask fallback", () => {
    const ask = withConfig({ defaultPermission: { commands: "ask", paths: "allow" } });
    expect(evaluate(ask, "bash", { command: "git filter-branch" }, item.project)).toMatchObject({
      kind: "block",
    });
    expect(evaluate(ask, "bash", { command: "git push" }, item.project)).toMatchObject({
      kind: "prompt",
      title: "Dangerous command",
    });
  });
});

describe("path rules", () => {
  test("blocks protected files", () => {
    const decision = run("read", { path: join(item.project, ".env") });
    expect(decision.kind).toBe("block");
    expect(decision).toMatchObject({ reason: expect.stringContaining(".env") });
  });

  test("blocks bash operands too", () => {
    expect(run("bash", { command: "cat .env" }).kind).toBe("block");
  });

  test("ignores protected files when the feature is off", () => {
    const off = withConfig({ enabled: { commands: true, paths: false } });
    expect(evaluate(off, "read", { path: join(item.project, ".env") }, item.project)).toEqual({
      kind: "allow",
    });
  });

  test("an ask rule prompts with a path grant key", () => {
    const ask = withConfig({
      paths: pathRules([{ id: "env-ask", patterns: [".env"], action: "ask" }]),
    });
    expect(evaluate(ask, "read", { path: join(item.project, ".env") }, item.project)).toEqual({
      kind: "prompt",
      title: "Protected path",
      reason: `pi-permission: env-ask protects ${join(item.project, ".env")}`,
      label: `read ${join(item.project, ".env")}`,
      grantKeys: [`path:env-ask:read:${join(item.project, ".env")}`],
    });
  });

  test("a grant covers the rule and operation only", () => {
    const ask = withConfig({
      paths: pathRules([{ id: "env-ask", patterns: [".env"], action: "ask" }]),
    });
    expect(
      evaluate(ask, "bash", { command: "echo x >> .env" }, item.project, (key) => key === `path:env-ask:read:${join(item.project, ".env")}`),
    ).toMatchObject({ kind: "prompt", grantKeys: [`path:env-ask:write:${join(item.project, ".env")}`] });
  });

  test("a deny rule wins over an allow rule", () => {
    const mixed = withConfig({
      paths: pathRules([
        { id: "env-allow", patterns: [".env"], action: "allow" },
        { id: "env-deny", patterns: [".env"], action: "deny" },
      ]),
    });
    expect(evaluate(mixed, "read", { path: join(item.project, ".env") }, item.project).kind).toBe("block");
  });

  test("an allow rule beats an ask rule", () => {
    const mixed = withConfig({
      paths: pathRules([
        { id: "env-ask", patterns: [".env"], action: "ask" },
        { id: "env-allow", patterns: [".env"], action: "allow" },
      ]),
    });
    expect(evaluate(mixed, "read", { path: join(item.project, ".env") }, item.project)).toEqual({
      kind: "allow",
    });
  });

  test("every ungranted ask rule is carried in the prompt", () => {
    const mixed = withConfig({
      paths: pathRules([
        { id: "first", patterns: [".env"], action: "ask" },
        { id: "second", patterns: [".env"], action: "ask" },
      ]),
    });
    expect(
      evaluate(mixed, "read", { path: join(item.project, ".env") }, item.project, (key) => key === `path:first:read:${join(item.project, ".env")}`),
    ).toMatchObject({ kind: "prompt", grantKeys: [`path:second:read:${join(item.project, ".env")}`] });
  });
});

describe("path fallback", () => {
  test("deny blocks a path with no matching rule", () => {
    const deny = withConfig({ defaultPermission: { commands: "allow", paths: "deny" } });
    const decision = evaluate(deny, "read", { path: join(item.project, "notes.txt") }, item.project);
    expect(decision).toMatchObject({ kind: "block" });
    expect(decision.kind === "block" && decision.reason).toContain("no path rule allows read");
  });

  test("an allow rule makes a whitelist mode usable", () => {
    const ask = withConfig({
      defaultPermission: { commands: "allow", paths: "ask" },
      paths: [...config.paths, ...pathRules([{ id: "workspace", patterns: ["**"], action: "allow" }])],
    });
    expect(evaluate(ask, "read", { path: join(item.project, "notes.txt") }, item.project)).toEqual({
      kind: "allow",
    });
    expect(evaluate(ask, "read", { path: "/pi-permission-unlisted" }, item.project)).toMatchObject({
      kind: "prompt",
      title: "Unlisted path",
    });
  });

  test("an ask fallback grants one exact path", () => {
    const ask = withConfig({ defaultPermission: { commands: "allow", paths: "ask" } });
    const path = join(item.project, "notes.txt");
    const decision = evaluate(ask, "read", { path }, item.project);
    const key = `path:default:read:${path}`;
    expect(decision).toMatchObject({ kind: "prompt", grantKeys: [key] });
    expect(evaluate(ask, "read", { path }, item.project, (grant) => grant === key)).toEqual({
      kind: "allow",
    });
  });

  test("a secret stays denied in whitelist mode", () => {
    const ask = withConfig({
      defaultPermission: { commands: "allow", paths: "ask" },
      paths: [...config.paths, ...pathRules([{ id: "workspace", patterns: ["**"], action: "allow" }])],
    });
    expect(evaluate(ask, "read", { path: join(item.project, ".env") }, item.project)).toMatchObject({
      kind: "block",
    });
  });
});

describe("outside workspace", () => {
  test("prompts with a grant key", () => {
    const decision = run("write", { path: outside });
    expect(decision).toEqual({
      kind: "prompt",
      title: "Outside workspace",
      reason: `outside workspace: ${outside}`,
      label: `write ${outside}`,
      grantKeys: [`outside:${outside}`],
    });
  });

  test("reads outside the workspace pass", () => {
    expect(run("read", { path: outside })).toEqual({ kind: "allow" });
  });

  test("an outside grant names one path, not its directory", () => {
    // Approving `tee /root/.bashrc` must not also approve a sibling write.
    expect(run("write", { path: outside }, [`outside:${outside}`])).toEqual({ kind: "allow" });
    expect(run("write", { path: join(outsideDir, "sibling.txt") }, [`outside:${outside}`])).toMatchObject({
      kind: "prompt",
    });
    expect(run("write", { path: join(outsideDir, "nested", "deeper.txt") }, [`outside:${outside}`])).toMatchObject({
      kind: "prompt",
    });
  });

  test("mode block rejects without prompting", () => {
    const strict = withConfig({ outside: { ...config.outside, mode: "block" as const } });
    expect(evaluate(strict, "write", { path: outside }, item.project).kind).toBe("block");
  });

  test("paths inside the workspace pass", () => {
    expect(run("read", { path: join(item.project, "notes.txt") })).toEqual({ kind: "allow" });
  });
});

describe("order", () => {
  test("path rules win over the outside prompt", () => {
    const decision = run("bash", { command: `cat ${outside}/../pi-permission-gate-outside.txt/.env` });
    expect(decision.kind).toBe("block");
  });
});
