import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import permit from "../index";

const root = mkdtempSync(join(tmpdir(), "pi-permission-ext-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;

async function setup(options: { hasUI: boolean; keys?: string[]; mode?: string }) {
  counter += 1;
  const project = join(root, `project-${counter}`);
  const home = join(root, `home-${counter}`);
  mkdirSync(join(project, ".pi"), { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(project, ".pi", "permission.json"), JSON.stringify({ preset: "cautious", outsideCwd: { mode: "ask" } }));
  process.env.PI_PERMISSION_HOME = home;

  const handlers: Record<string, Function> = {};
  const commands: string[] = [];
  const asked: string[] = [];
  let aborted = 0;

  const stub: any = new Proxy(
    {
      on(event: string, fn: Function) {
        handlers[event] = fn;
      },
      registerCommand(name: string) {
        commands.push(name);
      },
      events: { on: () => {}, emit: () => {} },
    },
    { get: (target, prop) => (prop in target ? (target as any)[prop] : () => undefined) },
  );

  const ctx: any = {
    cwd: project,
    mode: options.mode ?? "tui",
    hasUI: options.hasUI,
    isProjectTrusted: () => true,
    abort: () => {
      aborted += 1;
    },
    ui: {
      notify: () => {},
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

  const callTool = async (toolName: string, input: Record<string, unknown>) => {
    const result: any = await handlers.tool_call!({ type: "tool_call", toolName, input }, ctx);
    return result ?? undefined;
  };

  const call = (command: string) => callTool("bash", { command });

  return { project, call, callTool, commands, asked, aborted: () => aborted };
}

describe("extension", () => {
  test("registers commands", async () => {
    const env = await setup({ hasUI: false });
    expect(env.commands).toEqual(["permission", "permission:check", "permission:rules", "permission:reload"]);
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
