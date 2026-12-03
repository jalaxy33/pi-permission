import type { OutsideRule } from "./outside";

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
  /** Program subcommand: matches the first positional, after global value flags. */
  subcommand?: string[];
  /** Matches when any of these flags is present. */
  anyFlag?: string[];
  /** Matches only when all of these flags are present. */
  allFlags?: string[];
  /** Never matches when any of these flags is present. */
  unlessFlag?: string[];
  /** Last resort: regex over the joined argv of one simple command. */
  argvRegex?: string;
  reason?: string;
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
  /** Session grant keys of the matched ask rules, or of the unmatched fallback. */
  grants: string[];
  terminate: boolean;
  /** False when the verdict comes from `defaultPermission.commands` instead of a rule. */
  matched: boolean;
}

export interface CommandsSection {
  deny?: Rule[];
  ask?: Rule[];
  allow?: Rule[];
}

/** A leaf: rules only, never a reference to another ruleset. */
export interface RuleSet {
  description?: string;
  commands?: CommandsSection;
  paths?: PathRule[];
}

/** A permission level. Only the shipped index defines presets. */
export interface Preset {
  description?: string;
  /** Higher is stricter. A preset's members are the previous level plus its additions. */
  level: number;
  /** Ruleset ids, flat. A preset never includes another preset. */
  include: string[];
}

/** `{ "id": "git-local", "remove": ["git-add"] }` */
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

/** A config file. The shipped `rules/index.json` is one too. */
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
  /** Rule ids removed from this ruleset by an include entry. */
  removed: string[];
}

export interface ResolvedConfig {
  enabled: { commands: boolean; paths: boolean };
  commands: GateRules;
  paths: CompiledPathRule[];
  outside: OutsideRule;
  defaultPermission: { commands: Action; paths: Action };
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
