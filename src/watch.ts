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

/** True once the named session has answered. */
function answeredBy(id: string, sessionId: string): boolean {
  try {
    const stored = JSON.parse(readFileSync(join(boardDir(), `a-${id}.json`), "utf8")) as { by?: string };
    return stored.by === sessionId;
  } catch {
    return false;
  }
}

export function startWatch(options: WatchOptions): () => void {
  let nextSweep = Date.now() + SWEEP_EVERY_MS;
  let current: { handle: WatchHandle; pending: () => boolean } | undefined;

  function cancel() {
    const dialog = current;
    current = undefined;
    dialog?.handle.cancel();
  }

  function poll() {
    if (Date.now() >= nextSweep) {
      sweep(options.sweepAfterMs ?? DEFAULT_SWEEP_MS);
      nextSweep = Date.now() + SWEEP_EVERY_MS;
    }
    if (current?.pending()) return;
    if (current) cancel();

    for (const { id, path, question } of questions()) {
      if (question.to !== options.sessionId) continue;
      const ttl = options.ttlMs?.() ?? DEFAULT_ASK_TIMEOUT_MS;
      const pending = () => answerable(question, ttl) && existsSync(path) && !answeredBy(id, options.sessionId);
      if (!pending()) continue;
      const handle = options.show(question);
      if (!handle) continue;

      const dialog = { handle, pending };
      current = dialog;
      const finish = (choice?: Choice) => {
        // A closed UI may still resolve after withdrawal, expiry or reload.
        if (current !== dialog) return;
        if (!pending() || (choice !== "allow" && choice !== "deny")) return cancel();
        current = undefined;
        if (answer(id, choice, options.sessionId) === "failed") {
          options.notify?.("pi-permission: could not deliver the answer");
        }
      };
      void handle.choice.then(finish, () => finish());
      return;
    }
  }

  poll();
  const timer = setInterval(poll, options.pollMs ?? DEFAULT_POLL_MS);
  return () => {
    clearInterval(timer);
    cancel();
  };
}
