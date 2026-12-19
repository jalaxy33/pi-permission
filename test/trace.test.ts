import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { compileRules } from "../src/match";
import { scriptHash } from "../src/shell/scripts";
import { allRulesets, cleanup, onlyRulesets, workspace } from "./support";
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
    const verdict = decide("git push", rules, "allow", { trace: sink });
    expect(verdict.action).toBe("ask");
    expect(trace).toContainEqual({
      where: "command",
      action: "ask",
      source: { kind: "rule", section: "ask", id: "git-push" },
      subject: "git",
    });
  });

  test("a built word after -- cannot supply a flag", () => {
    const rules = { ...empty, ask: compileRules([{ id: "flag", program: "demo", anyFlag: ["-v"] }]).rules };
    for (const [command, read] of [["demo $(printf arg)", true], ["demo -- $(printf arg)", false]] as const) {
      const { trace, sink } = collect();
      decide(command, rules, "allow", { trace: sink });
      expect(trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "runtime-word")).toBe(read);
    }
  });

  test("a single verb cannot move into a runtime word's slot", () => {
    const rules = { ...empty, ask: compileRules([{ id: "push", program: "git", subcommand: ["push"] }]).rules };
    const { trace, sink } = collect();
    const result = decide("git $(printf log) push", rules, "allow", { trace: sink });
    expect(result.matched).toBe(false);
    expect(trace).toContainEqual(expect.objectContaining({ source: { kind: "fact", fact: "runtime-word" } }));
    expect(decide("git -C $(pwd) push", rules).matched).toBe(true);
  });

  test("a built subcommand leaves a gap, not a match on the operand after it", () => {
    const rule = { id: "merge", program: "gh", subcommand: [["pr", "merge"]] };
    const rules = { ...empty, deny: compileRules([rule]).rules };
    const { trace, sink } = collect();
    const verdict = decide("gh -R org/repo pr $(printf view) merge", rules, "allow", { trace: sink });
    expect(verdict.matched).toBe(false);
    expect(trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "runtime-word")).toBe(true);
    expect(decide("gh -R $(pwd) pr merge $(printf 1)", rules).action).toBe("deny");
    for (const command of ["gh pr view $(printf merge)", "gh pr -- $(printf merge)"]) {
      trace.length = 0;
      decide(command, rules, "allow", { trace: sink });
      expect(trace.some((entry) => entry.source.kind === "fact")).toBe(false);
    }
  });

  test("an unmatched command is recorded as the config's default", () => {
    const { trace, sink } = collect();
    expect(decide("ls", empty, "allow", { trace: sink }).action).toBe("allow");
    expect(trace).toEqual([
      { where: "command", action: "allow", source: { kind: "default", scope: "commands" }, subject: "ls" },
    ]);
  });

  test("every rule id in a trace exists in the config", () => {
    const item = workspace("pi-permission-trace-");
    try {
      item.config(allRulesets);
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
    const action = decide(command, empty, "allow", { trace: sink, facts: { ask: factRules }, readScript: () => "print(1)\n" }).action;
    expect(action as Action).toBe("ask");
    expect(trace.map((entry) => (entry.source.kind === "rule" ? entry.source.id : entry.source.kind))).toContain(ruleId);
  });

  test("the same fact without a rule is not asked about", () => {
    const { trace, sink } = collect();
    expect(decide("python3 job.py", empty, "allow", { trace: sink, readScript: () => "print(1)\n" }).action as Action).toBe(
      "allow",
    );
    expect(trace).toContainEqual(expect.objectContaining({ source: { kind: "fact", fact: "script-file" } }));
  });

  test("an unread command is recorded even when no rule acts on it", () => {
    const { trace, sink } = collect();
    expect(decide("npx cowsay hi", empty, "allow", { trace: sink }).action as Action).toBe("allow");
    expect(trace).toContainEqual({
      where: "command",
      action: null,
      source: { kind: "fact", fact: "runner-operand" },
      subject: "npx cowsay hi",
    });
  });

  test("a program named by path is recorded as unread", () => {
    const { trace, sink } = collect();
    expect(decide("./deploy.sh", empty, "allow", { trace: sink }).action as Action).toBe("allow");
    expect(trace).toContainEqual({
      where: "command",
      action: null,
      source: { kind: "fact", fact: "program-path" },
      subject: "./deploy.sh",
    });
  });

  test("an ordinary command records no unread item", () => {
    const { trace, sink } = collect();
    decide("git status", empty, "allow", { trace: sink });
    expect(trace.filter((entry) => entry.source.kind === "fact")).toEqual([]);
  });

  test("a fact rule turns the same item into an ask", () => {
    const facts: FactRule[] = [{ id: "runners", fact: "runner-operand" }];
    expect(decide("npx cowsay hi", empty, "allow", { facts: { ask: facts } }).action as Action).toBe("ask");
  });

  test("informational invocations have no runner operand, even with a fact denial", () => {
    const facts = { deny: [{ id: "runner", fact: "runner-operand" as const }] };
    for (const command of [
      "docker exec --help", "docker container exec --help", "docker run --help",
      "docker compose -f compose.yml run --help", "docker compose exec --help",
      "docker compose --dry-run run web echo ok", "docker-compose run --help",
      "kubectl exec --help", "kubectl -n dev exec -h", "docker compose --profile test exec --help",
      "make --help", "make --version", "npx --help", "npx --version", "npm run", "npm run --help",
      "npm run-script", "npm exec --help", "pnpm run --help", "bun x --help", "cargo run --help",
      "npm --workspace pkg run", "pnpm run", "bun run", "yarn run", "pnpm -r run --dry-run build",
      "bun x -h", "bun x --version", "docker run --rm", "docker exec --version",
    ]) {
      const { trace, sink } = collect();
      const result = decide(command, empty, "allow", { facts, trace: sink });
      expect([command, result.action, trace.map((t) => t.source.kind)]).toEqual([command, "allow", ["default"]]);
    }
  });

  test("forwarded arguments, option values and cancelled previews still name work", () => {
    const facts = { deny: [{ id: "runner", fact: "runner-operand" as const }] };
    for (const command of [
      "docker exec web app --help", "docker exec -u --help web app", "docker run -h host image",
      "docker container run --help=false image", "docker compose run web echo --dry-run",
      "docker compose --dry-run --dry-run=false exec web app", "docker-compose exec web tool --help",
      "kubectl exec pod -- tool --help", "npx tool --version", "npx -c --help", "npm run-script build",
      "npm run build -- --help", "pnpm run lint --help", "bun x demo --help", "make", "make -n",
      "cargo run -- --help", "go run main.go --help", "docker exec --help && npx demo",
      "npm run $(printf lint)", "pnpm -r run build --dry-run", "pnpm -r run --dry-run=false build",
      "docker run $(printf image)", "docker run --rm -- image --help",
    ]) {
      expect([command, decide(command, empty, "allow", { facts }).action]).toEqual([command, "deny"]);
    }
  });

  test("runner queries leave other command rules, fallbacks and nested commands intact", () => {
    const { trace, sink } = collect();
    const deny = compileRules([{ id: "all-docker", program: "docker" }]).rules;
    for (const fallback of ["allow", "ask", "deny"] as const) {
      const verdict = decide("docker exec --help", empty, fallback, { trace: sink });
      expect([verdict.action, verdict.matched]).toEqual([fallback, false]);
    }
    expect(trace.every(({ source }) => source.kind === "default")).toBe(true);
    expect(decide("docker exec --help", { ...empty, deny }).action).toBe("deny");
    const nested = decide("docker run --help $(npx demo)", empty, "allow", {
      facts: { deny: [{ id: "runner", fact: "runner-operand" }] },
    });
    expect(nested.action).toBe("deny");
  });

  test("an object word does not hide a runner's operands", () => {
    const { trace, sink } = collect();
    decide("docker container exec c sh", empty, "allow", { trace: sink });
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
      decide(command, empty, "allow", { trace: sink });
      const recorded = trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "option-command");
      expect([command, recorded]).toEqual([command, true]);
    }
    for (const command of ["git -c user.name=x commit -m y", "tar -C dir -cf out.tar x"]) {
      const { trace, sink } = collect();
      decide(command, empty, "allow", { trace: sink });
      expect([command, trace.some((entry) => entry.source.kind === "fact")]).toEqual([command, false]);
    }
  });

  test("an archive extraction is recorded as unread", () => {
    const { trace, sink } = collect();
    decide("tar -xf a.tar", empty, "allow", { trace: sink });
    expect(trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "archive-extract")).toBe(true);
    const create = collect();
    decide("tar -cf out.tar x", empty, "allow", { trace: create.sink });
    expect(create.trace.some((entry) => entry.source.kind === "fact")).toBe(false);
  });

  test("an alias defined in the command text is recorded as unread", () => {
    for (const command of [
      "git -c alias.fp='push --force' fp",
      "git config alias.fp 'push --force'",
      "alias fp='git push --force'",
    ]) {
      const { trace, sink } = collect();
      decide(command, empty, "allow", { trace: sink });
      const recorded = trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "alias-definition");
      expect([command, recorded]).toEqual([command, true]);
    }
    const { trace, sink } = collect();
    decide("git -c user.name=x commit", empty, "allow", { trace: sink });
    expect(trace.some((entry) => entry.source.kind === "fact" && entry.source.fact === "alias-definition")).toBe(false);
  });

  test("a program that runs stdin is judged by that text", () => {
    const item = workspace("pi-permission-stdin-");
    item.config(onlyRulesets("bulk-delete"));
    const rules = item.load().commands;
    const readScript = () => "rm -rf /data\n";
    expect(decide("ssh host < deploy.sh", rules, "allow", { readScript }).action as Action).toBe("ask");
    expect(decide("mosh host < deploy.sh", rules, "allow", { readScript }).action as Action).toBe("ask");
    expect(decide("ssh host <<< 'rm -rf /data'", rules, "allow").action as Action).toBe("ask");
    cleanup(item);
  });

  test("cd is an ordinary command, decided by the rules", () => {
    const { trace, sink } = collect();
    expect(decide("cd /tmp", empty, "allow", { trace: sink }).action as Action).toBe("allow");
    expect(trace.map((entry) => entry.source)).toEqual([{ kind: "default", scope: "commands" }]);
    expect(decide("cd /tmp", empty, "deny").action as Action).toBe("deny");
  });
});

describe("the gate traces the layers above the command", () => {
  const base: ResolvedConfig = {
    enabled: { commands: true, paths: true },
    commands: empty,
    paths: [],
    facts: { deny: [], ask: [] },
    outside: { mode: "allow", allow: [] },
    defaultPermission: { commands: "allow", paths: "allow" },
    askTimeoutMs: 90_000,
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
    evaluate(config, "bash", { command: "cat .env" }, tmpdir(), sink);
    expect(trace).toContainEqual({
      where: "paths",
      action: "ask",
      source: { kind: "rule", section: "ask", id: "secrets-env" },
      subject: join(tmpdir(), ".env"),
    });
  });

  test("a fatal config is named", () => {
    const config: ResolvedConfig = { ...base, fatal: "pi-permission: bad config" };
    const { trace, sink } = collect();
    expect(evaluate(config, "bash", { command: "ls" }, "/tmp", sink).kind).toBe("block");
    expect(trace).toEqual([{ where: "fatal", action: "deny", source: { kind: "fatal" }, subject: "pi-permission: bad config" }]);
  });

  test("an explicit PowerShell ask wins over the command default", () => {
    const { trace, sink } = collect();
    const config: ResolvedConfig = {
      ...base,
      defaultPermission: { commands: "deny", paths: "allow" },
      facts: { deny: [], ask: [{ id: "unreadable-unparsed-tool", fact: "unparsed-tool", reason: "not parsed" }] },
    };
    expect(evaluate(config, "powershell", { command: "Get-ChildItem" }, "/tmp", sink).kind).toBe("prompt");
    expect(trace).toContainEqual({
      where: "command",
      action: "ask",
      source: { kind: "rule", section: "ask", id: "unreadable-unparsed-tool" },
      subject: scriptHash("Get-ChildItem"),
    });
  });

  test.each([
    ["allow", "allow"],
    ["ask", "prompt"],
    ["deny", "block"],
  ] as const)("unmatched PowerShell follows the %s command default in both verdict and trace", (commands, expected) => {
    const { trace, sink } = collect();
    const config: ResolvedConfig = { ...base, defaultPermission: { commands, paths: "allow" } };
    expect(evaluate(config, "powershell", { command: "Get-ChildItem" }, "/tmp", sink).kind).toBe(expected);
    expect(trace).toEqual([
      { where: "command", action: null, source: { kind: "fact", fact: "unparsed-tool" }, subject: scriptHash("Get-ChildItem") },
      { where: "command", action: commands, source: { kind: "default", scope: "commands" }, subject: "powershell" },
    ]);
  });
});
