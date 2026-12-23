import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { explain, formatExplanation, promptDetail, sourceLabel } from "../src/explain";
import { evaluate } from "../src/gate";
import { allRulesets, cleanup, workspace } from "./support";

const item = workspace("pi-permission-explain-");
afterAll(() => cleanup(item));

item.config(allRulesets);
item.file("deploy.sh", "git push\n");
const config = item.load();

const batch = [
  "ls -la",
  "git status",
  "git push",
  "git push --force-with-lease",
  "rm -rf build",
  "git filter-repo --path x",
  "bash deploy.sh",
  "python3 job.py",
  `echo "abc`,
  "cat .env",
  "cd /tmp",
];

describe("explain explains the decision it reports", () => {
  test.each(batch)("%s", (command) => {
    expect(explain(config, "bash", { command }, item.project).verdict).toBe(
      evaluate(config, "bash", { command }, item.project).kind,
    );
  });

  test("the CLI passes a file tool's path, not a shell command", () => {
    const result = Bun.spawnSync([
      process.execPath, join(import.meta.dirname, "..", "src", "explain.ts"),
      "--json", "--home", item.home, "--cwd", item.project, "--tool", "read", "--", "./report #1.txt",
    ]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString()).trace).toMatchObject([
      { where: "paths", subject: join(item.project, "report #1.txt") },
    ]);
  });

  test("the same command is explained the same way twice", () => {
    expect(explain(config, "bash", { command: "git push" }, item.project).verdict).toBe("prompt");
    expect(explain(config, "bash", { command: "git push" }, item.project).verdict).toBe("prompt");
  });

  test("the composition is the loaded config", () => {
    const explanation = explain(config, "bash", { command: "ls" }, item.project);
    expect(explanation.composition.preset).toEqual(config.preset);
    expect(explanation.composition.commands).toEqual({
      deny: config.commands.deny.length,
      ask: config.commands.ask.length,
      allow: config.commands.allow.length,
    });
    expect(explanation.composition.paths).toBe(config.paths.length);
    expect(explanation.composition.rulesets.map((entry) => entry.id)).toEqual(config.rulesets.map((entry) => entry.id));
  });

  test("a disabled check and an independent outside policy are visible even without a trace", () => {
    const settings = {
      ...config,
      enabled: { commands: false, paths: true },
      defaultPermission: { commands: "deny", paths: "allow" } as const,
      outside: { mode: "block" as const, allow: [] },
    };
    const command = "git commit -m demo";
    const result = explain(settings, "bash", { command }, item.project);
    expect(result.verdict).toBe("allow");
    expect(result.trace).toEqual([]);
    expect(result.composition).toMatchObject({
      enabled: settings.enabled, defaultPermission: settings.defaultPermission,
      outsideCwd: { mode: "block", allowPaths: [] },
    });
    expect(formatExplanation(result, command)).toContain("checks: commands=off, paths=on, outsideCwd=block");
    expect(formatExplanation(result, command)).toContain("outsideCwd.allowPaths: none");
  });

  test("two calls of the same program keep separate targets even when the flat path list is identical", () => {
    const remove = (name: string) => ({ op: "delete" as const, path: join(item.project, name) });
    for (const [command, first, second] of [
      ["rm -r -- cache logs && rm -- notes", ["cache", "logs"], ["notes"]],
      ["rm -r -- cache && rm -- logs notes", ["cache"], ["logs", "notes"]],
    ] as const) {
      const result = explain(config, "bash", { command }, item.project);
      expect(result.verdict).toBe("prompt");
      const calls = result.trace.filter((entry) => entry.where === "command" && entry.subject === "rm");
      expect(calls.map((entry) => [entry.action, entry.targets])).toEqual([
        ["ask", first.map(remove)],
        ["allow", second.map(remove)],
      ]);
    }
  });

  test("a wrapped command in a nested shell owns its redirects, not adjacent commands", () => {
    const command = "cd work && sh -c 'env A=1 rm -r -- cache > ../clean.log' && test ! -e cache";
    const result = explain(config, "bash", { command }, item.project);
    const hit = result.trace.find((entry) => entry.source.kind === "rule" && entry.source.id === "rm-recursive");
    expect(hit?.targets).toEqual([
      { op: "write", path: join(item.project, "clean.log") },
      { op: "delete", path: join(item.project, "work/cache") },
    ]);
    expect(formatExplanation(result, command)).toContain(`delete ${JSON.stringify(join(item.project, "work/cache"))}`);
  });

  test("showing a target does not turn a variable into a path under the working directory", () => {
    const command = 'rm -r -- "$DEST"';
    const result = explain(config, "bash", { command }, item.project);
    const hit = result.trace.find((entry) => entry.subject === "rm");
    expect(hit?.targets).toEqual([{ op: "delete", path: "$DEST", unresolved: true }]);
    expect(formatExplanation(result, command)).toContain('delete (unresolved) "$DEST"');
  });

  test("the same shell body reached from two directories shows both sets of targets", () => {
    const command = `D=one; cd "$D" && sh -c 'rm -r cache' && cd ../two && sh -c 'rm -r cache'`;
    const result = explain(config, "bash", { command }, item.project);
    const deletes = result.trace.filter((entry) => entry.subject === "rm").flatMap((entry) => entry.targets ?? []);
    expect(deletes).toEqual(["one", "two"].map((dir) => ({ op: "delete", path: join(item.project, dir, "cache") })));
  });

  test("unresolved operands use the path default without inventing filenames", () => {
    const command = 'rm -r -- cache "$(printf other)" missing/*';
    const result = explain(config, "bash", { command }, item.project);
    const detail = promptDetail(result.trace);
    expect(detail).toContain(`delete ${JSON.stringify(join(item.project, "cache"))}`);
    expect(detail).toContain('delete (unresolved) "$(…)"');
    expect(detail).toContain('delete (unresolved) "missing/*"');
    expect(result.trace.filter(entry => entry.where === "paths").map(entry => entry.subject)).toEqual([
      join(item.project, "cache"), "$(…)", "missing/*",
    ]);
  });

  test("a fragment left by the shell is not displayed as a complete directory to delete", () => {
    const command = "rm -r -- work/$(printf child) notes";
    const result = explain(config, "bash", { command }, item.project);
    const detail = promptDetail(result.trace);
    expect(detail).toContain('delete (unresolved) "work/$(…)"');
    expect(detail).toContain(`delete ${JSON.stringify(join(item.project, "notes"))}`);
    expect(detail).not.toContain(`delete ${JSON.stringify(join(item.project, "work"))}`);
  });

  test("a path-like ref is not presented as a known file read", () => {
    const command = "git push origin topic/preview";
    const result = explain(config, "bash", { command }, item.project);
    expect(formatExplanation(result, command)).toContain("possible path");
    expect(promptDetail(result.trace)).toBeUndefined();
  });

  test("a short preview keeps uncertain targets, the script preview and the full trace", () => {
    const result = explain(config, "bash", { command: 'rm -r a b c d e "$DEST"' }, item.project);
    const detail = promptDetail(result.trace, "script preview");
    expect(detail).toContain('delete (unresolved) "$DEST"');
    expect(detail).toContain("… 2 more");
    expect(detail).toEndWith("script preview");
    expect(result.trace.find((entry) => entry.subject === "rm")?.targets).toHaveLength(6);
  });

  test("an unread fact does not claim a refusal when a command rule already decides", () => {
    const command = "docker exec web app --help";
    const result = explain({ ...config, defaultPermission: { commands: "deny", paths: "allow" } }, "bash", { command }, item.project);
    expect(result.verdict).toBe("prompt");
    expect(result.trace).toContainEqual(expect.objectContaining({
      source: { kind: "fact", fact: "runner-operand" }, action: null,
    }));
    expect(result.trace.map((entry) => entry.action)).not.toContain("deny");
    expect(formatExplanation(result, command)).toContain("unread fact:runner-operand");
  });

  test("a prompt carries the trace that led to it", () => {
    const explanation = explain(config, "bash", { command: "git push" }, item.project);
    expect(explanation.verdict).toBe("prompt");
    expect(explanation.trace).toContainEqual({
      where: "command",
      action: "ask",
      source: { kind: "rule", section: "ask", id: "git-push" },
      subject: "git",
    });
    const text = formatExplanation(explanation, "git push");
    expect(text).toContain("PROMPT");
    expect(text).toContain("rule:ask:git-push");
    const preset = config.preset;
    expect(text).toContain(preset ? `preset ${preset.name} (level ${preset.level})` : "preset none");
  });
});

describe("source labels are stable tokens", () => {
  test.each([
    [{ kind: "rule", section: "ask", id: "git-push" }, "rule:ask:git-push"],
    [{ kind: "default", scope: "commands" }, "default:commands"],
    [{ kind: "fact", fact: "runner-operand" }, "fact:runner-operand"],
    [{ kind: "fatal" }, "fatal"],
  ] as const)("%o is %s", (source, label) => {
    expect(sourceLabel(source)).toBe(label);
  });
});
