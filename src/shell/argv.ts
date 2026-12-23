/** Turns the argv of one simple command into the pieces rules match on. */

import { expandOption, readOption, tableOf } from "./options";
import { anyActive, type FileRole, type OperandPlan, type OptionTable, type Programs } from "./programs";
import { normalizeProgram } from "./program";
import { ASSIGNMENT, isRuntimeWord, RUNTIME_WORD } from "./tokenize";

type Binding = "set" | "unknown";
type ArgumentWords = readonly { text: string; variable?: { first: number } }[];

export interface Args {
  program: string;
  programs?: Programs;
  /** Explicit environment switches, also needed when matching expanded words. */
  bound?: ReadonlyMap<string, Binding>;
  /** A source or argument boundary depends on an unresolved word. */
  uncertain?: boolean;
  /** Switches whose final state depends on a value, not just their spelling. */
  uncertainFlags?: Set<string>;
  uncertainLeadingFlags?: ReadonlySet<string>;
  syntax?: OptionTable;
  /** The forwarded tail is not parsed as the wrapper's own options. */
  child?: { words: readonly string[]; start: number };
  scope?: OptionTable;
  operandStart: number;
  /** A bound option or code operand took the place of a positional script. */
  entry: boolean;
  /** Index in argv of the first unskipped operand, even when it is a runtime word. */
  firstOperand?: number;
  /** The first positional word contains a gap, even if some literal text survived. */
  firstArgUnknown?: boolean;
  scriptStream?: "script" | "shell";
  plan?: OperandPlan;
  settings: { role: "command" | "setting"; flag: string; value: string }[];
  directories: { index: number; path: string; command: boolean; chain: boolean }[];
  code: { role: "shell-code" | "inline" | "module"; text: string; index: number }[];
  programIndex: number;
  positional: string[];
  /** Unlike selector positionals, these indices keep runtime slots so a later word cannot change roles. */
  operandIndices: number[];
  /** Leading positionals, ending at a separator or with the first unknown word. */
  prefix: string[];
  files: { path: string; role: FileRole | "delete" | "unknown"; index: number; initial?: boolean; modulePath?: "path" | "url" }[];
  /** Values written as flag=value whose role is unknown. */
  unclassifiedValues: { value: string; index: number }[];
  /** Flags whose values the shell builds, not unknown positional words. */
  runtimeOptions: string[];
  unsetEnv?: { name: string; index: number }[];
  /** A runtime word in option position, not an option value or a forwarded argument. */
  couldBeFlag: boolean;
  flags: Set<string>;
  /** Switches in effect before the first operand or end of options. */
  leadingFlags: ReadonlySet<string>;
  /** Visible to command conditions, never to the interpreter's own option logic. */
  forwardedFlags?: Set<string>;
  /** Final literal flag directly after the last positional (or the program). */
  trailingFlag?: string;
  /** Preserve word boundaries for rules that inspect argument text. */
  argv: readonly string[];
  /**
   * Positions of the words the shell builds at runtime. A rule that reads text
   * (`argvRegex`) cannot see across one, so the gate does not match it there.
   */
  dynamic: number[];
}

/** Index of the word that names the program; -1 for a line of assignments only. */
export function programWordIndex(argv: string[], start = 0): number {
  for (let i = start; i < argv.length; i++) {
    if (!ASSIGNMENT.test(argv[i] as string)) return i;
  }
  return -1;
}

function setFlag(flags: Set<string>, name: string, enabled = true) {
  if (enabled) flags.add(name);
  else flags.delete(name);
  if (name.startsWith("--")) {
    if (enabled) flags.add(name.slice(2));
    else flags.delete(name.slice(2));
  }
}

function applyFlag(
  table: OptionTable | undefined, name: string, flags: Set<string>, pending?: Set<string>, value?: string,
) {
  const spec = table?.options.get(name);
  for (const spelling of spec?.equivalent ? spec.names : [name]) {
    setFlag(flags, spelling);
    if (pending) setFlag(pending, spelling, false);
  }
  if (!table || !spec || (spec.ifValue && value !== spec.ifValue)) return;
  for (const key of spec.sets ?? spec.clears ?? []) {
    for (const target of table.groups.get(key)!.names) {
      setFlag(flags, target, !!spec.sets);
      if (pending) setFlag(pending, target, false);
    }
  }
}

function readSwitch(table: OptionTable, token: string, flags: Set<string>, pending?: Set<string>): boolean {
  const equals = token.indexOf("=");
  const name = equals < 0 ? token : token.slice(0, equals);
  const spec = table.options.get(name);
  if (!spec?.boolean) return false;
  const value = token.slice(equals + 1);
  const enabled = equals < 0 || spec.enabledValues?.includes(value) || /^(?:true|t|1)$/i.test(value);
  for (const alias of spec.equivalent ? spec.names : [name]) {
    for (const flag of flags) if (flag.startsWith(alias + "=")) flags.delete(flag);
    setFlag(flags, alias, enabled);
    if (pending) setFlag(pending, alias, false);
  }
  if (equals >= 0) flags.add(token);
  return true;
}

/** One certain condition settles a disjunction, even if another is unresolved. */
export function groupState(
  table: OptionTable, names: string[] | undefined, flags: Set<string>, pending?: Set<string>, binding?: Binding,
): boolean | "unknown" {
  if (binding === "set" || (names && anyActive(table, names, flags))) return true;
  if (binding === "unknown" || (names && pending && anyActive(table, names, pending))) return "unknown";
  return false;
}

/** Options before a verb may have values, but no operand may follow the verb. */
export function onlyFlag(args: Args, verbLength: number): string | undefined {
  return args.positional.length === verbLength && args.dynamic.length === args.runtimeOptions.length
    ? args.trailingFlag
    : undefined;
}

function operandRole(plan: OperandPlan, i: number, count: number, word: string) {
  const skip = plan.skip ?? 0;
  if (i < skip || word === plan.stream) return;
  if (i === skip && plan.first) return plan.first;
  return plan.last && count - skip > 1 && i === count - 1 ? plan.last : plan.rest;
}

// Stop at the first certain match. Earlier unresolved conditions are not false.
function operandPlan(
  scope: OptionTable, flags: Set<string>, pending: Set<string> | undefined,
  argv: string[], indices: number[], start: number, files: Args["files"],
): OperandPlan | undefined {
  const alternatives: OperandPlan[] = [];
  for (const plan of scope.operands ?? []) {
    const active = !plan.ifAny || groupState(scope, plan.ifAny, flags, pending);
    if (!active) continue;
    const write = groupState(scope, plan.writeIfAny, flags, pending);
    // A conditional write can change the rest but not a fixed final destination.
    if (write !== true) alternatives.push(plan);
    if (write !== false) alternatives.push({ ...plan, rest: "write" });
    if (active === true) break;
  }
  const [first] = alternatives;
  if (alternatives.length === 1) return first;

  // Compare only the supplied operands. Retain a path if every applicable plan names it.
  const count = indices.length - start;
  const shared: Args["files"] = [];
  let differs = alternatives.some(p => p.fact !== first.fact || p.filesByKey !== first.filesByKey);
  for (let i = 0; i < count; i++) {
    const index = indices[start + i];
    const path = argv[index];
    const roles = alternatives.map(p => operandRole(p, i, count, path));
    const role = roles[0];
    const same = roles.every(r => r === role);
    if (!same) differs = true;
    if (roles.every(r => r === "read" || r === "write" || r === "delete")) {
      shared.push({ index, path, role: same ? roles[0] : "unknown" });
    }
  }
  if (!differs) return first;
  for (const file of shared) files.push(file);
}

const NO_FLAGS: ReadonlySet<string> = new Set();

export function parseArgs(
  argv: string[], programs?: Programs, inShell = true, bound?: ReadonlyMap<string, Binding>, words?: ArgumentWords,
): Args | undefined {
  const programIndex = programWordIndex(argv);
  if (programIndex === -1) return undefined;
  const program = normalizeProgram(argv[programIndex]);

  const positional: string[] = [];
  const operandIndices: number[] = [];
  const operand = (value: string, index: number) => {
    positional.push(value);
    operandIndices.push(index);
  };
  const flags = new Set<string>();
  const dynamic: number[] = [];
  const runtimeOptions: string[] = [];
  let unsetEnv: Args["unsetEnv"];
  const code: Args["code"] = [];
  const files: Args["files"] = [];
  const directories: Args["directories"] = [];
  const settings: Args["settings"] = [];
  const fileOptions: { table: OptionTable; flag: string; path: string; role: FileRole; index: number }[] = [];
  let lastFile: Map<object, number> | undefined;
  const unclassifiedValues: Args["unclassifiedValues"] = [];
  let prefix: string[] | undefined;
  let lastOperand = programIndex;
  let trailingFlag: string | undefined;
  let afterDoubleDash = false;
  let forwarding = false;
  let forwardedFlags: Set<string> | undefined;
  let leadingFlags: ReadonlySet<string> | undefined;
  let couldBeFlag = false;
  let entry = false;
  let uncertain: boolean | undefined;
  let uncertainFlags: Set<string> | undefined;
  let uncertainLeadingFlags: ReadonlySet<string> | undefined;
  let flagsBeforeBoundary: ReadonlySet<string> | undefined;
  let scriptStream: Args["scriptStream"];
  const declared = tableOf(argv[programIndex], programs);
  const syntax = declared?.builtin && (!inShell || argv[programIndex] !== program) ? undefined : declared;
  let table = syntax;
  let subcommands = table?.subcommands;
  let verbOffset = 0;

  // Operand boundaries depend on the word's role, not whether its value is known.
  const enterOperands = () => {
    subcommands = undefined;
    const mode = table?.afterOperand;
    const binding = typeof mode === "object" && bound?.get(mode.dataIfSet);
    if (mode === "data" || binding === "set") afterDoubleDash = true;
    if (binding === "unknown") flagsBeforeBoundary ??= flags.size ? new Set(flags) : NO_FLAGS;
    if (mode === "forward") forwarding = true;
  };

  for (let i = programIndex + 1; i < argv.length; i++) {
    const token = argv[i] as string;
    if (flagsBeforeBoundary && !afterDoubleDash && token.length > 1 &&
        (token.startsWith("-") || (token.startsWith("+") && table?.options.has(token)))) uncertain = true;
    // Preserve the prefix only if a later option could change the set.
    if (!leadingFlags && (token === "--" || (operandIndices.length && (token[0] === "-" || token[0] === "+")))) {
      leadingFlags = flags.size ? new Set(flags) : NO_FLAGS;
      if (uncertainFlags?.size) uncertainLeadingFlags = new Set(uncertainFlags);
    }
    // A dynamic value is still bound to a known option, not a new operand.
    // A boolean switch, however, is unknown until we know its value.
    const built = isRuntimeWord(token);
    const attached = built && token.startsWith("-") && !afterDoubleDash && !forwarding
      ? readOption(table, expandOption(table, token)) : undefined;
    const attachedRole = attached?.inline && isRuntimeWord(attached.inline) ? table?.options.get(attached.flag)?.role : undefined;
    if (built && (!attachedRole || attachedRole === "flag")) {
      dynamic.push(i);
      if (!afterDoubleDash && token.startsWith("-") && token.endsWith("=" + RUNTIME_WORD)) {
        runtimeOptions.push(token.slice(0, token.indexOf("=")));
        continue;
      }
      operandIndices.push(i);
      if (!afterDoubleDash) couldBeFlag = true;
      prefix ??= [...positional, RUNTIME_WORD];
      enterOperands();
      continue;
    }
    // A declared lone dash can select a mode even after the end of options.
    if (token === "-" && table?.options.has("-") && operandIndices.length === verbOffset + table.depth) {
      applyFlag(table, token, flags, uncertainFlags);
      continue;
    }
    if (afterDoubleDash || (token === "-" && table?.operands)) {
      operand(token, i);
      continue;
    }
    if (token === "--") {
      if (table?.separator === "expression") continue;
      if (positional.length > 0) prefix ??= positional.slice();
      afterDoubleDash = true;
      continue;
    }
    const dashOperand = token.startsWith("-") && token.length > 1 &&
      operandIndices.length === verbOffset + (table?.depth ?? 0) && table?.dashOperands?.includes(token[1]);
    if (!dashOperand && (token.startsWith("-") || (token.startsWith("+") && table?.options.has(token)))) {
      // A flag used as an option value was consumed by the previous iteration.
      if (i === argv.length - 1 && i === lastOperand + 1 && token !== "-") trailingFlag = token;
      if (forwarding) {
        setFlag(forwardedFlags ??= new Set(), token);
        continue;
      }
      const verb = syntax?.verbFlags?.[token];
      if (verb && !prefix && positional.length === 0) {
        flags.add(token);
        if (token.startsWith("--")) flags.add(token.slice(2));
        operand(verb, i);
        table = subcommands?.get(verb) ?? table;
        afterDoubleDash = true;
        continue;
      }
      const expanded = expandOption(table, token);
      if (table && readSwitch(table, expanded, flags, uncertainFlags)) continue;
      const option = attached ?? readOption(table, expanded);
      const spec = table?.options.get(option?.flag ?? expanded);
      if (!spec || spec.role === "value" || (spec.role === "module" && !spec.modulePath)) {
        const equals = token.indexOf("=");
        if (equals > 0) unclassifiedValues.push({ value: token.slice(equals + 1), index: i });
      }
      const cluster = !spec && !option && /^-[A-Za-z0-9]+$/.test(token);
      if (cluster) flags.add(token);
      else applyFlag(table, expanded, flags, uncertainFlags);
      if (expanded !== token) setFlag(flags, token);
      if (option) {
        setFlag(flags, option.flag);
        for (const letter of option.letters) applyFlag(table, letter, flags, uncertainFlags);
        const next = spec?.optional === "next";
        // A next-only value is separate even when the option itself contains '='.
        if (next && (argv[i + 1] === undefined || argv[i + 1].startsWith("-"))) continue;
        const value = next || option.takesWord ? argv[++i] : option.inline;
        const word = words?.[i];
        if (next) {
          // A fixed leading character already distinguishes code from another option.
          if (word ? word.variable?.first === 0 : value !== undefined && isRuntimeWord(value)) {
            uncertain = true;
            continue;
          }
          if (!value) continue;
        }
        if (table && spec?.ifValue && value !== undefined) {
          // Use the same explicit bindings as file checks, without rewriting the rule's argv.
          const setting = word ? word.text.slice(argv[i].length - value.length) : value;
          if (word?.variable || isRuntimeWord(setting)) {
            // Unknown values only matter if applying the effect could change the switch.
            for (const key of spec.sets ?? spec.clears ?? []) {
              for (const name of table.groups.get(key)!.names) {
                if (flags.has(name) === !!spec.sets) continue;
                setFlag(uncertainFlags ??= new Set(), name);
                setFlag(flags, name, false);
              }
            }
          } else if (setting === spec.ifValue) applyFlag(table, option.flag, flags, uncertainFlags, setting);
        }
        const role = spec?.role;
        if (value !== undefined && (spec?.entry ?? (role === "inline" || role === "shell-code"))) {
          entry = true;
          if (spec?.entry === "keep-options") subcommands = undefined;
          else enterOperands();
        }
        if (table && value !== undefined && (role === "read" || role === "write" || role === "script" || role === "shell")) {
          fileOptions.push({ table, flag: option.flag, path: value, role, index: i });
          if (spec?.repeat === "last") (lastFile ??= new Map()).set(spec, i);
        }
        if (value && spec?.envEffect === "unset") (unsetEnv ??= []).push({ name: value, index: i });
        if (value && spec?.modulePath) files.push({ role: "read", path: value, index: i, modulePath: spec.modulePath });
        if (role === "cwd" && value) {
          const command = spec?.scope === "command";
          directories.push({ path: value, index: i, command, chain: spec?.repeat ? spec.repeat === "chain" : !command });
        }
        if (value !== undefined && !isRuntimeWord(value)) {
          if (role === "text") flags.add(`${option.flag}=${value}`);
          if (role === "setting" || role === "command") settings.push({ role, flag: option.flag, value });
          if (role === "inline" || role === "module" || role === "shell-code") {
            code.push({ role, text: value, index: i });
            if (role === "shell-code") afterDoubleDash = true;
          }
        }
        if (value !== undefined && isRuntimeWord(value)) {
          if (role === "module" || (next && role === "inline")) {
            code.push({ role, text: value.replaceAll(RUNTIME_WORD, "$(…)"), index: i });
          }
          dynamic.push(i);
          runtimeOptions.push(option.flag);
        }
        continue;
      }
      if (cluster) for (const letter of token.slice(1)) applyFlag(table, `-${letter}`, flags, uncertainFlags);
      continue;
    }
    lastOperand = i;
    operand(token, i);
    if (operandIndices.length === 1 && syntax?.beforeVerb?.first.includes(token)) verbOffset = syntax.beforeVerb.count;
    if (positional.length <= verbOffset) continue;
    const key = positional.length === verbOffset + 1 && syntax?.caseInsensitiveVerb ? token.toLowerCase() : token;
    const child = subcommands?.get(key);
    if (child) {
      table = child;
      subcommands = child.subcommands;
    } else {
      enterOperands();
    }
  }

  // If the suffix was data, it could neither set nor clear a switch. Only unchanged states are certain.
  if (flagsBeforeBoundary) {
    for (const flag of flags) {
      if (flagsBeforeBoundary.has(flag)) continue;
      (uncertainFlags ??= new Set()).add(flag);
      flags.delete(flag);
    }
    for (const flag of flagsBeforeBoundary) {
      if (!flags.has(flag)) (uncertainFlags ??= new Set()).add(flag);
    }
  }

  // A mode switch may follow its file. Resolve conditions in the option's original scope.
  for (const { table, flag, path, role, index } of fileOptions) {
    const spec = table.options.get(flag)!;
    if (spec.repeat === "last" && lastFile?.get(spec) !== index) continue;
    const required = groupState(table, spec.ifAny, flags, uncertainFlags);
    const binding = spec.unlessEnv ? bound?.get(spec.unlessEnv) : undefined;
    const excluded = groupState(table, spec.unlessAny, flags, uncertainFlags, binding);
    if ((spec.ifAny && !required) || excluded === true) continue;
    if (required === "unknown" || excluded === "unknown") {
      uncertain = true;
      continue;
    }
    if (spec.stream === path) {
      if (role === "script" || role === "shell") scriptStream = role;
      continue;
    }
    const write = groupState(table, spec.writeIfAny, flags, uncertainFlags);
    if (write === "unknown") uncertain = true;
    const fileRole = write === "unknown" ? "unknown" : write ? "write" : role;
    files.push({ path, role: fileRole, index, initial: spec.base === "initial" });
  }
  const scope = table;
  if (scope?.runner && !entry) {
    for (const flag of flags) {
      const spec = scope.options.get(flag);
      if (spec?.role === "flag" && spec.entry) {
        entry = true;
        break;
      }
    }
  }
  const operandStart = verbOffset + (scope?.depth ?? 0);
  const plan = scope?.operands
    ? operandPlan(scope, flags, uncertainFlags, argv, operandIndices, operandStart, files) : undefined;
  const unknownPlan = scope?.operands && !plan;
  if (unknownPlan) uncertain = true;
  const start = operandStart + (plan?.skip ?? 0);
  const firstOperand = unknownPlan ? undefined : operandIndices[start];
  if (plan) {
    if (firstOperand !== undefined && !isRuntimeWord(argv[firstOperand]) &&
      (plan.first === "inline" || plan.first === "shell-code")) {
      code.push({ role: plan.first, text: argv[firstOperand], index: firstOperand });
      entry = true;
    }
    if (plan.rest === "script") {
      for (const i of operandIndices.slice(start)) {
        if (argv[i] !== plan.stream) files.push({ role: "script", path: argv[i], index: i });
      }
    }
  }
  return {
    program,
    programs,
    bound,
    uncertain,
    uncertainFlags,
    uncertainLeadingFlags: leadingFlags ? uncertainLeadingFlags : uncertainFlags,
    plan,
    directories,
    settings,
    syntax,
    scope,
    operandStart,
    entry,
    firstOperand,
    scriptStream,
    code,
    programIndex,
    positional,
    operandIndices,
    prefix: prefix ?? positional,
    flags,
    leadingFlags: leadingFlags ?? flags,
    forwardedFlags,
    trailingFlag,
    files,
    unclassifiedValues,
    argv,
    dynamic,
    runtimeOptions,
    unsetEnv,
    couldBeFlag,
  };
}
