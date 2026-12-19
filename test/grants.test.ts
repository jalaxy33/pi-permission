/**
 * Nothing is remembered between decisions: a rule marked `ask` asks, every
 * time. The only answer that runs a command is "allow once", for that call.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { evaluate } from "../src/gate";
import { compilePathRules } from "../src/paths";
import { allRulesets, cleanup, workspace } from "./support";

const item = workspace("pi-permission-grants-");
afterAll(() => cleanup(item));

item.config({ ...allRulesets, outsideCwd: { mode: "allow" } });
const config = item.load();

const decide = (command: string) => evaluate(config, "bash", { command }, item.project);

describe("an ask is asked every time", () => {
  test.each([
    "git push origin main",
    "rm -r build",
    "sudo ls /root",
    "git commit -m one",
    "git merge topic",
    "python3 job.py",
  ])("%s asks again", (command) => {
    expect(decide(command).kind).toBe("prompt");
    expect(decide(command).kind).toBe("prompt");
  });

  test("a path ask asks again", () => {
    const logs = { ...config, paths: compilePathRules([{ id: "logs", patterns: ["*.log"], action: "ask" }]).rules };
    const read = () => evaluate(logs, "read", { path: `${item.project}/a.log` }, item.project);
    expect(read().kind).toBe("prompt");
    expect(read().kind).toBe("prompt");
  });

  test("two ask rules on one command still make one prompt", () => {
    const both = evaluate(config, "bash", { command: "find . -delete" }, item.project);
    expect(both.kind).toBe("prompt");
  });
});
