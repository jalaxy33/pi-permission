/** Confirmation prompt built from pi-tui components. */

import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, Key, matchesKey, Spacer, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { publish, waitForAnswer } from "./board";
import { DEFAULT_ASK_TIMEOUT_MS } from "./config";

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
  request: ShowRequest,
  theme: unknown,
  tui: unknown,
  done: Done,
): PromptComponent {
  const { command, reason } = request;
  const title = request.title ?? "Confirm command";
  const rules = request.rules ?? [];
  const source = request.source;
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
  const reasonLine = new Text("", 1, 0);
  container.addChild(reasonLine);
  if (source !== undefined) {
    const where = [source.session, source.cwd, source.mode].filter((part) => part && part !== "").join(" · ");
    container.addChild(new Text(fg("dim", `From: ${where}`), 1, 0));
  }
  if (rules.length > 0) container.addChild(new Text(fg("dim", `Rules: ${rules.join(", ")}`), 1, 0));
  container.addChild(new Spacer(1));
  container.addChild(topBorder);
  container.addChild(body);
  container.addChild(bottomBorder);
  container.addChild(new Spacer(1));
  container.addChild(new Text(" Allow execution?", 0, 0));
  if (request.expiry) container.addChild(new Text(fg("dim", ` ${request.expiry.notice}`), 0, 0));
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
      // Long path lists must not push the command and consent controls off screen.
      const reasons = wrapTextWithAnsi(`Reason: ${reason}`, inner);
      reasonLine.setText(fg("warning", reasons.length > 2 ? "Reason: see details below" : `Reason: ${reason}`));
      if (reasons.length > 2) rows.push("", ...reasons.map(dim));
      if (request.detail) {
        rows.push(dim("Details:"));
        for (const line of request.detail.split("\n")) rows.push(...wrapTextWithAnsi(line, inner).map(dim));
      }
      const viewport = expanded ? EXPANDED_ROWS : VIEWPORT_ROWS;
      const maxScroll = Math.max(0, rows.length - viewport);
      if (scroll > maxScroll) scroll = maxScroll;

      const visible = rows.slice(scroll, scroll + viewport);
      const above = scroll;
      const below = rows.length - scroll - visible.length;

      const toggle = expanded ? "o collapse" : "o expand";
      const keys = source === undefined
        ? "y/Enter allow · n deny · s stop · esc"
        : "y/Enter allow · n deny · esc";
      const compact = source === undefined ? "y/Enter · n · s" : "y/Enter · n";
      const variants = [
        `${keys} cancel${maxScroll > 0 ? " · j/k scroll" : ""} · ${toggle}`,
        `${keys}${maxScroll > 0 ? " · j/k" : ""} · ${toggle}`,
        `${compact}${maxScroll > 0 ? " · j/k" : ""} · esc · ${toggle}`,
      ];
      const keyHint = variants.find((candidate) => candidate.length <= w - 2) ?? variants[variants.length - 1];
      hint.setText(dim(` ${keyHint}`));

      topBorder.setText(rule(w, above > 0 ? ` ↑ ${above} more ` : "", dim));
      body.setText(visible.join("\n"));
      bottomBorder.setText(rule(w, below > 0 ? ` ↓ ${below} more ` : "", dim));

      return container.render(w);
    },

    handleInput(data: string): void {
      request.expiry?.keepOpen?.();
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
      if (choice === "stop" && source !== undefined) return;
      if (choice) done(choice);
    },

    invalidate(): void {
      container.invalidate();
    },
  };
}

const OPTIONS = ["Allow once", "Deny", "Deny and stop"];
const CHOICES: Choice[] = ["allow", "deny", "stop"];
const FORWARDED_OPTIONS = ["Allow once", "Deny"];
const FORWARDED_CHOICES: Choice[] = ["allow", "deny"];

/** What a prompt needs. A question that named another session carries a source. */
export interface ShowRequest {
  command: string;
  reason: string;
  /** Heading line; defaults to "Confirm command". */
  title?: string;
  /** Rule ids that produced the decision, shown so the config entry is visible. */
  rules?: string[];
  /** Recognized targets and any script preview. */
  detail?: string;
  /** Set when this session is answering a question that named it. */
  source?: { session: string; cwd: string; mode: string };
  /** Set for a local prompt that expires; the answering session's prompt has none. */
  expiry?: { notice: string; onMount: () => void; keepOpen: () => void };
  custom?: CustomPrompt;
  select?: SelectPrompt;
}

export interface PromptRequest extends ShowRequest {
  hasUI: boolean;
  /** Who is asking, so the answering session can show where it came from. */
  from?: { session: string; cwd: string; mode: string };
  /** The session that may answer this ask; undefined when it stays here. */
  to?: string;
  /** The configured confirmation window. */
  askTimeoutMs?: number;
  /** Overrides the configured window for a delivered ask; tests use short values. */
  boardTimeoutMs?: number;
  /** Overrides the configured window for a local prompt; tests use short values. */
  localTimeoutMs?: number;
  /** Cancels the wait (the turn was aborted). */
  signal?: AbortSignal;
  abort: () => void;
}

export type Route = { kind: "local" } | { kind: "deliver"; to: string };

/** Where an ask is answered: here, or in the session it names. */
export function routeAsk(input: { to?: string; ownSession?: string }): Route {
  const to = input.to?.trim() ?? "";
  if (to === "" || to === (input.ownSession ?? "")) return { kind: "local" };
  return { kind: "deliver", to };
}

function resolveChoice(choice: Choice | undefined, request: PromptRequest): Outcome {
  const { reason } = request;
  if (choice === "allow") return { block: false };
  if (choice === "stop") {
    request.abort();
    return { block: true, reason: `pi-permission: denied and stopped (${reason})` };
  }
  return { block: true, reason: `pi-permission: denied (${reason}). Ask the user instead of retrying.` };
}

type LocalPrompt = { choice: Promise<Choice | undefined>; cancel: () => void };

/** A one-line description of where a question came from. */
function sourceLine(source: ShowRequest["source"]): string {
  if (source === undefined) return "";
  const where = [source.session, source.cwd, source.mode]
    .filter((part) => part !== undefined && part !== "")
    .join(" · ");
  return where === "" ? "" : `From: ${where}\n`;
}

/** Shows the question in this session, or returns undefined when it cannot. */
export function showLocal(request: ShowRequest): LocalPrompt | undefined {
  const { command, reason } = request;
  const rules = request.rules ?? [];

  if (request.custom) {
    let close: ((choice: Choice) => void) | undefined;
    let settled = false;
    let settle: ((choice: Choice | undefined) => void) | undefined;
    const choice = new Promise<Choice | undefined>((resolve) => {
      settle = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
    });
    void (
      request.custom(
        (tui, theme, _keybindings, done) => {
          close = done;
          request.expiry?.onMount?.();
          if (settled) done("deny");
          return createPromptComponent(request, theme, tui, done);
        },
        { blocked: { kind: "permission", message: `pi-permission: ${reason}` } },
      ) as Promise<Choice | undefined>
    ).then(
      (value) => settle?.(value),
      () => settle?.(undefined),
    );
    return {
      choice,
      cancel: () => {
        close?.("deny");
        settle?.("deny");
      },
    };
  }

  if (request.select) {
    const controller = new AbortController();
    const options = request.source === undefined ? OPTIONS : FORWARDED_OPTIONS;
    const choices = request.source === undefined ? CHOICES : FORWARDED_CHOICES;
    const body = command.replace(/\n/g, "\n    ");
    const rulesLine = rules.length > 0 ? `\nRules: ${rules.join(", ")}` : "";
    const detailBlock =
      request.detail === undefined || request.detail === ""
        ? ""
        : `\n\n    ${request.detail.replace(/\n/g, "\n    ")}`;
    const picked = request
      .select(
        `pi-permission: ${reason}${rulesLine}\n\n    ${sourceLine(request.source).replace(/\n/g, "\n    ")}${body}${detailBlock}`,
        [...options],
        { signal: controller.signal },
      )
      .catch(() => undefined);
    const choice = picked.then((value) => {
      const index = options.indexOf(value ?? "");
      return index >= 0 ? choices[index] : undefined;
    });
    return { choice, cancel: () => controller.abort() };
  }

  return undefined;
}

export function timeoutText(ms: number): string {
  const minutes = ms % 60_000 === 0;
  const unit = ms < 1000 ? "millisecond" : minutes ? "minute" : "second";
  const value = ms < 1000 ? ms : ms / (minutes ? 60_000 : 1000);
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

function confirmationFailure(command: string, reason: string, detail: string): Outcome {
  return {
    block: true,
    reason: `pi-permission: confirmation failed: ${detail} for \`${command}\` (${reason}). The operation was not performed. Ask the user instead of retrying.`,
  };
}

export async function ask(request: PromptRequest): Promise<Outcome> {
  const { command, reason, title } = request;
  const rules = request.rules ?? [];
  const aborted = () => request.signal?.aborted === true;
  const route = routeAsk({ to: request.to, ownSession: request.from?.session });
  const configured = request.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;

  if (route.kind === "deliver") {
    const from = request.from ?? { session: "", cwd: "", mode: "" };
    const question = publish({
      to: route.to,
      from,
      command,
      title: title ?? "Confirm command",
      reason,
      rules,
      detail: request.detail,
    });
    if (!question) {
      return {
        block: true,
        reason: `pi-permission: could not write the ask board (${reason}). The operation was not performed. Ask the user instead of retrying.`,
      };
    }
    const choice = await waitForAnswer(question.id, {
      timeoutMs: request.boardTimeoutMs ?? configured,
      to: route.to,
      signal: request.signal,
    });
    if (choice === undefined) {
      if (aborted()) {
        return { block: true, reason: `pi-permission: aborted (${reason}).` };
      }
      return {
        block: true,
        reason: `pi-permission: nobody answered this ask. Session ${route.to}. ${reason}. Ask the user instead of retrying.`,
      };
    }
    return resolveChoice(choice, request);
  }

  if (aborted()) {
    return { block: true, reason: `pi-permission: aborted (${reason}).` };
  }

  const timeoutMs = request.localTimeoutMs ?? configured;
  // Never depend on the UI mounting or acknowledging cancellation to settle the gate.
  const interrupted = Promise.withResolvers<undefined>();
  let finished = false;
  let settledBy: "timeout" | "abort" | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const keepOpen = () => {
    if (finished || settledBy !== undefined) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      if (finished || settledBy !== undefined) return;
      settledBy = "timeout";
      interrupted.resolve(undefined);
    }, timeoutMs);
  };
  const expiry = request.custom
    ? {
        notice: `No input for ${timeoutText(timeoutMs)} fails; any key restarts it.`,
        onMount: keepOpen,
        keepOpen,
      }
    : undefined;
  const local = request.hasUI ? showLocal({ ...request, expiry }) : undefined;
  if (!local) {
    return { block: true, reason: `pi-permission (no UI to confirm): ${reason}. Ask the user to run it.` };
  }
  keepOpen();
  const onAbort = () => {
    settledBy = "abort";
    interrupted.resolve(undefined);
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });
  if (aborted()) onAbort();
  let choice: Choice | undefined;
  try {
    choice = await Promise.race([local.choice, interrupted.promise]);
  } finally {
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    request.signal?.removeEventListener("abort", onAbort);
    if (settledBy) local.cancel();
  }
  if (aborted()) {
    return { block: true, reason: `pi-permission: aborted (${reason}).` };
  }
  if (settledBy === "timeout") {
    return confirmationFailure(command, reason, `no answer within ${timeoutText(timeoutMs)}`);
  }
  if (choice === undefined) {
    return confirmationFailure(command, reason, "the prompt did not complete");
  }
  return resolveChoice(choice, request);
}
