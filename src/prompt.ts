/** Confirmation prompt built from pi-tui components. */

import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, Key, matchesKey, Spacer, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { publish, waitForAnswer, withdraw } from "./board";

export type Choice = "allow" | "deny" | "stop";

export type Outcome = { block: false } | { block: true; reason: string };

const KEYS: Record<string, Choice> = {
  y: "allow",
  Y: "allow",
  n: "deny",
  N: "deny",
  s: "stop",
  S: "stop",
};

const TOGGLE_KEYS = new Set(["o", "O", "\u000f"]);
/** Enter accepts, matching the usual convention for confirmation prompts. */
const ENTER_KEYS = new Set(["\r", "\n"]);
const VIEWPORT_ROWS = 12;
const EXPANDED_ROWS = 40;

export function chooseFromKey(key: string): Choice | undefined {
  return KEYS[key];
}

export interface PromptComponent {
  render(width: number): readonly string[];
  handleInput(data: string): void;
  invalidate(): void;
}

type Done = (value: unknown) => void;

export interface CustomPromptOptions {
  blocked?: { kind: string; message: string };
}

export type CustomPrompt = (
  factory: (tui: unknown, theme: unknown, keybindings: unknown, done: Done) => PromptComponent,
  options?: CustomPromptOptions,
) => Promise<unknown>;

export type SelectPrompt = (
  title: string,
  options: string[],
  dialog?: { signal?: AbortSignal },
) => Promise<string | undefined>;

interface Theme {
  fg?: (name: string, text: string) => string;
  bold?: (text: string) => string;
}

const RAW_FG: Record<string, string> = { error: "91", warning: "93", dim: "90" };

/** Theme colors, falling back to raw ANSI when the theme returns text unchanged. */
function paint(theme: unknown) {
  const api = (theme ?? {}) as Theme;

  const fg = (name: string, text: string): string => {
    const themed = typeof api.fg === "function" ? api.fg(name, text) : undefined;
    if (themed && themed !== text) return themed;
    const code = RAW_FG[name];
    return code ? `\u001b[${code}m${text}\u001b[39m` : text;
  };

  const bold = (text: string): string => {
    const themed = typeof api.bold === "function" ? api.bold(text) : undefined;
    return themed && themed !== text ? themed : `\u001b[1m${text}\u001b[22m`;
  };

  return { fg, bold };
}

function numberedRows(command: string, textWidth: number, dim: (text: string) => string) {
  const logical = command.split("\n");
  const numberWidth = Math.max(2, String(logical.length).length);
  const rows: string[] = [];
  for (const [index, line] of logical.entries()) {
    const label = dim(String(index + 1).padStart(numberWidth));
    const wrapped = wrapTextWithAnsi(line, Math.max(4, textWidth - numberWidth - 1));
    for (const chunk of wrapped.length > 0 ? wrapped : [""]) rows.push(`${label} ${chunk}`);
  }
  return rows;
}

function rule(width: number, label: string, dim: (text: string) => string): string {
  const clipped = truncateToWidth(label, width);
  const used = width - clipped.length;
  return dim(`${"─".repeat(Math.max(0, used))}${clipped}`);
}

function createPromptComponent(
  command: string,
  reason: string,
  title: string,
  rules: string[],
  source: PromptRequest["source"],
  theme: unknown,
  tui: unknown,
  done: Done,
): PromptComponent {
  const { fg, bold } = paint(theme);
  const dim = (text: string) => fg("dim", text);

  let expanded = false;
  let scroll = 0;

  const container = new Container();
  const hint = new Text("", 0, 0);
  const topBorder = new Text("", 0, 0);
  const body = new Text("", 1, 0);
  const bottomBorder = new Text("", 0, 0);

  container.addChild(new DynamicBorder((text: string) => fg("error", text)));
  container.addChild(new Text(fg("error", bold(`pi-permission · ${title}`)), 1, 0));
  container.addChild(new Spacer(1));
  container.addChild(new Text(fg("warning", `Reason: ${reason}`), 1, 0));
  if (source !== undefined) {
    const where = [source.session, source.cwd, source.mode, source.label].filter((part) => part && part !== "").join(" · ");
    container.addChild(new Text(fg("dim", `From: ${where}`), 1, 0));
  }
  if (rules.length > 0) container.addChild(new Text(fg("dim", `Rules: ${rules.join(", ")}`), 1, 0));
  container.addChild(new Spacer(1));
  container.addChild(topBorder);
  container.addChild(body);
  container.addChild(bottomBorder);
  container.addChild(new Spacer(1));
  container.addChild(new Text(" Allow execution?", 0, 0));
  container.addChild(new Spacer(1));
  container.addChild(hint);
  container.addChild(new DynamicBorder((text: string) => fg("error", text)));

  const requestRender = () => (tui as { requestRender?: () => void } | undefined)?.requestRender?.();
  const terminalWidth = () => {
    const columns = (tui as { terminal?: { columns?: number } } | undefined)?.terminal?.columns;
    return typeof columns === "number" && columns > 0 ? columns : 80;
  };

  return {
    render(width: number): readonly string[] {
      const w = Math.max(28, width || terminalWidth());
      const inner = Math.max(10, w - 4);
      const rows = numberedRows(command, inner, dim);
      const viewport = expanded ? EXPANDED_ROWS : VIEWPORT_ROWS;
      const maxScroll = Math.max(0, rows.length - viewport);
      if (scroll > maxScroll) scroll = maxScroll;

      const visible = rows.slice(scroll, scroll + viewport);
      const above = scroll;
      const below = rows.length - scroll - visible.length;

      const toggle = expanded ? "o collapse" : "o expand";
      const variants = [
        `y/Enter allow · n deny · s stop · esc cancel${maxScroll > 0 ? " · j/k scroll" : ""} · ${toggle}`,
        `y/Enter allow · n deny · s stop · esc${maxScroll > 0 ? " · j/k" : ""} · ${toggle}`,
        `y/Enter · n · s${maxScroll > 0 ? " · j/k" : ""} · esc · ${toggle}`,
      ];
      const keyHint = variants.find((candidate) => candidate.length <= w - 2) ?? variants[variants.length - 1];
      hint.setText(dim(` ${keyHint}`));

      topBorder.setText(rule(w, above > 0 ? ` ↑ ${above} more ` : "", dim));
      body.setText(visible.join("\n"));
      bottomBorder.setText(rule(w, below > 0 ? ` ↓ ${below} more ` : "", dim));

      return container.render(w);
    },

    handleInput(data: string): void {
      if (TOGGLE_KEYS.has(data)) {
        expanded = !expanded;
        scroll = 0;
        requestRender();
        return;
      }
      if (matchesKey(data, Key.up) || data === "k") {
        if (scroll > 0) {
          scroll -= 1;
          requestRender();
        }
        return;
      }
      if (matchesKey(data, Key.down) || data === "j") {
        scroll += 1;
        requestRender();
        return;
      }
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
        done("deny");
        return;
      }
      if (ENTER_KEYS.has(data) || matchesKey(data, Key.enter)) {
        done("allow");
        return;
      }
      const choice = chooseFromKey(data);
      if (choice) done(choice);
    },

    invalidate(): void {
      container.invalidate();
    },
  };
}

const OPTIONS = ["Allow once", "Deny", "Deny and stop"];
const CHOICES: Choice[] = ["allow", "deny", "stop"];

/**
 * How long an ask waits for another session to answer it. This bounds the
 * waiting, it does not decide anything: expiry is a block, never an allow.
 */
const BOARD_TTL_MS = 90_000;

export interface PromptRequest {
  command: string;
  reason: string;
  /** Heading line; defaults to "Dangerous command". */
  title?: string;
  /** Rule ids that produced the decision, shown so the config entry is visible. */
  rules?: string[];
  hasUI: boolean;
  /** Who is asking, so another session can show where the question came from. */
  from?: { session: string; cwd: string; mode: string; label?: string };
  /** Shown when this session is answering a question that came from elsewhere. */
  source?: { session: string; cwd: string; mode: string; label?: string };
  /** False for a question that came from the board: it is answered, not re-published. */
  publish?: boolean;
  /** Overrides BOARD_TTL_MS; tests use short values. */
  boardTimeoutMs?: number;
  /** Cancels the wait (the turn was aborted). */
  signal?: AbortSignal;
  custom?: CustomPrompt;
  select?: SelectPrompt;
  abort: () => void;
}

function resolveChoice(choice: Choice | undefined, request: PromptRequest): Outcome {
  const { command, reason } = request;
  if (choice === "allow") return { block: false };
  if (choice === "stop") {
    request.abort();
    return { block: true, reason: `pi-permission: denied and stopped (${reason})` };
  }
  return { block: true, reason: `pi-permission: denied (${reason}). Ask the user instead of retrying.` };
}

type LocalPrompt = { choice: Promise<Choice | undefined>; cancel: () => void };

/** A one-line description of where a question came from. */
function sourceLine(source: PromptRequest["source"]): string {
  if (source === undefined) return "";
  const where = [source.session, source.cwd, source.mode, source.label]
    .filter((part) => part !== undefined && part !== "")
    .join(" · ");
  return where === "" ? "" : `From: ${where}\n`;
}

/** Shows the question in this session, or returns undefined when it cannot. */
export function showLocal(request: PromptRequest, rules: string[]): LocalPrompt | undefined {
  const { command, reason } = request;
  const title = request.title ?? "Dangerous command";

  if (request.custom) {
    let close: ((choice: Choice) => void) | undefined;
    const choice = request.custom(
      (tui, theme, _keybindings, done) => {
        close = done;
        return createPromptComponent(command, reason, title, rules, request.source, theme, tui, done);
      },
      { blocked: { kind: "permission", message: `pi-permission: ${reason}` } },
    ) as Promise<Choice | undefined>;
    return { choice, cancel: () => close?.("deny") };
  }

  if (request.select) {
    const controller = new AbortController();
    const body = command.replace(/\n/g, "\n    ");
    const rulesLine = rules.length > 0 ? `\nRules: ${rules.join(", ")}` : "";
    const picked = request
      .select(
        `pi-permission: ${reason}${rulesLine}\n\n    ${sourceLine(request.source).replace(/\n/g, "\n    ")}${body}`,
        [...OPTIONS],
        { signal: controller.signal },
      )
      .catch(() => undefined);
    const choice = picked.then((value) => {
      const index = OPTIONS.indexOf(value ?? "");
      return index >= 0 ? CHOICES[index] : undefined;
    });
    return { choice, cancel: () => controller.abort() };
  }

  return undefined;
}

export async function ask(request: PromptRequest): Promise<Outcome> {
  const { command, reason } = request;
  const rules = request.rules ?? [];
  const local = request.hasUI ? showLocal(request, rules) : undefined;

  // The question goes on the board whenever the ask has an identity, so any
  // session that can show a prompt may answer it. A question that arrived from
  // the board is answered here and not published again.
  const question =
    request.publish === false || request.from === undefined
      ? undefined
      : publish({
          command,
          title: request.title ?? "Dangerous command",
          reason,
          rules,
          from: request.from,
        });

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  request.signal?.addEventListener("abort", onAbort, { once: true });
  const remote = question
    ? waitForAnswer(question.id, {
        timeoutMs: request.boardTimeoutMs ?? BOARD_TTL_MS,
        signal: controller.signal,
      })
    : undefined;

  let winner: { from: "local" | "board"; choice: Choice | undefined } | undefined;
  if (local && remote) {
    winner = await Promise.race([
      local.choice.then((choice) => ({ from: "local" as const, choice })),
      remote.then((choice) => ({ from: "board" as const, choice })),
    ]);
    if (winner.from === "local") {
      controller.abort();
      if (question) withdraw(question.id);
    } else {
      local.cancel();
    }
  } else if (local) {
    winner = { from: "local", choice: await local.choice };
  } else if (remote) {
    winner = { from: "board", choice: await remote };
  }

  request.signal?.removeEventListener("abort", onAbort);

  if (!winner) {
    return { block: true, reason: `pi-permission (no UI to confirm): ${reason}. Ask the user to run it.` };
  }

  if (winner.choice === undefined) {
    const where = request.from ? ` Session ${request.from.session} in ${request.from.cwd}.` : "";
    return {
      block: true,
      reason: `pi-permission: nobody answered this ask.${where} ${reason}. Ask the user instead of retrying.`,
    };
  }

  return resolveChoice(winner.choice, request);
}
