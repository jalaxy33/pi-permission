import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Bun reads os.homedir() once at startup, so the global config path can only be
// steered from outside: the checks run in a child process with their own HOME.
// /var/tmp is outside the default outside allow list, unlike /tmp.
const base = existsSync("/var/tmp") ? "/var/tmp" : tmpdir();
const root = mkdtempSync(join(base, "permit-e2e-"));

afterAll(() => rmSync(root, { recursive: true, force: true }));

function runFixture(fixture: string, work: string) {
  const script = new URL(`./fixtures/${fixture}`, import.meta.url).pathname;
  const result = Bun.spawnSync({
    cmd: [process.execPath, script],
    env: { ...process.env, HOME: join(work, "home"), PERMIT_E2E_WORK: work },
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

describe("end to end", () => {
  test("rule switch, layering and reload hold on a real filesystem", () => {
    expectPass(runFixture("e2e.ts", join(root, "switch")));
  }, 30_000);

  test("path, outside and command gates hold on a real filesystem", () => {
    expectPass(runFixture("e2e-features.ts", join(root, "gates")));
  }, 30_000);
});
