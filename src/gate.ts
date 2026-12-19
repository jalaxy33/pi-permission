/**
 * Decision layer: what should happen to one tool call.
 * Pure: no prompting, no session state — the caller acts on the verdict.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { decideFact, decide } from "./decide";
import { parseCommands, type ParsedCommand, type ScriptReader } from "./commands";
import { collectTargets } from "./ops";
import { checkOutside } from "./outside";
import { expandTilde, formatTarget, matchPath, resolveCandidate } from "./paths";
import { scriptHash } from "./scripts";
import type { FactKind, PathOp, PathTarget, ResolvedConfig, Trace } from "./types";

export const GATED_TOOLS = new Set(["bash", "powershell"]);

/**
 * A script larger than this is not read; the fact becomes "cannot read".
 * The cap is a resource guard, not a judgement: it is set well above real
 * scripts, and `readScript` is cached per call so one file is read once.
 */
const MAX_SCRIPT_BYTES = 1024 * 1024;

function scriptPath(path: string, cwd: string): string {
  const expanded = expandTilde(path);
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function readScript(path: string, cwd: string): string | undefined {
  try {
    const absolute = scriptPath(path, cwd);
    const stats = statSync(absolute);
    if (!stats.isFile() || stats.size > MAX_SCRIPT_BYTES) return undefined;
    return readFileSync(absolute, "utf8");
  } catch {
    return undefined;
  }
}

/** Whether a bare operand names a file: `bash build` runs the file `build`. */
function isScriptFile(path: string, cwd: string): boolean {
  try {
    return statSync(scriptPath(path, cwd)).isFile();
  } catch {
    return false;
  }
}

const FILE_TOOL_OPS: Record<string, PathOp> = {
  read: "read",
  grep: "read",
  find: "read",
  ls: "read",
  write: "write",
  edit: "write",
};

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
  const fileOp = FILE_TOOL_OPS[toolName];
  if (fileOp) {
    const raw = String(input.path ?? input.file_path ?? "").trim();
    if (!raw) return undefined;
    return { paths: [{ path: raw, op: fileOp }], label: `${toolName} ${raw}` };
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
  fromRule: boolean;
}

/** A deny rule wins over allow and ask; allow wins over ask; anything unmatched uses the default. */
function decidePaths(
  config: ResolvedConfig,
  targets: PathTarget[],
  cwd: string,
  command: string | undefined,
  trace?: Trace,
): GateDecision | undefined {
  const denyReasons: string[] = [];
  const asks: PathAsk[] = [];

  const fallback = config.defaultPermission.paths;
  for (const target of targets) {
    const fact = target.unresolved ? PATH_FACTS.unresolved : target.unclassified ? PATH_FACTS.unclassified : undefined;
    const recorded = fact && decideFact(config.facts, fact, target.path, trace, "paths");
    if (recorded?.action === "deny") {
      denyReasons.push(...recorded.reasons);
      continue;
    }

    // An unknown operation still has a path that an all-operations rule can deny.
    const hits = target.unresolved ? [] : matchPath(config.paths, target.path, cwd, target.op, {
      basenameOnly: target.basenameOnly,
      opUnknown: target.unclassified === true,
    });
    const denied = hits.find((hit) => hit.action === "deny");
    if (denied) {
      trace?.({ where: "paths", action: "deny", source: { kind: "rule", section: "deny", id: denied.rule }, subject: target.path });
      denyReasons.push(denied.reason);
      continue;
    }
    if (recorded?.action === "ask") {
      asks.push({
        target,
        reason: recorded.reasons.join("; "),
        fromRule: true,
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
          fromRule: true,
        });
      }
      continue;
    }

    const path = target.unresolved || target.basenameOnly ? target.path : resolveCandidate(target.path, cwd).abs;
    trace?.({ where: "paths", action: fallback, source: { kind: "default", scope: "paths" }, subject: path });
    if (fallback === "allow") continue;
    const reason = `no path rule allows ${target.op} ${path}`;
    if (fallback === "deny") {
      denyReasons.push(`pi-permission: ${reason}`);
      continue;
    }
    asks.push({ target: { ...target, path }, reason, fromRule: false });
  }

  if (denyReasons.length) return { kind: "block", reason: denyReasons[0] };
  if (!asks.length) return undefined;
  const first = asks[0].target;
  const reasons = new Set(asks.map((ask) => ask.reason));
  // One approval covers the complete tool call, not just the first path.
  return {
    kind: "prompt",
    title: asks.some((ask) => ask.fromRule) ? "Protected path" : "Unlisted path",
    reason: [...reasons].join("; "),
    label: command ?? `${first.op} ${first.path}`,
    ...(command && { detail: [...new Set(asks.map(({ target }) => formatTarget(target)))].join("\n") }),
  };
}

export function evaluate(
  config: ResolvedConfig,
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  trace?: Trace,
  files = { readScript, isScriptFile },
): GateDecision {
  if (!GATED_TOOLS.has(toolName) && !Object.hasOwn(FILE_TOOL_OPS, toolName)) return { kind: "allow" };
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

  if (!config.enabled.commands && !config.enabled.paths && config.outside.mode === "allow") return { kind: "allow" };
  const targets = toolTargets(toolName, input, cwd, {
    readScript: (path) => files.readScript(path, cwd),
    isFile: (path) => files.isScriptFile(path, cwd),
  });
  if (!targets) return { kind: "allow" };

  // An ask is pending until every independent check has had a chance to block.
  const prompts: Extract<GateDecision, { kind: "prompt" }>[] = [];
  if (config.enabled.paths) {
    const decision = decidePaths(config, targets.paths, cwd, targets.commands ? targets.label : undefined, trace);
    if (decision?.kind === "block") return decision;
    if (decision?.kind === "prompt") prompts.push(decision);
  }

  for (const target of targets.paths) {
    const hit = checkOutside(config.outside, target.path, cwd, target.op);
    if (!hit) continue;
    trace?.({
      where: "outside",
      action: hit.mode === "block" ? "deny" : "ask",
      source: { kind: "default", scope: "outside" },
      subject: hit.path,
    });
    const reason = `outside workspace: ${hit.path}`;
    if (hit.mode === "block") return { kind: "block", reason: `pi-permission: ${reason}` };
    prompts.push({
      kind: "prompt", title: "Outside workspace", reason, label: targets.label,
      ...(targets.commands && { detail: formatTarget({ ...target, path: hit.path }) }),
    });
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
