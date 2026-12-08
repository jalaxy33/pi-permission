/**
 * The ruler for this round: the config decides, the code does not.
 *
 * One side: an empty rule list with `defaultPermission: "allow"` must let
 * everything through. Other side: the shipped rulesets must keep gating the same
 * commands, and they must gate them with a rule, not with a code path.
 *
 * Every `test.failing` here is a case that is still decided in code. Once the
 * facts move into the config the test starts passing, Bun reports "marked as
 * failing but it passed", and `.failing` comes off.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { evaluate } from "../src/gate";
import { defaultConfigPath, readJson } from "../src/rulesets";
import { cleanup, workspace } from "./support";
import type { ResolvedConfig, TraceEntry } from "../src/types";

const builtin = readJson(defaultConfigPath(), [])!;
const rulesetIds = Object.keys(builtin.rulesets ?? {});

/** Every ruleset removed: the config asks for nothing at all. */
const emptyWs = workspace("pi-permission-ruler-empty-");
emptyWs.global({
  preset: { id: "paranoid", remove: rulesetIds },
  defaultPermission: { commands: "allow", paths: "allow" },
  outsideCwd: { mode: "allow" },
});
emptyWs.file("job.py", "print(1)\n");
emptyWs.file("payload.sh", "rm -rf build\n");
const empty = emptyWs.load() as ResolvedConfig;

/** The shipped preset, unchanged. */
const shippedWs = workspace("pi-permission-ruler-shipped-");
shippedWs.config({ preset: "paranoid", outsideCwd: { mode: "allow" } });
shippedWs.file("job.py", "print(1)\n");
shippedWs.file("payload.sh", "rm -rf build\n");
const shipped = shippedWs.load();

afterAll(() => {
  cleanup(emptyWs);
  cleanup(shippedWs);
});

interface Call {
  label: string;
  tool: string;
  input: Record<string, unknown>;
}

/** One command per fact, keyed by the fact the code path reports. */
const facts: Call[] = [
  { label: "program-name", tool: "bash", input: { command: `"$CMD" ls` } },
  { label: "script-file", tool: "bash", input: { command: "python3 job.py" } },
  { label: "script-heredoc", tool: "bash", input: { command: "python3 - <<'PY'\nprint(1)\nPY" } },
  { label: "script-stdin", tool: "bash", input: { command: "cat payload.sh | bash" } },
  { label: "script-expansion", tool: "bash", input: { command: "bash -c 'cat $X'" } },
  { label: "unparsed-tool", tool: "powershell", input: { command: "Get-ChildItem" } },
];

function traceOf(config: ResolvedConfig, cwd: string, call: Call): TraceEntry[] {
  const trace: TraceEntry[] = [];
  evaluate(config, call.tool, call.input, cwd, (entry) => trace.push(entry));
  return trace;
}

describe("empty rules and a permissive default allow everything", () => {
  test("the config really is empty", () => {
    expect(empty.fatal).toBeUndefined();
    expect([empty.commands.deny.length, empty.commands.ask.length, empty.commands.allow.length]).toEqual([0, 0, 0]);
    expect(empty.paths.length).toBe(0);
    expect(empty.defaultPermission).toEqual({ commands: "allow", paths: "allow" });
  });

  for (const call of facts) {
    test(`${call.label} is not asked about`, () => {
      expect(evaluate(empty, call.tool, call.input, emptyWs.project).kind).toBe("allow");
    });
  }

  test("an outside write is allowed without saying so", () => {
    // No `outsideCwd` in any file: the shipped default is allow.
    const ws = workspace("pi-permission-ruler-yolo-");
    ws.global({
      preset: { id: "paranoid", remove: rulesetIds },
      defaultPermission: { commands: "allow", paths: "allow" },
    });
    const config = ws.load();
    expect(evaluate(config, "write", { path: "/pi-permission-yolo-outside.txt" }, ws.project).kind).toBe("allow");
    expect(evaluate(config, "bash", { command: "rm -rf /etc/x" }, ws.project).kind).toBe("allow");
    cleanup(ws);
  });

  test("an unterminated quote is not asked about", () => {
    expect(evaluate(empty, "bash", { command: `echo "abc` }, emptyWs.project).kind).toBe("allow");
  });

  test("a broken config still blocks: the rules it names cannot be read", () => {
    const broken: ResolvedConfig = { ...empty, fatal: "pi-permission: bad config" };
    expect(evaluate(broken, "bash", { command: "ls" }, emptyWs.project).kind).toBe("block");
  });
});

describe("the shipped rulesets still gate the same commands, with rules", () => {
  for (const call of facts) {
    test(`${call.label} is gated by a rule`, () => {
      expect(evaluate(shipped, call.tool, call.input, shippedWs.project).kind).toBe("prompt");
      expect(traceOf(shipped, shippedWs.project, call).filter((entry) => entry.source.kind === "code")).toEqual([]);
    });
  }

  test("a rule that exists is named by the trace", () => {
    expect(evaluate(shipped, "bash", { command: "git push" }, shippedWs.project).kind).toBe("prompt");
    expect(traceOf(shipped, shippedWs.project, { label: "", tool: "bash", input: { command: "git push" } })).toContainEqual({
      where: "command",
      action: "ask",
      source: { kind: "rule", section: "ask", id: "git-push" },
      subject: "git",
    });
  });
});
