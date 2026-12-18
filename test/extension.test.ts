import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answer, questions } from "../src/board";
import permit from "../index";

const root = mkdtempSync(join(tmpdir(), "pi-permission-ext-"));
const opened: Array<() => void> = [];

afterEach(() => {
  for (const stop of opened.splice(0)) stop();
  delete process.env.PI_PERMISSION_ASK_TO;
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;

async function setup(options: { hasUI: boolean; keys?: string[]; mode?: string; sessionId?: string; askTo?: string }) {
  counter += 1;
  const project = join(root, `project-${counter}`);
  const home = join(root, `home-${counter}`);
  mkdirSync(join(project, ".pi"), { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(project, ".pi", "permission.json"), JSON.stringify({ preset: "cautious", outsideCwd: { mode: "ask" } }));
  process.env.PI_PERMISSION_HOME = home;
  if (options.askTo === undefined) delete process.env.PI_PERMISSION_ASK_TO;
  else process.env.PI_PERMISSION_ASK_TO = options.askTo;

  const sessionId = options.sessionId ?? `s-ext-${counter}`;
  const handlers: Record<string, Function> = {};
  const commands: string[] = [];
  const commandHandlers: Record<string, Function> = {};
  const asked: string[] = [];
  const notes: string[] = [];
  const levels: string[] = [];
  let aborted = 0;

  const stub: any = new Proxy(
    {
      on(event: string, fn: Function) {
        handlers[event] = fn;
      },
      registerCommand(name: string, options?: { handler?: Function }) {
        commands.push(name);
        if (options?.handler) commandHandlers[name] = options.handler;
      },
      events: { on: () => {}, emit: () => {} },
    },
    { get: (target, prop) => (prop in target ? (target as any)[prop] : () => undefined) },
  );

  const ctx: any = {
    cwd: project,
    mode: options.mode ?? "tui",
    hasUI: options.hasUI,
    signal: undefined,
    sessionManager: { getSessionId: () => sessionId },
    isProjectTrusted: () => true,
    abort: () => {
      aborted += 1;
    },
    ui: {
      notify: (message: string, level: string) => {
        notes.push(message);
        levels.push(level);
      },
      select: async (title: string) => {
        asked.push(title);
        return undefined;
      },
      custom: async (factory: any) => {
        asked.push("prompt");
        const key = options.keys?.shift() ?? "\u001b";
        return await new Promise((resolve) => {
          const component = factory({}, {}, {}, resolve);
          component.render(80);
          component.handleInput(key);
        });
      },
    },
  };

  await permit(stub);
  await handlers.session_start!({}, ctx);
  opened.push(() => handlers.session_shutdown?.());

  const callTool = async (toolName: string, input: Record<string, unknown>) => {
    const result: any = await handlers.tool_call!({ type: "tool_call", toolName, input }, ctx);
    return result ?? undefined;
  };

  const call = (command: string) => callTool("bash", { command });

  return {
    project,
    call,
    callTool,
    commands,
    asked,
    notes,
    aborted: () => aborted,
    levels,
    reload: async (config: unknown) => {
      writeFileSync(join(project, ".pi", "permission.json"), JSON.stringify(config));
      await commandHandlers["permission:reload"]!("", ctx);
    },
    showPermission: () => commandHandlers["permission"]?.("", ctx),
  };
}

describe("extension", () => {
  test("registers commands", async () => {
    const env = await setup({ hasUI: false });
    expect(env.commands).toEqual(["permission", "permission:check", "permission:rules", "permission:reload"]);
  });

  test("reload reports a failure and only reports loaded counts on recovery", async () => {
    const env = await setup({ hasUI: false });
    await env.reload({ preset: "missing" });
    expect(env.levels.at(-1)).toBe("error");
    expect(env.notes.at(-1)).toContain("unknown preset");
    expect(env.notes.at(-1)).not.toContain("loaded");
    expect((await env.call("echo ok"))?.block).toBe(true);
    expect((await env.callTool("read", { path: "notes.txt" }))?.block).toBe(true);
    expect(await env.callTool("unrelated-tool", {})).toBeUndefined();
    await env.reload({
      commands: [{ id: "demo", when: { program: "demo" }, action: "allow", examples: { match: ["demo"] } }],
    });
    expect(env.levels.at(-1)).toBe("info");
    expect(env.notes.at(-1)).toContain("1 allow");
    expect(env.notes.at(-1)).toContain("2 path rules");
    expect(await env.call("echo ok")).toBeUndefined();
  });

  test("a single path-only dialog identifies the whole call and both operations", async () => {
    const env = await setup({ hasUI: true, mode: "rpc" });
    await env.reload({ defaultPermission: { paths: "ask" } });
    const command = "cat first.txt && echo ok > second.txt && echo done";
    await env.call(command);
    expect(env.asked).toHaveLength(1);
    expect(env.asked[0]).toContain(command);
    expect(env.asked[0]).toContain(`read "${join(env.project, "first.txt")}"`);
    expect(env.asked[0]).toContain(`write "${join(env.project, "second.txt")}"`);
  });

  test("lets safe commands through without prompting", async () => {
    const env = await setup({ hasUI: false });
    expect(await env.call("git status")).toBeUndefined();
    expect(env.asked).toEqual([]);
  });

  test("blocks ask-tier commands when there is no UI", async () => {
    const env = await setup({ hasUI: false });
    const result = await env.call("npm publish");
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("no UI");
    expect(result?.terminate).toBeUndefined();
  });

  test("allow once executes without keeping a grant", async () => {
    const env = await setup({ hasUI: true, keys: ["y", "n"] });
    expect(await env.call("rm -r build")).toBeUndefined();
    const second = await env.call("rm -r build");
    expect(second?.block).toBe(true);
    expect(env.asked.length).toBe(2);
  });

  test("the same command asks again", async () => {
    const env = await setup({ hasUI: true, keys: ["y", "n"] });
    expect(await env.call("rm -r build")).toBeUndefined();
    const second = await env.call("rm -r build");
    expect(second?.block).toBe(true);
    expect(env.asked.length).toBe(2);
  });

  test("the prompt names the rule that asked", async () => {
    const env = await setup({ hasUI: true, mode: "rpc", keys: ["Deny"] });
    await env.call("kubectl delete pod x");
    expect(env.asked[0]).toContain("ask:kubectl-destructive");
  });

  test("the prompt shows the targets of the asking command and keeps the whole command visible", async () => {
    const env = await setup({ hasUI: true, mode: "rpc" });
    const command = "rm -r -- cache logs && rm -- notes";
    await env.call(command);
    expect(env.asked).toHaveLength(1);
    expect(env.asked[0]).toContain(command);
    expect(env.asked[0]).toContain(`rm: delete "${join(env.project, "cache")}"`);
    expect(env.asked[0]).toContain(`rm: delete "${join(env.project, "logs")}"`);
    expect(env.asked[0]).not.toContain(join(env.project, "notes"));
  });

  test("a block names the rule that denied", async () => {
    const env = await setup({ hasUI: false });
    const result = await env.call("git filter-repo --path x");
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("deny:git-history");
  });

  test("deny blocks without terminating", async () => {
    const env = await setup({ hasUI: true, keys: ["n"] });
    const result = await env.call("npm publish");
    expect(result?.block).toBe(true);
    expect(result?.terminate).toBeUndefined();
    expect(result?.reason).toContain("Ask the user instead of retrying");
    expect(env.aborted()).toBe(0);
  });

  test("deny and stop aborts the turn", async () => {
    const env = await setup({ hasUI: true, keys: ["s"] });
    const result = await env.call("npm publish");
    expect(result?.block).toBe(true);
    expect(env.aborted()).toBe(1);
  });

  test("asks through a dialog in RPC mode", async () => {
    const env = await setup({ hasUI: true, mode: "rpc" });
    const result = await env.call("npm publish");
    expect(result?.block).toBe(true);
    expect(env.asked.join("\n")).toContain("npm publish");
  });

  test("deny rules block with terminate and without a prompt", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    const result: any = await env.call("git filter-repo --path x");
    expect(result?.block).toBe(true);
    expect(result?.terminate).toBe(true);
    expect(env.asked).toEqual([]);
  });
});

describe("path rules", () => {
  test("blocks reading .env through the read tool", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    const result = await env.callTool("read", { path: join(env.project, ".env") });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(".env");
  });

  test("blocks writing .env through the edit tool", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    const result = await env.callTool("edit", { path: join(env.project, ".env"), edits: [] });
    expect(result?.block).toBe(true);
  });

  test("allows .env.example", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    expect(await env.callTool("read", { path: join(env.project, ".env.example") })).toBeUndefined();
  });

  test("blocks bash redirection into .env", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    const result = await env.call("echo x > .env");
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain(".env");
  });

  test("blocks reading .env as a bash operand", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    expect((await env.call(`cat ${join(env.project, ".env")}`))?.block).toBe(true);
  });

  test("blocks deleting .env", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    expect((await env.call(`rm -f ${join(env.project, ".env")}`))?.block).toBe(true);
  });

  test("blocks a copy into .env", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    expect(
      (await env.call(`cp ${join(env.project, ".env.example")} ${join(env.project, ".env")}`))?.block,
    ).toBe(true);
  });

  test("leaves unrelated paths alone", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    expect(await env.callTool("read", { path: join(env.project, "notes.txt") })).toBeUndefined();
  });
});

describe("outside workspace gate", () => {
  const outside = "/pi-permission-outside-file.txt";

  test("asks before writing outside the workspace", async () => {
    const env = await setup({ hasUI: true, keys: ["n"] });
    const result = await env.callTool("write", { path: outside });
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain("outside workspace");
    expect(env.asked.length).toBe(1);
  });

  test("allows the same write when the prompt is approved", async () => {
    const env = await setup({ hasUI: true, keys: ["y"] });
    expect(await env.callTool("write", { path: outside })).toBeUndefined();
  });

  test("every write outside the workspace asks", async () => {
    const env = await setup({ hasUI: true, keys: ["y", "n"] });
    expect(await env.callTool("write", { path: outside })).toBeUndefined();
    const second = await env.callTool("write", { path: outside });
    expect(second?.block).toBe(true);
    expect(env.asked.length).toBe(2);
  });

  test("reads outside the workspace do not prompt", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    expect(await env.callTool("read", { path: outside })).toBeUndefined();
    expect(env.asked).toEqual([]);
  });

  test("does not prompt for paths inside the workspace", async () => {
    const env = await setup({ hasUI: true, keys: [] });
    expect(await env.callTool("read", { path: join(env.project, "notes.txt") })).toBeUndefined();
    expect(env.asked).toEqual([]);
  });

  test("blocks without a UI", async () => {
    const env = await setup({ hasUI: false });
    expect((await env.callTool("write", { path: outside }))?.block).toBe(true);
  });
});

describe("asks addressed to another session", () => {
  async function questionId(timeoutMs = 2000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pending = questions();
      if (pending[0]) return pending[0].id;
      await Bun.sleep(20);
    }
    return "";
  }

  test("the named session answers and the call proceeds", async () => {
    const env = await setup({ hasUI: false, askTo: "s-responder" });
    const pending = env.call("npm publish");
    const id = await questionId();
    expect(id).not.toBe("");
    expect(questions()[0]!.question.to).toBe("s-responder");
    expect(answer(id, "allow", "s-responder")).toBe("written");
    expect(await pending).toBeUndefined();
  });

  test("a declared ask does not open a local prompt", async () => {
    const env = await setup({ hasUI: true, askTo: "s-responder", keys: ["y"] });
    const pending = env.call("npm publish");
    const id = await questionId();
    expect(answer(id, "deny", "s-responder")).toBe("written");
    const result = await pending;
    expect(result?.block).toBe(true);
    expect(env.asked).toEqual([]);
  });

  test("the summary names the session and the route", async () => {
    const env = await setup({ hasUI: false, sessionId: "s-me" });
    await env.showPermission();
    expect(env.notes.join("\n")).toContain("s-me");
    expect(env.notes.join("\n")).toContain("asks: local");
  });
});
