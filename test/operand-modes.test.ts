import { afterAll, expect, test } from "bun:test";
import { explain } from "../src/explain";
import { collectTargets } from "../src/shell/ops";
import { cleanup, onlyRulesets, workspace } from "./support";

const work = workspace();
afterAll(() => cleanup(work));

test("a dash-prefixed mode and a filename that looks like a mode keep their roles", () => {
  for (const mode of ["777", "-w", "-wx", "-777", "-x,g+w", "-- -wx"]) {
    const command = `chmod -R ${mode} 777`;
    expect(collectTargets(command, work.project), command).toEqual([{ path: "777", op: "write" }]);
  }
  expect(collectTargets("chmod --ref=sample 777", work.project)).toEqual([
    { path: "sample", op: "read" }, { path: "777", op: "write" },
  ]);
});

test("firstArgRegex uses one entire word, not the tail or a dynamic fragment", () => {
  work.global({
    ...onlyRulesets(), programs: [{ program: "level", dashOperands: "0123456789", options: [{ names: ["-t"], role: "text" }] }],
    commands: [{ id: "negative", action: "ask", when: { program: "level", firstArgRegex: "-[0-9]+" },
      examples: { match: ["level -3 out"] } }],
  });
  const config = work.load();
  expect(config.fatal).toBeUndefined();
  const run = (command: string) => explain(config, "bash", { command }, work.project);
  expect(run("level -t name -2 out").verdict).toBe("prompt");
  expect(run("level -- -2 out").verdict).toBe("prompt");
  for (const command of ["level -t -2 out", "level '-2 out'", "level 2 -3"]) {
    expect(run(command).verdict, command).toBe("allow");
  }
  const unknown = run('level "-2$(printf x)" out');
  expect(unknown.verdict).toBe("allow");
  expect(unknown.trace).toContainEqual(expect.objectContaining({ action: null, source: { kind: "fact", fact: "runtime-word" } }));
});
