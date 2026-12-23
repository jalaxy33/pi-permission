import { onlyFlag, type Args } from "./shell/argv";
import { foldProgramCase, normalizeProgram } from "./shell/program";
import { RUNTIME_WORD } from "./shell/tokenize";
import type { CompiledRule, CompileResult, GateRules, MatchResult, Rule } from "./types";

function wildcardRegex(pattern: string): RegExp {
  // Only fold case. Stripping a suffix from a pattern like "*.exe" would turn it into "*".
  const escaped = foldProgramCase(pattern).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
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

    if (rule.firstArgRegex) {
      try {
        entry.firstArg = new RegExp(`^(?:${rule.firstArgRegex})$`);
      } catch (error) {
        warnings.push(`rule ${rule.id}: bad firstArgRegex (${(error as Error).message})`);
        continue;
      }
    }
    if (rule.argvRegex) {
      try {
        entry.re = new RegExp(rule.argvRegex);
        if (rule.ignoreArgRegex) entry.ignoredArg = new RegExp(`^(?:${rule.ignoreArgRegex})$`);
      } catch (error) {
        const field = entry.re ? "ignoreArgRegex" : "argvRegex";
        warnings.push(`rule ${rule.id}: bad ${field} (${(error as Error).message})`);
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
function matchSubcommand(rule: Rule, args: Args): MatchResult {
  const excluded = (length: number) => {
    const flag = onlyFlag(args, length);
    return flag !== undefined && rule.unlessOnlyFlag?.includes(flag);
  };
  if (!rule.subcommand) return excluded(0) ? "noMatch" : "match";
  const table = args.syntax;
  const leading = table?.beforeVerb;
  const offset = leading?.first.includes(args.prefix[0]) ? leading.count : 0;
  if (offset && args.prefix.slice(0, offset).includes(RUNTIME_WORD)) return "unknown";
  let result: MatchResult = "noMatch";
  for (const entry of rule.subcommand) {
    const words = typeof entry === "string" ? [entry] : entry;
    const mismatch = words.findIndex((word, i) => table?.caseInsensitiveVerb && i === 0
      ? word.toLowerCase() !== args.prefix[offset + i]?.toLowerCase()
      : word !== args.prefix[offset + i]);
    if (mismatch === -1) return excluded(offset + words.length) ? "noMatch" : "match";
    if (args.prefix[offset + mismatch] === RUNTIME_WORD) result = "unknown";
  }
  return result;
}

export function matchRule(rule: CompiledRule, args: Args): MatchResult {
  if (!matchesProgram(rule, args.program) || (rule.unlessChildParsed && args.child)) return "noMatch";
  if (args.child && (rule.positionalCount || rule.args || rule.argvRegex || rule.unlessOnlyFlag)) {
    // Forwarded words count as arguments, never as switches of the wrapper.
    const tail = args.child.words.slice(args.child.start);
    const known = tail.filter(word => !word.includes(RUNTIME_WORD));
    args = {
      ...args,
      argv: [...args.argv, ...tail],
      positional: [...args.positional, ...known],
      dynamic: known.length === tail.length ? args.dynamic : [...args.dynamic, -1],
      trailingFlag: undefined,
    };
  }
  // Programs sharing a rule can give the same positional different meanings.
  if (rule.unlessPrefix?.some(([program, ...words]) => normalizeProgram(program) === args.program &&
    words.every((word, i) => args.prefix[i] === word))) return "noMatch";
  const prefix = matchSubcommand(rule, args);
  const hasFlag = (flag: string) => args.flags.has(flag) || !!args.forwardedFlags?.has(flag);
  if (prefix === "noMatch" || rule.unlessFlag?.some(hasFlag)) return "noMatch";
  if (rule.unlessLeadingFlag?.some(flag => args.leadingFlags.has(flag) && args.flags.has(flag))) return "noMatch";

  // An unresolved option value can change a declared switch, not supply a positional.
  const missingOperand = args.dynamic.length > args.runtimeOptions.length;
  let unknown = prefix === "unknown" || !!rule.unlessFlag?.some(flag => args.uncertainFlags?.has(flag)) ||
    !!rule.unlessLeadingFlag?.some(flag =>
      (args.uncertainLeadingFlags?.has(flag) && (args.flags.has(flag) || args.uncertainFlags?.has(flag))) ||
      (args.leadingFlags.has(flag) && args.uncertainFlags?.has(flag)));
  if (rule.firstArg) {
    const first = args.prefix[0];
    if (first === RUNTIME_WORD || args.firstArgUnknown) unknown = true;
    else if (first === undefined || !rule.firstArg.test(first)) return "noMatch";
  }
  if (rule.args && !rule.args.some((word) => args.positional.includes(word))) {
    if (!missingOperand) return "noMatch";
    unknown = true;
  }
  const possibleFlag = (flag: string) =>
    args.uncertainFlags?.has(flag) || args.couldBeFlag || args.runtimeOptions.some((name) => flag === name || flag.startsWith(`${name}=`));
  if (rule.anyFlag && !rule.anyFlag.some(hasFlag)) {
    if (!rule.anyFlag.some(possibleFlag)) return "noMatch";
    unknown = true;
  }
  for (const flag of rule.allFlags ?? []) {
    if (hasFlag(flag)) continue;
    if (!possibleFlag(flag)) return "noMatch";
    unknown = true;
  }
  const { min, max } = rule.positionalCount ?? {};
  if (max !== undefined && args.positional.length > max) return "noMatch";
  if (min !== undefined && args.positional.length < min) {
    if (!missingOperand) return "noMatch";
    unknown = true;
  }
  if (max !== undefined && missingOperand) unknown = true;
  if (rule.re) {
    if (args.dynamic.length) unknown = true;
    else {
      // Masking may remove a match, never create one. Keep other arguments
      // separate: a second -c or -e can carry a different statement.
      if (!rule.re.test(args.argv.join(" "))) return "noMatch";
      const ignore = rule.ignoredArg;
      if (ignore) {
        const words = args.argv.map((word, i) => i > args.programIndex && ignore.test(word) ? "\0" : word);
        if (!rule.re.test(words.join(" "))) return "noMatch";
      }
    }
  }
  return unknown ? "unknown" : "match";
}

export type ObserveMatch = (id: string, result: MatchResult) => void;

/** Known selectors still count when a different operand or flag cannot be read. */
function readsExtraWord(rule: CompiledRule, args: Args): boolean {
  if (args.couldBeFlag && (rule.anyFlag || rule.allFlags || rule.unlessFlag ||
    (rule.unlessLeadingFlag && args.prefix[0] === RUNTIME_WORD))) return true;
  return args.dynamic.length > args.runtimeOptions.length && !!(rule.args || rule.positionalCount);
}

/** Collect matches before precedence can hide a lower-priority rule. */
export function matchCommands(
  rules: GateRules,
  args: Args,
  programUnknown: boolean,
  expanded: Args,
  observe?: ObserveMatch,
) {
  const hits: GateRules = { deny: [], allow: [], ask: [] };
  let unread = false;
  for (const action of ["deny", "allow", "ask"] as const) {
    for (const rule of rules[action]) {
      let result = programUnknown ? "unknown" : matchRule(rule, args);
      // A variable can hide a missing selector, not erase one we already saw
      // (e.g. docker run --privileged "$IMAGE"). Never grant from a guess.
      if (result === "noMatch" && expanded !== args && matchRule(rule, expanded) !== "noMatch") {
        result = "unknown";
      }
      observe?.(rule.id, result);
      if (result === "match") {
        hits[action].push(rule);
        if (readsExtraWord(rule, args)) unread = true;
      } else if (result === "unknown" && !programUnknown) {
        unread = true;
      }
    }
  }
  return { hits, unread };
}
