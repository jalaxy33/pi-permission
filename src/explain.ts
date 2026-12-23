/**
 * What the gate would decide, and why.
 *
 * `evaluate` runs once: the verdict and the trace come from the same run, so
 * an explanation cannot disagree with the decision it explains. Nothing here
 * decides anything.
 */

import { join } from "node:path";
import { loadConfig } from "./config";
import { evaluate, type GateDecision } from "./gate";
import { formatTarget, PROMPT_PATHS } from "./paths";
import { FILE_TOOLS } from "./tool-paths";
import type { ResolvedConfig, TraceEntry, TraceSource } from "./types";

export interface Composition {
  enabled: ResolvedConfig["enabled"];
  defaultPermission: ResolvedConfig["defaultPermission"];
  outsideCwd: { mode: ResolvedConfig["outside"]["mode"]; allowPaths: string[] };
  preset?: { name: string; level: number };
  commands: { deny: number; ask: number; allow: number };
  paths: number;
  facts: number;
  rulesets: Array<{ id: string; rules: number; paths: number; facts: number }>;
  sources: string[];
  fatal?: string;
  warnings: string[];
}

export interface Explanation {
  /** The decision kind `evaluate` returned. */
  verdict: GateDecision["kind"];
  title?: string;
  reason?: string;
  trace: TraceEntry[];
  composition: Composition;
}

/** Every trace source as one stable token: `rule:ask:git-push`, `fact:script-file`, ... */
export function sourceLabel(source: TraceSource): string {
  switch (source.kind) {
    case "rule":
      return `rule:${source.section}:${source.id}`;
    case "default":
      return `default:${source.scope}`;
    case "fact":
      return `fact:${source.fact}`;
    default:
      return source.kind;
  }
}

export function compositionOf(config: ResolvedConfig): Composition {
  return {
    enabled: config.enabled,
    defaultPermission: config.defaultPermission,
    outsideCwd: { mode: config.outside.mode, allowPaths: config.outside.allow.map(({ value }) => value) },
    preset: config.preset,
    commands: {
      deny: config.commands.deny.length,
      ask: config.commands.ask.length,
      allow: config.commands.allow.length,
    },
    paths: config.paths.length,
    facts: config.facts.deny.length + config.facts.ask.length,
    rulesets: config.rulesets.map((entry) => ({ id: entry.id, rules: entry.rules, paths: entry.paths, facts: entry.facts })),
    sources: config.sources,
    ...(config.fatal === undefined ? {} : { fatal: config.fatal }),
    warnings: config.warnings,
  };
}

export function formatLoaded(config: Composition): string {
  if (config.fatal) return "checks: blocked (configuration error)";
  const { commands, paths, facts, enabled, outsideCwd } = config;
  const counts = `${commands.deny} deny / ${commands.ask} ask / ${commands.allow} allow command rules, ${paths} path rules, ${facts} fact rules`;
  const checks = `commands=${enabled.commands ? "on" : "off"}, paths=${enabled.paths ? "on" : "off"}, outsideCwd=${outsideCwd.mode}`;
  return `loaded ${counts}\nchecks: ${checks}`;
}

export function formatComposition(config: Composition): string {
  const { preset, defaultPermission, outsideCwd } = config;
  const name = preset ? `${preset.name} (level ${preset.level})` : "none";
  const rulesets = config.rulesets.map((s) =>
    `${s.id} (${s.rules} rules, ${s.paths} paths${s.facts > 0 ? `, ${s.facts} facts` : ""})`,
  );
  return [
    `preset ${name} · ${formatLoaded(config)}`,
    `defaults: commands=${defaultPermission.commands}, paths=${defaultPermission.paths}`,
    ...(outsideCwd.mode === "allow" ? [] : [`outsideCwd.allowPaths: ${outsideCwd.allowPaths.map((path) => JSON.stringify(path)).join(", ") || "none"}`]),
    `rulesets: ${rulesets.join(", ") || "none"}`,
  ].join("\n");
}

export function explain(
  config: ResolvedConfig,
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): Explanation {
  const trace: TraceEntry[] = [];
  const decision = evaluate(config, toolName, input, cwd, (entry) => trace.push(entry));
  return {
    verdict: decision.kind,
    ...(decision.kind === "allow" ? {} : { reason: decision.reason }),
    ...(decision.kind === "prompt" ? { title: decision.title } : {}),
    trace,
    composition: compositionOf(config),
  };
}

/** Keep the confirmation short even when a glob expands to many paths. */
export function promptDetail(entries: TraceEntry[], preview?: string): string | undefined {
  const uncertain = new Set<string>();
  const known = new Set<string>();
  for (const entry of entries) {
    if (entry.where !== "command" || entry.action !== "ask") continue;
    for (const target of entry.targets ?? []) {
      if (target.inferred) continue;
      const line = `${entry.subject}: ${formatTarget(target)}`;
      if (!target.op || target.unresolved || target.basenameOnly || target.unclassified) uncertain.add(line);
      else known.add(line);
    }
  }
  const lines = [...uncertain, ...known];
  if (!lines.length) return preview;
  const shown = lines.slice(0, PROMPT_PATHS).map((line) => (line.length > 160 ? `${line.slice(0, 159)}…` : line));
  if (shown.length < lines.length) shown.push(`… ${lines.length - shown.length} more`);
  if (preview) shown.push(preview);
  return shown.join("\n");
}

export function formatExplanation(explanation: Explanation, command: string): string {
  const { composition } = explanation;
  const lines = [
    `${explanation.verdict.toUpperCase()}  ${command}`,
    ...(explanation.reason ? [`reason: ${explanation.reason}`] : []),
    formatComposition(composition),
    ...(composition.fatal ? [`fatal: ${composition.fatal}`] : []),
    ...(composition.warnings.length > 0 ? [`warnings: ${composition.warnings.join("; ")}`] : []),
    "trace:",
    ...explanation.trace.flatMap((entry) => [
      `  ${entry.where.padEnd(8)} ${(entry.action ?? "unread").padEnd(5)} ${sourceLabel(entry.source).padEnd(28)} ${entry.subject}`,
      ...(entry.targets ?? []).map((target) => `    ${formatTarget(target)}`),
    ]),
  ];
  return lines.join("\n");
}

interface CliOptions {
  json: boolean;
  trusted: boolean;
  tool: string;
  cwd: string;
  home?: string;
}

function parseCli(argv: string[]): { options: CliOptions; command: string } {
  const options: CliOptions = { json: false, trusted: false, tool: "bash", cwd: process.cwd() };
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    const value = () => argv[index + 1];
    if (arg === "--") {
      rest.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "--json") options.json = true;
    else if (arg === "--trusted") options.trusted = true;
    else if (arg === "--tool") {
      options.tool = value() ?? options.tool;
      index += 1;
    } else if (arg === "--cwd") {
      options.cwd = value() ?? options.cwd;
      index += 1;
    } else if (arg === "--home") {
      options.home = value();
      index += 1;
    } else rest.push(arg);
  }
  return { options, command: rest.join(" ") };
}

if (import.meta.main) {
  const { options, command } = parseCli(process.argv.slice(2));
  const file = FILE_TOOLS.get(options.tool);
  const argument = command || file?.defaultPath;
  if (!argument || (!file && !argument.trim())) {
    console.error("usage: bun src/explain.ts [--json] [--tool TOOL] [--cwd DIR] [--home DIR] [--trusted] -- <command-or-path>");
    process.exit(2);
  }
  const globalPath = options.home ? join(options.home, ".pi", "agent", "permission.json") : undefined;
  const config = loadConfig(options.cwd, options.trusted, globalPath ? { globalPath } : {});
  const input = file ? { path: argument } : { command: argument };
  const explanation = explain(config, options.tool, input, options.cwd);
  console.log(options.json ? JSON.stringify(explanation, null, 2) : formatExplanation(explanation, argument));
}
