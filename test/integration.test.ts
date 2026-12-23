import { afterAll, describe, expect, test } from "bun:test";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { evaluate } from "../src/gate";
import { compilePathRules } from "../src/paths";
import { cleanup, onlyRulesets, workspace } from "./support";

const item = workspace("permit-e2e-");
afterAll(() => cleanup(item));
const { root, project } = item;

function runFixture(fixture: string, work: string) {
  const home = join(work, "home");
  const result = Bun.spawnSync({
    cmd: [process.execPath, join(import.meta.dirname, "fixtures", fixture)],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PI_PERMISSION_HOME: home,
      PI_PERMISSION_BOARD: join(work, "board"),
      PI_PERMISSION_ASK_TO: "",
      PERMIT_E2E_WORK: work,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;
  // A non-zero exit with no FAIL line means the script itself died; show everything then.
  return { exitCode: result.exitCode, failed: output.split("\n").filter((line) => line.startsWith("FAIL")), output };
}

function expectPass(result: { exitCode: number | null; failed: string[]; output: string }) {
  expect([result.exitCode, result.failed, result.exitCode === 0 ? "" : result.output]).toEqual([0, [], ""]);
}

test("onlyIfExists and the prompt follow the exact or alternate file selected by Pi read", async () => {
  const { createReadTool } = await import("@earendil-works/pi-coding-agent");
  item.config({ ...onlyRulesets(), defaultPermission: { paths: "allow" } });
  const base = item.load();
  item.file("editor\u2019s.md", "demo");
  let selected = "";
  const read = createReadTool(project, { operations: {
    // Pi 1.11 uses this probe to decide whether to try another spelling.
    access,
    readFile: async (file) => { selected = file; return Buffer.from("demo"); },
  } });
  const paths = compilePathRules([{ id: "existing", action: "ask", patterns: ["*.md", "*.png"], onlyIfExists: true }]).rules;
  const check = async (path: string) => {
    selected = "";
    // Pi 1.10 varies the entire path, so even an apostrophe in the cwd can
    // prevent a match. A missing entry must not trigger onlyIfExists.
    try {
      await read.execute("fixture", { path });
      expect(selected, path).not.toBe("");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const decision = evaluate({ ...base, paths }, "read", { path }, project);
    const expected = selected ? { kind: "prompt", label: `read ${selected}` } : { kind: "allow" };
    expect(decision, path).toMatchObject(expected);
  };

  item.file("cafe\u0301\u2019s.md", "demo");
  item.file("Pat's 8\u202fAM.png", "demo");
  item.file("Pat\u2019s 8 AM.png", "demo");
  item.file("@note.md", "literal");
  item.file("note.md", "plain");
  item.file("test file.md", "plain");
  await check("missing.md");
  await check("@note.md");
  await check("test\u3000file.md");
  item.file("test\u3000file.md", "literal");
  await check("test\u3000file.md");
  await check("editor's.md");
  await check(pathToFileURL(join(project, "editor's.md")).href);
  await check("caf\u00e9's.md");
  await check("Pat's 8 AM.png");
  item.file("Pat's 8 AM.png", "demo");
  await check("Pat's 8 AM.png");
});

test("edit and directory tools check the alternate directory Pi actually reaches", async () => {
  const { createEditTool } = await import("@earendil-works/pi-coding-agent");
  const directory = "team\u2019s";
  item.file(directory + "/notes.txt", "before");
  const paths = compilePathRules([{ id: "team", action: "deny", patterns: [directory, directory + "/**"] }]).rules;
  const config = { ...item.load(), paths };
  const path = "team's/notes.txt";
  const decision = evaluate(config, "edit", { path }, project);

  try {
    await createEditTool(project).execute("fixture", { path, edits: [{ oldText: "before", newText: "after" }] });
  } catch (error) {
    expect(String(error)).toContain("ENOENT");
  }
  const edited = await readFile(join(project, directory, "notes.txt"), "utf8");
  const expected = edited === "after" ? "block" : "allow";
  expect(decision.kind).toBe(expected);
  for (const tool of ["ls", "find", "grep"]) {
    expect(evaluate(config, tool, { path: "team's" }, project).kind, tool).toBe(expected);
  }
});

describe("end to end", () => {
  test("rule switch, layering and reload hold on a real filesystem", () => {
    expectPass(runFixture("e2e.ts", join(root, "switch")));
  }, 30_000);

  test("path, outside and command gates hold on a real filesystem", () => {
    expectPass(runFixture("e2e-features.ts", join(root, "gates")));
  }, 30_000);
});
