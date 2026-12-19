import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answer, questions } from "../src/board";
import { ask, chooseFromKey, routeAsk } from "../src/prompt";

describe("chooseFromKey", () => {
  test("maps single keys to choices", () => {
    expect(chooseFromKey("y")).toBe("allow");
    expect(chooseFromKey("a")).toBeUndefined();
    expect(chooseFromKey("n")).toBe("deny");
    expect(chooseFromKey("s")).toBe("stop");
    expect(chooseFromKey("Y")).toBe("allow");
    expect(chooseFromKey("q")).toBeUndefined();
    expect(chooseFromKey("\r")).toBeUndefined();
  });
});

function harness(key: string, command = "rm -r build", reason = "recursive delete") {
  let aborted = 0;
  const request = {
    command,
    reason,
    hasUI: true,
    abort: () => {
      aborted += 1;
    },
    custom: async (factory: any) => {
      return await new Promise((resolve) => {
        const component = factory({}, {}, {}, resolve);
        const lines = component.render(80);
        expect(lines.join("\n")).toContain("allow");
        expect(lines.join("\n")).toContain("recursive delete");
        component.handleInput(key);
      });
    },
  };
  return { request, aborted: () => aborted };
}

describe("ask", () => {
  test("y allows once", async () => {
    const env = harness("y");
    expect(await ask(env.request)).toEqual({ block: false });
  });

  test("n denies without aborting", async () => {
    const env = harness("n");
    const outcome = await ask(env.request);
    expect(outcome.block).toBe(true);
    expect(env.aborted()).toBe(0);
  });

  test("s denies and aborts", async () => {
    const env = harness("s");
    expect((await ask(env.request)).block).toBe(true);
    expect(env.aborted()).toBe(1);
  });

  test("escape denies", async () => {
    const env = harness("\u001b");
    expect((await ask(env.request)).block).toBe(true);
    expect(env.aborted()).toBe(0);
  });

  test("blocks when there is no UI", async () => {
    const outcome = await ask({
      command: "rm -r build",
      reason: "recursive delete",
      hasUI: false,
      abort: () => {},
    });
    expect(outcome.block).toBe(true);
    expect(outcome.block && outcome.reason).toContain("no UI");
  });

  test("falls back to select when custom is unavailable", async () => {
    const outcome = await ask({
      command: "npm publish",
      reason: "publishes a package",
      hasUI: true,
      select: async () => "Deny",
      abort: () => {},
    });
    expect(outcome.block).toBe(true);
  });
});

describe("prompt rendering", () => {
  test("caps long commands and lists the shortcuts", async () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    let captured: string[] = [];
    await ask({
      command: long,
      reason: "many lines",
      hasUI: true,
      abort: () => {},
      custom: async (factory: any) =>
        await new Promise((resolve) => {
          const component = factory({}, {}, {}, resolve);
          captured = component.render(80).map((line: string) => line.replace(/\u001b\[[0-9;]*m/g, ""));
          component.handleInput("n");
        }),
    });
    const text = captured.join("\n");
    expect(text).toContain("↓ 18 more");
    expect(text).toContain("n deny");
    expect(text).toContain("y/Enter allow");
    expect(text).toContain("esc");
  });

  test("a long list of requested paths stays scrollable beside the command", async () => {
    let initial = "", last = "";
    const detail = Array.from({ length: 50 }, (_, i) => `write "file-${i}.txt"`).join("\n");
    await ask({
      command: "demo *.txt",
      reason: "review output",
      detail,
      hasUI: true,
      abort: () => {},
      custom: async (factory) => {
        const component = factory({}, {}, {}, () => {});
        initial = component.render(80).join("\n");
        for (let i = 0; i < 55; i++) component.handleInput("j");
        last = component.render(80).join("\n");
        return "deny";
      },
    });
    expect(initial).toContain("demo *.txt");
    expect(initial).not.toContain("file-49.txt");
    expect(last).toContain("file-49.txt");
  });

  test("arrows do not deny by accident", async () => {
    let resolved: unknown = "unset";
    await ask({
      command: "rm -r build",
      reason: "recursive delete",
      hasUI: true,
      abort: () => {},
      custom: async (factory: any) =>
        await new Promise<void>((resolve) => {
          const component = factory({}, {}, {}, (value: unknown) => {
            resolved = value;
            resolve();
          });
          component.handleInput("\u001b[A");
          component.handleInput("n");
        }),
    });
    expect(resolved).toBe("deny");
  });
});

describe("key handling", () => {
  function feed(keys: string[]) {
    const result: { value: unknown } = { value: "unset" };
    const done = ask({
      command: "rm -r build",
      reason: "recursive delete",
      hasUI: true,
      abort: () => {},
      custom: async (factory: any) =>
        await new Promise<void>((resolve) => {
          const component = factory({}, {}, {}, (value: unknown) => {
            result.value = value;
            resolve();
          });
          for (const key of keys) component.handleInput(key);
        }),
    });
    return { result, done };
  }

  test("enter allows once", async () => {
    const env = feed(["\r"]);
    await env.done;
    expect(env.result.value).toBe("allow");
  });

  test("a newline from a paste also allows once", async () => {
    const env = feed(["\n"]);
    await env.done;
    expect(env.result.value).toBe("allow");
  });

  test("ctrl+c denies", async () => {
    const env = feed(["\u0003"]);
    await env.done;
    expect(env.result.value).toBe("deny");
  });
});

describe("layout", () => {
  const ansi = (name: string, text: string) => `\u001b[${name === "accent" ? "36" : "2"}m${text}\u001b[0m`;
  const plainWidth = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, "").length;

  test("never exceeds the terminal width, even with colors", async () => {
    for (const width of [30, 40, 60, 80, 120]) {
      await ask({
        command: "x".repeat(200),
        reason: "very long command",
        hasUI: true,
        abort: () => {},
        custom: async (factory: any) =>
          await new Promise<void>((resolve) => {
            const component = factory({}, { fg: ansi }, {}, resolve);
            for (const line of component.render(width)) {
              expect(plainWidth(line)).toBeLessThanOrEqual(width);
            }
            component.handleInput("n");
          }),
      });
    }
  });

  test("keeps every option on the hint line", async () => {
    const lines: string[] = [];
    await ask({
      command: "rm -r build",
      reason: "recursive delete",
      hasUI: true,
      abort: () => {},
      custom: async (factory: any) =>
        await new Promise<void>((resolve) => {
          const component = factory({}, { fg: ansi }, {}, resolve);
          lines.push(...component.render(120).map((line: string) => line.replace(/\u001b\[[0-9;]*m/g, "")));
          component.handleInput("n");
        }),
    });
    const hint = lines.find((line) => line.includes("esc cancel")) ?? "";
    for (const key of ["y/Enter allow", "n deny", "s stop"]) {
      expect(hint).toContain(key);
    }
  });
});

describe("long commands", () => {
  const ansi = (name: string, text: string) => `\u001b[${name === "accent" ? "36" : "2"}m${text}\u001b[0m`;
  const strip = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, "");

  async function renderWith(keys: string[], command: string, width = 80) {
    const frames: string[][] = [];
    await ask({
      command,
      reason: "long command",
      hasUI: true,
      abort: () => {},
      custom: async (factory: any) =>
        await new Promise<void>((resolve) => {
          const component = factory({}, { fg: ansi }, {}, resolve);
          frames.push(component.render(width).map(strip));
          for (const key of keys) {
            component.handleInput(key);
            frames.push(component.render(width).map(strip));
            if (key !== "o") break;
          }
          component.handleInput("n");
        }),
    });
    return frames;
  }

  test("wraps a long single line instead of clipping it", async () => {
    const long = `echo ${"abcdefghij".repeat(12)}`;
    const [first] = await renderWith([], long);
    expect(first?.join("\n")).not.toContain("…");
    expect(first?.length).toBeGreaterThan(6);
  });

  test("o expands the row cap", async () => {
    const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const frames = await renderWith(["o"], many);
    const collapsed = frames[0] ?? [];
    const expanded = frames[1] ?? [];
    expect(collapsed.join("\n")).toContain("more");
    expect(collapsed.length).toBeLessThan(expanded.length);
    expect(expanded.join("\n")).toContain("line 29");
  });
});

describe("the approval is always one call", () => {
  test("only one kind of approval is offered", async () => {
    const options: string[][] = [];
    await ask({
      command: "Get-ChildItem",
      reason: "this shell's text is not parsed",
      hasUI: true,
      abort: () => {},
      select: async (_title, list) => {
        options.push([...list]);
        return list[0];
      },
    });
    expect(options[0]).toEqual(["Allow once", "Deny", "Deny and stop"]);
  });

  test("the dialog hint has no session key", async () => {
    const lines: string[] = [];
    await ask({
      command: "Get-ChildItem",
      reason: "this shell's text is not parsed",
      hasUI: true,
      abort: () => {},
      custom: async (factory: any) =>
        await new Promise<void>((resolve) => {
          const component = factory({}, {}, {}, resolve);
          lines.push(...component.render(120));
          component.handleInput("n");
        }),
    });
    const hint = lines.find((line) => line.includes("esc")) ?? "";
    expect(hint).not.toContain("a session");
  });
});

describe("the prompt names the rule that asked", () => {
  test("the rule ids are rendered next to the reason", async () => {
    const lines: string[] = [];
    await ask({
      command: "git push",
      reason: "updates the remote",
      rules: ["ask:git-push"],
      hasUI: true,
      abort: () => {},
      custom: async (factory: any) =>
        await new Promise<void>((resolve) => {
          const component = factory({}, {}, {}, resolve);
          lines.push(...component.render(120));
          component.handleInput("n");
        }),
    });
    expect(lines.join("\n")).toContain("Rules: ask:git-push");
  });

  test("the select fallback carries them too", async () => {
    let title = "";
    await ask({
      command: "git push",
      reason: "updates the remote",
      rules: ["ask:git-push"],
      hasUI: true,
      select: async (text) => {
        title = text;
        return "Deny";
      },
      abort: () => {},
    });
    expect(title).toContain("Rules: ask:git-push");
  });
});

describe("routeAsk", () => {
  test("an unset, empty or own address stays local", () => {
    expect(routeAsk({})).toEqual({ kind: "local" });
    expect(routeAsk({ to: "   " })).toEqual({ kind: "local" });
    expect(routeAsk({ to: "s-a", ownSession: "s-a" })).toEqual({ kind: "local" });
  });

  test("another address is delivered, trimmed", () => {
    expect(routeAsk({ to: " s-b ", ownSession: "s-a" })).toEqual({ kind: "deliver", to: "s-b" });
  });
});

describe("an ask addressed to another session", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-permission-prompt-board-"));
  process.env.PI_PERMISSION_BOARD = root;
  const from = { session: "s-asker", cwd: "/repo", mode: "json" };
  const to = "s-responder";
  const abort = () => { throw new Error("a delivered answer cannot stop the turn"); };

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  async function questionId(timeoutMs = 2000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pending = questions();
      if (pending[0]) return pending[0].id;
      await Bun.sleep(20);
    }
    return "";
  }

  test("the named session answers and the ask proceeds", async () => {
    const pending = ask({
      command: "kubectl delete pod x",
      abort,
      reason: "deletes cluster resources",
      rules: ["ask:kubectl-destructive"],
      hasUI: false,
      from,
      to,
      boardTimeoutMs: 3000,
    });
    const id = await questionId();
    expect(id).not.toBe("");
    expect(questions()[0]!.question.to).toBe(to);
    expect(answer(id, "allow", to)).toBe("written");
    expect(await pending).toEqual({ block: false });
  });

  test("nobody answers: block, and the reason names the session", async () => {
    const outcome = await ask({
      command: "kubectl delete pod y",
      abort,
      reason: "deletes cluster resources",
      hasUI: false,
      from,
      to,
      boardTimeoutMs: 150,
    });
    expect(outcome.block).toBe(true);
    expect(outcome.block && outcome.reason).toContain("nobody answered");
    expect(outcome.block && outcome.reason).toContain(to);
  });

  test("an addressed ask does not open a local prompt", async () => {
    let opened = 0;
    const pending = ask({
      command: "kubectl delete pod w",
      abort,
      reason: "deletes cluster resources",
      hasUI: true,
      from,
      to,
      boardTimeoutMs: 3000,
      custom: async () => {
        opened += 1;
        return undefined;
      },
    });
    const id = await questionId();
    expect(answer(id, "deny", to)).toBe("written");
    expect(await pending).toMatchObject({ block: true });
    expect(opened).toBe(0);
  });

  test("a board write failure blocks instead of asking locally", async () => {
    const original = process.env.PI_PERMISSION_BOARD;
    const file = join(root, "not-a-directory");
    writeFileSync(file, "x");
    process.env.PI_PERMISSION_BOARD = file;
    try {
      const outcome = await ask({
        command: "kubectl delete pod z",
        abort,
        reason: "deletes cluster resources",
        hasUI: true,
        from,
        to,
        boardTimeoutMs: 150,
      });
      expect(outcome.block).toBe(true);
      expect(outcome.block && outcome.reason).toContain("could not write");
    } finally {
      process.env.PI_PERMISSION_BOARD = original;
    }
  });
});

describe("a local ask follows the turn's abort", () => {
  test("an already aborted turn does not open a prompt", async () => {
    const controller = new AbortController();
    controller.abort();
    let opened = 0;
    const outcome = await ask({
      command: "rm -r build",
      reason: "recursive delete",
      hasUI: true,
      signal: controller.signal,
      abort: () => {},
      custom: async () => {
        opened += 1;
        return undefined;
      },
    });
    expect(outcome.block).toBe(true);
    expect(outcome.block && outcome.reason).toContain("aborted");
    expect(opened).toBe(0);
  });

  test("aborting while the prompt is open closes it and blocks", async () => {
    const controller = new AbortController();
    let opened = 0;
    const pending = ask({
      command: "rm -r build",
      reason: "recursive delete",
      hasUI: true,
      signal: controller.signal,
      abort: () => {},
      custom: async (factory: any) => {
        opened += 1;
        return await new Promise((resolve) => {
          factory({}, {}, {}, resolve);
        });
      },
    });
    setTimeout(() => controller.abort(), 20);
    const outcome = await pending;
    expect(opened).toBe(1);
    expect(outcome.block).toBe(true);
    expect(outcome.block && outcome.reason).toContain("aborted");
  });
});

describe("a local prompt expires without input", () => {
  test("an unmounted or unresponsive UI cannot hold the call past its deadline", async () => {
    const pending = () => new Promise<never>(() => {});
    for (const ui of [{ custom: pending }, { select: pending }]) {
      const outcome = await ask({
        command: "example", reason: "confirm", hasUI: true, askTimeoutMs: 20, abort: () => {}, ...ui,
      });
      expect(outcome.block && outcome.reason).toContain("no answer within 20 milliseconds");
    }
  }, 1000);

  test("a select dialog with no answer fails at the deadline", async () => {
    // The dialog cannot report keystrokes, so the deadline is not restarted: a
    // prompt nobody answers must not wait forever.
    const began = Date.now();
    const outcome = await ask({
      command: "npm publish",
      reason: "publishes a package",
      hasUI: true,
      localTimeoutMs: 200,
      abort: () => {},
      select: (_title: string, _options: string[], dialog?: { signal?: AbortSignal }) =>
        new Promise<string | undefined>((resolve) => {
          dialog?.signal?.addEventListener("abort", () => resolve(undefined));
        }),
    });
    expect(outcome.block).toBe(true);
    expect(outcome.block && outcome.reason).toContain("confirmation failed");
    expect(outcome.block && outcome.reason).toContain("no answer within");
    expect(Date.now() - began).toBeLessThan(3000);
  });

  test("no input: fails closed with a confirmation failure", async () => {
    const outcome = await ask({
      command: "rm -r build",
      reason: "recursive delete",
      hasUI: true,
      localTimeoutMs: 300,
      abort: () => {},
      custom: async (factory: any) =>
        await new Promise((resolve) => {
          factory({}, {}, {}, resolve);
        }),
    });
    expect(outcome.block).toBe(true);
    expect(outcome.block && outcome.reason).toContain("confirmation failed");
    expect(outcome.block && outcome.reason).toContain("rm -r build");
    expect(outcome.block && outcome.reason).toContain("was not performed");
    expect(outcome.block && outcome.reason).toContain("instead of retrying");
  });

  test("any input restarts the clock", async () => {
    let component: any;
    const pending = ask({
      command: "rm -r build",
      reason: "recursive delete",
      hasUI: true,
      localTimeoutMs: 300,
      abort: () => {},
      custom: async (factory: any) =>
        await new Promise((resolve) => {
          component = factory({}, {}, {}, resolve);
        }),
    });
    await Bun.sleep(150);
    component.handleInput("o");
    await Bun.sleep(250);
    component.handleInput("y");
    expect(await pending).toEqual({ block: false });
  });

  test("a prompt that never completes is a confirmation failure, not a denial", async () => {
    const outcome = await ask({
      command: "rm -r build",
      reason: "recursive delete",
      hasUI: true,
      abort: () => {},
      custom: async () => {
        throw new Error("no tty");
      },
    });
    expect(outcome.block).toBe(true);
    expect(outcome.block && outcome.reason).toContain("the prompt did not complete");
    expect(outcome.block && outcome.reason).not.toContain("denied");
  });
});
