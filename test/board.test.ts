/**
 * The board is a file protocol, so the tests use real files and real child
 * processes: publish, claim, answer, expire, sweep.
 */

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answer, boardDir, claim, publish, questions, sweep, waitForAnswer } from "../src/board";

const root = mkdtempSync(join(tmpdir(), "pi-permission-board-"));
process.env.PI_PERMISSION_BOARD = root;

const children: Array<ReturnType<typeof Bun.spawn>> = [];

afterAll(() => {
  for (const child of children) child.kill();
  rmSync(root, { recursive: true, force: true });
});

function startResponder(label: string): void {
  children.push(
    Bun.spawn(["bun", "test/fixtures/board-responder.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, BOARD_LABEL: label, BOARD_TTL_MS: "10000" },
      stdout: "ignore",
      stderr: "inherit",
    }),
  );
}

function publishBash(command: string, rules: string[] = ["ask:kubectl-destructive"]) {
  return publish({
    command,
    title: "Dangerous command",
    reason: "deletes cluster resources",
    rules,
    from: { session: "s-test", cwd: "/repo", mode: "tui" },
  })!;
}

test("a question is published, claimed once, and answered", async () => {
  const { id } = publishBash("kubectl delete pod x");
  const pending = questions().filter((entry) => entry.id === id);
  expect(pending).toHaveLength(1);
  expect(pending[0]!.question.from.session).toBe("s-test");
  expect(pending[0]!.question.rules).toEqual(["ask:kubectl-destructive"]);

  expect(claim(pending[0]!.path)?.id).toBe(id);
  expect(claim(pending[0]!.path)).toBeUndefined();

  answer(id, "deny");
  expect(await waitForAnswer(id, { timeoutMs: 2000 })).toBe("deny");
  expect(existsSync(join(boardDir(), `a-${id}.json`))).toBe(false);
  expect(existsSync(join(boardDir(), `c-${id}.json`))).toBe(false);
});

test("nobody answers: the asker withdraws and gets nothing", async () => {
  const { id } = publishBash("kubectl delete pod y");
  expect(await waitForAnswer(id, { timeoutMs: 300 })).toBeUndefined();
  expect(readdirSync(boardDir()).filter((name) => name.includes(id))).toEqual([]);
});

test("another process claims and answers", async () => {
  startResponder("one");
  const { id } = publishBash("kubectl delete pod z");
  expect(await waitForAnswer(id, { timeoutMs: 5000 })).toBe("allow");
});

test("two watchers cannot both claim one question", async () => {
  for (const label of ["a", "b"]) startResponder(label);
  const { id } = publishBash("kubectl delete pod race");
  expect(await waitForAnswer(id, { timeoutMs: 5000 })).toBe("allow");
  await Bun.sleep(150);
  const claims = readFileSync(join(boardDir(), "claims.log"), "utf8")
    .split("\n")
    .filter((line) => line.endsWith(` ${id}`));
  expect(claims).toHaveLength(1);
});

test("stale questions are swept", async () => {
  const { id } = publishBash("kubectl delete pod old");
  const path = join(boardDir(), `q-${id}.json`);
  const past = new Date(Date.now() - 60_000);
  utimesSync(path, past, past);
  expect(sweep(1000)).toBeGreaterThanOrEqual(1);
  expect(existsSync(path)).toBe(false);
});
