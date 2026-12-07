/**
 * A session that can show a prompt answers the questions addressed to it.
 *
 * Every watcher offers only questions whose `to` names its own session, so a
 * question never reaches a session that was not named. The watcher decides
 * nothing: the choice it reports is the human's.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { answer, answerable, boardDir, questions, sweep, type BoardQuestion } from "./board";
import { DEFAULT_ASK_TIMEOUT_MS } from "./config";
import type { Choice } from "./prompt";

export interface WatchHandle {
  choice: Promise<Choice | undefined>;
  cancel: () => void;
}

export interface WatchOptions {
  /** This session; only questions that name it are offered. */
  sessionId: string;
  /** Shows a question addressed to this session. Undefined means it cannot right now. */
  show: (question: BoardQuestion) => WatchHandle | undefined;
  /** Reports an answer that could not be written. */
  notify?: (message: string) => void;
  /** The answer window, read per question so a config reload takes effect. */
  ttlMs?: () => number;
  pollMs?: number;
  /** Removes questions older than this; resource guard only. */
  sweepAfterMs?: number;
}

const DEFAULT_POLL_MS = 100;
const DEFAULT_SWEEP_MS = 10 * 60_000;
const SWEEP_EVERY_MS = 60_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True once the named session has answered. */
function answeredBy(id: string, sessionId: string): boolean {
  try {
    const stored = JSON.parse(readFileSync(join(boardDir(), `a-${id}.json`), "utf8")) as { by?: string };
    return stored.by === sessionId;
  } catch {
    return false;
  }
}

/** Resolves when the question is answered by this session or withdrawn. */
async function settled(id: string, sessionId: string, pollMs: number): Promise<void> {
  const question = join(boardDir(), `q-${id}.json`);
  while (existsSync(question)) {
    if (answeredBy(id, sessionId)) return;
    await sleep(pollMs);
  }
}

export function startWatch(options: WatchOptions): () => void {
  let stopped = false;
  const poll = options.pollMs ?? DEFAULT_POLL_MS;
  const showing = new Set<string>();
  let nextSweep = Date.now() + SWEEP_EVERY_MS;

  void (async () => {
    while (!stopped) {
      if (Date.now() >= nextSweep) {
        sweep(options.sweepAfterMs ?? DEFAULT_SWEEP_MS);
        nextSweep = Date.now() + SWEEP_EVERY_MS;
      }

      for (const pending of questions()) {
        if (stopped) return;
        if (pending.question.to !== options.sessionId) continue;
        if (!answerable(pending.question, options.ttlMs?.() ?? DEFAULT_ASK_TIMEOUT_MS)) continue;
        if (showing.has(pending.id)) continue;

        const handle = options.show(pending.question);
        if (!handle) continue;

        showing.add(pending.id);
        const choice = await Promise.race([handle.choice, settled(pending.id, options.sessionId, poll).then(() => undefined)]);
        showing.delete(pending.id);

        if (choice === undefined) {
          handle.cancel();
          continue;
        }
        if (choice !== "allow" && choice !== "deny") {
          handle.cancel();
          continue;
        }
        // The asker may have withdrawn while this prompt was open.
        if (existsSync(join(boardDir(), `q-${pending.id}.json`))) {
          if (answer(pending.id, choice, options.sessionId) === "failed") {
            options.notify?.("pi-permission: could not deliver the answer");
          }
        }
      }

      await sleep(poll);
    }
  })();

  return () => {
    stopped = true;
  };
}
