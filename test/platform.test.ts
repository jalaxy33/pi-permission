import { afterAll, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { compilePathRules, expandTilde, globToRegExp, normalizeSeparators } from "../src/paths";
import { normalizeProgram } from "../src/program";
import { tokenize } from "../src/tokenize";
import { cleanup, workspace } from "./support";

const item = workspace("pi-permission-platform-");
afterAll(() => cleanup(item));

item.config({ preset: "paranoid" });
const config = item.load();

function action(command: string): string {
  return decide(command, config.commands, config.defaultPermission.commands, 0, { facts: config.facts.ask }).action;
}

describe("program names from other shells", () => {
  test("a Windows suffix does not hide the program", () => {
    expect(normalizeProgram("bash.exe")).toBe("bash");
    expect(normalizeProgram("CMD.EXE")).toBe("CMD");
    expect(normalizeProgram("/c/Windows/System32/cmd.exe")).toBe("cmd");
    expect(normalizeProgram("C:\\Program Files\\Git\\bin\\bash.exe")).toBe("bash");
    expect(normalizeProgram("git")).toBe("git");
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
  test("a slash pattern matches a backslash path", () => {
    const re = globToRegExp(normalizeSeparators("config/*.yml"));
    expect(re.test(normalizeSeparators("config/prod.yml"))).toBe(true);
    expect(re.test(normalizeSeparators("config\\prod.yml"))).toBe(true);
    expect(re.test(normalizeSeparators("config\\nested\\prod.yml"))).toBe(false);
  });

  test("a drive and a UNC pattern are absolute, not relative", () => {
    const kinds = compilePathRules([
      { id: "drive", patterns: ["C:\\work\\**"] },
      { id: "unc", patterns: ["\\\\server\\share\\**"] },
      { id: "tilde", patterns: ["~/work/**"] },
    ]).rules.map((rule) => rule.compiled[0]?.kind);
    expect(kinds).toEqual(["abs", "abs", "abs"]);
  });

  test("~\\ is a home path", () => {
    expect(expandTilde("~\\work")).toBe(join(homedir(), "work"));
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
      expect(decision.reason).toContain("not parsed");
      expect(decision.grantKeys).toHaveLength(1);
      expect(decision.grantKeys[0]).toMatch(/^fact:unreadable-unparsed-tool:[0-9a-f]{16}$/);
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
