export type Section = "deny" | "ask" | "allow";

export const SECTIONS: Section[] = ["deny", "ask", "allow"];

/** What a rule match does. Commands, path rules and defaults share the vocabulary. */
export type Action = "allow" | "ask" | "deny";

export type PathAction = Action;

export interface Rule {
  id: string;
  /** Program name(s). A `*` wildcard is allowed (e.g. `mkfs.*`). */
  program: string | string[];
  /** Subcommand or operand: matches when any of these appears as a positional. */
  args?: string[];
  /** Alternatives: a first positional or an ordered prefix of positional words. */
  subcommand?: (string | string[])[];
  /** Matches when any of these flags is present. */
  anyFlag?: string[];
  /** Matches only when all of these flags are present. */
  allFlags?: string[];
  /** Never matches when any of these flags is present. */
  unlessFlag?: string[];
  /** Bounds the number of positional arguments, after global value flags. */
  positionalCount?: { min?: number; max?: number };
  /** Last resort: regex over the joined argv of one simple command. */
  argvRegex?: string;
  reason?: string;
  /** What to do instead, shown in the block message. Empty text suppresses the hint. */
  instead?: string;
  terminate?: boolean;
}

export interface CompiledRule extends Rule {
  re?: RegExp;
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
  /** `instead` texts of the deny rules that matched. Empty when no rule set one. */
  insteadds: string[];
  terminate: boolean;
  /** False when the verdict comes from `defaultPermission.commands` instead of a rule. */
  matched: boolean;
  /** What an ask shows besides the command: a preview of the script it would run. */
  detail?: string;
}

/** Where a traced decision came from. */
export type TraceSource =
  /** A rule the config defines. */
  | { kind: "rule"; section: Section; id: string }
  /** The config's own fallback. */
  | { kind: "default"; scope: "commands" | "paths" | "outside" }
  /** A decision no rule asked for. `label` names the fact it is meant to become. */
  | { kind: "code"; label: string }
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
  action: Action;
  source: TraceSource;
  /** What the decision was about: a program, a path, a content hash. */
  subject: string;
}

export type Trace = (entry: TraceEntry) => void;

export interface CommandsSection {
  deny?: Rule[];
  ask?: Rule[];
  allow?: Rule[];
}

/**
 * What the gate can see but not read. One value per code path that produces
 * such a fact, so a rule naming it means something exact.
 */
export type FactKind =
  | "alias-definition"
  | "archive-extract"
  | "option-command"
  | "option-path"
  | "path-variable"
  | "program-name"
  | "program-path"
  | "runner-operand"
  | "runtime-word"
  | "script-file"
  | "script-heredoc"
  | "script-inline"
  | "script-module"
  | "script-stdin"
  | "script-expansion"
  | "unparsed-tool";

export const FACT_KINDS: FactKind[] = [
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
];

/**
 * Groups of facts that share one reason to exist, so a rule can name the reason
 * instead of listing its members. A group is a word for kinds, like a preset is
 * a word for rulesets: it says which items a rule covers, never what to do.
 */
export type FactGroup = "opaque-code" | "opaque-inline" | "unread-work";

export const FACT_GROUPS: Record<FactGroup, FactKind[]> = {
  // Code the gate cannot read, whatever form it arrives in.
  "opaque-code": [
    "script-heredoc",
    "script-inline",
    "script-stdin",
    "script-file",
    "script-expansion",
    "program-name",
    "runtime-word",
    "unparsed-tool",
  ],
  // The forms with no file to review: written into the command or the stream.
  "opaque-inline": ["script-heredoc", "script-inline", "script-stdin", "script-expansion"],
  // The work behind a program: recorded, and whichever default permission decides.
  "unread-work": [
    "runner-operand",
    "program-path",
    "script-module",
    "option-command",
    "alias-definition",
    "archive-extract",
    "option-path",
    "path-variable",
  ],
};

/** What a fact rule may name: one kind, or one group of them. */
export type FactSelector = FactKind | FactGroup;

export const FACT_SELECTORS: FactSelector[] = [...FACT_KINDS, ...(Object.keys(FACT_GROUPS) as FactGroup[])];

/** Whether a rule that names `selector` covers the fact `kind`. */
export function coversFact(selector: string, kind: FactKind): boolean {
  if (selector === kind) return true;
  const members = FACT_GROUPS[selector as FactGroup];
  return members !== undefined && members.includes(kind);
}

/** A rule about a fact. It names a kind or a group; it never carries an action. */
export interface FactRule {
  id: string;
  fact: FactKind;
  reason?: string;
  /** What to do instead, shown in the block message. Empty text suppresses the hint. */
  instead?: string;
}

/** The two actions a fact can have. A fact the gate cannot read is asked about or refused. */
export type FactSection = "deny" | "ask";

/** Deny first: a fact both lists name is refused, not asked. */
export const FACT_SECTIONS: FactSection[] = ["deny", "ask"];

export interface FactsSection {
  deny?: FactRule[];
  ask?: FactRule[];
}

/** A leaf: rules only, never a reference to another ruleset. */
export interface RuleSet {
  description?: string;
  commands?: CommandsSection;
  paths?: PathRule[];
  facts?: FactsSection;
}

/** A permission level. Only the shipped index defines presets. */
export interface Preset {
  description?: string;
  /** Higher is stricter. A preset's members are the previous level plus its additions. */
  level: number;
  /** Ruleset ids, flat. A preset never includes another preset. */
  include: string[];
}

/** `{ "id": "git-local", "remove": ["git-commit"] }` */
export interface IncludeEntry {
  id: string;
  /** Rule ids to drop from the referenced ruleset. */
  remove?: string[];
}

export type IncludeRef = string | IncludeEntry;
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
  $schema?: string;
  /** Named rulesets: inline rules or a path to a ruleset file. Merged by id. */
  rulesets?: Record<string, RuleSet | string>;
  /** Permission levels. Only the shipped index may define them. */
  presets?: Record<string, Preset>;
  /** The active level. The last scope that declares it wins. */
  preset?: PresetRef;
  /** Extra rulesets. The last scope that declares it replaces the list. */
  include?: IncludeRef[];
  defaultPermission?: DefaultPermission;
  outsideCwd?: OutsideCwdConfig;
  /** How long a confirmation waits, in milliseconds. */
  askTimeoutMs?: number;
  enabled?: { commands?: boolean; paths?: boolean };
}

export type PathOp = "read" | "write" | "delete";

export interface PathRule {
  id: string;
  /** Globs. No slash: matches the basename. `~`/`/`: absolute. Else relative to cwd. */
  patterns: string[];
  /** Patterns that cancel the rule. */
  except?: string[];
  /** Default: deny. A deny rule on the same path wins over ask and allow. */
  action?: PathAction;
  /** Default: all operations. */
  ops?: PathOp[];
  /** Only protect paths that already exist. Default false. */
  onlyIfExists?: boolean;
  message?: string;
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
