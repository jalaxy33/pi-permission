/** A fake session with a UI: offers the questions that name it and answers allow. */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { answer, boardDir, questions } from "../../src/board.ts";

const session = process.env.BOARD_SESSION ?? "responder";
const label = process.env.BOARD_LABEL ?? session;
const deadline = Date.now() + Number(process.env.BOARD_TTL_MS ?? 15_000);
const answered = new Set<string>();

while (Date.now() < deadline) {
  for (const pending of questions()) {
    if (pending.question.to !== session) continue;
    if (answered.has(pending.id)) continue;
    answered.add(pending.id);
    appendFileSync(join(boardDir(), "answers.log"), `${label} ${pending.id}\n`);
    answer(pending.id, "allow", session);
  }
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.BOARD_POLL_MS ?? 20)));
}
