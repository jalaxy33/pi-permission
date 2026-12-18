/**
 * Decision layer: what should happen to one tool call.
 * Pure: no prompting, no session state — the caller acts on the verdict.
 */

import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { decideFact, decide } from "./decide";
import { collectTargets, type PathTarget } from "./ops";
import { checkOutside } from "./outside";
import { expandTilde, matchPath, resolveCandidate } from "./paths";
import { scriptHash } from "./scripts";
import type { PathOp, ResolvedConfig, Trace, Verdict } from "./types";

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

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export type GateDecision =
  | { kind: "allow" }
  | { kind: "block"; reason: string; terminate?: boolean }
  | { kind: "prompt"; title: string; reason: string; label: string; detail?: string };

/**
 * What a deny tells the model to do next, when its rule says nothing. Rules
 * that are about workflow rather than authorization set their own text.
 */
const DEFAULT_DENY_INSTEAD = "Ask the user instead of retrying.";

/** A rule's own next step wins; empty text means "say nothing more". */
function denyHint(verdict: Verdict): string {
  if (verdict.terminate) return "";
  const text = verdict.insteadds.length > 0 ? verdict.insteadds.join(" ") : DEFAULT_DENY_INSTEAD;
  return text === "" ? "" : ` ${text}`;
}

type Reader = (path: string) => string | undefined;

function toolTargets(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  read: Reader,
  isFile: (path: string) => boolean,
): { paths: PathTarget[]; label: string; text?: string } | undefined {
  const fileOp = FILE_TOOL_OPS[toolName];
  if (fileOp) {
    const raw = String(input.path ?? input.file_path ?? "").trim();
    if (!raw) return undefined;
    return { paths: [{ path: raw, op: fileOp }], label: `${toolName} ${raw}` };
  }

  if (!GATED_TOOLS.has(toolName)) return undefined;
  const command = input.command;
  if (typeof command !== "string" || command.trim() === "") return undefined;
  return { paths: collectTargets(command, cwd, { readScript: read, isFile }), label: command, text: command };
}

interface PathAsk {
  op: PathOp;
  path: string;
  reason: string;
  fromRule: boolean;
  /** Shown instead of `op path`, for an item whose operation is not known. */
  label?: string;
}

/** A deny rule wins over allow and ask; allow wins over ask; anything unmatched uses the default. */
function decidePaths(
  config: ResolvedConfig,
  targets: PathTarget[],
  cwd: string,
  trace?: Trace,
): GateDecision | undefined {
  const denyReasons: string[] = [];
  const asks: PathAsk[] = [];

  const fallback = config.defaultPermission.paths;
  for (const target of targets) {
    const fact = target.unresolved ? "path-variable" : target.unclassified ? "option-path" : undefined;
    const recorded = fact && decideFact(config.facts, fact, target.path, trace, fallback, "paths");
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
        op: target.op,
        path: target.path,
        reason: recorded.reasons.join("; "),
        fromRule: true,
        label: target.unclassified ? `${target.path} (the operation is unknown)` : undefined,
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
          op: target.op,
          path: hit.path,
          reason: hit.reason,
          fromRule: true,
        });
      }
      continue;
    }

    const path = target.unresolved || target.basenameOnly ? target.path : resolveCandidate(target.path, cwd).abs;
    if (!fact) trace?.({ where: "paths", action: fallback, source: { kind: "default", scope: "paths" }, subject: path });
    if (fallback === "allow") continue;
    const reason = `no path rule allows ${target.op} ${path}`;
    if (fallback === "deny") {
      denyReasons.push(`pi-permission: ${reason}`);
      continue;
    }
    asks.push({
      op: target.op,
      path,
      reason,
      fromRule: false,
    });
  }

  const denied = denyReasons[0];
  if (denied) return { kind: "block", reason: denied };

  const first = asks[0];
  if (!first) return undefined;
  return {
    kind: "prompt",
    title: asks.some((ask) => ask.fromRule) ? "Protected path" : "Unlisted path",
    reason: first.reason,
    label: first.label ?? `${first.op} ${first.path}`,
  };
}

export function evaluate(
  config: ResolvedConfig,
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  trace?: Trace,
): GateDecision {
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
    // Facts belong to command gating, so `enabled.commands: false` turns this
    // off together with the command rules.
    if (!config.enabled.commands) return { kind: "allow" };
    const fallback = config.defaultPermission.commands;
    const verdict = decideFact(config.facts, "unparsed-tool", scriptHash(command), trace, fallback);
    const action = verdict?.action ?? fallback;
    if (action === "allow") return { kind: "allow" };
    const reason = verdict?.reasons.join("; ") ?? `no rule covers this shell; defaultPermission.commands is ${fallback}`;
    if (action === "deny") {
      const hint = verdict ? denyHint(verdict) : `. ${DEFAULT_DENY_INSTEAD}`;
      return { kind: "block", reason: `pi-permission: ${reason}${hint}` };
    }
    return { kind: "prompt", title: "Unparsed shell", reason, label: command };
  }

  // One cache per call: the path layer and the command layer read the same
  // script, and a script may name itself.
  const cache = new Map<string, string | undefined>();
  const read = (path: string): string | undefined => {
    const key = scriptPath(path, cwd);
    if (!cache.has(key)) cache.set(key, readScript(path, cwd));
    return cache.get(key);
  };
  const isFile = (path: string) => isScriptFile(path, cwd);
  const targets = toolTargets(toolName, input, cwd, read, isFile);
  if (!targets) return { kind: "allow" };

  // An ask is pending until every independent check has had a chance to block.
  const prompts: Extract<GateDecision, { kind: "prompt" }>[] = [];
  if (config.enabled.paths) {
    const decision = decidePaths(config, targets.paths, cwd, trace);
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
    prompts.push({ kind: "prompt", title: "Outside workspace", reason, label: targets.label });
    break; // One outside mode covers the whole call.
  }

  const text = targets.text;
  if (config.enabled.commands && text) {
    const verdict = decide(text, config.commands, config.defaultPermission.commands, 0, {
      readScript: read,
      isFile,
      facts: config.facts,
      cwd,
      trace,
    });
    const reason = verdict.reasons.join("; ") || "matched a permission rule";
    if (verdict.action === "deny") {
      return { kind: "block", reason: `pi-permission: ${reason}.${denyHint(verdict)}`, terminate: verdict.terminate };
    }
    if (verdict.action === "ask") {
      prompts.push({
        kind: "prompt",
        title: verdict.matched ? "Dangerous command" : "Unmatched command",
        reason,
        label: text,
        detail: verdict.detail,
      });
    }
  }

  // A command prompt carries the full command and any script preview.
  const last = prompts.at(-1);
  if (!last) return { kind: "allow" };
  return { ...last, reason: prompts.map((prompt) => prompt.reason).join("; ") };
}
