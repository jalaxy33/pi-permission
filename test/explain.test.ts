import { afterAll, describe, expect, test } from "bun:test";
import { explain, formatExplanation, sourceLabel } from "../src/explain";
import { evaluate } from "../src/gate";
import { cleanup, workspace } from "./support";

const item = workspace("pi-permission-explain-");
afterAll(() => cleanup(item));

item.config({ preset: "paranoid" });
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
    const grants = new Set<string>();
    const hasGrant = (key: string) => grants.has(key);
    expect(explain(config, "bash", { command }, item.project, hasGrant).verdict).toBe(
      evaluate(config, "bash", { command }, item.project, hasGrant).kind,
    );
  });

  test("an approval shows as granted and drops the prompt", () => {
    const decision = evaluate(config, "bash", { command: "git push" }, item.project);
    expect(decision.kind).toBe("prompt");
    const key = decision.kind === "prompt" ? (decision.grantKeys[0] as string) : "";
    const explanation = explain(config, "bash", { command: "git push" }, item.project, (candidate) => candidate === key);
    expect(explanation.verdict).toBe("allow");
    expect(explanation.trace).toContainEqual({ where: "command", action: "allow", source: { kind: "grant" }, subject: expect.any(String) });
  });

  test("the composition is the loaded config", () => {
    const explanation = explain(config, "bash", { command: "ls" }, item.project);
    expect(explanation.composition.preset).toEqual({ name: "paranoid", level: 4 });
    expect(explanation.composition.commands).toEqual({
      deny: config.commands.deny.length,
      ask: config.commands.ask.length,
      allow: config.commands.allow.length,
    });
    expect(explanation.composition.paths).toBe(config.paths.length);
    expect(explanation.composition.rulesets.map((entry) => entry.id)).toEqual(config.rulesets.map((entry) => entry.id));
  });

  test("a prompt names what would be granted, and a trace names why", () => {
    const explanation = explain(config, "bash", { command: "git push" }, item.project);
    expect(explanation.verdict).toBe("prompt");
    expect(explanation.grantKeys.length).toBeGreaterThan(0);
    expect(explanation.trace).toContainEqual({
      where: "command",
      action: "ask",
      source: { kind: "rule", section: "ask", id: "git-push" },
      subject: "git",
    });
    const text = formatExplanation(explanation, "git push");
    expect(text).toContain("PROMPT");
    expect(text).toContain("rule:ask:git-push");
    expect(text).toContain("preset paranoid (level 4)");
  });
});

describe("source labels are stable tokens", () => {
  test.each([
    [{ kind: "rule", section: "ask", id: "git-push" }, "rule:ask:git-push"],
    [{ kind: "default", scope: "commands" }, "default:commands"],
    [{ kind: "code", label: "hazard" }, "code:hazard"],
    [{ kind: "grant" }, "grant"],
    [{ kind: "fatal" }, "fatal"],
  ] as const)("%o is %s", (source, label) => {
    expect(sourceLabel(source)).toBe(label);
  });
});
