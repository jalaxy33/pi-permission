import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { evaluate } from "../src/gate";
import { compilePathRules } from "../src/paths";
import type { PathRule, ResolvedConfig } from "../src/types";
import { cleanup, onlyRulesets, workspace } from "./support";

const item = workspace("pi-permission-gate-");
afterAll(() => cleanup(item));

writeFileSync(join(item.project, ".env"), "SECRET=1\n");
writeFileSync(join(item.project, "notes.txt"), "notes\n");
const outside = "/pi-permission-gate-outside.txt";
const outsideDir = dirname(outside);

item.config({
  ...onlyRulesets("secrets", "irreversible", "remote-write", "remote-exec", "bulk-delete"),
  outsideCwd: { mode: "ask" },
});
const config = item.load();

const run = (toolName: string, input: Record<string, unknown>) =>
  evaluate(config, toolName, input, item.project);

const withConfig = (patch: Partial<ResolvedConfig>): ResolvedConfig => ({ ...config, ...patch });

const pathRules = (rules: PathRule[]) => compilePathRules(rules).rules;

describe("command gate", () => {
  test("query flags do not authorize other commands or their file accesses", () => {
    for (const command of [
      "git commit --help > .env", "docker compose -f .env run --help",
      "docker exec --help && cat .env", "git push --help; git filter-repo --path src",
    ]) {
      expect([command, run("bash", { command }).kind]).toEqual([command, "block"]);
    }
    expect(run("bash", { command: "docker exec --help && git push" }).kind).toBe("prompt");
    expect(run("bash", { command: "git --help .env" }).kind).toBe("allow");
  });

  test("Git file arguments obey path rules independently of the tag action", () => {
    for (const command of [
      "git tag -F .env v1", "git tag -F.env v1", "git tag --file=.env v1",
      "git archive --output=.env HEAD", "git archive -o.env HEAD", "git archive --add-file=.env HEAD",
    ]) {
      expect([command, run("bash", { command }).kind]).toEqual([command, "block"]);
    }
    for (const command of ["git tag -m .env v1", "git tag --message=.env v1", "git tag --list .env"]) {
      expect([command, run("bash", { command }).kind]).toEqual([command, "allow"]);
    }
  });

  test("allows safe commands", () => {
    expect(run("bash", { command: "git status" })).toEqual({ kind: "allow" });
  });

  test("sees a bare name inside a directory reached by cd", () => {
    const guarded = withConfig({
      paths: pathRules([{ id: "guard", patterns: [join(item.project, "protected", "**")], action: "deny", reason: "guarded" }]),
    });
    const decide = (command: string) => evaluate(guarded, "bash", { command }, item.project);
    expect(decide("cat protected/a").kind).toBe("block");
    expect(decide("cd protected && cat a").kind).toBe("block");
  });

  test("blocks a redirect that has no program word", () => {
    expect(run("bash", { command: "> .env" }).kind).toBe("block");
  });

  test("a deny rule on cd fires", () => {
    const cdItem = workspace("pi-permission-cd-");
    cdItem.config({ commands: [{ id: "no-cd", when: { program: "cd" }, action: "deny", examples: { match: ["cd sub"] } }] });
    const cdConfig = cdItem.load();
    expect(evaluate(cdConfig, "bash", { command: "cd /tmp" }, cdItem.project).kind).toBe("block");
    cleanup(cdItem);
  });

  test("blocks history rewriting and asks to terminate", () => {
    const decision = run("bash", { command: "git filter-repo --path x" });
    expect(decision.kind).toBe("block");
    expect(decision).toMatchObject({ terminate: true });
  });

  test("prompts for ask-tier commands", () => {
    expect(run("bash", { command: "git push origin main" })).toMatchObject({
      kind: "prompt",
      title: "Confirm command",
      label: "git push origin main",
    });
  });

  test("the same command asks again: nothing is remembered", () => {
    expect(run("bash", { command: "git push origin main" })).toMatchObject({ kind: "prompt" });
    expect(run("bash", { command: "git push origin main" })).toMatchObject({ kind: "prompt" });
  });

  test("a deny in the chain still wins", () => {
    expect(run("bash", { command: "git push && git filter-repo --force" })).toMatchObject({ kind: "block" });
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
    // No approval is remembered, so the same command prompts again.
    expect(evaluate(ask, "bash", { command: "mytool --x a" }, item.project)).toMatchObject({ kind: "prompt" });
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
      title: "Confirm command",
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
    });
  });

  test("a write to an ask path prompts on its own", () => {
    const ask = withConfig({
      paths: pathRules([{ id: "env-ask", patterns: [".env"], action: "ask" }]),
    });
    expect(evaluate(ask, "bash", { command: "echo x >> .env" }, item.project)).toMatchObject({ kind: "prompt" });
  });

  test("a path refusal is independent of its display text", () => {
    for (const reason of [undefined, "", "  ", "no changes"]) {
      const c = withConfig({
        paths: pathRules([
          { id: "notes", patterns: ["notes.txt"], action: "deny", reason },
          { id: "other", patterns: ["other.txt"], action: "ask" },
        ]),
      });
      for (const [tool, input] of [
        ["read", { path: "notes.txt" }], ["bash", { command: "cat notes.txt other.txt" }],
      ] as const) {
        const result = evaluate(c, tool, input, item.project);
        expect(result.kind).toBe("block");
        if (result.kind === "block") expect(result.reason).toContain(reason?.trim() || "notes");
      }
    }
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

  test("two ask rules on one path still make one prompt", () => {
    const mixed = withConfig({
      paths: pathRules([
        { id: "first", patterns: [".env"], action: "ask" },
        { id: "second", patterns: [".env"], action: "ask" },
      ]),
    });
    expect(evaluate(mixed, "read", { path: join(item.project, ".env") }, item.project)).toMatchObject({ kind: "prompt" });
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

  test("an ask fallback prompts for the path", () => {
    const ask = withConfig({ defaultPermission: { commands: "allow", paths: "ask" } });
    const path = join(item.project, "notes.txt");
    const decision = evaluate(ask, "read", { path }, item.project);
    expect(decision).toMatchObject({ kind: "prompt" });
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
    });
  });

  test("reads outside the workspace pass", () => {
    expect(run("read", { path: outside })).toEqual({ kind: "allow" });
  });

  test("every write outside the workspace asks", () => {
    expect(run("write", { path: outside })).toMatchObject({ kind: "prompt" });
    expect(run("write", { path: join(outsideDir, "sibling.txt") })).toMatchObject({ kind: "prompt" });
    expect(run("write", { path: join(outsideDir, "nested", "deeper.txt") })).toMatchObject({ kind: "prompt" });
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
  test("disabled checks do not contribute defaults or disable the outside check", () => {
    const command = "git status > ../report.txt";
    const switches = [true, false];
    const defaults = ["allow", "ask", "deny"] as const;
    for (const mode of ["allow", "ask", "block"] as const) {
      for (const commands of defaults) for (const paths of defaults) {
        for (const checkCommands of switches) for (const checkPaths of switches) {
          const settings = withConfig({
            enabled: { commands: checkCommands, paths: checkPaths },
            defaultPermission: { commands, paths },
            outside: { mode, allow: [] },
          });
          const actions = [checkCommands && commands, checkPaths && paths];
          const expected = mode === "block" || actions.includes("deny") ? "block"
            : mode === "ask" || actions.includes("ask") ? "prompt" : "allow";
          const decision = evaluate(settings, "bash", { command }, item.project);
          expect(decision.kind, JSON.stringify({ mode, commands, paths, checkCommands, checkPaths })).toBe(expected);
        }
      }
    }
  });

  test("a path or outside prompt cannot hide a command refusal", () => {
    const settings = withConfig({
      paths: pathRules([{ id: "notes", patterns: ["notes.txt"], action: "ask" }]),
    });
    for (const path of ["notes.txt", outside]) {
      const command = `git filter-branch > ${path}`;
      expect(evaluate(settings, "bash", { command }, item.project)).toMatchObject({ kind: "block", terminate: true });
    }
  });

  test("a path prompt cannot skip the outside policy, even for a file tool", () => {
    const settings = withConfig({
      defaultPermission: { commands: "allow", paths: "ask" },
      outside: { mode: "block", allow: [] },
    });
    expect(evaluate(settings, "write", { path: outside }, item.project).kind).toBe("block");
  });

  test("a blocked path is not read just to prepare an interpreter preview", () => {
    const c = withConfig({
      paths: pathRules([{ id: "private", patterns: ["private.py"], action: "deny" }]),
      facts: { deny: [], ask: [{ id: "script", fact: "script-file" }] },
    });
    const reads: string[] = [];
    const result = evaluate(c, "bash", { command: "python private.py" }, item.project, undefined, {
      readScript: (path) => { reads.push(path); return "print(1)"; },
      isScriptFile: () => true,
    });
    expect(result.kind).toBe("block");
    expect(reads).toEqual([]);
  });

  test("interpreter previews are read only for a final script-file prompt", () => {
    const reads: string[] = [];
    const files = {
      readScript: (path: string) => { reads.push(path); return "print(42)"; },
      isScriptFile: () => true,
    };
    const script = { id: "script", fact: "script-file" } as const;
    const ask = withConfig({ facts: { ask: [script], deny: [] } });
    const deny = withConfig({ facts: { ask: [script], deny: [script] } });
    const command = "python job.py";
    const run = (policy: ResolvedConfig, text = command) =>
      evaluate(policy, "bash", { command: text }, item.project, undefined, files);
    expect(run(config).kind).toBe("allow");
    expect(run(deny).kind).toBe("block");
    expect(run(ask, command + " && git filter-repo").kind).toBe("block");
    expect(run(config, command + " && git push").kind).toBe("prompt");
    expect(reads).toEqual([]);
    expect(run(ask, command + " && " + command)).toMatchObject({ kind: "prompt", detail: expect.stringContaining("print(42)") });
    expect(reads).toEqual([join(item.project, "job.py")]);
  });

  test("a command prompt retains pending path details and the script preview", () => {
    item.file("job.py", "print(123)");
    const c = withConfig({
      paths: pathRules([{ id: "output", patterns: ["out.txt"], action: "ask" }]),
      facts: { deny: [], ask: [{ id: "script", fact: "script-file" }] },
    });
    const command = "python job.py > out.txt";
    const result = evaluate(c, "bash", { command }, item.project);
    if (result.kind !== "prompt") throw new Error("expected a prompt");
    expect(result.label).toBe(command);
    expect(result.detail).toContain(join(item.project, "out.txt"));
    expect(result.detail).toContain("print(123)");
  });

  test("a path-only approval covers the original command and every requested target", () => {
    const c = withConfig({ paths: pathRules([
      { id: "first", patterns: ["first.txt"], action: "ask", reason: "review input" },
      { id: "second", patterns: ["second.txt"], action: "ask", reason: "review output" },
    ]) });
    const command = "cat first.txt && echo ok > second.txt && echo done";
    const result = evaluate(c, "bash", { command }, item.project);
    expect(result).toMatchObject({ kind: "prompt", label: command });
    if (result.kind !== "prompt") throw new Error("expected a prompt");
    expect(result.reason).toContain("review input");
    expect(result.reason).toContain("review output");
    expect(result.detail).toContain(join(item.project, "first.txt"));
    expect(result.detail).toContain(join(item.project, "second.txt"));
  });

  test("outside checks do not stop reporting after the first requested write", () => {
    const command = "echo a > ../a.txt && echo b > ../b.txt";
    const result = evaluate(withConfig({ outside: { mode: "ask", allow: [] } }), "bash", { command }, item.project);
    expect(result).toMatchObject({ kind: "prompt", label: command });
    if (result.kind !== "prompt") throw new Error("expected a prompt");
    expect(result.reason).toContain("a.txt");
    expect(result.reason).toContain("b.txt");
  });

  test("one prompt covers the whole command and the pending checks", () => {
    const settings = withConfig({ defaultPermission: { commands: "allow", paths: "ask" } });
    const command = `git push > ${outside}`;
    const decision = evaluate(settings, "bash", { command }, item.project);
    expect(decision).toMatchObject({ kind: "prompt", label: command });
    if (decision.kind !== "prompt") throw new Error("expected a prompt");
    expect(decision.reason).toContain("no path rule allows");
    expect(decision.reason).toContain("outside workspace");
    expect(decision.reason).toContain("updates the remote");
  });

  test("path rules win over the outside prompt", () => {
    const decision = run("bash", { command: `cat ${outside}/../pi-permission-gate-outside.txt/.env` });
    expect(decision.kind).toBe("block");
  });
});

describe("fact refusals", () => {
  const heredoc = "python3 - <<'PY'\nprint(1)\nPY";

  test("a block explains the rule and asks the agent not to retry", () => {
    const refusing = withConfig({
      facts: { deny: [{ id: "no-inline", fact: "script-heredoc", reason: "inline code" }], ask: [] },
    });
    const decision = evaluate(refusing, "bash", { command: heredoc }, item.project);
    expect(decision).toEqual({ kind: "block", reason: "pi-permission: inline code. Ask the user instead of retrying.", terminate: false });
  });

  test("a deny fact wins over an ask fact for the same item", () => {
    const both = withConfig({
      facts: {
        deny: [{ id: "no-inline", fact: "script-heredoc", reason: "inline code" }],
        ask: [{ id: "ask-inline", fact: "script-heredoc" }],
      },
    });
    const decision = evaluate(both, "bash", { command: heredoc }, item.project);
    expect(decision.kind).toBe("block");
    expect(decision.kind === "block" && decision.reason).not.toContain("ask-inline");
  });
});
