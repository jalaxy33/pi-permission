import { expect, test } from "bun:test";
import type { CommandDeclaration } from "../src/types";
import { auditSet, failed } from "./audit";

function review(rule: CommandDeclaration) {
  return auditSet("local", { commands: [rule] }, process.cwd(), { conditions: true }).rules[0]!;
}

test("an example about dry-run does not prove that staging requires force", () => {
  const rule: CommandDeclaration = {
    id: "stage", action: "ask",
    when: { program: "git", subcommand: ["add"], anyFlag: ["-f"], unlessFlag: ["-n"] },
    examples: { match: ["git add -f build.log"], noMatch: ["git add -fn build.log", "git fetch -f"] },
  };
  expect(failed(auditSet("local", { commands: [rule] }, process.cwd()).rules[0]!)).toBe(false);
  const missing = review(rule);
  expect(failed(missing)).toBe(true);
  expect(missing.conditions?.gaps).toEqual(["anyFlag"]);

  rule.examples.noMatch!.push("git add src/main.ts");
  expect(failed(review(rule))).toBe(false);
  delete rule.when.anyFlag;
  const broken = review(rule);
  expect(failed(broken)).toBe(true);
  expect(broken.conditions).toBeUndefined();
});

test("an untested verb fails, but equivalent option spellings are reported separately", () => {
  const rule: CommandDeclaration = {
    id: "volumes", action: "ask",
    when: { program: "docker", subcommand: [["compose", "down"], ["compose", "run"]], anyFlag: ["-v", "--volumes"] },
    examples: { match: ["docker compose down -v"], noMatch: ["docker compose down", "docker compose logs -v"] },
  };
  const report = review(rule);
  expect(report.conditions?.gaps).toEqual(['subcommand ["compose","run"]']);
  expect(report.conditions?.unchanged).toEqual(['anyFlag "-v"', 'anyFlag "--volumes"']);
  rule.when.subcommand!.pop();
  expect(failed(review(rule))).toBe(false);
});
