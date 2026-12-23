import type { ProgramDeclaration, Programs } from "./shell/programs";

/** What a rule match does. Commands, path rules and defaults share the vocabulary. */
export type Action = "allow" | "ask" | "deny";

export const RULE_KINDS = ["commands", "paths", "facts"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

export type MatchResult = "match" | "noMatch" | "unknown";

export interface Examples<T> {
  match: [T, ...T[]];
  noMatch?: T[];
}

export interface CommandExamples extends Examples<string> {
  unknown?: string[];
}

export type FactExample = string | { tool: "powershell"; command: string };
export type PathExample = { op: PathOp; path: string };

interface Declaration<Condition, Cases, A extends Action = Action> {
  id: string;
  when: Condition;
  action: A;
  reason?: string;
  examples: Cases;
}

export interface CommandCondition {
  /** Program name(s). A `*` wildcard is allowed (e.g. `mkfs.*`). */
  program: string | string[];
  /** Subcommand or operand: matches when any of these appears as a positional. */
  args?: string[];
  /** Alternatives: a first positional or an ordered prefix of positional words. */
  subcommand?: (string | string[])[];
  /** Exclude literal sequences of program name and leading positionals. */
  unlessPrefix?: string[][];
  /** Matches when any of these flags is present. */
  anyFlag?: string[];
  /** Matches only when all of these flags are present. */
  allFlags?: string[];
  /** Never matches when any of these flags is present. */
  unlessFlag?: string[];
  /** Only switches before the first positional word or -- can exclude this call. */
  unlessLeadingFlag?: string[];
  /** Skip this rule only when the wrapper's child is checked independently. */
  unlessChildParsed?: boolean;
  /** A literal flag must be the only argument after the program or matched verb. */
  unlessOnlyFlag?: string[];
  /** Bounds the number of positional arguments, after global value flags. */
  positionalCount?: { min?: number; max?: number };
  /** Last resort: regex over the joined argv of one simple command. */
  argvRegex?: string;
  /** Full match on the first positional argument, including a verb if present. */
  firstArgRegex?: string;
  /** Mask whole arguments for this rule's argvRegex only. */
  ignoreArgRegex?: string;
}

export interface CommandDeclaration extends Declaration<CommandCondition, CommandExamples> {
  terminate?: boolean;
}

export interface Rule extends CommandCondition {
  id: string;
  reason?: string;
  terminate?: boolean;
}

export interface CompiledRule extends Rule {
  re?: RegExp;
  ignoredArg?: RegExp;
  firstArg?: RegExp;
  programRes?: RegExp[];
}

export interface CompileResult {
  rules: CompiledRule[];
  warnings: string[];
}

export interface GateRules {
  deny: CompiledRule[];
  ask: CompiledRule[];
  allow: CompiledRule[];
}

export interface Verdict {
  action: Action;
  reasons: string[];
  terminate: boolean;
  /** False when the verdict comes from `defaultPermission.commands` instead of a rule. */
  matched: boolean;
  /** What an ask shows besides the command: a preview of the script it would run. */
  detail?: string;
}

/** Where a traced decision came from. */
export type TraceSource =
  /** A rule the config defines. */
  | { kind: "rule"; section: Action; id: string }
  /** The config's own fallback. */
  | { kind: "default"; scope: "commands" | "paths" | "outside" }
  /** A fact the gate recorded: something it could not read. */
  | { kind: "fact"; fact: FactKind }
  /** The config could not be honored. */
  | { kind: "fatal" };

/**
 * One decision, recorded as it is made, for `explain`. Nothing reads a trace
 * back to decide, so a trace cannot change a verdict.
 */
export interface TraceEntry {
  where: "command" | "paths" | "outside" | "fatal";
  /** An unread fact without a fact rule is an observation, not a decision. */
  action: Action | null;
  source: TraceSource;
  /** What the decision was about: a program, a path, a content hash. */
  subject: string;
  /** This command's operands and redirects, or an unresolved file tool argument. */
  targets?: readonly PathTarget[];
}

export type Trace = (entry: TraceEntry) => void;

/**
 * What the gate can see but not read. One value per code path that produces
 * such a fact, so a rule naming it means something exact.
 */
export const FACT_KINDS = [
  "alias-definition",
  "archive-extract",
  "option-command",
  "option-path",
  "path-variable",
  "program-name",
  "program-path",
  "runner-operand",
  "runtime-word",
  "script-file",
  "script-heredoc",
  "script-inline",
  "script-module",
  "script-stdin",
  "script-expansion",
  "unparsed-tool",
] as const;

export type FactKind = (typeof FACT_KINDS)[number];

export interface FactRule {
  id: string;
  fact: FactKind;
  reason?: string;
}

export type FactDeclaration = Declaration<{ fact: FactKind }, Examples<FactExample>, "ask" | "deny">;

export interface FactsSection {
  deny?: FactRule[];
  ask?: FactRule[];
}

/** A leaf: rules only, never a reference to another ruleset. */
export interface RuleSet {
  description?: string;
  commands?: CommandDeclaration[];
  paths?: PathDeclaration[];
  facts?: FactDeclaration[];
}

/** A permission level. Only the shipped index defines presets. */
export interface Preset {
  description?: string;
  /** Higher levels add checks; an explicit ask can override a deny default. */
  level: number;
  /** Ruleset ids, flat. A preset never includes another preset. */
  include: string[];
}

/** `{ "id": "git-state", "remove": ["git-merge"] }` */
export interface IncludeEntry {
  id: string;
  /** Rule ids to drop from the referenced ruleset. */
  remove?: string[];
}

export type IncludeRef = string | IncludeEntry;

export interface IncludeChanges {
  add?: IncludeRef[];
  /** Extra ruleset ids, not preset members or individual rules. */
  remove?: string[];
}

export type PresetRef = string | IncludeEntry;

export interface DefaultPermission {
  commands?: Action;
  paths?: Action;
}

export interface OutsideCwdConfig {
  /** What to do when a tool touches a path outside the working directory. */
  mode?: "allow" | "ask" | "block";
  /** Absolute, `~`, or cwd-relative globs that stay allowed. */
  allowPaths?: string[];
}

export type OutsideMode = "allow" | "ask" | "block";

/** An allow glob, resolved once: absolute, or relative to the working directory. */
export interface CompiledPattern {
  value: string;
  kind: "abs" | "rel";
  re: RegExp;
}

/** The outside gate, compiled from a config. */
export interface OutsideRule {
  mode: OutsideMode;
  allow: CompiledPattern[];
}

/** A config file. The shipped `rules/defaults.json` is one too. */
export interface ConfigFile extends RuleSet {
  programs?: ProgramDeclaration[];
  $schema?: string;
  /** Named rulesets: inline rules or a path to a ruleset file. Merged by id. */
  rulesets?: Record<string, RuleSet | string>;
  /** Permission levels. Only the shipped index may define them. */
  presets?: Record<string, Preset>;
  /** The active level. The last scope that declares it wins. */
  preset?: PresetRef;
  /** Arrays replace the extras; an object changes the inherited list by id. */
  include?: IncludeRef[] | IncludeChanges;
  defaultPermission?: DefaultPermission;
  outsideCwd?: OutsideCwdConfig;
  /** How long a confirmation waits, in milliseconds. */
  askTimeoutMs?: number;
  enabled?: { commands?: boolean; paths?: boolean };
}

export type PathOp = "read" | "write" | "delete";

export interface PathTarget {
  path: string;
  /** The file is certain even when a runtime switch determines its operation. */
  op: PathOp | undefined;
  /** Set when only the literal basename is known (e.g. `${HOME}/.env`). */
  basenameOnly?: boolean;
  /** A variable write can still start in a known directory outside the workspace. */
  prefix?: { directory: string; rest: string };
  /** The path cannot be resolved. A trace can also report an unexpanded operand here. */
  unresolved?: boolean;
  /** These unresolved names use the path default, not a rule for shell variables. */
  unresolvedBy?: "substitution" | "glob";
  /** Literal parts of a computed basename, separated by unknown spans. */
  nameParts?: string[];
  /**
   * Set when the operation is not known either: an option value of a program
   * whose options the gate does not read (`other --output=x`). `op` is
   * then only the guess a rule must not rely on.
   */
  unclassified?: boolean;
  /** An operand looks like a path but the program has no known file grammar. */
  inferred?: boolean;
}

export interface PathCondition {
  /** Globs. No slash: matches the basename. `~`/`/`: absolute. Else relative to cwd. */
  patterns: string[];
  /** Patterns that cancel the rule. */
  except?: string[];
  /** Omit to include unknown operations as well. */
  ops?: PathOp[];
  /** Only protect paths that already exist. Default false. */
  onlyIfExists?: boolean;
}

export type PathDeclaration = Declaration<PathCondition, Examples<PathExample>>;

export interface PathRule extends PathCondition {
  id: string;
  action: Action;
  reason?: string;
}

export interface CompiledPathRule extends PathRule {
  compiled: Array<{ value: string; kind: "base" | "abs" | "rel"; re: RegExp }>;
  compiledExcept: Array<{ value: string; kind: "base" | "abs" | "rel"; re: RegExp }>;
}

/** One ruleset that ended up in the composition, for `/permission`. */
export interface ActiveRuleSet {
  id: string;
  source?: string;
  /** Rules contributed after removals. */
  rules: number;
  /** Path rules contributed after removals. */
  paths: number;
  /** Fact rules contributed after removals. */
  facts: number;
  /** Rule ids removed from this ruleset by an include entry. */
  removed: string[];
}

export interface ResolvedConfig {
  programs?: Programs;
  enabled: { commands: boolean; paths: boolean };
  commands: GateRules;
  paths: CompiledPathRule[];
  facts: { deny: FactRule[]; ask: FactRule[] };
  outside: OutsideRule;
  defaultPermission: { commands: Action; paths: Action };
  /** How long a confirmation waits, in milliseconds. */
  askTimeoutMs: number;
  /** Active preset, when one is selected. */
  preset?: { name: string; level: number };
  /** Selected rulesets in composition order. */
  rulesets: ActiveRuleSet[];
  /** Config files read, in load order. */
  sources: string[];
  /** Set when the config cannot be honored: every gated tool is blocked. */
  fatal?: string;
  warnings: string[];
}
