/** Confirmation prompt built from pi-tui components, plus per-session grants. */

import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Container, Key, matchesKey, Spacer, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export type Choice = "allow" | "allow-session" | "deny" | "stop";

export type Outcome = { block: false } | { block: true; reason: string };

const KEYS: Record<string, Choice> = {
  y: "allow",
  Y: "allow",
  a: "allow-session",
  A: "allow-session",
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
  render(width: number): string[];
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

export type SelectPrompt = (title: string, options: string[]) => Promise<string | undefined>;

export class SessionGrants {
  private granted = new Set<string>();

  has(command: string): boolean {
    return this.granted.has(command);
  }

  add(command: string): void {
    this.granted.add(command);
  }

  clear(): void {
    this.granted.clear();
  }

  get size(): number {
    return this.granted.size;
  }
}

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
  canRemember: boolean,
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
    render(width: number): string[] {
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
      const session = canRemember ? " · a session" : "";
      const variants = [
        `y/Enter allow${session} · n deny · s stop · esc cancel${maxScroll > 0 ? " · j/k scroll" : ""} · ${toggle}`,
        `y/Enter allow${session} · n deny · s stop · esc${maxScroll > 0 ? " · j/k" : ""} · ${toggle}`,
        `y/Enter${canRemember ? " · a" : ""} · n · s${maxScroll > 0 ? " · j/k" : ""} · esc · ${toggle}`,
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

/**
 * "Allow for this session" only appears when there is a key to remember.
 * A decision without a subject cannot be remembered, and offering the choice
 * would silently allow once instead.
 */
function optionsFor(canRemember: boolean): { labels: string[]; choices: Choice[] } {
  return canRemember
    ? { labels: ["Allow once", "Allow for this session", "Deny", "Deny and stop"], choices: ["allow", "allow-session", "deny", "stop"] }
    : { labels: ["Allow once", "Deny", "Deny and stop"], choices: ["allow", "deny", "stop"] };
}

export interface PromptRequest {
  command: string;
  reason: string;
  /** Heading line; defaults to "Dangerous command". */
  title?: string;
  hasUI: boolean;
  grants: SessionGrants;
  /** Session grant keys; defaults to the command string. */
  grantKeys?: string[];
  custom?: CustomPrompt;
  select?: SelectPrompt;
  abort: () => void;
}

function resolveChoice(choice: Choice | undefined, request: PromptRequest): Outcome {
  const { command, reason } = request;
  if (choice === "allow") return { block: false };
  if (choice === "allow-session") {
    const keys = request.grantKeys ?? [command];
    for (const key of keys) request.grants.add(key);
    return { block: false };
  }
  if (choice === "stop") {
    request.abort();
    return { block: true, reason: `pi-permission: denied and stopped (${reason})` };
  }
  return { block: true, reason: `pi-permission: denied (${reason}). Ask the user instead of retrying.` };
}

export async function ask(request: PromptRequest): Promise<Outcome> {
  const { command, reason } = request;

  if (!request.hasUI) {
    return { block: true, reason: `pi-permission (no UI to confirm): ${reason}. Ask the user to run it.` };
  }

  const canRemember = (request.grantKeys ?? [command]).length > 0;

  if (request.custom) {
    const choice = (await request.custom(
      (tui, theme, _keybindings, done) =>
        createPromptComponent(command, reason, request.title ?? "Dangerous command", canRemember, theme, tui, done),
      { blocked: { kind: "permission", message: `pi-permission: ${reason}` } },
    )) as Choice | undefined;
    return resolveChoice(choice, request);
  }

  if (request.select) {
    const body = command.replace(/\n/g, "\n    ");
    const { labels, choices } = optionsFor(canRemember);
    const picked = await request.select(`pi-permission: ${reason}\n\n    ${body}`, [...labels]);
    const index = labels.indexOf(picked ?? "");
    return resolveChoice(index >= 0 ? choices[index] : undefined, request);
  }

  return { block: true, reason: `pi-permission (no UI to confirm): ${reason}. Ask the user to run it.` };
}
