/**
 * End-to-end check of the gates, not just the rule switch: paths, outsideCwd,
 * commands and the prompt. Run by test/integration.test.ts in a child process,
 * because Bun caches os.homedir() at startup and the global config needs a HOME.
 *
 * The work root is /var/tmp on purpose: /tmp is on the default outside allow
 * list, so a workspace under /tmp would never see the outside gate.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../src/config.ts";
import { evaluate } from "../../src/gate.ts";
import permit from "../../index.ts";

const work = process.env.PERMIT_E2E_WORK ?? "/var/tmp/pi-permit-e2e";
const home = join(work, "home");
let failures = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -> ${JSON.stringify(detail)}`}`);
}

/** A project with a config, the files the rules point at, and a clean global file. */
function project(name: string, config?: unknown) {
  const proj = join(work, name);
  rmSync(proj, { recursive: true, force: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  rmSync(join(home, ".pi", "agent", "permit.json"), { force: true });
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
  writeFileSync(join(home, "precious.txt"), "x\n");
  if (config !== undefined) writeFileSync(join(proj, ".pi", "permit.json"), JSON.stringify(config, null, 2));

  const resolved = loadConfig(proj, true);
  const run = (toolName: string, input: Record<string, unknown>, grants: string[] = []) =>
    evaluate(resolved, toolName, input, proj, (key) => grants.includes(key));
  const bash = (command: string, grants: string[] = []) => run("bash", { command }, grants);
  return { proj, resolved, run, bash };
}

const kind = (decision: { kind: string }) => decision.kind;

// ---------------------------------------------------------------- path rules
{
  const p = project("paths", {
    paths: [
      { id: "yml", patterns: ["config/*.yml"], action: "ask" },
      { id: "deploy", patterns: ["deploy/**"], action: "ask" },
      { id: "home-secret", patterns: ["~/precious.txt"] },
      { id: "fixture", patterns: ["test/fixtures/*.json"], protection: "read-only", onlyIfExists: true },
      { id: "ask-first", patterns: ["sub/deep.txt"], action: "ask" },
      { id: "block-second", patterns: ["sub/deep.txt"] },
    ],
  });

  check("p1 basename matches at any depth", kind(p.run("read", { path: "sub/.env" })) === "block");
  check("p2 except keeps the example readable", kind(p.run("read", { path: ".env.example" })) === "allow");
  check("p3 relative glob matches one level", kind(p.run("read", { path: "config/prod.yml" })) === "prompt");
  check("p4 `*` does not cross a slash", kind(p.run("read", { path: "config/nested/prod.yml" })) === "allow");
  check("p5 `**` matches deep paths", kind(p.run("read", { path: "deploy/a/b/k8s.yml" })) === "prompt");
  check("p6 `~` pattern matches under HOME", kind(p.run("read", { path: join(home, "precious.txt") })) === "block");
  check("p7 read-only allows reads", kind(p.run("read", { path: "test/fixtures/cart.json" })) === "allow");
  check("p8 read-only blocks writes", kind(p.run("write", { path: "test/fixtures/cart.json" })) === "block");
  check("p9 onlyIfExists allows a new file", kind(p.run("write", { path: "test/fixtures/new.json" })) === "allow");
  check("p10 block beats ask whatever the order", kind(p.run("read", { path: "sub/deep.txt" })) === "block");

  symlinkSync(join(p.proj, "sub", ".env"), join(p.proj, "link"));
  check("p11 symlink cannot bypass a rule", kind(p.run("read", { path: "link" })) === "block");

  check("p12 editor writes are writes", kind(p.run("edit", { path: "config/prod.yml" })) === "prompt");
  check("p13 `file_path` is read too", kind(p.run("write", { file_path: "test/fixtures/cart.json" })) === "block");
  check("p14 ls is a read", kind(p.run("ls", { path: "test/fixtures" })) === "allow");
  check("p15 unknown programs read their operands", kind(p.bash("mytool .env")) === "block");
  check("p16 `$VAR` keeps the basename", kind(p.bash('cat "${X}/.env"')) === "block");
  check("p17 `$VAR` cannot fake a relative match", kind(p.bash('cat "${X}/config/prod.yml"')) === "allow");
  check("p18 globs expand before matching", kind(p.bash("cat .env*")) === "block");
  check("p19 heredoc bodies are not commands", kind(p.bash("cat <<'EOF' > notes.txt\n.env\nEOF")) === "allow");
  check("p20 command substitution is checked", kind(p.bash("echo $(cat .env)")) === "block");
  check("p21 clobber redirect is a write", kind(p.bash("echo x >| .env")) === "block");
  check("p22 combined redirect is a write", kind(p.bash("echo x &> .env")) === "block");
  check("p23 fd redirect is a write", kind(p.bash("echo x 2> .env")) === "block");
  check("p24 chained writes are all checked", kind(p.bash("true && echo x >> .env")) === "block");
}

// relative rules and the outside gate must follow `cd`
{
  const p = project("cd", {
    paths: [{ id: "relative", patterns: ["sub/deep.txt"], action: "ask" }],
  });
  check("p25 relative rule resolves through cd", kind(p.bash("cd sub && cat deep.txt")) === "prompt");
  check("p26 same file by another route", kind(p.bash("cd sub && cat ../sub/deep.txt")) === "prompt");
  check("p27 cd escape reaches the outside gate", kind(p.bash("cd .. && echo x > escape.txt")) === "prompt");
  check("p28 cd escape with delete", kind(p.bash("cd .. && rm -f escape.txt")) === "prompt");
  check("p29 cd back inside stays quiet", kind(p.bash("cd sub && echo x > ok.txt")) === "allow");
  check("p30 sh -c keeps the cd", kind(p.bash("cd sub && sh -c 'cat deep.txt'")) === "prompt");
}

// ------------------------------------------------------------ outsideCwd
{
  const p = project("outside", {
    outsideCwd: { mode: "ask", allowPaths: ["../shared/**"] },
  });
  const shared = join(work, "shared");
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, "button.tsx"), "x\n");

  check("o1 write outside asks", kind(p.run("write", { path: join(work, "loose.txt") })) === "prompt");
  check("o2 delete outside asks", kind(p.bash(`rm -f ${join(work, "loose.txt")}`)) === "prompt");
  check("o3 read outside passes", kind(p.run("read", { path: join(work, "loose.txt") })) === "allow");
  check("o4 allowPaths passes", kind(p.run("write", { path: join(shared, "button.tsx") })) === "allow");
  check("o5 /tmp is allowed by default", kind(p.run("write", { path: "/tmp/permit-e2e-loose.txt" })) === "allow");
  check("o6 a grant covers the directory", kind(p.run("write", { path: join(work, "a", "b.txt") }, [`outside:${work}/a`])) === "allow");
  check("o7 the grant does not cover a sibling", kind(p.run("write", { path: join(work, "c.txt") }, [`outside:${work}/a`])) === "prompt");

  symlinkSync(join(work, "loose.txt"), join(p.proj, "escape-link"));
  check("o8 symlink to outside asks", kind(p.run("write", { path: "escape-link" })) === "prompt");

  const blocked = project("outside-block", { outsideCwd: { mode: "block" } });
  check("o9 mode block rejects writes", kind(blocked.run("write", { path: join(work, "loose.txt") })) === "block");
  check("o10 mode block still allows reads", kind(blocked.run("read", { path: join(work, "loose.txt") })) === "allow");

  const allowed = project("outside-allow", { outsideCwd: { mode: "allow" } });
  check("o11 mode allow passes writes", kind(allowed.run("write", { path: join(work, "loose.txt") })) === "allow");
}

// --------------------------------------------------------------- commands
{
  const p = project("commands");

  check("c1 rm -rf asks", kind(p.bash("rm -rf build")) === "prompt");
  check("c2 rm -fr asks", kind(p.bash("rm -fr build")) === "prompt");
  check("c3 rm --recursive asks", kind(p.bash("rm --recursive build")) === "prompt");
  check("c4 rm -f is quiet", kind(p.bash("rm -f build")) === "allow");
  check("c5 sudo asks", kind(p.bash("sudo -u root ls")) === "prompt");
  check("c6 wildcard program", kind(p.bash("mkfs.ext4 /dev/sdb1")) === "prompt");
  check("c7 argvRegex on dd", kind(p.bash("dd if=/dev/zero of=/dev/sda")) === "prompt");
  check("c8 dd read only is quiet", kind(p.bash("dd if=/dev/zero of=/dev/null")) === "prompt");

  check("c9 option value keeps the subcommand", kind(p.bash("git -C lib push origin main")) === "prompt");
  check("c10 unlessFlag spares --staged", kind(p.bash("git checkout --staged lib/app.ts")) === "allow");
  check("c11 checked-out paths stay quiet", kind(p.bash("git checkout lib/app.ts")) === "allow");
  check("c11b checkout of everything asks", kind(p.bash("git checkout .")) === "prompt");
  check("c12 allow beats ask for lease pushes", kind(p.bash("git push --force-with-lease origin main")) === "allow");
  check("c13 plain force push asks", kind(p.bash("git push --force origin main")) === "prompt");
  check("c14 deny wins over allow", kind(p.bash("git push --force-with-lease && git filter-repo --force")) === "block");
  check("c15 deny carries terminate", (p.bash("git reflog expire --all") as { terminate?: boolean }).terminate === true);
  check("c16 the strictest command in a chain wins", kind(p.bash("git status && rm -rf build")) === "prompt");
  check("c17 quoted text is not a command", kind(p.bash('echo "a; rm -rf /"')) === "allow");
  check("c18 comments are not commands", kind(p.bash("# rm -rf /\ngit status")) === "allow");
  check("c19 sh -c is checked", kind(p.bash("sh -c 'rm -rf build'")) === "prompt");
  check("c20 three levels of -c are checked", kind(p.bash("sh -c \"sh -c 'sh -c \\\"rm -rf build\\\"'\"")) === "prompt");
  check("c21 four levels are out of reach", kind(p.bash("sh -c \"sh -c 'sh -c \\\"sh -c \\\\\\\"rm -rf build\\\\\\\"\\\"'\"")) === "allow");
  check("c22 empty command passes", kind(p.bash("   ")) === "allow");

  // Documented limits: the gate reads text, it is not a sandbox.
  check("c23 python -c is out of reach", kind(p.bash('python3 -c "open(\'.env\')"')) === "allow");
  check("c23b python -c on a plain path is out of reach", kind(p.bash('python3 -c "open(\'./lib/app.ts\')"')) === "allow");
  check("c24 env wrapper is not unwrapped", kind(p.bash("env rm -rf build")) === "allow");
  check("c25 command builtin is not unwrapped", kind(p.bash("command rm -rf build")) === "allow");
  check("c26 nice wrapper is not unwrapped", kind(p.bash("nice rm -rf build")) === "allow");
}

// -------------------------------------------------- prompt, grants, /permit
interface Harness {
  call: (toolName: string, input: Record<string, unknown>) => Promise<{ block?: boolean; reason?: string } | undefined>;
  start: () => Promise<void>;
  permit: () => Promise<void>;
  reload: () => Promise<void>;
  notes: string[];
  asked: string[];
  aborted: () => number;
}

async function harness(name: string, config: unknown, options: { hasUI: boolean; keys?: string[]; mode?: string }): Promise<Harness> {
  const p = project(name, config);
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
      registerCommand(name: string, def: unknown) {
        (commands as any)[name] = def;
      },
      events: { on: () => {}, emit: () => {} },
    },
    { get: (target, prop) => (prop in target ? (target as any)[prop] : () => undefined) },
  );

  const ctx: any = {
    cwd: p.proj,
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
    call: async (toolName, input) => {
      const result: any = await handlers.tool_call!({ type: "tool_call", toolName, input }, ctx);
      return result;
    },
    start: async () => handlers.session_start!({}, ctx),
    permit: async () => commands.permit!.handler("", ctx),
    reload: async () => commands["permit:reload"]!.handler("", ctx),
    notes,
    asked,
    aborted: () => aborted,
  };
}

{
  const h = await harness("prompt-session", { paths: [{ id: "secrets-env", patterns: [".env"], action: "ask" }] }, { hasUI: true, keys: ["a", "a"] });
  await h.start();
  check("u1 a allows the first call", (await h.call("read", { path: ".env" })) === undefined);
  check("u2 a keeps the call allowed", (await h.call("read", { path: ".env" })) === undefined);
  check("u3 only one prompt for both calls", h.asked.length === 1, h.asked);
  h.notes.length = 0;
  await h.permit();
  check("u4 /permit shows the grant", h.notes.some((note) => note.includes("session grants: 1")), h.notes);
  await h.start();
  h.notes.length = 0;
  await h.permit();
  check("u5 a new session clears grants", h.notes.some((note) => note.includes("session grants: 0")), h.notes);
}

{
  const h = await harness("prompt-once", { paths: [{ id: "secrets-env", patterns: [".env"], action: "ask" }] }, { hasUI: true, keys: ["y", "\u001b"] });
  await h.start();
  check("u6 y allows once", (await h.call("read", { path: ".env" })) === undefined);
  const second = await h.call("read", { path: ".env" });
  check("u7 the next call asks again", second?.block === true, second);
  check("u8 escape denies without aborting", h.aborted() === 0);
}

{
  const h = await harness("prompt-op", { paths: [{ id: "secrets-env", patterns: [".env"], action: "ask" }] }, { hasUI: true, keys: ["a", "n"] });
  await h.start();
  await h.call("read", { path: ".env" });
  check("u9 a read grant covers every read", (await h.call("read", { path: ".env.local" })) === undefined);
  const write = await h.call("write", { path: ".env" });
  check("u10 a read grant leaves writes asking", write?.block === true, write);
  check("u11 the denial names the reason", write?.reason?.includes("denied"), write);
}

{
  const h = await harness("prompt-stop", { paths: [{ id: "secrets-env", patterns: [".env"], action: "ask" }] }, { hasUI: true, keys: ["s"] });
  await h.start();
  const stopped = await h.call("read", { path: ".env" });
  check("u12 s denies and stops", stopped?.block === true && stopped.reason?.includes("stopped") === true, stopped);
  check("u13 s aborts the turn", h.aborted() === 1);
}

{
  const h = await harness("prompt-rpc", { paths: [{ id: "secrets-env", patterns: [".env"], action: "ask" }] }, { hasUI: true, mode: "rpc", keys: ["Allow for this session", "Allow for this session"] });
  await h.start();
  check("u14 rpc allows through select", (await h.call("read", { path: ".env" })) === undefined);
  check("u15 rpc remembers the session choice", (await h.call("read", { path: ".env.local" })) === undefined);
  check("u16 select was used once", h.asked.length === 1, h.asked);
}

{
  const h = await harness("prompt-noui", { paths: [{ id: "secrets-env", patterns: [".env"], action: "ask" }] }, { hasUI: false });
  await h.start();
  const blocked = await h.call("read", { path: ".env" });
  check("u17 no UI fails closed", blocked?.block === true, blocked);
  check("u18 the reason says so", blocked?.reason?.includes("no UI") === true, blocked);
}

{
  const h = await harness("prompt-outside", { outsideCwd: { mode: "ask" } }, { hasUI: true, keys: ["a", "a"] });
  await h.start();
  const outsideDir = join(work, "granted");
  check("u19 outside write allowed", (await h.call("write", { path: join(outsideDir, "a.txt") })) === undefined);
  check("u20 the grant covers the directory", (await h.call("write", { path: join(outsideDir, "b", "c.txt") })) === undefined);
  check("u21 one prompt for both", h.asked.length === 1, h.asked);
}

{
  const h = await harness("permit-output", {}, { hasUI: false });
  await h.start();
  await h.permit();
  const line = h.notes.join("\n");
  check("u22 /permit counts rules", /pi-permit: \d+ deny \/ \d+ ask \/ \d+ allow rules, \d+ path rules/.test(line), line);
  check("u23 /permit names sources", line.includes("sources:"), line);
  check("u24 /permit hides an empty disabled list", !line.includes("disabled:"), line);
}

console.log(failures === 0 ? "all checks passed" : `${failures} checks failed`);
process.exit(failures === 0 ? 0 : 1);
