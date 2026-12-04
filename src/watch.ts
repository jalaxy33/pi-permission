/**
 * A session that can show a prompt offers questions other sessions published.
 *
 * Every watcher offers each pending question, so a session nobody is looking at
 * cannot take a question away from one that has a person in front of it. First
 * answer wins; the asker withdraws the question, and every watcher closes the
 * prompt it still has open. The watcher decides nothing: the choice it reports
 * is the human's.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { answer, boardDir, questions, sweep, type BoardChoice, type BoardQuestion } from "./board";

export interface WatchHandle {
  choice: Promise<BoardChoice | undefined>;
  cancel: () => void;
}

export interface WatchOptions {
  /** This session; its own questions are never offered. */
  sessionId: string;
  /** Shows a question from another session. Undefined means it cannot right now. */
  show: (question: BoardQuestion) => WatchHandle | undefined;
  /** False while the session is busy and should not open a dialog. */
  canShow?: () => boolean;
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

/** Resolves when the question is answered or withdrawn by someone else. */
async function settled(id: string, pollMs: number): Promise<void> {
  const question = join(boardDir(), `q-${id}.json`);
  const answered = join(boardDir(), `a-${id}.json`);
  while (existsSync(question) && !existsSync(answered)) await sleep(pollMs);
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

      if (options.canShow?.() !== false) {
        for (const pending of questions()) {
          if (stopped) return;
          if (pending.question.from.session === options.sessionId) continue;
          if (showing.has(pending.id)) continue;

          const handle = options.show(pending.question);
          if (!handle) continue;

          showing.add(pending.id);
          const choice = await Promise.race([handle.choice, settled(pending.id, poll).then(() => undefined)]);
          showing.delete(pending.id);

          if (choice === undefined) {
            handle.cancel();
            continue;
          }
          // The asker may have answered locally while this prompt was open.
          if (existsSync(join(boardDir(), `q-${pending.id}.json`))) answer(pending.id, choice);
        }
      }

      await sleep(poll);
    }
  })();

  return () => {
    stopped = true;
  };
}
