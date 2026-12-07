/**
 * Every shipped command rule has a probe that makes it match. Regex rules need
 * a hand-written probe, because an argv cannot be generated from a regex; the
 * last test asserts the two lists together cover every shipped rule id, so a new
 * rule without a probe fails here instead of quietly never matching.
 */

import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "../src/argv";
import { loadConfig } from "../src/config";
import { evaluate } from "../src/gate";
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
  if (rule.subcommand) argv.push(rule.subcommand[0]!);
  if (rule.args) argv.push(rule.args[0]!);
  if (rule.anyFlag) argv.push(rule.anyFlag[0]!);
  if (rule.allFlags) argv.push(...rule.allFlags);
  if (rule.positionalCount?.min !== undefined) {
    while (argv.length - 1 < rule.positionalCount.min) argv.push("x");
  }
  return argv;
}

/** Probes for the rules that match on a regex; one line per rule id. */
const REGEX_PROBES: Record<string, string[]> = {
  "chmod-recursive-world": ["chmod", "-R", "777", "dir"],
  "command-query": ["command", "-v", "git"],
  "dd-write": ["dd", "if=/dev/zero", "of=/dev/sda"],
  "docker-privileged": ["docker", "run", "--privileged", "image"],
  "docker-prune": ["docker", "system", "prune"],
  "env-print": ["env", "-i"],
  "exec-awk-system": ["awk", 'BEGIN { system("rm -rf x") }'],
  "exec-compose": ["docker", "compose", "exec", "web", "sh"],
  "exec-remote-channel": ["ssh", "-o", "ProxyCommand=x", "host"],
  "git-discard": ["git", "checkout", "--", "file.txt"],
  "git-gc-prune": ["git", "gc", "--prune=now"],
  "git-reflog": ["git", "reflog", "expire", "--all"],
  "git-stash-drop": ["git", "stash", "drop"],
  "git-worktree-remove": ["git", "worktree", "remove", "dir"],
  "migrate-prisma": ["prisma", "migrate", "deploy"],
  "redis-flush": ["redis-cli", "FLUSHALL"],
  "sql-drop": ["psql", "DROP", "TABLE", "x"],
  "truncate-zero": ["truncate", "-s", "0", "file"],
};

test("every generated probe matches its rule", () => {
  const misses: string[] = [];
  for (const rule of shipped) {
    const argv = probe(rule);
    if (argv === undefined) continue;
    const args = parseArgs(argv);
    if (!args || !matchRule(rule, args)) misses.push(`${rule.id}: ${argv.join(" ")}`);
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
        if (args && matchRule(rule, args)) falsePositives.push(`${rule.id}: ${shorter.join(" ")}`);
        continue;
      }
      // Program-only rule: a different program must not match it.
      const other = parseArgs(["not-" + argv[0]!]);
      if (other && matchRule(rule, other)) falsePositives.push(rule.id);
      continue;
    }
    const shorter = argv.filter((word) => !selector.includes(word));
    const args = parseArgs(shorter);
    if (args && matchRule(rule, args)) falsePositives.push(`${rule.id}: ${shorter.join(" ")}`);
  }
  expect(falsePositives).toEqual([]);
});

test("every regex probe matches, and the rule is a regex rule", () => {
  const misses: string[] = [];
  for (const [id, argv] of Object.entries(REGEX_PROBES)) {
    const rule = shipped.find((candidate) => candidate.id === id);
    if (!rule || rule.argvRegex === undefined) {
      misses.push(`${id}: not a regex rule in the shipped config`);
      continue;
    }
    const args = parseArgs(argv);
    if (!args || !matchRule(rule, args)) misses.push(`${id}: ${argv.join(" ")}`);
  }
  expect(misses).toEqual([]);
});

test("every shipped rule id is covered by a probe", () => {
  const covered = new Set<string>();
  for (const rule of shipped) {
    if (probe(rule) !== undefined) covered.add(rule.id);
  }
  for (const id of Object.keys(REGEX_PROBES)) covered.add(id);
  const missing = shipped.map((rule) => rule.id).filter((id) => !covered.has(id));
  expect(missing).toEqual([]);
  expect(shipped.length).toBeGreaterThan(70);
});

test("the regex probe list is exactly the regex rules", () => {
  const regexIds = shipped
    .filter((rule) => rule.argvRegex !== undefined)
    .map((rule) => rule.id)
    .sort();
  expect(Object.keys(REGEX_PROBES).sort()).toEqual(regexIds);
});

// codemode-first is opt-in, so the preset above never loads it. A pack outside
// every preset would otherwise ship without a probe ever matching its rules.
const optIn = workspace("pi-permission-rules-opt-in-");
afterAll(() => cleanup(optIn));
optIn.config({ preset: "standard", include: ["codemode-first"] });
const optInConfig = optIn.load();
const packed = [...optInConfig.commands.deny, ...optInConfig.commands.ask, ...optInConfig.commands.allow].filter(
  (rule) => rule.id.startsWith("no-inline"),
);

test("the opt-in pack loads and every rule matches its probe", () => {
  expect(optInConfig.fatal).toBeUndefined();
  expect(packed.length).toBe(8);
  const misses: string[] = [];
  for (const rule of packed) {
    const argv = probe(rule);
    if (argv === undefined) {
      misses.push(`${rule.id}: needs a hand-written probe`);
      continue;
    }
    const args = parseArgs(argv);
    if (!args || !matchRule(rule, args)) misses.push(`${rule.id}: ${argv.join(" ")}`);
  }
  expect(misses).toEqual([]);
});

test("the opt-in pack refuses an inline heredoc", () => {
  expect(optInConfig.facts.deny.map((rule) => rule.fact)).toContain("script-heredoc");
});

test("the opt-in pack stops at code in the command line", () => {
  const kind = (command: string) => evaluate(optInConfig, "bash", { command }, optIn.project).kind;
  expect(kind("python3 - <<'PY'\nprint(1)\nPY")).toBe("block");
  expect(kind("cat x.py | python3")).toBe("prompt");
  expect(kind("python3 job.py")).toBe("prompt");
});

test("no preset contains the opt-in pack", () => {
  const shippedIndex = JSON.parse(readFileSync(join(import.meta.dir, "..", "rules", "index.json"), "utf8")) as {
    presets: Record<string, { include: string[] }>;
  };
  const includes = Object.values(shippedIndex.presets).flatMap((preset) => preset.include);
  expect(includes).not.toContain("codemode-first");
});
