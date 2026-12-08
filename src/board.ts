/**
 * A machine-wide board for asks that name the session answering them.
 *
 * A question is published as a file and only the session it names offers it.
 * The asking session waits for the first answer and withdraws the question when
 * it gives up: expiry is a failure, never an allow.
 *
 * The board carries facts only. It does not decide anything, and it keeps no
 * state after a question is answered or withdrawn.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** What the named session can answer. */
export type BoardChoice = "allow" | "deny";

export interface BoardQuestion {
  v: 1;
  id: string;
  createdAt: string;
  /** The session that may answer this question. */
  to: string;
  /** The command the ask is about. */
  command: string;
  title: string;
  reason: string;
  /** Rule ids that produced the ask, as `section:id`. */
  rules: string[];
  /** What the ask shows besides the command: a preview of the script it would run. */
  detail?: string;
  from: {
    session: string;
    cwd: string;
    mode: string;
  };
}

const POLL_MS = 100;
const QUESTION_PREFIX = "q-";
const ANSWER_PREFIX = "a-";

/**
 * Where the board lives. `PI_PERMISSION_BOARD` points tests and portable
 * setups at another directory; otherwise it sits next to the config.
 */
export function boardDir(): string {
  const override = process.env.PI_PERMISSION_BOARD;
  if (override && override.trim() !== "") return override;
  const home = process.env.PI_PERMISSION_HOME ?? homedir();
  return join(home, ".pi", "agent", "permission", "board");
}

function ensure(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, "tmp");
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
}

/** Atomic write: a reader never sees half a file. */
function writeAtomic(path: string, data: unknown): void {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

function read<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export interface PublishedQuestion {
  id: string;
  question: BoardQuestion;
}

/**
 * Puts a question on the board. Returns undefined when the board cannot be
 * written; the caller then blocks instead of asking.
 */
export function publish(input: Omit<BoardQuestion, "v" | "id" | "createdAt">): PublishedQuestion | undefined {
  const id = randomBytes(12).toString("hex");
  const question: BoardQuestion = { v: 1, id, createdAt: new Date().toISOString(), ...input };
  try {
    const dir = boardDir();
    ensure(dir);
    writeAtomic(join(dir, `${QUESTION_PREFIX}${id}.json`), question);
    return { id, question };
  } catch {
    return undefined;
  }
}

/** Pending questions, oldest first. */
export function questions(): Array<{ id: string; path: string; question: BoardQuestion }> {
  let names: string[];
  try {
    names = readdirSync(boardDir());
  } catch {
    return [];
  }
  const out: Array<{ id: string; path: string; question: BoardQuestion }> = [];
  for (const name of names) {
    if (!name.startsWith(QUESTION_PREFIX) || !name.endsWith(".json")) continue;
    const path = join(boardDir(), name);
    const question = read<BoardQuestion>(path);
    if (!question) continue;
    out.push({ id: question.id, path, question });
  }
  return out.sort((left, right) => left.question.createdAt.localeCompare(right.question.createdAt));
}

/**
 * Writes the first answer only: a later answer never replaces it. `by` names
 * the session that answered, and the asker ignores an answer from any other.
 */
export function answer(id: string, choice: BoardChoice, by: string): "written" | "taken" | "failed" {
  const path = join(boardDir(), `${ANSWER_PREFIX}${id}.json`);
  try {
    writeFileSync(path, `${JSON.stringify({ v: 1, id, choice, by, at: new Date().toISOString() })}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    return "written";
  } catch (error) {
    return (error as { code?: string }).code === "EEXIST" ? "taken" : "failed";
  }
}

/** True while a question is still inside the answer window. */
export function answerable(question: Pick<BoardQuestion, "createdAt">, ttlMs: number, now = Date.now()): boolean {
  const created = Date.parse(question.createdAt);
  return Number.isFinite(created) && created + ttlMs > now;
}

/** Removes every trace of one question. Safe to call more than once. */
export function withdraw(id: string): void {
  try {
    const dir = boardDir();
    for (const prefix of [QUESTION_PREFIX, ANSWER_PREFIX]) {
      rmSync(join(dir, `${prefix}${id}.json`), { force: true });
    }
  } catch {}
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface WaitOptions {
  timeoutMs: number;
  /** The session whose answer counts; any other answer is ignored. */
  to: string;
  signal?: AbortSignal;
  pollMs?: number;
}

/**
 * Waits for the named session to answer. Undefined means nobody did (or the
 * caller gave up): the ask then fails closed, exactly like a prompt that
 * cannot be shown.
 */
export async function waitForAnswer(id: string, options: WaitOptions): Promise<BoardChoice | undefined> {
  const deadline = Date.now() + options.timeoutMs;
  const answerPath = join(boardDir(), `${ANSWER_PREFIX}${id}.json`);
  const poll = options.pollMs ?? POLL_MS;
  while (Date.now() < deadline) {
    if (options.signal?.aborted === true) break;
    if (existsSync(answerPath)) {
      const stored = read<{ choice?: BoardChoice; by?: string }>(answerPath);
      if (stored?.by === options.to && (stored.choice === "allow" || stored.choice === "deny")) {
        withdraw(id);
        return stored.choice;
      }
    }
    await sleep(poll);
  }
  withdraw(id);
  return undefined;
}

/**
 * Removes questions and answers older than `olderThanMs`. This is a resource
 * guard, not a judgement: a question that is swept simply stops being offered.
 */
export function sweep(olderThanMs: number): number {
  const dir = boardDir();
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  const now = Date.now();
  for (const name of names) {
    if (name === "tmp") {
      try {
        for (const entry of readdirSync(join(dir, "tmp"))) {
          const path = join(dir, "tmp", entry);
          if (now - statSync(path).mtimeMs > olderThanMs) {
            rmSync(path, { force: true });
            removed += 1;
          }
        }
      } catch {}
      continue;
    }
    const ours = [QUESTION_PREFIX, ANSWER_PREFIX].some((prefix) => name.startsWith(prefix));
    if (!ours || !name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs > olderThanMs) {
        rmSync(path, { force: true });
        removed += 1;
      }
    } catch {}
  }
  return removed;
}
