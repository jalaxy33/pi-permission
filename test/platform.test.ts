import { afterAll, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { compileRules, matchesProgram } from "../src/match";
import { compilePathRules, expandTilde } from "../src/paths";
import { normalizeProgram } from "../src/shell/program";
import { tokenize } from "../src/shell/tokenize";
import { allRulesets, cleanup, workspace } from "./support";

const item = workspace("pi-permission-platform-");
afterAll(() => cleanup(item));

item.config(allRulesets);
const config = item.load();

function action(command: string): string {
  return decide(command, config.commands, config.defaultPermission.commands, { facts: config.facts }).action;
}

describe("program names from other shells", () => {
  test("a Windows suffix does not hide the program", () => {
    expect(normalizeProgram("bash.exe")).toBe("bash");
    expect(normalizeProgram("CMD.EXE")).toBe(process.platform === "win32" ? "cmd" : "CMD");
    expect(normalizeProgram("/c/Windows/System32/cmd.exe")).toBe("cmd");
    expect(normalizeProgram("C:\\Program Files\\Git\\bin\\bash.exe")).toBe("bash");
    expect(normalizeProgram("git")).toBe("git");
  });

  test("literal and wildcard selectors use the same host case rules", () => {
    const [exact, pattern] = compileRules([
      { id: "tool", program: "TaskRunner" },
      { id: "family", program: "Task*" },
    ]).rules;
    for (const rule of [exact, pattern]) {
      expect(matchesProgram(rule, normalizeProgram("/bin/TaskRunner.exe"))).toBe(true);
      expect(matchesProgram(rule, normalizeProgram("/bin/taskrunner.exe"))).toBe(process.platform === "win32");
    }
  });

  test("syntax and policy agree on the identity of an executable", () => {
    const check = (command: string) => evaluate(config, "bash", { command }, item.project).kind;
    expect(check("git.exe commit -m .env")).toBe("prompt");
    expect(check("GIT.EXE commit -m .env")).toBe(process.platform === "win32" ? "prompt" : "block");
    expect(check("python3.12.exe -c 'print(1)'")).toBe("prompt");
    expect(check("python3-config -c 'print(1)'")).toBe("allow");
  });

  test("a suffixed shell is still followed", () => {
    expect(action("bash -c 'rm -rf junk'")).toBe("ask");
    expect(action("bash.exe -c 'rm -rf junk'")).toBe("ask");
    expect(action("sh.exe -c 'git push'")).toBe("ask");
    expect(action("C:/bin/bash.exe -c 'git push'")).toBe("ask");
  });

  test("a suffixed wrapper is still seen", () => {
    expect(action("pwsh -Command 'x'")).toBe("ask");
    expect(action("pwsh.exe -Command 'x'")).toBe("ask");
  });

  test("a suffixed program matches the rule for it", () => {
    expect(action("git.exe push origin main")).toBe("ask");
  });
});

describe("backslashes the way bash reads them", () => {
  test("double quotes keep a backslash that bash keeps", () => {
    expect(tokenize(`cat "C:\\repo\\.env"`)[0]?.argv).toEqual(["cat", "C:\\repo\\.env"]);
    expect(tokenize(`cat "a\\ b"`)[0]?.argv).toEqual(["cat", "a\\ b"]);
  });

  test("double quotes still escape the characters bash escapes", () => {
    expect(tokenize(`echo "a\\"b"`)[0]?.argv).toEqual(["echo", 'a"b']);
    expect(tokenize(`echo "a\\\\b"`)[0]?.argv).toEqual(["echo", "a\\b"]);
    expect(tokenize(`echo "\\$HOME"`)[0]?.argv).toEqual(["echo", "$HOME"]);
  });

  test("unquoted words keep dropping the backslash", () => {
    expect(tokenize("cat C:\\repo\\.env")[0]?.argv).toEqual(["cat", "C:repo.env"]);
  });
});

describe("path patterns across separators", () => {
  test("paths and patterns use native separators without merging different files", () => {
    const nested = "config/prod.yml";
    const backslash = "config\\prod.yml";
    item.file(nested, "nested");
    if (sep === "/") item.file(backslash, "literal");
    for (const [pattern, matching] of [["config/*.yml", nested], ["config\\*.yml", backslash]]) {
      const paths = compilePathRules([{ id: "review", action: "ask", patterns: [pattern] }]).rules;
      for (const path of [nested, backslash]) {
        const expected = sep === "\\" || path === matching ? "prompt" : "allow";
        expect(evaluate({ ...config, paths }, "read", { path }, item.project).kind, pattern).toBe(expected);
        expect(evaluate({ ...config, paths }, "bash", { command: `cat '${path}'` }, item.project).kind, pattern).toBe(expected);
      }
    }
  });

  test("backslash drive and UNC patterns are rooted only on Windows", () => {
    const kinds = compilePathRules([
      { id: "drive", action: "deny", patterns: ["C:\\work\\**"] },
      { id: "unc", action: "deny", patterns: ["\\\\server\\share\\**"] },
      { id: "tilde", action: "deny", patterns: ["~/work/**"] },
    ]).rules.map((rule) => rule.compiled[0]?.kind);
    expect(kinds).toEqual(sep === "\\" ? ["abs", "abs", "abs"] : ["base", "base", "abs"]);
  });

  test("only a native separator or slash starts a home path", () => {
    expect(expandTilde("~/work")).toBe(join(homedir(), "work"));
    expect(expandTilde("~\\work")).toBe(sep === "\\" ? join(homedir(), "work") : "~\\work");
  });
});

describe("the powershell tool is not parsed", () => {
  test("its command text is never guessed at", () => {
    const decision = evaluate(
      config,
      "powershell",
      { command: "Remove-Item -Recurse -Force C:\\Users\\me\\x" },
      item.project,
    );
    expect(decision.kind).toBe("prompt");
    if (decision.kind === "prompt") {
      expect(decision.reason).toContain("the gate cannot parse this shell");
    }
  });

  test("an empty command is not a prompt", () => {
    expect(evaluate(config, "powershell", { command: "  " }, item.project).kind).toBe("allow");
  });
});

describe("facts follow the command switch", () => {
  test("turning commands off turns the unparsed shell off too", () => {
    const withConfig = { ...config, enabled: { commands: false, paths: true } };
    expect(evaluate(withConfig, "powershell", { command: "Get-ChildItem" }, item.project).kind).toBe("allow");
  });
});
