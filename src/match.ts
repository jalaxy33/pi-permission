import type { Args } from "./argv";
import { normalizeProgram } from "./program";
import { RUNTIME_WORD } from "./tokenize";
import type { CompiledRule, CompileResult, Rule } from "./types";

function wildcardRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export function compileRules(rules: Rule[]): CompileResult {
  const warnings: string[] = [];
  const compiled: CompiledRule[] = [];

  for (const rule of rules) {
    const programOk =
      typeof rule?.program === "string" ||
      (Array.isArray(rule?.program) && rule.program.every((name) => typeof name === "string"));
    if (!rule || !programOk) {
      warnings.push(`ignore rule without program: ${JSON.stringify(rule)}`);
      continue;
    }
    if (!rule.id) {
      warnings.push(`ignore rule without id: ${rule.program}`);
      continue;
    }

    const names = Array.isArray(rule.program) ? rule.program : [rule.program];
    const entry: CompiledRule = { ...rule, programRes: names.filter((name) => name.includes("*")).map(wildcardRegex) };

    if (rule.argvRegex) {
      try {
        entry.re = new RegExp(rule.argvRegex);
      } catch (error) {
        warnings.push(`rule ${rule.id}: bad argvRegex (${(error as Error).message})`);
        continue;
      }
    }
    compiled.push(entry);
  }

  return { rules: compiled, warnings };
}

export function matchesProgram(rule: CompiledRule, program: string): boolean {
  const names = Array.isArray(rule.program) ? rule.program : [rule.program];
  if (names.some((name) => !name.includes("*") && normalizeProgram(name) === program)) return true;
  return (rule.programRes ?? []).some((re) => re.test(program));
}

/** A missing word only matters while the leading words still agree with a rule. */
export function matchSubcommand(rule: Rule, args: Args): "match" | "incomplete" | "mismatch" {
  if (!rule.subcommand) return "match";
  let incomplete = false;
  for (const entry of rule.subcommand) {
    if (typeof entry !== "string" && (!Array.isArray(entry) || entry.length < 2)) continue;
    const words = typeof entry === "string" ? [entry] : entry;
    const mismatch = words.findIndex((word, i) => word !== args.prefix[i]);
    if (mismatch === -1) return "match";
    if (args.prefix[mismatch] === RUNTIME_WORD) incomplete = true;
  }
  return incomplete ? "incomplete" : "mismatch";
}

export function matchRule(rule: CompiledRule, args: Args): boolean {
  if (!matchesProgram(rule, args.program) || matchSubcommand(rule, args) !== "match") return false;
  if (rule.args && !rule.args.some((wanted) => args.positional.includes(wanted))) return false;
  if (rule.anyFlag && !rule.anyFlag.some((flag) => args.flags.has(flag))) return false;
  if (rule.allFlags && !rule.allFlags.every((flag) => args.flags.has(flag))) return false;
  if (rule.unlessFlag && rule.unlessFlag.some((flag) => args.flags.has(flag))) return false;
  if (rule.positionalCount) {
    const { min, max } = rule.positionalCount;
    if (min !== undefined && args.positional.length < min) return false;
    if (max !== undefined && args.positional.length > max) return false;
  }
  if (rule.re) {
    // The text a rule reads has a hole where the shell builds a word. Matching
    // across it would answer about a command line nobody wrote.
    if (args.dynamic.length > 0) return false;
    if (!rule.re.test(args.joined)) return false;
  }
  return true;
}
