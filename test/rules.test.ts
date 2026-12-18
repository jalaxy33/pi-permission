import { afterAll, expect, test } from "bun:test";
import { parseArgs } from "../src/argv";
import { matchRule } from "../src/match";
import type { CompiledRule } from "../src/types";
import { cleanup, workspace } from "./support";

const item = workspace("pi-permission-rules-");
afterAll(() => cleanup(item));
item.config({ preset: "paranoid" });
const config = item.load();

const shipped: CompiledRule[] = [
  ...config.commands.deny,
  ...config.commands.ask,
  ...config.commands.allow,
];

/** `mkfs.*` → `mkfs.ext4`, `python*` → `python3`; a literal name stays. */
function sampleProgram(name: string): string {
  if (name === "mkfs.*") return "mkfs.ext4";
  if (name.endsWith("*")) return `${name.slice(0, -1)}3`;
  return name;
}

/** The argv a generated probe would use, or undefined for a regex-only rule. */
function probe(rule: CompiledRule): string[] | undefined {
  if (rule.argvRegex !== undefined) return undefined;
  const program = Array.isArray(rule.program) ? rule.program[0] : rule.program;
  if (program === undefined) return undefined;
  const argv = [sampleProgram(program)];
  const first = rule.subcommand?.[0];
  if (first !== undefined) argv.push(...(Array.isArray(first) ? first : [first]));
  if (rule.args) argv.push(rule.args[0]!);
  if (rule.anyFlag) argv.push(rule.anyFlag[0]!);
  if (rule.allFlags) argv.push(...rule.allFlags);
  if (rule.positionalCount?.min !== undefined) {
    while (argv.length - 1 < rule.positionalCount.min) argv.push("x");
  }
  return argv;
}

test("every generated probe matches its rule", () => {
  const misses: string[] = [];
  for (const rule of shipped) {
    const argv = probe(rule);
    if (argv === undefined) continue;
    const args = parseArgs(argv);
    if (!args || matchRule(rule, args) !== "match") misses.push(`${rule.id}: ${argv.join(" ")}`);
  }
  expect(misses).toEqual([]);
});

test("a probe that drops the selector does not match", () => {
  const falsePositives: string[] = [];
  for (const rule of shipped) {
    const argv = probe(rule);
    if (argv === undefined) continue;
    const selector = rule.args ?? rule.subcommand ?? rule.anyFlag ?? rule.allFlags;
    if (selector === undefined) {
      if (rule.positionalCount?.min !== undefined) {
        const shorter = argv.slice(0, -1);
        const args = parseArgs(shorter);
        if (args && matchRule(rule, args) !== "noMatch") falsePositives.push(`${rule.id}: ${shorter.join(" ")}`);
        continue;
      }
      // Program-only rule: a different program must not match it.
      const other = parseArgs(["not-" + argv[0]!]);
      if (other && matchRule(rule, other) !== "noMatch") falsePositives.push(rule.id);
      continue;
    }
    const shorter = argv.filter((word) => !selector.flat().includes(word));
    const args = parseArgs(shorter);
    if (args && matchRule(rule, args) !== "noMatch") falsePositives.push(`${rule.id}: ${shorter.join(" ")}`);
  }
  expect(falsePositives).toEqual([]);
});
