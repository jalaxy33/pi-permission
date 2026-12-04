/**
 * A fake session with a UI: polls the board, claims one question, answers
 * `allow`, and records each claim so a test can prove only one watcher claims.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { answer, boardDir, claim, questions } from "../../src/board.ts";

const label = process.env.BOARD_LABEL ?? "responder";
const deadline = Date.now() + Number(process.env.BOARD_TTL_MS ?? 15_000);

while (Date.now() < deadline) {
  for (const pending of questions()) {
    const question = claim(pending.path);
    if (!question) continue;
    appendFileSync(join(boardDir(), "claims.log"), `${label} ${question.id}\n`);
    answer(question.id, "allow");
  }
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.BOARD_POLL_MS ?? 20)));
}
