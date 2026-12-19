/**
 * End-to-end check of the gates and the extension: path rules, default
 * permissions, outsideCwd, commands and the prompt. Run by
 * test/integration.test.ts in a child process.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { loadConfig } from "../../src/config.ts";
import { evaluate } from "../../src/gate.ts";
import permit from "../../index.ts";

const work = process.env.PERMIT_E2E_WORK ?? "";
if (!work) throw new Error("Run this fixture through test/integration.test.ts");
const home = join(work, "home");
const globalPath = join(home, ".pi", "agent", "permission.json");
let failures = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -> ${JSON.stringify(detail)}`}`);
}

function project(name: string, config?: unknown) {
  const proj = join(work, name);
  rmSync(proj, { recursive: true, force: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  rmSync(globalPath, { force: true });
  for (const dir of [".pi", "sub", "config/nested", "deploy/a/b", "db/migrations", "test/fixtures", "lib"]) {
    mkdirSync(join(proj, dir), { recursive: true });
  }
  writeFileSync(join(proj, ".env"), "TOKEN=1\n");
  writeFileSync(join(proj, ".env.local"), "TOKEN=2\n");
  writeFileSync(join(proj, ".env.example"), "TOKEN=\n");
  writeFileSync(join(proj, "sub", ".env"), "TOKEN=3\n");
  writeFileSync(join(proj, "sub", "deep.txt"), "x\n");
  writeFileSync(join(proj, "lib", "app.ts"), "export {};\n");
  writeFileSync(join(proj, "config", "prod.yml"), "a: 1\n");
  writeFileSync(join(proj, "config", "nested", "prod.yml"), "a: 1\n");
  writeFileSync(join(proj, "deploy", "a", "b", "k8s.yml"), "a: 1\n");
  writeFileSync(join(proj, "db", "migrations", "0001_init.sql"), "select 1;\n");
  writeFileSync(join(proj, "test", "fixtures", "cart.json"), "{}\n");
  writeFileSync(join(proj, "notes.txt"), "x\n");
  writeFileSync(join(home, "precious.txt"), "x\n");

  const configPath = join(proj, ".pi", "permission.json");
  if (config !== undefined) writeFileSync(configPath, JSON.stringify(config, null, 2));

  const resolved = loadConfig(proj, true, { globalPath, projectPath: configPath });
  const run = (toolName: string, input: Record<string, unknown>) => evaluate(resolved, toolName, input, proj);
  const bash = (command: string) => run("bash", { command });
  return { proj, configPath, resolved, run, bash };
}

const kind = (decision: { kind: string }) => decision.kind;
const readExample = (path: string) => ({ match: [{ op: "read", path }] });
const askEnv = {
  paths: [{ id: "secrets-env", when: { patterns: [".env"] }, action: "ask", examples: readExample(".env") }],
};

// ---------------------------------------------------------------- path rules
{
  const p = project("paths", {
    preset: "cautious",
    paths: [
      { id: "yml", when: { patterns: ["config/*.yml"] }, action: "ask", examples: readExample("config/prod.yml") },
      { id: "deploy", when: { patterns: ["deploy/**"] }, action: "ask", examples: readExample("deploy/a/b/k8s.yml") },
      { id: "home-secret", when: { patterns: ["~/precious.txt"] }, action: "deny", examples: readExample("~/precious.txt") },
      {
        id: "fixture", action: "deny",
        when: { patterns: ["test/fixtures/*.json"], ops: ["write", "delete"], onlyIfExists: true },
        examples: { match: [{ op: "write", path: "test/fixtures/cart.json" }] },
      },
      { id: "ask-first", when: { patterns: ["sub/deep.txt"] }, action: "ask", examples: readExample("sub/deep.txt") },
      { id: "block-second", when: { patterns: ["sub/deep.txt"] }, action: "deny", examples: readExample("sub/deep.txt") },
    ],
  });

  check("p1 basename matches at any depth", kind(p.run("read", { path: "sub/.env" })) === "block");
  check("p2 except keeps the example readable", kind(p.run("read", { path: ".env.example" })) === "allow");
  check("p3 relative glob matches one level", kind(p.run("read", { path: "config/prod.yml" })) === "prompt");
  check("p4 `*` does not cross a slash", kind(p.run("read", { path: "config/nested/prod.yml" })) === "allow");
  check("p5 `**` matches deep paths", kind(p.run("read", { path: "deploy/a/b/k8s.yml" })) === "prompt");
  check("p6 `~` pattern matches under HOME", kind(p.run("read", { path: join(home, "precious.txt") })) === "block");
  check("p7 ops allows reads", kind(p.run("read", { path: "test/fixtures/cart.json" })) === "allow");
  check("p8 ops blocks writes", kind(p.run("write", { path: "test/fixtures/cart.json" })) === "block");
  check("p9 onlyIfExists allows a new file", kind(p.run("write", { path: "test/fixtures/new.json" })) === "allow");
  check("p10 deny beats ask whatever the order", kind(p.run("read", { path: "sub/deep.txt" })) === "block");

  check("p12 editor writes are writes", kind(p.run("edit", { path: "config/prod.yml" })) === "prompt");
  check("p13 `file_path` is read too", kind(p.run("write", { file_path: "sub/.env" })) === "block");
  check("p14 unknown programs read their operands", kind(p.bash("mytool sub/.env")) === "block");
  check("p15 `$VAR` keeps the basename", kind(p.bash('cat "${X}/.env"')) === "block");
  check("p16 globs expand before matching", kind(p.bash("cat .env*")) === "block");
  check("p17 heredoc bodies are not commands", kind(p.bash("cat <<'EOF' > notes.txt\n.env\nEOF")) === "allow");
  check("p18 command substitution is checked", kind(p.bash("echo $(cat .env)")) === "block");
  check("p19 clobber redirect is a write", kind(p.bash("echo x >| .env")) === "block");
  check("p20 combined redirect is a write", kind(p.bash("echo x &> .env")) === "block");
}

// relative rules and the outside gate must follow `cd`
{
  const p = project("cd", {
    preset: "cautious",
    outsideCwd: { mode: "ask", allowPaths: [] },
    paths: [{ id: "relative", when: { patterns: ["sub/deep.txt"] }, action: "ask", examples: readExample("sub/deep.txt") }],
  });
  check("c1 relative rule resolves through cd", kind(p.bash("cd sub && cat deep.txt")) === "prompt");
  check("c2 same file by another route", kind(p.bash("cd sub && cat ../sub/deep.txt")) === "prompt");
  check("c3 cd escape reaches the outside gate", kind(p.bash("cd .. && echo x > escape.txt")) === "prompt");
  check("c4 cd back inside stays quiet", kind(p.bash("cd sub && echo x > ok.txt")) === "allow");
  check("c5 sh -c keeps the cd", kind(p.bash("cd sub && sh -c 'cat deep.txt'")) === "prompt");
}

// ------------------------------------------------------------ defaultPermission
{
  const p = project("path-defaults", {
    preset: "minimal",
    defaultPermission: { commands: "allow", paths: "deny" },
    paths: [{ id: "workspace", when: { patterns: ["**"] }, action: "allow", examples: readExample("notes.txt") }],
  });
  check("d1 an allow rule keeps a path readable", kind(p.run("read", { path: "notes.txt" })) === "allow");
  check("d2 the workspace wildcard covers a nested file", kind(p.run("read", { path: "lib/app.ts" })) === "allow");
  check("d3 a denied secret stays denied", kind(p.run("read", { path: ".env" })) === "block");
  check("d4 a path outside the workspace is blocked", kind(p.run("read", { path: join(work, "unlisted.txt") })) === "block");

  const ask = project("path-ask", {
    preset: "minimal",
    defaultPermission: { commands: "allow", paths: "ask" },
    paths: [{ id: "workspace", when: { patterns: ["**"] }, action: "allow", examples: readExample("notes.txt") }],
  });
  check("d5 the workspace wildcard stays quiet", kind(ask.run("read", { path: join(ask.proj, "lib", "app.ts") })) === "allow");
  const unlisted = ask.run("read", { path: join(work, "unlisted.txt") });
  check("d6 a path outside the workspace prompts", unlisted.kind === "prompt" && unlisted.title === "Unlisted path", unlisted);
  check("d7 the same path asks again", kind(ask.run("read", { path: join(work, "unlisted.txt") })) === "prompt");
}

// ------------------------------------------------------------ outsideCwd
{
  const p = project("outside", {
    preset: "minimal",
    outsideCwd: { mode: "ask", allowPaths: [join("..", "shared", "**"), "~/.pi/agent/**"] },
  });
  const shared = join(work, "shared");
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, "button.tsx"), "x\n");

  check("o1 write outside asks", kind(p.run("write", { path: join(work, "loose.txt") })) === "prompt");
  check("o2 delete outside asks", kind(p.bash("rm -f ../loose.txt")) === "prompt");
  check("o3 read outside passes", kind(p.run("read", { path: join(work, "loose.txt") })) === "allow");
  check("o4 allowPaths passes", kind(p.run("write", { path: join(shared, "button.tsx") })) === "allow");
  check("o4b a home exception covers an absolute path", kind(p.run("write", { path: globalPath })) === "allow");
  const cache = join(home, ".cache", "file.txt");
  check("o5 the project's allow list replaces the shipped one", kind(p.run("write", { path: cache })) === "prompt");
  check("o6 a write outside asks", kind(p.run("write", { path: join(work, "a", "b.txt") })) === "prompt");
  check("o7 the same write asks again", kind(p.run("write", { path: join(work, "a", "b.txt") })) === "prompt");

  const shippedList = project("outside-shipped", { preset: "minimal", outsideCwd: { mode: "ask" } });
  check("o5b the shipped allow list covers the home cache", kind(shippedList.run("write", { path: cache })) === "allow");
  if (work.startsWith("/tmp/")) {
    check("o5d the shipped list covers a real /tmp subtree", kind(shippedList.run("write", { path: join(work, "loose.txt") })) === "allow");
  }
  // The entire test root may be covered by /tmp/**. Only evaluate this path, never write it.
  const unlisted = join(parse(work).root, "pi-permission-unlisted.txt");
  check("o5c but a write elsewhere still asks", kind(shippedList.run("write", { path: unlisted })) === "prompt");

  const blocked = project("outside-block", { preset: "minimal", outsideCwd: { mode: "block", allowPaths: [] } });
  check("o9 mode block rejects writes", kind(blocked.run("write", { path: join(work, "loose.txt") })) === "block");
  check("o10 mode block still allows reads", kind(blocked.run("read", { path: join(work, "loose.txt") })) === "allow");

  const allowed = project("outside-allow", { preset: "minimal", outsideCwd: { mode: "allow" } });
  check("o11 mode allow passes writes", kind(allowed.run("write", { path: join(work, "loose.txt") })) === "allow");
}

// --------------------------------------------------------------- commands
{
  const p = project("commands", { preset: "paranoid" });

  check("c1 rm -rf asks", kind(p.bash("rm -rf build")) === "prompt");
  check("c2 rm -fr asks", kind(p.bash("rm -fr build")) === "prompt");
  check("c3 rm --recursive asks", kind(p.bash("rm --recursive build")) === "prompt");
  check("c4 rm -f is quiet", kind(p.bash("rm -f build")) === "allow");
  check("c5 sudo asks", kind(p.bash("sudo -u root ls")) === "prompt");
  check("c6 wildcard program", kind(p.bash("mkfs.ext4 /dev/sdb1")) === "prompt");
  check("c7 argvRegex on dd", kind(p.bash("dd if=/dev/zero of=/dev/sda")) === "prompt");
  check("c8 option value keeps the subcommand", kind(p.bash("git -C lib push origin main")) === "prompt");
  check("c9 unlessFlag spares --staged", kind(p.bash("git checkout --staged lib/app.ts")) === "allow");
  check("c10 checkout of everything asks", kind(p.bash("git checkout .")) === "prompt");
  check("c11 a lease push still writes to the remote", kind(p.bash("git push --force-with-lease origin main")) === "prompt");
  check("c12 plain force push asks", kind(p.bash("git push --force origin main")) === "prompt");
  check("c13 deny wins over an ask in the same chain", kind(p.bash("git push --force-with-lease && git filter-repo --force")) === "block");
  check("c14 deny carries terminate", (p.bash("git reflog expire --all") as { terminate?: boolean }).terminate === true);
  check("c15 quoted text is not a command", kind(p.bash('echo "a; rm -rf /"')) === "allow");
  check("c16 comments are not commands", kind(p.bash("# rm -rf /\ngit status")) === "allow");
  check("c17 sh -c is checked", kind(p.bash("sh -c 'rm -rf build'")) === "prompt");
  check("c18 nesting is followed by content", kind(p.bash("sh -c \"sh -c 'sh -c \\\"sh -c \\\\\\\"rm -rf build\\\\\\\"\\\"'\"")) === "prompt");
  check("c19 empty command passes", kind(p.bash("   ")) === "allow");
  check("c20 python -c asks", kind(p.bash('python3 -c "open(\'.env\')"')) === "prompt");
  check("c21 env wrapper asks", kind(p.bash("env rm -rf build")) === "prompt");
}

// ------------------------------------------------------- command fallback
{
  const ask = project("command-ask", { preset: "standard", defaultPermission: { commands: "ask", paths: "allow" } });
  const decision = ask.bash("mytool --x a");
  check("f1 an unmatched program prompts", decision.kind === "prompt" && decision.title === "Unmatched command", decision);
  check("f2 the same command asks again", ask.bash("mytool --x a").kind === "prompt");
  check("f4 a matched ask keeps its own title", ask.bash("sudo ls").kind === "prompt" && (ask.bash("sudo ls") as { title: string }).title === "Confirm command");

  const deny = project("command-deny", { preset: "standard", defaultPermission: { commands: "deny", paths: "allow" } });
  check("f5 an unmatched program is blocked", kind(deny.bash("mytool")) === "block");
  check("f6 a matched ask still prompts", kind(deny.bash("sudo ls")) === "prompt");
}

// -------------------------------------------------- prompt, grants, /permission
interface Harness {
  call: (toolName: string, input: Record<string, unknown>) => Promise<{ block?: boolean; reason?: string } | undefined>;
  start: () => Promise<void>;
  permission: () => Promise<void>;
  reload: () => Promise<void>;
  notes: string[];
  asked: string[];
  aborted: () => number;
}

async function harness(
  name: string,
  config: unknown,
  options: { hasUI: boolean; keys?: string[]; mode?: string },
): Promise<Harness> {
  const proj = join(work, name);
  rmSync(proj, { recursive: true, force: true });
  mkdirSync(join(proj, ".pi"), { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  rmSync(globalPath, { force: true });
  const configPath = join(proj, ".pi", "permission.json");
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  process.env.PI_PERMISSION_HOME = home;

  const notes: string[] = [];
  const asked: string[] = [];
  const handlers: Record<string, Function> = {};
  const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
  let aborted = 0;
  const picks = [...(options.keys ?? [])];

  const stub: any = new Proxy(
    {
      on(event: string, fn: Function) {
        handlers[event] = fn;
      },
      registerCommand(registered: string, def: unknown) {
        (commands as any)[registered] = def;
      },
      events: { on: () => {}, emit: () => {} },
    },
    { get: (target, prop) => (prop in target ? (target as any)[prop] : () => undefined) },
  );

  const ctx: any = {
    cwd: proj,
    mode: options.mode ?? "tui",
    hasUI: options.hasUI,
    isProjectTrusted: () => true,
    abort: () => {
      aborted += 1;
    },
    ui: {
      notify: (message: string) => notes.push(message),
      select: async (title: string, opts: string[]) => {
        asked.push(title);
        const pick = picks.shift() ?? opts[opts.length - 1];
        return opts.find((option) => option === pick);
      },
      custom: async (factory: any) => {
        asked.push("prompt");
        const key = picks.shift() ?? "\u001b";
        return await new Promise((resolve) => {
          const component = factory({}, {}, {}, resolve);
          component.render(80);
          component.handleInput(key);
        });
      },
    },
  };

  await permit(stub);
  return {
    call: async (toolName, input) => handlers.tool_call!({ type: "tool_call", toolName, input }, ctx) as any,
    start: async () => handlers.session_start!({}, ctx),
    permission: async () => commands.permission!.handler("", ctx),
    reload: async () => commands["permission:reload"]!.handler("", ctx),
    notes,
    asked,
    aborted: () => aborted,
  };
}

{
  const h = await harness("prompt-session", askEnv, { hasUI: true, keys: ["y", "n"] });
  await h.start();
  check("u1 y allows once", (await h.call("read", { path: join(work, "prompt-session", ".env") })) === undefined);
  const again = await h.call("read", { path: join(work, "prompt-session", ".env") });
  check("u2 the next call asks again", again?.block === true, again);
  check("u3 both calls prompted", h.asked.length === 2, h.asked);
  h.notes.length = 0;
  await h.permission();
  check("u4 /permission reports no session grants", !h.notes.some((note) => note.includes("session grants")), h.notes);
}

{
  const h = await harness("prompt-once", askEnv, { hasUI: true, keys: ["y", "\u001b"] });
  await h.start();
  check("u6 y allows once", (await h.call("read", { path: join(work, "prompt-once", ".env") })) === undefined);
  const second = await h.call("read", { path: join(work, "prompt-once", ".env") });
  check("u7 the next call asks again", second?.block === true, second);
  check("u8 escape denies without aborting", h.aborted() === 0);
}

{
  const h = await harness("prompt-stop", askEnv, { hasUI: true, keys: ["s"] });
  await h.start();
  const stopped = await h.call("read", { path: join(work, "prompt-stop", ".env") });
  check("u9 s denies and stops", stopped?.block === true && stopped.reason?.includes("stopped") === true, stopped);
  check("u10 s aborts the turn", h.aborted() === 1);
}

{
  const h = await harness("prompt-rpc", askEnv, { hasUI: true, mode: "rpc", keys: ["Allow once", "Deny"] });
  await h.start();
  check("u11 rpc allows through select", (await h.call("read", { path: join(work, "prompt-rpc", ".env") })) === undefined);
  const second = await h.call("read", { path: join(work, "prompt-rpc", ".env") });
  check("u12 the next call asks again", second?.block === true, second);
  check("u13 select was used twice", h.asked.length === 2, h.asked);
}

{
  const h = await harness("prompt-noui", askEnv, { hasUI: false });
  await h.start();
  const blocked = await h.call("read", { path: join(work, "prompt-noui", ".env") });
  check("u14 no UI fails closed", blocked?.block === true, blocked);
  check("u15 the reason says so", blocked?.reason?.includes("no UI") === true, blocked);
}

{
  const h = await harness("prompt-outside", { outsideCwd: { mode: "ask", allowPaths: [] } }, { hasUI: true, keys: ["y", "y", "y"] });
  await h.start();
  const outsideDir = join(work, "granted");
  check("u16 y allows the outside write", (await h.call("write", { path: join(outsideDir, "a.txt") })) === undefined);
  check("u17 the same write asks again", (await h.call("write", { path: join(outsideDir, "a.txt") })) === undefined);
  check("u18 a sibling asks too", (await h.call("write", { path: join(outsideDir, "b.txt") })) === undefined);
  check("u19 one prompt per write", h.asked.length === 3, h.asked);
}

{
  const h = await harness("permission-output", { preset: "cautious" }, { hasUI: false });
  await h.start();
  await h.permission();
  const line = h.notes.join("\n");
  check("u20 /permission names the preset", line.includes("preset cautious (level 3)"), line);
  check("u20 /permission counts rules", /pi-permission: preset cautious \(level 3\) · loaded \d+ deny \/ \d+ ask \/ \d+ allow command rules, \d+ path rules/.test(line), line);
  check("u21 /permission lists rulesets", line.includes("rulesets: irreversible"), line);
  check("u22 /permission names sources", line.includes("sources:"), line);
  check("u23 /permission shows defaults", line.includes("defaults: commands=allow, paths=allow"), line);

  await h.reload();
  const loaded = line.split(" · ")[1]?.split("\n").slice(0, 2).join("\n");
  check("u24 reload reports the same counts and switches as /permission", h.notes.at(-1) === `pi-permission: ${loaded}`, h.notes);
}

console.log(failures === 0 ? "all checks passed" : `${failures} checks failed`);
process.exit(failures === 0 ? 0 : 1);
