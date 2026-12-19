/**
 * The board is a file protocol, so the tests use real files and real child
 * processes: publish, answer, expire, sweep, and answers naming the session.
 */

import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answer, answerable, boardDir, publish, questions, sweep, waitForAnswer } from "../src/board";

const root = mkdtempSync(join(tmpdir(), "pi-permission-board-"));
process.env.PI_PERMISSION_BOARD = root;

const children: Array<ReturnType<typeof Bun.spawn>> = [];

afterAll(() => {
  for (const child of children) child.kill();
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

function startResponder(session: string, label: string): void {
  children.push(
    Bun.spawn(["bun", "test/fixtures/board-responder.ts"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, BOARD_LABEL: label, BOARD_SESSION: session, BOARD_TTL_MS: "10000" },
      stdout: "ignore",
      stderr: "inherit",
    }),
  );
}

function publishBash(command: string, rules: string[] = ["ask:kubectl-destructive"]) {
  return publish({
    to: "s-test",
    command,
    title: "Dangerous command",
    reason: "deletes cluster resources",
    rules,
    from: { session: "s-asker", cwd: "/repo", mode: "tui" },
  })!;
}

test("a question is published with its facts and answered once", async () => {
  const { id } = publishBash("kubectl delete pod x");
  const pending = questions().filter((entry) => entry.id === id);
  expect(pending).toHaveLength(1);
  expect(pending[0]!.question.to).toBe("s-test");
  expect(pending[0]!.question.from.session).toBe("s-asker");
  expect(pending[0]!.question.rules).toEqual(["ask:kubectl-destructive"]);

  expect(answer(id, "deny", "s-test")).toBe("written");
  expect(await waitForAnswer(id, { timeoutMs: 2000, to: "s-test" })).toBe("deny");
  expect(existsSync(join(boardDir(), `a-${id}.json`))).toBe(false);
  expect(existsSync(join(boardDir(), `q-${id}.json`))).toBe(false);
});

test("nobody answers: the asker withdraws and gets nothing", async () => {
  const { id } = publishBash("kubectl delete pod y");
  expect(await waitForAnswer(id, { timeoutMs: 300, to: "s-test" })).toBeUndefined();
  expect(readdirSync(boardDir()).filter((name) => name.includes(id))).toEqual([]);
});

test("another process answers", async () => {
  startResponder("s-test", "one");
  const { id } = publishBash("kubectl delete pod z");
  expect(await waitForAnswer(id, { timeoutMs: 5000, to: "s-test" })).toBe("allow");
});

test("a responder that is not the named session leaves the question", async () => {
  startResponder("s-other", "other");
  const { id } = publishBash("kubectl delete pod other");
  expect(await waitForAnswer(id, { timeoutMs: 500, to: "s-test" })).toBeUndefined();
});

test("the first answer wins and a later one is refused", async () => {
  const { id } = publishBash("kubectl delete pod first");
  expect(answer(id, "allow", "s-test")).toBe("written");
  expect(answer(id, "deny", "s-test")).toBe("taken");
  expect(await waitForAnswer(id, { timeoutMs: 2000, to: "s-test" })).toBe("allow");
});

test("an answer from another session is ignored", async () => {
  const { id } = publishBash("kubectl delete pod wrong");
  expect(answer(id, "deny", "s-other")).toBe("written");
  expect(await waitForAnswer(id, { timeoutMs: 300, to: "s-test" })).toBeUndefined();
});

test("a question is answerable only inside the window", () => {
  expect(answerable({ createdAt: new Date().toISOString() }, 90_000)).toBe(true);
  expect(answerable({ createdAt: new Date(Date.now() - 91_000).toISOString() }, 90_000)).toBe(false);
});

test("sweep removes stale board files and interrupted writes, not unrelated files", () => {
  const { id } = publishBash("git status");
  const path = join(boardDir(), `q-${id}.json`);
  const interrupted = `${path}.12345678.tmp`;
  const other = join(boardDir(), "q-notes.json");
  const past = new Date(Date.now() - 60_000);
  for (const file of [interrupted, other]) writeFileSync(file, "{}");
  for (const file of [path, interrupted, other]) utimesSync(file, past, past);
  expect(questions().map((entry) => entry.id)).toEqual([id]);
  sweep(1000);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(interrupted)).toBe(false);
  expect(existsSync(other)).toBe(true);
});
