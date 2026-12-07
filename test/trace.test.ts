import { afterAll, describe, expect, test } from "bun:test";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { compileRules } from "../src/match";
import { scriptHash } from "../src/scripts";
import { cleanup, workspace } from "./support";
import type { Action, FactRule, ResolvedConfig, TraceEntry } from "../src/types";

const empty = { deny: [], ask: [], allow: [] };

function collect(): { trace: TraceEntry[]; sink: (entry: TraceEntry) => void } {
  const trace: TraceEntry[] = [];
  return { trace, sink: (entry) => trace.push(entry) };
}

describe("a trace records the decision without changing it", () => {
  test("a matched rule is recorded with its section and id", () => {
    const rules = { deny: [], ask: compileRules([{ id: "git-push", program: "git", subcommand: ["push"] }]).rules, allow: [] };
    const { trace, sink } = collect();
    const verdict = decide("git push", rules, "allow", 0, { trace: sink });
    expect(verdict.action).toBe("ask");
    expect(trace).toContainEqual({
      where: "command",
      action: "ask",
      source: { kind: "rule", section: "ask", id: "git-push" },
      subject: "git",
    });
  });

  test("an unmatched command is recorded as the config's default", () => {
    const { trace, sink } = collect();
    expect(decide("ls", empty, "allow", 0, { trace: sink }).action).toBe("allow");
    expect(trace).toEqual([
      { where: "command", action: "allow", source: { kind: "default", scope: "commands" }, subject: "ls" },
    ]);
  });

  test("every rule id in a trace exists in the config", () => {
    const item = workspace("pi-permission-trace-");
    try {
      item.config({ preset: "standard" });
      const config = item.load();
      for (const command of ["git push", "rm -rf build", "docker run --privileged x", "cat .env", "ls"]) {
        const { trace, sink } = collect();
        evaluate(config, "bash", { command }, item.project, sink);
        const ids = new Set([
          ...config.commands.deny.map((rule) => rule.id),
          ...config.commands.ask.map((rule) => rule.id),
          ...config.commands.allow.map((rule) => rule.id),
          ...config.paths.map((rule) => rule.id),
          ...config.facts.ask.map((rule) => rule.id),
        ]);
        for (const entry of trace) {
          if (entry.source.kind !== "rule") continue;
          expect(ids.has(entry.source.id)).toBe(true);
        }
      }
    } finally {
      cleanup(item);
    }
  });
});

describe("an unreadable fact is decided by a config rule", () => {
  const factRules: FactRule[] = [
    { id: "unreadable-program-name", fact: "program-name" },
    { id: "unreadable-script-file", fact: "script-file" },
    { id: "unreadable-script-heredoc", fact: "script-heredoc" },
    { id: "unreadable-script-stdin", fact: "script-stdin" },
    { id: "unreadable-script-expansion", fact: "script-expansion" },
  ];

  test.each([
    [`"$CMD" ls`, "unreadable-program-name"],
    ["python3 job.py", "unreadable-script-file"],
    ["python3 - <<'PY'\nprint(1)\nPY", "unreadable-script-heredoc"],
    ["cat payload | bash", "unreadable-script-stdin"],
    ["bash -c 'cat $X'", "unreadable-script-expansion"],
  ])("%s is gated by %s", (command, ruleId) => {
    const { trace, sink } = collect();
    const action = decide(command, empty, "allow", 0, { trace: sink, facts: { ask: factRules }, readScript: () => "print(1)\n" }).action;
    expect(action as Action).toBe("ask");
    expect(trace.map((entry) => (entry.source.kind === "rule" ? entry.source.id : entry.source.kind))).toContain(ruleId);
    expect(trace.filter((entry) => entry.source.kind === "code")).toEqual([]);
  });

  test("the same fact without a rule is not asked about", () => {
    const { trace, sink } = collect();
    expect(decide("python3 job.py", empty, "allow", 0, { trace: sink, readScript: () => "print(1)\n" }).action as Action).toBe(
      "allow",
    );
    expect(trace.some((entry) => entry.source.kind === "code")).toBe(false);
  });

  test("an unread command is recorded even when no rule acts on it", () => {
    const { trace, sink } = collect();
    expect(decide("npx cowsay hi", empty, "allow", 0, { trace: sink }).action as Action).toBe("allow");
    expect(trace).toContainEqual({
      where: "command",
      action: "allow",
      source: { kind: "fact", fact: "runner-operand" },
      subject: "npx cowsay hi",
    });
  });

  test("a program named by path is recorded as unread", () => {
    const { trace, sink } = collect();
    expect(decide("./deploy.sh", empty, "allow", 0, { trace: sink }).action as Action).toBe("allow");
    expect(trace).toContainEqual({
      where: "command",
      action: "allow",
      source: { kind: "fact", fact: "program-path" },
      subject: "./deploy.sh",
    });
  });

  test("an ordinary command records no unread item", () => {
    const { trace, sink } = collect();
    decide("git status", empty, "allow", 0, { trace: sink });
    expect(trace.filter((entry) => entry.source.kind === "fact")).toEqual([]);
  });

  test("a fact rule turns the same item into an ask", () => {
    const facts: FactRule[] = [{ id: "runners", fact: "runner-operand" }];
    expect(decide("npx cowsay hi", empty, "allow", 0, { facts: { ask: facts } }).action as Action).toBe("ask");
  });

  test("an object word does not hide a runner's operands", () => {
    const { trace, sink } = collect();
    decide("docker container exec c sh", empty, "allow", 0, { trace: sink });
    expect(trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "runner-operand")).toBe(true);
  });

  test("a command carried in an option or a variable is recorded", () => {
    for (const command of [
      "tar --to-command='sh -c whoami' -xf a.tar",
      "rsync -e 'bash -c whoami' a host:b",
      "git -c core.pager='sh -c whoami' log -1",
      "GIT_PAGER='sh -c whoami' git log -1",
    ]) {
      const { trace, sink } = collect();
      decide(command, empty, "allow", 0, { trace: sink });
      const recorded = trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "option-command");
      expect([command, recorded]).toEqual([command, true]);
    }
    for (const command of ["git -c user.name=x commit -m y", "tar -C dir -cf out.tar x"]) {
      const { trace, sink } = collect();
      decide(command, empty, "allow", 0, { trace: sink });
      expect([command, trace.some((entry) => entry.source.kind === "fact")]).toEqual([command, false]);
    }
  });

  test("an archive extraction is recorded as unread", () => {
    const { trace, sink } = collect();
    decide("tar -xf a.tar", empty, "allow", 0, { trace: sink });
    expect(trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "archive-extract")).toBe(true);
    const create = collect();
    decide("tar -cf out.tar x", empty, "allow", 0, { trace: create.sink });
    expect(create.trace.some((entry) => entry.source.kind === "fact")).toBe(false);
  });

  test("an alias defined in the command text is recorded as unread", () => {
    for (const command of [
      "git -c alias.fp='push --force' fp",
      "git config alias.fp 'push --force'",
      "alias fp='git push --force'",
    ]) {
      const { trace, sink } = collect();
      decide(command, empty, "allow", 0, { trace: sink });
      const recorded = trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "alias-definition");
      expect([command, recorded]).toEqual([command, true]);
    }
    const { trace, sink } = collect();
    decide("git -c user.name=x commit", empty, "allow", 0, { trace: sink });
    expect(trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "alias-definition")).toBe(false);
  });

  test("a program that runs stdin is judged by that text", () => {
    const item = workspace("pi-permission-stdin-");
    item.config({ preset: "cautious" });
    const rules = item.load().commands;
    const readScript = () => "rm -rf /data\n";
    expect(decide("ssh host < deploy.sh", rules, "allow", 0, { readScript }).action as Action).toBe("ask");
    expect(decide("mosh host < deploy.sh", rules, "allow", 0, { readScript }).action as Action).toBe("ask");
    expect(decide("ssh host <<< 'rm -rf /data'", rules, "allow", 0).action as Action).toBe("ask");
    cleanup(item);
  });

  test("cd is an ordinary command, decided by the rules", () => {
    const { trace, sink } = collect();
    expect(decide("cd /tmp", empty, "allow", 0, { trace: sink }).action as Action).toBe("allow");
    expect(trace.filter((entry) => entry.source.kind === "code")).toEqual([]);
    expect(decide("cd /tmp", empty, "deny").action as Action).toBe("deny");
  });
});

describe("the gate traces the layers above the command", () => {
  const base = {
    enabled: { commands: true, paths: true },
    commands: empty,
    facts: { ask: [] },
    outside: { mode: "allow" as const, allow: [] },
    defaultPermission: { commands: "allow" as const, paths: "allow" as const },
    rulesets: [],
    sources: [],
    warnings: [],
  };

  test("a path rule is named", () => {
    const config: ResolvedConfig = {
      ...base,
      paths: [
        {
          id: "secrets-env",
          patterns: [".env"],
          action: "ask",
          compiled: [{ value: ".env", kind: "base", re: /^\.env$/ }],
          compiledExcept: [],
        },
      ],
      defaultPermission: { commands: "allow", paths: "ask" },
    };
    const { trace, sink } = collect();
    evaluate(config, "bash", { command: "cat .env" }, "/tmp", sink);
    expect(trace).toContainEqual({
      where: "paths",
      action: "ask",
      source: { kind: "rule", section: "ask", id: "secrets-env" },
      subject: "/tmp/.env",
    });
  });

  test("a fatal config is named", () => {
    const config: ResolvedConfig = { ...base, fatal: "pi-permission: bad config" };
    const { trace, sink } = collect();
    expect(evaluate(config, "bash", { command: "ls" }, "/tmp", sink).kind).toBe("block");
    expect(trace).toEqual([{ where: "fatal", action: "deny", source: { kind: "fatal" }, subject: "pi-permission: bad config" }]);
  });

  test("the powershell branch is named as the config rule that gates it", () => {
    const { trace, sink } = collect();
    const config: ResolvedConfig = {
      ...base,
      facts: { ask: [{ id: "unreadable-unparsed-tool", fact: "unparsed-tool", reason: "not parsed" }] },
    };
    expect(evaluate(config, "powershell", { command: "Get-ChildItem" }, "/tmp", sink).kind).toBe("prompt");
    expect(trace).toContainEqual({
      where: "command",
      action: "ask",
      source: { kind: "rule", section: "ask", id: "unreadable-unparsed-tool" },
      subject: scriptHash("Get-ChildItem"),
    });
  });

  test("powershell is allowed when no fact rule names it", () => {
    const { trace, sink } = collect();
    expect(evaluate({ ...base } as ResolvedConfig, "powershell", { command: "Get-ChildItem" }, "/tmp", sink).kind).toBe(
      "allow",
    );
    expect(trace).toContainEqual({
      where: "command",
      action: "allow",
      source: { kind: "fact", fact: "unparsed-tool" },
      subject: scriptHash("Get-ChildItem"),
    });
  });
});
