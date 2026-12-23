/**
 * Decision layer: what should happen to one tool call.
 * Pure: no prompting, no session state — the caller acts on the verdict.
 */

import { readFileSync, statSync } from "node:fs";
import { decideFact, decide } from "./decide";
import { parseCommands, type ParsedCommand, type ScriptReader } from "./shell/commands";
import { collectTargets } from "./shell/ops";
import { checkOutside } from "./outside";
import { createPathResolver, formatTarget, matchPath, PROMPT_PATHS, type PathResolver } from "./paths";
import { scriptHash } from "./shell/scripts";
import { FILE_TOOLS, resolveToolPath } from "./tool-paths";
import type { FactKind, PathTarget, ResolvedConfig, Trace } from "./types";

export const GATED_TOOLS = new Set(["bash", "powershell"]);

/**
 * A script larger than this is not read; the fact becomes "cannot read".
 * The cap is a resource guard, not a judgement: it is set well above real
 * scripts, and `readScript` is cached per call so one file is read once.
 */
const MAX_SCRIPT_BYTES = 1024 * 1024;

function readScript(path: string): string | undefined {
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > MAX_SCRIPT_BYTES) return undefined;
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Whether a bare operand names a file: `bash build` runs the file `build`. */
function isScriptFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export type GateDecision =
  | { kind: "allow" }
  | { kind: "block"; reason: string; terminate?: boolean }
  | { kind: "prompt"; title: string; reason: string; label: string; detail?: string };

function blockReason(reason: string, terminate = false): string {
  const hint = terminate ? "" : " Ask the user instead of retrying.";
  return `pi-permission: ${reason}.${hint}`;
}

function toolTargets(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  files: ScriptReader,
): { paths: PathTarget[]; label: string; commands?: ParsedCommand[] } | undefined {
  const file = FILE_TOOLS.get(toolName);
  if (file) {
    const raw = input.path ?? input.file_path ?? file.defaultPath;
    if (typeof raw !== "string") return undefined;
    const path = resolveToolPath(toolName, raw, cwd);
    const target = path === undefined ? { path: raw, op: file.op, unresolved: true } : { path, op: file.op };
    return { paths: [target], label: `${toolName} ${target.path}` };
  }

  const command = input.command;
  if (typeof command !== "string" || command.trim() === "") return undefined;
  const commands = parseCommands(command, cwd, files);
  return { paths: collectTargets(commands, cwd), label: command, commands };
}

const PATH_FACTS = { unresolved: "path-variable", unclassified: "option-path" } as const;

export function factScope(fact: FactKind): keyof ResolvedConfig["enabled"] {
  return Object.values(PATH_FACTS).some((value) => value === fact) ? "paths" : "commands";
}

interface PathAsk {
  target: PathTarget;
  reason: string;
  rule?: string;
}

/** Shorten the display only, keeping an example of every reason and kind of target. */
function pathPrompt(asks: PathAsk[], title: string, command?: string): Extract<GateDecision, { kind: "prompt" }> {
  const shown = new Set<PathAsk>();
  if (asks.length > PROMPT_PATHS) {
    const groups = new Set<string>();
    for (const ask of asks) {
      const t = ask.target;
      const key = [t.op, t.unresolved, t.unresolvedBy, t.basenameOnly, t.unclassified, t.inferred, ask.rule].join(":");
      if (groups.has(key)) continue;
      groups.add(key);
      shown.add(ask);
    }
  }
  for (const ask of asks) {
    if (shown.size >= PROMPT_PATHS) break;
    shown.add(ask);
  }
  const sample = [...shown];
  const reasons = new Set(sample.map(ask => ask.reason));
  const lines = new Set(sample.map(ask => formatTarget(ask.target)));
  if (shown.size < asks.length) lines.add(`… ${asks.length - shown.size} more path checks`);
  const first = asks[0].target;
  return {
    kind: "prompt", title, reason: [...reasons].join("; "),
    label: command ?? (first.unresolved ? formatTarget(first) : `${first.op} ${first.path}`),
    ...(command && { detail: [...lines].join("\n") }),
  };
}

/** A deny rule wins over allow and ask; allow wins over ask; anything unmatched uses the default. */
function decidePaths(
  config: ResolvedConfig,
  targets: PathTarget[],
  resolvePath: PathResolver,
  command: string | undefined,
  trace?: Trace,
): GateDecision | undefined {
  let deniedReason: string | undefined;
  const asks: PathAsk[] = [];

  const fallback = config.defaultPermission.paths;
  for (const target of targets) {
    const fact = command && target.unresolved && !target.unresolvedBy ? PATH_FACTS.unresolved
      : target.unclassified ? PATH_FACTS.unclassified : undefined;
    const recorded = fact && decideFact(config.facts, fact, target.path, trace, "paths");
    if (recorded?.action === "deny") {
      deniedReason ??= recorded.reasons[0];
      continue;
    }

    // An unknown operation still has a path that an all-operations rule can deny.
    const candidate = target.nameParts ? { basename: target.path, parts: target.nameParts }
      : target.unresolved ? undefined
      : target.basenameOnly ? { basename: target.path } : resolvePath(target.path);
    const hits = candidate ? matchPath(config.paths, candidate, target.unclassified ? undefined : target.op) : [];
    const denied = hits.find((hit) => hit.action === "deny");
    if (denied) {
      trace?.({ where: "paths", action: "deny", source: { kind: "rule", section: "deny", id: denied.rule }, subject: target.path });
      deniedReason ??= denied.reason;
      continue;
    }
    if (recorded?.action === "ask") {
      asks.push({
        target,
        reason: recorded.reasons.join("; "),
        rule: fact,
      });
      continue;
    }
    const allowed = hits.find((hit) => hit.action === "allow");
    if (allowed) {
      trace?.({ where: "paths", action: "allow", source: { kind: "rule", section: "allow", id: allowed.rule }, subject: target.path });
      continue;
    }

    const ruleAsks = hits.filter((hit) => hit.action === "ask");
    if (ruleAsks.length > 0) {
      for (const hit of ruleAsks) {
        trace?.({ where: "paths", action: "ask", source: { kind: "rule", section: "ask", id: hit.rule }, subject: hit.path });
        asks.push({
          target: { ...target, path: hit.path },
          reason: hit.reason,
          rule: hit.rule,
        });
      }
      continue;
    }

    const path = candidate && "abs" in candidate ? candidate.abs : target.path;
    trace?.({
      where: "paths", action: fallback, source: { kind: "default", scope: "paths" }, subject: path,
      ...((!command || !config.enabled.commands || fallback === "deny") &&
        (target.unresolved || target.basenameOnly || !target.op) && { targets: [target] }),
    });
    if (fallback === "allow") continue;
    const reason = `no path rule allows ${target.op ?? "an unknown operation on"} ${path}`;
    if (fallback === "deny") {
      deniedReason ??= `pi-permission: ${reason}`;
      continue;
    }
    asks.push({ target: { ...target, path }, reason });
  }

  if (deniedReason !== undefined) return { kind: "block", reason: deniedReason };
  if (!asks.length) return undefined;
  return pathPrompt(asks, asks.some(ask => ask.rule) ? "Protected path" : "Unlisted path", command);
}

export function evaluate(
  config: ResolvedConfig,
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  trace?: Trace,
  files = { readScript, isScriptFile },
): GateDecision {
  const file = FILE_TOOLS.get(toolName);
  if (!file && !GATED_TOOLS.has(toolName)) return { kind: "allow" };
  if (config.fatal) {
    trace?.({ where: "fatal", action: "deny", source: { kind: "fatal" }, subject: config.fatal });
    return { kind: "block", reason: config.fatal };
  }

  // PowerShell is a different grammar. Reading it with the bash splitter finds
  // no program it knows and lets the command through, so it is not read at all:
  // the text becomes a fact, and the config decides what that fact does.
  if (toolName === "powershell") {
    const command = input.command;
    if (typeof command !== "string" || command.trim() === "") return { kind: "allow" };
    // An unparsed shell is a command fact, not a path check.
    if (!config.enabled.commands) return { kind: "allow" };
    const fallback = config.defaultPermission.commands;
    const verdict = decideFact(config.facts, "unparsed-tool", scriptHash(command), trace);
    if (!verdict) trace?.({ where: "command", action: fallback, source: { kind: "default", scope: "commands" }, subject: toolName });
    const action = verdict?.action ?? fallback;
    if (action === "allow") return { kind: "allow" };
    const reason = verdict?.reasons.join("; ") ?? `no rule covers this shell; defaultPermission.commands is ${fallback}`;
    if (action === "deny") return { kind: "block", reason: blockReason(reason) };
    return { kind: "prompt", title: "Unparsed shell", reason, label: command };
  }

  if (!config.enabled.paths && file?.op === "read") return { kind: "allow" };
  if (!config.enabled.commands && !config.enabled.paths && config.outside.mode === "allow") return { kind: "allow" };
  const resolvePath = createPathResolver(cwd);
  let sources: Set<string> | undefined;
  const targets = toolTargets(toolName, input, cwd, {
    programs: config.programs,
    isFile: files.isScriptFile,
    readScript: files.readScript,
    // Nested sources are discovered while walking their parents. Do not
    // open denied inputs. Trace and prompt only during the final decision.
    canRead(path) {
      if (!config.enabled.paths) return true;
      (sources ??= new Set()).add(path);
      return decidePaths(config, [{ path, op: "read" }], resolvePath, undefined)?.kind !== "block";
    },
  });
  if (!targets) return { kind: "allow" };

  // Explicit executable paths and bare script names are not always operands.
  if (sources) {
    for (const target of targets.paths) {
      if (target.op === "read" && !target.unresolved && !target.basenameOnly && !target.unclassified) {
        sources.delete(resolvePath(target.path).abs);
      }
    }
    for (const path of sources) targets.paths.push({ path, op: "read" });
  }

  // An ask is pending until every independent check has had a chance to block.
  const prompts: Extract<GateDecision, { kind: "prompt" }>[] = [];
  // A file refusal settles execution, but a command may still request a stop.
  // Check only those denials: a blocked call must never load a prompt preview.
  const refuse = (reason: string): GateDecision => {
    if (config.enabled.commands && targets.commands) {
      const deny = config.commands.deny.filter(rule => rule.terminate);
      if (deny.length) {
        const stop = decide(targets.commands, { deny, ask: [], allow: [] }, "allow", {
          trace: entry => { if (entry.source.kind === "rule") trace?.(entry); },
        });
        if (stop.terminate) return { kind: "block", reason: [reason, ...stop.reasons].join("; "), terminate: true };
      }
    }
    return { kind: "block", reason };
  };
  if (config.enabled.paths) {
    const decision = decidePaths(config, targets.paths, resolvePath, targets.commands ? targets.label : undefined, trace);
    if (decision?.kind === "block") return refuse(decision.reason);
    if (decision?.kind === "prompt") prompts.push(decision);
  }

  const outside: PathAsk[] = [];
  for (const target of config.outside.mode === "allow" ? [] : targets.paths) {
    if (!target.op || target.op === "read" || ((target.basenameOnly || target.unresolved) && !target.prefix)) continue;
    const path = resolvePath(target.prefix?.directory ?? target.path);
    const hit = checkOutside(config.outside, path, target.op, target.prefix?.rest);
    if (!hit) continue;
    trace?.({
      where: "outside",
      action: hit.mode === "block" ? "deny" : "ask",
      source: { kind: "default", scope: "outside" },
      subject: hit.path,
    });
    const reason = `outside workspace: ${hit.path}`;
    if (hit.mode === "block") return refuse(`pi-permission: ${reason}`);
    outside.push({ target: { ...target, path: hit.path }, reason });
  }
  if (outside.length) {
    prompts.push(pathPrompt(outside, "Outside workspace", targets.commands ? targets.label : undefined));
  }

  if (config.enabled.commands && targets.commands) {
    const verdict = decide(targets.commands, config.commands, config.defaultPermission.commands, {
      facts: config.facts,
      trace,
    });
    const reason = verdict.reasons.join("; ") || "matched a permission rule";
    if (verdict.action === "deny") {
      return { kind: "block", reason: blockReason(reason, verdict.terminate), terminate: verdict.terminate };
    }
    if (verdict.action === "ask") {
      prompts.push({
        kind: "prompt",
        title: verdict.matched ? "Confirm command" : "Unmatched command",
        reason,
        label: targets.label,
        detail: verdict.detail,
      });
    }
  }

  const last = prompts.at(-1);
  if (!last) return { kind: "allow" };
  const reason = [...new Set(prompts.map((p) => p.reason))].join("; ");
  const detail = [...new Set(prompts.flatMap((p) => p.detail ? [p.detail] : []))].join("\n");
  return { ...last, reason, ...(detail && { detail }) };
}
