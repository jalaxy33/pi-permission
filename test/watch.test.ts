/**
 * A watcher offers only the questions that name its session, and closes a
 * prompt that someone else settled.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answer, boardDir, publish, withdraw, type BoardQuestion } from "../src/board";
import { startWatch, type WatchHandle } from "../src/watch";

function freshBoard(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-permission-watch-"));
  process.env.PI_PERMISSION_BOARD = dir;
  return dir;
}

function publishFrom(asker: string, command = "kubectl delete pod x", to = "s-watcher") {
  return publish({
    to,
    command,
    title: "Dangerous command",
    reason: "deletes cluster resources",
    rules: ["ask:kubectl-destructive"],
    from: { session: asker, cwd: "/repo", mode: "json" },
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

test("a watcher answers a question that names it", async () => {
  freshBoard();
  const { id } = publishFrom("s-asker");
  const stop = startWatch({
    sessionId: "s-watcher",
    show: () => ({ choice: Promise.resolve("allow"), cancel: () => {} }),
  });
  try {
    expect(await until(() => existsSync(join(boardDir(), `a-${id}.json`)))).toBe(true);
  } finally {
    stop();
    rmSync(boardDir(), { recursive: true, force: true });
  }
});

test("a watcher does not offer a question that names another session", async () => {
  freshBoard();
  const { id } = publishFrom("s-asker", "kubectl delete pod x", "s-other");
  let shown = false;
  const stop = startWatch({
    sessionId: "s-watcher",
    show: () => {
      shown = true;
      return { choice: Promise.resolve("allow"), cancel: () => {} };
    },
  });
  try {
    await Bun.sleep(300);
    expect(shown).toBe(false);
    expect(existsSync(join(boardDir(), `q-${id}.json`))).toBe(true);
    expect(existsSync(join(boardDir(), `a-${id}.json`))).toBe(false);
  } finally {
    stop();
    rmSync(boardDir(), { recursive: true, force: true });
  }
});

test("a session that cannot show leaves the question for another", async () => {
  freshBoard();
  const { id } = publishFrom("s-asker");
  const stop = startWatch({ sessionId: "s-watcher", show: () => undefined });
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
  const { id } = publishFrom("s-asker");
  let shown = false;
  let cancelled = false;
  const handle: WatchHandle = {
    choice: new Promise(() => {}),
    cancel: () => {
      cancelled = true;
    },
  };
  const stop = startWatch({
    sessionId: "s-watcher",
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
    sessionId: "s-watcher",
    show: () => ({ choice: Promise.resolve("allow"), cancel: () => {} }),
  });
  stop();
  const { id } = publishFrom("s-asker");
  await Bun.sleep(300);
  expect(existsSync(join(boardDir(), `a-${id}.json`))).toBe(false);
  expect(existsSync(join(boardDir(), `q-${id}.json`))).toBe(true);
  rmSync(boardDir(), { recursive: true, force: true });
});

test("stopping an open watcher cancels the dialog and discards late answers", async () => {
  const dir = freshBoard();
  const { id } = publishFrom("s-asker");
  const pending = Promise.withResolvers<"allow">();
  let cancelled = 0;
  let shown = false;
  const stop = startWatch({
    sessionId: "s-watcher",
    show: () => {
      shown = true;
      return { choice: pending.promise, cancel: () => { cancelled++; } };
    },
  });
  try {
    expect(await until(() => shown)).toBe(true);
    stop();
    pending.resolve("allow");
    await Bun.sleep(0);
    expect(cancelled).toBe(1);
    expect(existsSync(join(dir, `a-${id}.json`))).toBe(false);
    expect(existsSync(join(dir, `q-${id}.json`))).toBe(true);
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an expired dialog releases the next question even if the UI ignores cancellation", async () => {
  const dir = freshBoard();
  const first = publishFrom("s-asker");
  let windowMs = 150;
  const seen: string[] = [];
  let cancelled = false;
  const stop = startWatch({
    sessionId: "s-watcher", pollMs: 10, ttlMs: () => windowMs,
    show: (question) => {
      seen.push(question.id);
      return question.id === first.id
        ? { choice: new Promise(() => {}), cancel: () => { cancelled = true; } }
        : { choice: Promise.resolve("deny"), cancel: () => {} };
    },
  });
  try {
    expect(await until(() => cancelled)).toBe(true);
    expect(existsSync(join(dir, `a-${first.id}.json`))).toBe(false);
    withdraw(first.id);
    windowMs = 90_000;
    const second = publishFrom("s-asker");
    expect(await until(() => existsSync(join(dir, `a-${second.id}.json`)))).toBe(true);
    expect(seen).toEqual([first.id, second.id]);
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an answer from another session does not settle this prompt", async () => {
  freshBoard();
  const { id } = publishFrom("s-asker");
  let shown = false;
  let cancelled = false;
  const stop = startWatch({
    sessionId: "s-watcher",
    show: () => {
      shown = true;
      return { choice: new Promise(() => {}), cancel: () => { cancelled = true; } };
    },
  });
  try {
    expect(await until(() => shown)).toBe(true);
    answer(id, "allow", "s-other");
    await Bun.sleep(300);
    expect(cancelled).toBe(false);
  } finally {
    stop();
    withdraw(id);
    rmSync(boardDir(), { recursive: true, force: true });
  }
});

test("a question that named this session carries where it came from", async () => {
  freshBoard();
  publishFrom("s-asker", "kubectl delete pod y");
  let shown: BoardQuestion | undefined;
  const stop = startWatch({
    sessionId: "s-watcher",
    show: (question) => {
      shown = question;
      return { choice: Promise.resolve("deny"), cancel: () => {} };
    },
  });
  try {
    expect(await until(() => shown !== undefined)).toBe(true);
    expect(shown!.to).toBe("s-watcher");
    expect(shown!.from.session).toBe("s-asker");
    expect(shown!.command).toBe("kubectl delete pod y");
    expect(shown!.rules).toEqual(["ask:kubectl-destructive"]);
  } finally {
    stop();
    rmSync(boardDir(), { recursive: true, force: true });
  }
});

test("a question outside the answer window is not offered", async () => {
  freshBoard();
  const { id } = publishFrom("s-asker");
  const path = join(boardDir(), `q-${id}.json`);
  const stored = JSON.parse(readFileSync(path, "utf8"));
  stored.createdAt = new Date(Date.now() - 120_000).toISOString();
  writeFileSync(path, JSON.stringify(stored));
  let shown = false;
  const stop = startWatch({
    sessionId: "s-watcher",
    show: () => {
      shown = true;
      return { choice: Promise.resolve("allow"), cancel: () => {} };
    },
  });
  try {
    await Bun.sleep(300);
    expect(shown).toBe(false);
  } finally {
    stop();
    rmSync(boardDir(), { recursive: true, force: true });
  }
});
