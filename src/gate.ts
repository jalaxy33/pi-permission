/**
 * Decision layer: what should happen to one tool call.
 * Pure: no prompting, no session state — the caller acts on the verdict.
 */

import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { decide } from "./decide";
import { collectTargets, type PathTarget } from "./ops";
import { checkOutside } from "./outside";
import { expandTilde, matchPath, resolveCandidate, type PathHit } from "./paths";
import type { PathOp, ResolvedConfig } from "./types";

export const GATED_TOOLS = new Set(["bash", "powershell"]);

/** A script larger than this is not read; it becomes an opaque ask instead. */
const MAX_SCRIPT_BYTES = 64 * 1024;

function readScript(path: string, cwd: string): string | undefined {
  const expanded = expandTilde(path);
  const absolute = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  try {
    const stats = statSync(absolute);
    if (!stats.isFile() || stats.size > MAX_SCRIPT_BYTES) return undefined;
    return readFileSync(absolute, "utf8");
  } catch {
    return undefined;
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

/**
 * The session grant for an outside path names that path only. Approving
 * `tee /root/.bashrc` must not also approve `tee /root/.ssh/authorized_keys`;
 * a directory grant belongs in `outsideCwd.allowPaths`, where it is visible.
 */
function outsideGrantKey(path: string): string {
  return `outside:${path}`;
}

export type GateDecision =
  | { kind: "allow" }
  | { kind: "block"; reason: string; terminate?: boolean }
  | { kind: "prompt"; title: string; reason: string; label: string; grantKeys: string[] };

function toolTargets(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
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
  return { paths: collectTargets(command, cwd, { readScript: (path) => readScript(path, cwd) }), label: command, text: command };
}

/** A grant covers one rule and one operation: allowing a read leaves writes asking. */
function pathGrantKey(hit: PathHit, op: PathOp): string {
  return `path:${hit.rule}:${op}`;
}

interface PathAsk {
  op: PathOp;
  path: string;
  reason: string;
  grantKey: string;
  fromRule: boolean;
}

/** A deny rule wins over allow and ask; allow wins over ask; anything unmatched uses the default. */
function decidePaths(
  config: ResolvedConfig,
  targets: PathTarget[],
  cwd: string,
  hasGrant: (key: string) => boolean,
): GateDecision | undefined {
  const denyReasons: string[] = [];
  const asks: PathAsk[] = [];

  for (const target of targets) {
    const hits = matchPath(config.paths, target.path, cwd, target.op, {
      basenameOnly: target.basenameOnly,
    });

    const denied = hits.find((hit) => hit.action === "deny");
    if (denied) {
      denyReasons.push(denied.reason);
      continue;
    }
    if (hits.some((hit) => hit.action === "allow")) continue;

    const ruleAsks = hits.filter((hit) => hit.action === "ask");
    if (ruleAsks.length > 0) {
      for (const hit of ruleAsks) {
        asks.push({
          op: target.op,
          path: hit.path,
          reason: hit.reason,
          grantKey: pathGrantKey(hit, target.op),
          fromRule: true,
        });
      }
      continue;
    }

    const fallback = config.defaultPermission.paths;
    if (fallback === "allow") continue;
    const path = target.basenameOnly ? target.path : resolveCandidate(target.path, cwd).abs;
    const reason = `no path rule allows ${target.op} ${path}`;
    if (fallback === "deny") {
      denyReasons.push(`pi-permission: ${reason}`);
      continue;
    }
    asks.push({
      op: target.op,
      path,
      reason,
      grantKey: `path:default:${target.op}:${path}`,
      fromRule: false,
    });
  }

  const denied = denyReasons[0];
  if (denied) return { kind: "block", reason: denied };

  const pending = asks.filter((ask) => !hasGrant(ask.grantKey));
  if (pending.length === 0) return undefined;

  const first = pending[0] as PathAsk;
  return {
    kind: "prompt",
    title: pending.some((ask) => ask.fromRule) ? "Protected path" : "Unlisted path",
    reason: first.reason,
    label: `${first.op} ${first.path}`,
    grantKeys: pending.map((ask) => ask.grantKey),
  };
}

export function evaluate(
  config: ResolvedConfig,
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  hasGrant: (key: string) => boolean = () => false,
): GateDecision {
  if (config.fatal) return { kind: "block", reason: config.fatal };

  // PowerShell is a different grammar. Reading it with the bash splitter finds
  // no program it knows and lets the command through, so it is not read at all.
  // No grant: there is nothing to name in a decision that was never understood.
  if (toolName === "powershell") {
    const command = input.command;
    if (typeof command !== "string" || command.trim() === "") return { kind: "allow" };
    return {
      kind: "prompt",
      title: "Unparsed shell",
      reason: "PowerShell text is not parsed; read the command and decide",
      label: command,
      grantKeys: [],
    };
  }

  const targets = toolTargets(toolName, input, cwd);

  if (config.enabled.paths && targets) {
    const decision = decidePaths(config, targets.paths, cwd, hasGrant);
    if (decision) return decision;
  }

  if (targets) {
    for (const target of targets.paths) {
      const hit = checkOutside(config.outside, target.path, cwd, target.op);
      if (!hit || hasGrant(outsideGrantKey(hit.path))) continue;
      const reason = `outside workspace: ${hit.path}`;
      if (hit.mode === "block") return { kind: "block", reason: `pi-permission: ${reason}` };
      return {
        kind: "prompt",
        title: "Outside workspace",
        reason,
        label: targets.label,
        grantKeys: [outsideGrantKey(hit.path)],
      };
    }
  }

  if (!config.enabled.commands) return { kind: "allow" };
  const text = targets?.text;
  if (!text) return { kind: "allow" };

  const verdict = decide(text, config.commands, config.defaultPermission.commands, 0, {
    readScript: (path) => readScript(path, cwd),
  });
  if (verdict.action === "allow") return { kind: "allow" };
  if (verdict.action === "ask" && verdict.grants.length > 0 && verdict.grants.every(hasGrant)) {
    return { kind: "allow" };
  }

  const reason = verdict.reasons.join("; ") || "matched a permission rule";
  if (verdict.action === "deny") {
    const hint = verdict.terminate ? "" : " Ask the user instead of retrying.";
    return { kind: "block", reason: `pi-permission: ${reason}.${hint}`, terminate: verdict.terminate };
  }
  return {
    kind: "prompt",
    title: verdict.matched ? "Dangerous command" : "Unmatched command",
    reason,
    label: text,
    grantKeys: verdict.grants,
  };
}
