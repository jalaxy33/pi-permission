import { describe, expect, test } from "bun:test";
import { parseArgs } from "../src/shell/argv";
import { compileRules, matchRule } from "../src/match";
import type { Rule } from "../src/types";

function matches(rule: Rule, command: string): boolean {
  const compiled = compileRules([rule]);
  expect(compiled.warnings).toEqual([]);
  const args = parseArgs(command.split(" "));
  if (!args) throw new Error(`cannot parse ${command}`);
  return matchRule(compiled.rules[0]!, args) === "match";
}

describe("compileRules", () => {
  test("reports bad regex instead of silently ignoring it", () => {
    const result = compileRules([{ id: "bad", program: "git", argvRegex: "(" }]);
    expect(result.rules).toEqual([]);
    expect(result.warnings[0]).toContain("bad argvRegex");
  });

  test("reports rules without program or id", () => {
    const noProgram = compileRules([{ id: "x" } as unknown as Rule]);
    expect(noProgram.warnings[0]).toContain("without program");
    const noId = compileRules([{ program: "git" } as unknown as Rule]);
    expect(noId.warnings[0]).toContain("without id");
  });
});

describe("matchRule", () => {
  test("matches program only", () => {
    expect(matches({ id: "sudo", program: ["sudo", "doas"] }, "sudo ls")).toBe(true);
    expect(matches({ id: "sudo", program: "sudo" }, "ls")).toBe(false);
  });

  test("matches any of several subcommands", () => {
    const rule: Rule = { id: "history", program: "git", args: ["filter-repo", "filter-branch"] };
    expect(matches(rule, "git filter-repo --path x")).toBe(true);
    expect(matches(rule, "git status")).toBe(false);
  });

  test("subcommand matches the first positional only", () => {
    const rule: Rule = { id: "commit", program: "git", subcommand: ["commit"] };
    expect(matches(rule, "git commit -m x")).toBe(true);
    expect(matches(rule, "git -C dir commit -m x")).toBe(true);
    expect(matches(rule, "git log --grep commit")).toBe(false);
    expect(matches(rule, "git status")).toBe(false);
  });

  test("a leading option separator still leaves a first positional", () => {
    expect(matches({ id: "prefix", program: "npm", subcommand: ["prefix"] }, "npm -- prefix")).toBe(true);
  });

  test("requires every allFlags entry", () => {
    const rule: Rule = { id: "reset", program: "git", args: ["reset"], allFlags: ["--hard"] };
    expect(matches(rule, "git reset --hard")).toBe(true);
    expect(matches(rule, "git reset --soft")).toBe(false);
  });

  test("a sole flag exclusion requires the entire tail of the matched verb", () => {
    const rule: Rule = {
      id: "review", program: "git", subcommand: ["commit", ["stash", "drop"]], unlessOnlyFlag: ["--help"],
    };
    for (const command of ["git commit --help", "git -C repo commit --help", "git stash drop --help"]) {
      expect(matches(rule, command)).toBe(false);
      expect(matches({ ...rule, unlessOnlyFlag: undefined }, command)).toBe(true);
    }
    for (const command of [
      "git commit -m --help", "git commit -- --help", "git commit --help file",
      "git commit --amend --help", "git stash drop topic --help",
    ]) expect(matches(rule, command)).toBe(true);
  });

  test("a leading exclusion does not hide later flags, values or cancellations", () => {
    const query = { id: "exec", program: "docker-compose", unlessLeadingFlag: ["--dry-run"] };
    expect(matches(query, "docker-compose -f stack.yml --dry-run run app")).toBe(false);
    expect(matches(query, "docker-compose --dry-run run --dry-run=false app")).toBe(true);
    expect(matches(query, "docker-compose --dry-run=false run --dry-run app")).toBe(true);
    expect(matches(query, "docker-compose -f --dry-run run app")).toBe(true);
    expect(matches(query, "docker-compose -- --dry-run")).toBe(true);
  });

  test("an argument exclusion needs the whole word and cannot affect another rule", () => {
    const input = parseArgs(["demo", "print sample"])!;
    const raw = { id: "raw", program: "demo", argvRegex: "sample" };
    const scoped = { ...raw, id: "scoped", ignoreArgRegex: "print sample" };
    const [filtered, original] = compileRules([scoped, raw]).rules;
    expect(matchRule(filtered!, input)).toBe("noMatch");
    expect(matchRule(original!, input)).toBe("match");
    expect(matchRule(filtered!, parseArgs(["demo", "print", "sample"])!)).toBe("match");
    expect(matchRule(filtered!, parseArgs(["demo", "print sample; do more"])!)).toBe("match");
    expect(matchRule(filtered!, parseArgs(["demo", "print sample", "sample"])!)).toBe("match");
  });

  test("rejects when unlessFlag is present", () => {
    const rule: Rule = {
      id: "discard",
      program: "git",
      args: ["restore"],
      unlessFlag: ["--staged"],
      argvRegex: "(^|\\s)(--|\\.)(\\s|$)",
    };
    expect(matches(rule, "git restore .")).toBe(true);
    expect(matches(rule, "git restore --staged .")).toBe(false);
  });
});
