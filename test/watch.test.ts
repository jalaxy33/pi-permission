/**
 * A watcher offers questions from other sessions, never its own, and closes a
 * prompt that someone else settled.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardDir, publish, withdraw, type BoardQuestion } from "../src/board";
import { startWatch, type WatchHandle } from "../src/watch";

function freshBoard(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-permission-watch-"));
  process.env.PI_PERMISSION_BOARD = dir;
  return dir;
}

function publishFrom(session: string, command = "kubectl delete pod x") {
  return publish({
    command,
    title: "Dangerous command",
    reason: "deletes cluster resources",
    rules: ["ask:kubectl-destructive"],
    from: { session, cwd: "/repo", mode: "json" },
  })!;
}

async function until(check: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await Bun.sleep(20);
  }
  return false;
}

test("a watcher answers another session's question", async () => {
  freshBoard();
  const { id } = publishFrom("child");
  const stop = startWatch({
    sessionId: "parent",
    show: () => ({ choice: Promise.resolve("allow"), cancel: () => {} }),
  });
  try {
    expect(await until(() => existsSync(join(boardDir(), `a-${id}.json`)))).toBe(true);
  } finally {
    stop();
    rmSync(boardDir(), { recursive: true, force: true });
  }
});

test("a watcher never offers its own question", async () => {
  freshBoard();
  const { id } = publishFrom("parent");
  const stop = startWatch({
    sessionId: "parent",
    show: () => ({ choice: Promise.resolve("allow"), cancel: () => {} }),
  });
  try {
    await Bun.sleep(300);
    expect(existsSync(join(boardDir(), `q-${id}.json`))).toBe(true);
    expect(existsSync(join(boardDir(), `a-${id}.json`))).toBe(false);
  } finally {
    stop();
    rmSync(boardDir(), { recursive: true, force: true });
  }
});

test("a session that cannot show leaves the question for another", async () => {
  freshBoard();
  const { id } = publishFrom("child");
  const stop = startWatch({ sessionId: "parent", show: () => undefined });
  try {
    await Bun.sleep(300);
    expect(existsSync(join(boardDir(), `q-${id}.json`))).toBe(true);
    expect(existsSync(join(boardDir(), `a-${id}.json`))).toBe(false);
  } finally {
    stop();
    rmSync(boardDir(), { recursive: true, force: true });
  }
});

test("a prompt is cancelled when the asker withdraws", async () => {
  freshBoard();
  const { id } = publishFrom("child");
  let shown = false;
  let cancelled = false;
  const handle: WatchHandle = {
    choice: new Promise(() => {}),
    cancel: () => {
      cancelled = true;
    },
  };
  const stop = startWatch({
    sessionId: "parent",
    show: () => {
      shown = true;
      return handle;
    },
  });
  try {
    expect(await until(() => shown)).toBe(true);
    withdraw(id);
    expect(await until(() => cancelled)).toBe(true);
    expect(existsSync(join(boardDir(), `a-${id}.json`))).toBe(false);
  } finally {
    stop();
    rmSync(boardDir(), { recursive: true, force: true });
  }
});

test("a stopped watcher leaves the question for someone else", async () => {
  freshBoard();
  const stop = startWatch({
    sessionId: "parent",
    show: () => ({ choice: Promise.resolve("allow"), cancel: () => {} }),
  });
  stop();
  const { id } = publishFrom("child");
  await Bun.sleep(300);
  expect(existsSync(join(boardDir(), `a-${id}.json`))).toBe(false);
  expect(existsSync(join(boardDir(), `q-${id}.json`))).toBe(true);
  rmSync(boardDir(), { recursive: true, force: true });
});

test("a question from another session carries where it came from", async () => {
  freshBoard();
  publishFrom("child", "kubectl delete pod y");
  let shown: BoardQuestion | undefined;
  const stop = startWatch({
    sessionId: "parent",
    show: (question) => {
      shown = question;
      return { choice: Promise.resolve("deny"), cancel: () => {} };
    },
  });
  try {
    expect(await until(() => shown !== undefined)).toBe(true);
    expect(shown!.from.session).toBe("child");
    expect(shown!.command).toBe("kubectl delete pod y");
    expect(shown!.rules).toEqual(["ask:kubectl-destructive"]);
  } finally {
    stop();
    rmSync(boardDir(), { recursive: true, force: true });
  }
});
