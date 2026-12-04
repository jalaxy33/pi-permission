/** A fake session with a UI: offers every pending question and answers allow. */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { answer, boardDir, questions } from "../../src/board.ts";

const label = process.env.BOARD_LABEL ?? "responder";
const deadline = Date.now() + Number(process.env.BOARD_TTL_MS ?? 15_000);
const answered = new Set<string>();

while (Date.now() < deadline) {
  for (const pending of questions()) {
    if (answered.has(pending.id)) continue;
    answered.add(pending.id);
    appendFileSync(join(boardDir(), "answers.log"), `${label} ${pending.id}\n`);
    answer(pending.id, "allow");
  }
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.BOARD_POLL_MS ?? 20)));
}
