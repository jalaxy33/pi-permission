import { readFileSync } from "node:fs";
import { isObject } from "../validate";
import type { PathOp } from "../types";
import { normalizeProgram } from "./program";

export type FileRole = "read" | "write" | "script" | "shell";

interface Option {
  names: string[];
  role: FileRole | "value" | "text" | "flag" | "inline" | "module" | "shell-code" | "cwd" | "command" | "setting";
  scope?: "command" | "following";
  repeat?: "chain" | "last";
  base?: "initial";
  ifAny?: string[];
  unlessAny?: string[];
  writeIfAny?: string[];
  id?: string;
  local?: true;
  /** Does this option choose the entry point rather than preload code? */
  entry?: boolean | "keep-options";
  modulePath?: "path" | "url";
  envEffect?: "clear" | "unset";
  attached?: true;
  optional?: true | "next";
  ifValue?: string;
  unlessEnv?: string;
  stream?: string;
  boolean?: true;
  enabledValues?: string[];
  equivalent?: true;
  sets?: string[];
  clears?: string[];
}

export interface OperandPlan {
  ifAny?: string[];
  skip?: number;
  first?: "inline" | "shell-code" | "cwd";
  rest: PathOp | "infer" | "text" | "alias" | "script" | "assignments" | "export" | "unexport" | "unset";
  filesByKey?: Record<string, PathOp>;
  writeIfAny?: string[];
  last?: PathOp;
  stream?: string;
  fact?: "archive-extract";
}

interface Syntax {
  operands?: OperandPlan[];
  runner?: "shell" | "script";
  stdin?: "shell" | "script";
  stdinIfAny?: string[];
  builtin?: true;
  wrapper?: { assignmentsOnly?: true; numericFlag?: true; positional?: number };
  task?: { target?: true; unlessAny?: string[]; unlessOnly?: string[]; unlessAll?: string[] };
  commandEnv?: string[];
  shellEnv?: { name: string; unlessAny?: string[]; unlessEnv?: string };
  dashOperands?: string;
  settings?: { commands?: string[]; aliases?: string[] };
  keyValue?: { unlessAny?: string[] };
  noexec?: string[];
  afterOperand?: "data" | "forward" | { dataIfSet: string };
  separator?: "expression";
  abbreviate?: true;
  caseInsensitiveVerb?: true;
  beforeVerb?: { first: string[]; count: number };
  verbFlags?: Record<string, string>;
}

export interface ProgramDeclaration extends Syntax {
  program: string | string[];
  versioned?: true;
  subcommand?: (string | string[])[];
  options?: Option[];
}

export interface OptionTable extends Syntax {
  depth: number;
  /** Only the presence of these bindings affects parsing. */
  modeNames?: string[];
  /** All bindings needed in this scope or a descendant, before the verb is known. */
  envNames?: string[];
  options: Map<string, Option>;
  groups: Map<string, Option>;
  subcommands: Map<string, OptionTable>;
}

/** Takes an already normalized basename. No policy or per-call state belongs here. */
export type Programs = (name: string) => OptionTable | undefined;

const id = /^[A-Za-z][A-Za-z0-9_-]*$/;
const variable = /^[A-Za-z_][A-Za-z0-9_]*$/;
const word = /^\S+$/;
const programName = /^[^\s*/\\]+$/;
const fileRoles = new Set(["read", "write", "script", "shell"]);

function check(ok: unknown, where: string, message: string): asserts ok {
  if (!ok) throw new Error(`${where}: ${message}`);
}

function fields(value: unknown, where: string, allowed: string[]): asserts value is Record<string, unknown> {
  check(isObject(value), where, "expected an object");
  for (const key of Object.keys(value)) check(allowed.includes(key), where, `unknown field ${key}`);
}

function list(value: unknown, pattern: RegExp, where: string): asserts value is string[] {
  check(Array.isArray(value) && value.length && new Set(value).size === value.length &&
    value.every(v => typeof v === "string" && pattern.test(v)), where, "expected distinct non-empty names");
}

function validateOption(value: unknown, where: string) {
  fields(value, where, ["names", "role", "id", "local", "attached", "optional", "stream", "boolean", "enabledValues", "equivalent", "sets", "clears",
    "scope", "repeat", "base", "ifAny", "unlessAny", "writeIfAny", "entry", "modulePath", "envEffect", "ifValue", "unlessEnv"]);
  list(value.names, /^(?:[-+]\S+|-)$/, where);
  const { role, optional, attached, stream, boolean, equivalent, sets, clears, enabledValues } = value;
  check(typeof role === "string" && (fileRoles.has(role) || ["value", "text", "flag", "inline", "module", "shell-code", "cwd", "command", "setting"].includes(role)), where, "invalid role");
  if (value.names.includes("-")) check(role === "flag", where, "a lone dash can only be a flag");
  if (value.entry !== undefined) {
    check(typeof value.entry === "boolean" ? ["inline", "module", "flag"].includes(role)
      : value.entry === "keep-options" && (role === "inline" || role === "module"), where, "invalid entry mode");
  }
  if (value.id !== undefined) check(typeof value.id === "string" && id.test(value.id), where, "invalid option id");
  for (const k of ["local", "attached", "boolean", "equivalent"]) {
    if (value[k] !== undefined) check(value[k] === true, where, `${k} must be true or omitted`);
  }
  if (stream !== undefined) check(fileRoles.has(role) && typeof stream === "string" && stream.trim(), where, "invalid stream");
  if (attached) check(role !== "flag", where, "flags do not take attached values");
  if (optional === true) check(role === "text" && attached, where, "optional requires attached text");
  else if (optional !== undefined) check(optional === "next" && role === "inline" && !attached, where, "invalid optional value");
  if (value.ifValue !== undefined) {
    check(role === "value" && typeof value.ifValue === "string" && word.test(value.ifValue) &&
      !!(sets || clears), where, "ifValue requires a value option with sets or clears");
  } else if (sets || clears) check(role === "flag", where, "expected a flag");
  if (boolean || equivalent) check(role === "flag", where, "expected a flag");
  if (value.unlessEnv !== undefined) check(role === "shell" && typeof value.unlessEnv === "string" &&
    variable.test(value.unlessEnv), where, "invalid file condition");
  if (enabledValues !== undefined) {
    check(boolean, where, "enabledValues requires a boolean flag");
    list(enabledValues, word, where);
  }
  check([boolean, sets, clears].filter(v => v !== undefined).length <= 1, where, "conflicting switch effects");
  if (value.scope !== undefined) check(role === "cwd" && (value.scope === "command" || value.scope === "following"), where, "invalid directory scope");
  if (value.repeat !== undefined) check(role === "cwd" ? value.repeat === "chain" || value.repeat === "last"
    : fileRoles.has(role) && value.repeat === "last", where, "invalid repeat");
  if (value.modulePath !== undefined) check(role === "module" && (value.modulePath === "path" || value.modulePath === "url"), where, "invalid modulePath");
  if (value.envEffect !== undefined) {
    check(value.envEffect === "clear" ? role === "flag"
      : value.envEffect === "unset" && role === "text" && !optional, where, "invalid environment effect");
  }
  if (value.base !== undefined) check(fileRoles.has(role) && value.base === "initial", where, "invalid file base");
  for (const condition of [value.ifAny, value.unlessAny]) {
    if (condition === undefined) continue;
    check(fileRoles.has(role), where, "only files can be conditional");
    list(condition, id, where);
  }
  if (value.writeIfAny !== undefined) {
    check(role === "read", where, "only a read can switch to a write");
    list(value.writeIfAny, id, where);
  }
  if (sets !== undefined) list(sets, id, where);
  if (clears !== undefined) list(clears, id, where);
}

function validateOperands(plans: unknown, where: string) {
  check(Array.isArray(plans) && plans.length, where, "expected operand plans");
  const paths = new Set<unknown>(["read", "write", "delete"]);
  for (const [i, plan] of plans.entries()) {
    const label = `${where}.operands[${i}]`;
    fields(plan, label, ["ifAny", "skip", "first", "rest", "last", "stream", "fact", "filesByKey", "writeIfAny"]);
    if (i < plans.length - 1) list(plan.ifAny, id, label);
    else check(plan.ifAny === undefined, label, "expected an unconditional final plan");
    if (plan.skip !== undefined) check(typeof plan.skip === "number" && Number.isSafeInteger(plan.skip) && plan.skip >= 0, label, "invalid skip");
    const path = paths.has(plan.rest);
    check(path || plan.rest === "infer" || plan.rest === "text" || plan.rest === "alias" ||
      plan.rest === "script" || plan.rest === "assignments" || plan.rest === "export" ||
      plan.rest === "unexport" || plan.rest === "unset", label, "invalid operand role");
    if (plan.first !== undefined) {
      check(plan.first === "inline" || plan.first === "shell-code" || plan.first === "cwd", label, "invalid first operand");
      check(plan.rest === "text" || plan.rest === "infer", label, "first requires text or inferred remaining operands");
    }
    if (plan.filesByKey !== undefined) {
      check(plan.rest === "text" && isObject(plan.filesByKey) && Object.keys(plan.filesByKey).length &&
        Object.entries(plan.filesByKey).every(([k, op]) => /^[^=\s]+$/.test(k) && paths.has(op)), label, "invalid keyed files");
    }
    if (plan.writeIfAny !== undefined) {
      check(plan.rest === "read", label, "only read operands can switch to writes");
      list(plan.writeIfAny, id, label);
    }
    if (plan.last !== undefined) check((path || plan.rest === "infer") && paths.has(plan.last), label, "invalid last operand");
    if (plan.stream !== undefined) check((path || plan.rest === "script") && typeof plan.stream === "string" && plan.stream.trim(), label, "invalid stream");
    if (plan.fact !== undefined) check(plan.fact === "archive-extract", label, "invalid operand fact");
  }
}

function validate(value: unknown, where: string): asserts value is ProgramDeclaration {
  fields(value, where, ["program", "versioned", "subcommand", "options", "operands", "runner", "noexec", "stdin", "stdinIfAny", "builtin",
    "wrapper", "task", "commandEnv", "settings", "keyValue", "afterOperand", "separator", "abbreviate", "caseInsensitiveVerb", "beforeVerb", "verbFlags", "shellEnv", "dashOperands"]);
  const names = Array.isArray(value.program) ? value.program : [value.program];
  list(names, programName, where);
  check(Object.keys(value).some(k => !["program", "versioned", "subcommand"].includes(k)), where, "empty declaration");
  for (const k of ["versioned", "abbreviate", "caseInsensitiveVerb", "builtin"]) {
    if (value[k] !== undefined) check(value[k] === true, where, `${k} must be true or omitted`);
  }
  for (const name of names) {
    const base = normalizeProgram(name);
    check(base && (!value.versioned || !/[.0-9]$/.test(base)), where, `invalid program name ${name}`);
  }
  if (value.builtin) {
    check(!value.versioned && !value.subcommand && (value.operands || value.wrapper),
      where, "builtins need an exact name and operands or a wrapper");
    check(names.every(name => name === normalizeProgram(name)), where, "expected a literal builtin name");
  }
  if (value.subcommand !== undefined) {
    check(Array.isArray(value.subcommand) && value.subcommand.length, where, "invalid subcommand");
    check(new Set(value.subcommand.map(v => JSON.stringify(v))).size === value.subcommand.length, where, "duplicate subcommand");
    for (const v of value.subcommand) {
      if (Array.isArray(v)) check(v.length >= 2 && v.every(s => typeof s === "string" && s.trim()), where, "invalid verb sequence");
      else check(typeof v === "string" && v.trim(), where, "invalid verb");
    }
    check(![value.beforeVerb, value.verbFlags, value.caseInsensitiveVerb, value.commandEnv, value.settings, value.wrapper].some(x => x !== undefined), where, "verb syntax belongs on the program");
  }
  if (value.beforeVerb !== undefined) {
    fields(value.beforeVerb, where, ["first", "count"]);
    list(value.beforeVerb.first, word, where);
    const count = value.beforeVerb.count;
    check(typeof count === "number" && Number.isSafeInteger(count) && count > 0, where, "invalid operand count");
  }
  if (value.verbFlags !== undefined) {
    const flags = value.verbFlags;
    check(isObject(flags) && Object.keys(flags).length && Object.entries(flags).every(([k, v]) =>
      /^[-+]\S+$/.test(k) && typeof v === "string" && word.test(v)), where, "invalid verbFlags");
  }
  if (value.runner !== undefined) check(value.runner === "shell" || value.runner === "script", where, "invalid runner");
  if (value.stdin !== undefined) check(value.stdin === "script" || value.stdin === "shell", where, "invalid stdin mode");
  if (value.stdinIfAny !== undefined) list(value.stdinIfAny, id, where);
  if (value.noexec !== undefined) {
    check(value.runner, where, "noexec requires a runner");
    list(value.noexec, id, where);
  }
  if (value.afterOperand !== undefined && value.afterOperand !== "data" && value.afterOperand !== "forward") {
    fields(value.afterOperand, where, ["dataIfSet"]);
    check(typeof value.afterOperand.dataIfSet === "string" && variable.test(value.afterOperand.dataIfSet), where, "invalid afterOperand");
  }
  if (value.separator !== undefined) check(value.separator === "expression", where, "invalid separator");
  if (value.dashOperands !== undefined) {
    check(typeof value.dashOperands === "string" && /^[^\\\s-]+$/.test(value.dashOperands), where, "invalid dash operands");
  }
  if (value.shellEnv !== undefined) {
    fields(value.shellEnv, where, ["name", "unlessAny", "unlessEnv"]);
    if (value.shellEnv.unlessEnv !== undefined) check(typeof value.shellEnv.unlessEnv === "string" &&
      variable.test(value.shellEnv.unlessEnv), where, "invalid startup condition");
    check(typeof value.shellEnv.name === "string" && variable.test(value.shellEnv.name), where, "invalid shell variable");
    if (value.shellEnv.unlessAny !== undefined) list(value.shellEnv.unlessAny, id, where);
  }
  if (value.commandEnv !== undefined) list(value.commandEnv, variable, where);
  if (value.settings !== undefined) {
    fields(value.settings, where, ["commands", "aliases"]);
    check(Object.keys(value.settings).length, where, "expected setting names");
    for (const keys of Object.values(value.settings)) list(keys, /\S/, where);
  }
  if (value.keyValue !== undefined) {
    fields(value.keyValue, where, ["unlessAny"]);
    if (value.keyValue.unlessAny !== undefined) list(value.keyValue.unlessAny, id, where);
  }
  if (value.wrapper !== undefined) {
    fields(value.wrapper, where, ["assignmentsOnly", "numericFlag", "positional"]);
    const { positional, numericFlag, assignmentsOnly } = value.wrapper;
    if (positional !== undefined) check(typeof positional === "number" && Number.isSafeInteger(positional) && positional >= 0, where, "invalid wrapper position");
    if (numericFlag !== undefined) check(numericFlag === true, where, "invalid numericFlag");
    if (assignmentsOnly !== undefined) check(assignmentsOnly === true, where, "invalid assignmentsOnly");
  }
  if (value.task !== undefined) {
    fields(value.task, where, ["target", "unlessAny", "unlessAll", "unlessOnly"]);
    const task = value.task;
    if (task.target !== undefined) check(task.target === true && task.unlessOnly === undefined, where, "invalid task target");
    for (const k of ["unlessAny", "unlessAll", "unlessOnly"]) if (task[k] !== undefined) list(task[k], id, where);
  }
  if (value.operands !== undefined) validateOperands(value.operands, where);
  if (value.options !== undefined) {
    check(Array.isArray(value.options) && value.options.length, where, "expected options");
    value.options.forEach((v, i) => validateOption(v, `${where}.options[${i}]`));
  }
}

interface Scope {
  syntax: Syntax;
  options: Option[];
  verbs: Map<string, Scope>;
}

function scope(): Scope {
  return { syntax: {}, options: [], verbs: new Map() };
}

function compileScope(node: Scope, where: string, inherited: Option[] = [], depth = 0): OptionTable {
  const table: OptionTable = { ...node.syntax, depth, options: new Map(), groups: new Map(), subcommands: new Map() };
  const options = [...inherited, ...node.options];
  for (const option of options) {
    if (option.id) {
      check(!table.groups.has(option.id), where, `duplicate group ${option.id}`);
      table.groups.set(option.id, option);
    }
    for (const name of option.names) {
      check(!table.options.has(name) && !Object.hasOwn(table.verbFlags ?? {}, name), where, `duplicate option ${name}`);
      table.options.set(name, option);
    }
  }
  for (const plan of table.operands ?? []) {
    for (const key of plan.ifAny ?? []) check(table.groups.has(key), where, `unknown operand condition ${key}`);
    for (const key of plan.writeIfAny ?? []) check(table.groups.has(key), where, `unknown write condition ${key}`);
    if (plan.first === "cwd" || ["assignments", "export", "unexport", "unset"].includes(plan.rest)) {
      check(table.builtin, where, "shell state requires a builtin");
    }
    if (plan.rest === "script") check(!table.runner, where, "script operands already identify their files");
  }
  check(!table.stdin || !(table.runner || table.wrapper || table.task), where, "conflicting stdin source");
  check(!table.stdinIfAny || table.runner || table.stdin, where, "no stdin consumer");
  if (table.builtin) check(!node.verbs.size && !table.runner && !table.task, where, "conflicting builtin syntax");
  check(!table.runner || !table.task, where, "cannot be both an interpreter and a task");
  check(!table.wrapper || !(table.runner || table.task || table.operands || node.verbs.size), where, "conflicting wrapper syntax");
  if (table.shellEnv) check(table.runner === "shell", where, "shellEnv requires a shell runner");
  if (table.dashOperands) {
    for (const name of [...table.options.keys(), ...Object.keys(table.verbFlags ?? {})]) {
      check(!name.startsWith("-") || name.length < 2 || !table.dashOperands.includes(name[1]),
        where, `conflicting dash operand ${name}`);
    }
  }
  for (const keys of [
    table.shellEnv?.unlessAny, table.noexec, table.stdinIfAny, table.keyValue?.unlessAny,
    table.task?.unlessAny, table.task?.unlessOnly, table.task?.unlessAll,
  ]) {
    for (const key of keys ?? []) {
      const group = table.groups.get(key);
      check(group?.role === "flag", where, `invalid switch group ${key}`);
      if (keys === table.task?.unlessAll) {
        check(group.names.length === 1 || group.equivalent, where, `not a single switch: ${key}`);
      }
    }
  }
  for (const option of options) {
    if (option.envEffect) check(table.wrapper?.assignmentsOnly, where, "environment effects require an assignment wrapper");
    for (const key of option.ifAny ?? []) {
      check(table.groups.has(key), where, `unknown file condition ${key}`);
      check(!option.unlessAny?.includes(key), where, `contradictory file condition ${key}`);
    }
    for (const key of option.unlessAny ?? []) check(table.groups.has(key), where, `unknown file condition ${key}`);
    for (const key of option.writeIfAny ?? []) check(table.groups.has(key), where, `unknown write condition ${key}`);
    for (const key of option.sets ?? option.clears ?? []) {
      const target = table.groups.get(key);
      check(target && target !== option, where, `invalid reference ${key}`);
      // Effects update state, never trigger another option's effects recursively.
      if (option.sets) check(target.role === "flag" && !target.sets && !target.clears &&
        (target.names.length === 1 || target.equivalent), where, `not a single switch: ${key}`);
      if (option.clears) check(!target.clears, where, `cannot clear a cancellation: ${key}`);
    }
  }
  const shared = options.filter(o => !o.local);
  for (const [verb, child] of node.verbs) table.subcommands.set(verb, compileScope(child, `${where} ${verb}`, shared, depth + 1));
  const names = new Set<string>();
  if (table.shellEnv?.unlessEnv) names.add(table.shellEnv.unlessEnv);
  if (typeof table.afterOperand === "object") names.add(table.afterOperand.dataIfSet);
  for (const option of options) if (option.unlessEnv) names.add(option.unlessEnv);
  for (const child of table.subcommands.values()) child.modeNames?.forEach(name => names.add(name));
  if (names.size) table.modeNames = [...names];
  if (table.shellEnv) names.add(table.shellEnv.name);
  table.commandEnv?.forEach(name => names.add(name));
  for (const child of table.subcommands.values()) child.envNames?.forEach(name => names.add(name));
  if (names.size) table.envNames = [...names];
  return table;
}

export function anyActive(table: OptionTable, ids: string[], flags: Set<string>): boolean {
  return ids.some(id => table.groups.get(id)!.names.some(n => flags.has(n)));
}

// A versioned stem cannot end in a digit or dot, so a name has at most one family.
function stemOf(name: string): string | undefined {
  return /^(.*[^.0-9])[0-9]+(?:\.[0-9]+)*$/.exec(name)?.[1];
}

function compile(name: string, declarations: ProgramDeclaration[]): OptionTable {
  const root = scope();
  const fold = declarations.some(d => d.caseInsensitiveVerb);
  for (const { program, versioned, subcommand, options, ...syntax } of declarations) {
    for (const verb of subcommand ?? [[]]) {
      let node = root;
      const words = typeof verb === "string" ? [verb] : verb;
      for (const part of words) {
        const key = node === root && fold ? part.toLowerCase() : part;
        if (!node.verbs.has(key)) node.verbs.set(key, scope());
        node = node.verbs.get(key)!;
      }
      for (const key of Object.keys(syntax)) {
        check(!Object.hasOwn(node.syntax, key), [name, ...words].join(" "), `duplicate ${key}`);
      }
      Object.assign(node.syntax, syntax);
      if (options) node.options.push(...options);
    }
  }
  return compileScope(root, name);
}

/** Combine name selectors before compiling scopes. An exact name extends, never hides, its family. */
export function compilePrograms(...sources: unknown[]): Programs {
  const exact = new Map<string, ProgramDeclaration[]>();
  const families = new Map<string, ProgramDeclaration[]>();
  for (const source of sources) {
    check(Array.isArray(source), "programs", "expected an array");
    source.forEach((row, i) => {
      validate(row, `programs[${i}]`);
      const index = row.versioned ? families : exact;
      // Aliases in the same declaration can collapse to one name on Windows.
      for (const name of new Set([row.program].flat().map(normalizeProgram))) {
        if (!index.has(name)) index.set(name, []);
        index.get(name)!.push(row);
      }
    });
  }
  const shared = new Map<string, OptionTable>();
  const specific = new Map<string, OptionTable>();
  for (const [name, rows] of families) shared.set(name, compile(name, rows));
  for (const [name, rows] of exact) {
    const family = families.get(stemOf(name) ?? name) ?? [];
    specific.set(name, compile(name, family.concat(rows)));
  }
  return name => specific.get(name) ?? shared.get(stemOf(name) ?? name);
}

export function loadPrograms(extra: unknown = []): Programs {
  const file = new URL("../../rules/programs.json", import.meta.url);
  let builtin: unknown;
  try {
    builtin = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`cannot load ${file.href}: ${String(error)}`);
  }
  return compilePrograms(builtin, extra);
}
