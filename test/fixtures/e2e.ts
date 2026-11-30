/**
 * End-to-end check with real files: run by test/integration.test.ts in a child
 * process, because Bun caches os.homedir() at startup, so HOME has to be set
 * before this file loads.
 */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../src/config.ts";
import { evaluate } from "../../src/gate.ts";
import permit from "../../index.ts";

const work = process.env.PERMIT_E2E_WORK ?? "/tmp/permit-e2e";
const home = join(work, "home");
let failures = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -> ${JSON.stringify(detail)}`}`);
}

interface Env {
  proj: string;
  config: (data: unknown) => void;
  global: (data: unknown) => void;
  file: (rel: string, text: string) => void;
}

function env(name: string): Env {
  const proj = join(work, name, "proj");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  rmSync(join(home, ".pi", "agent", "permit.json"), { force: true });
  mkdirSync(join(proj, ".pi"), { recursive: true });
  mkdirSync(join(proj, "db", "migrations"), { recursive: true });
  writeFileSync(join(proj, ".env"), "TOKEN=1\n");
  writeFileSync(join(proj, ".env.example"), "TOKEN=\n");
  writeFileSync(join(proj, "db", "migrations", "0001_init.sql"), "select 1;\n");
  return {
    proj,
    config: (data) => writeFileSync(join(proj, ".pi", "permit.json"), JSON.stringify(data, null, 2)),
    global: (data) => writeFileSync(join(home, ".pi", "agent", "permit.json"), JSON.stringify(data, null, 2)),
    file: (rel, text) => {
      const path = join(proj, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, text);
    },
  };
}

type Config = ReturnType<typeof loadConfig>;
const ids = (rules: { id: string }[]) => rules.map((rule) => rule.id);
const gate = (config: Config, toolName: string, input: Record<string, unknown>, cwd: string) =>
  evaluate(config, toolName, input, cwd);

// A global switch applies to every project.
{
  const e = env("global-off");
  e.global({ paths: [{ id: "secrets-env", enabled: false }] });
  const config = loadConfig(e.proj, true);
  check("global switch drops the rule", !ids(config.paths).includes("secrets-env"), ids(config.paths));
  check("global switch is reported", config.disabled[0]?.id === "secrets-env" && config.disabled[0]?.source.startsWith(home), config.disabled);
  check("global switch is quiet", config.warnings.length === 0, config.warnings);
  check("protected file is readable", gate(config, "read", { path: ".env" }, e.proj).kind === "allow");
  check("protected file is readable from bash", gate(config, "bash", { command: "cat .env" }, e.proj).kind === "allow");
}

// The project turns the same rule back on.
{
  const e = env("re-enable");
  e.global({ paths: [{ id: "secrets-env", enabled: false }] });
  e.config({ paths: [{ id: "secrets-env", patterns: [".env"], enabled: true }] });
  const config = loadConfig(e.proj, true);
  check("rule is back", ids(config.paths).includes("secrets-env"), ids(config.paths));
  check("nothing is listed as off", config.disabled.length === 0, config.disabled);
  check("re-enable is quiet", config.warnings.length === 0, config.warnings);
  check("protection is back", gate(config, "read", { path: ".env" }, e.proj).kind === "block");
}

// A typo warns; the real switch stays quiet.
{
  const e = env("typo");
  e.config({ paths: [{ id: "secrets-env", enabled: false }, { id: "prod-cfg", enabled: false }] });
  const config = loadConfig(e.proj, true);
  check(
    "only the typo warns",
    config.warnings.length === 1 && config.warnings[0]!.includes('"prod-cfg" matches no rule'),
    config.warnings,
  );
  check("both switches are listed", config.disabled.length === 2, config.disabled);
}

// The same rule switched off twice: one entry, the later file wins.
{
  const e = env("twice");
  e.global({ paths: [{ id: "secrets-env", enabled: false }] });
  e.config({ paths: [{ id: "secrets-env", enabled: false }] });
  const config = loadConfig(e.proj, true);
  check("one entry", config.disabled.length === 1, config.disabled);
  check("source is the project", config.disabled[0]?.source.startsWith(e.proj), config.disabled);
}

// An inline set carries the switch.
{
  const e = env("inline-set");
  e.config({ defaultRules: ["mine"], sets: { mine: { description: "x", paths: [{ id: "secrets-env", enabled: false }] } } });
  const config = loadConfig(e.proj, true);
  check("inline set switch works", !ids(config.paths).includes("secrets-env"), ids(config.paths));
  check("source is the manifest", config.disabled[0]?.source.endsWith(".pi/permit.json"), config.disabled);
}

// A rule file carries the switch; its path resolves from the file that lists it.
{
  const e = env("rule-file");
  e.file(".pi/rules/off.json", JSON.stringify({ paths: [{ id: "private-keys", enabled: false }] }));
  e.config({ defaultRules: ["./rules/off.json"] });
  const config = loadConfig(e.proj, true);
  check("rule file switch works", !ids(config.paths).includes("private-keys"), ids(config.paths));
  check("source is the rule file", config.disabled[0]?.source.endsWith("rules/off.json"), config.disabled);
  check("rule file is quiet", config.warnings.length === 0, config.warnings);
}

// Switching off what a dropped set owned is an orphan.
{
  const e = env("orphan");
  e.config({ defaultRules: ["-basic"], paths: [{ id: "secrets-env", enabled: false }] });
  const config = loadConfig(e.proj, true);
  check("orphan switch warns", config.warnings.some((w) => w.includes("matches no rule")), config.warnings);
}

// A disabled deny rule moves the floor and says so.
{
  const e = env("deny-off");
  e.config({ commands: { deny: [{ id: "git-history", enabled: false }] } });
  const config = loadConfig(e.proj, true);
  check("deny list shrank", !ids(config.commands.deny).includes("git-history"), ids(config.commands.deny));
  check("floor warning", config.warnings.some((w) => w.includes("rule git-history disabled by")), config.warnings);
  check("command now passes", gate(config, "bash", { command: "git filter-branch --force" }, e.proj).kind === "allow");
}

// A deny rule turned back on later leaves no warning behind.
{
  const e = env("deny-back");
  e.global({ commands: { deny: [{ id: "git-history", enabled: false }] } });
  e.config({
    commands: {
      deny: [{ id: "git-history", program: "git", args: ["filter-branch", "filter-repo", "update-ref"], terminate: true }],
    },
  });
  const config = loadConfig(e.proj, true);
  check("rule is back", ids(config.commands.deny).includes("git-history"), ids(config.commands.deny));
  check("no stale warning", config.warnings.length === 0, config.warnings);
  check("command is blocked again", gate(config, "bash", { command: "git filter-branch --force" }, e.proj).kind === "block");
}

// An untrusted project cannot switch shipped rules off.
{
  const e = env("untrusted");
  e.global({ paths: [{ id: "private-keys", enabled: false }] });
  e.config({ paths: [{ id: "secrets-env", enabled: false }] });
  const config = loadConfig(e.proj, false);
  check("project switch ignored", ids(config.paths).includes("secrets-env"), ids(config.paths));
  check("global switch applies", !ids(config.paths).includes("private-keys"), ids(config.paths));
  check("protection still on", gate(config, "read", { path: ".env" }, e.proj).kind === "block");
}

// A disabled rule that still carries its fields is dropped anyway.
{
  const e = env("with-fields");
  e.config({ paths: [{ id: "migrations", patterns: ["db/migrations/**"], action: "ask", ops: ["write"], enabled: false }] });
  const config = loadConfig(e.proj, true);
  check("rule dropped", !ids(config.paths).includes("migrations"), ids(config.paths));
  check("write passes", gate(config, "write", { path: "db/migrations/0002.sql" }, e.proj).kind === "allow");
}

// Duplicate id in one file: the last entry wins.
{
  const e = env("duplicate");
  e.config({ paths: [{ id: "secrets-env", enabled: false }, { id: "secrets-env", patterns: [".env"] }] });
  const config = loadConfig(e.proj, true);
  check("rule is on", ids(config.paths).includes("secrets-env"), ids(config.paths));
  check("duplicate is quiet", config.warnings.length === 0, config.warnings);
}

// A string "false" is the trap: it must warn instead of silently staying on.
{
  const e = env("string-false");
  e.config({ paths: [{ id: "secrets-env", patterns: [".env"], enabled: "false" as unknown as boolean }] });
  const config = loadConfig(e.proj, true);
  check("rule stays on", ids(config.paths).includes("secrets-env"), ids(config.paths));
  check("type is reported", config.warnings.some((w) => w.includes("must be true or false")), config.warnings);
}

// Broken JSON drops that file, not the shipped rules.
{
  const e = env("broken-json");
  writeFileSync(join(e.proj, ".pi", "permit.json"), "{ paths: [ }");
  const config = loadConfig(e.proj, true);
  check("warns about the file", config.warnings.some((w) => w.includes("invalid JSON")), config.warnings);
  check("shipped rules survive", ids(config.paths).includes("secrets-env"), ids(config.paths));
  check("protection still on", gate(config, "read", { path: ".env" }, e.proj).kind === "block");
}

// A symlink does not slip past a rule that is still on.
{
  const e = env("symlink");
  symlinkSync(join(e.proj, ".env"), join(e.proj, "link"));
  const config = loadConfig(e.proj, true);
  check("symlink read blocks", gate(config, "read", { path: "link" }, e.proj).kind === "block");
}

// Everything off: no crash, nothing prompts, redundant switches warn.
{
  const e = env("all-off");
  e.config({
    defaultRules: ["-deny", "-basic", "-strict"],
    paths: [{ id: "secrets-env", enabled: false }, { id: "private-keys", enabled: false }],
  });
  const config = loadConfig(e.proj, true);
  check("no rules left", config.paths.length === 0 && config.commands.ask.length === 0, ids(config.paths));
  check("reading .env runs", gate(config, "read", { path: ".env" }, e.proj).kind === "allow");
  check("rm -rf runs", gate(config, "bash", { command: "rm -rf db" }, e.proj).kind === "allow");
  check(
    "redundant switches warn",
    config.warnings.length === 2 && config.warnings.every((w) => w.includes("matches no rule")),
    config.warnings,
  );
}

// Ids match exactly: case and spacing are not trimmed into a hit.
{
  const e = env("exact-id");
  e.config({ paths: [{ id: "Secrets-Env ", enabled: false }] });
  const config = loadConfig(e.proj, true);
  check("shipped rule survives", ids(config.paths).includes("secrets-env"), ids(config.paths));
  check("mismatch warns", config.warnings.some((w) => w.includes("matches no rule")), config.warnings);
}

// The extension wiring: prompt, reload, /permit, and fail-closed without a UI.
{
  const e = env("extension");
  e.config({ paths: [{ id: "migrations", patterns: ["db/migrations/**"], action: "ask", ops: ["write"] }] });
  const notes: string[] = [];
  const handlers: Record<string, Function> = {};
  const commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void> }> = {};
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
    cwd: e.proj,
    mode: "tui",
    hasUI: false,
    isProjectTrusted: () => true,
    abort: () => {},
    ui: {
      notify: (message: string) => notes.push(message),
      select: async () => undefined,
      custom: async () => undefined,
    },
  };
  await permit(stub);
  await handlers.session_start!({}, ctx);
  const run = (toolName: string, input: Record<string, unknown>) => handlers.tool_call!({ toolName, input }, ctx);

  check("ask rule blocks without a UI", (await run("edit", { path: "db/migrations/0001_init.sql" }))?.block === true);
  e.config({ paths: [{ id: "migrations", enabled: false }] });
  await commands["permit:reload"]!.handler("", ctx);
  check("reload applies the switch", (await run("edit", { path: "db/migrations/0001_init.sql" })) === undefined);
  notes.length = 0;
  await commands.permit!.handler("", ctx);
  check("permit lists the switch", notes.some((note) => note.includes("disabled: migrations")), notes);
}

// The shipped defaults load clean with nothing switched off.
{
  const config = loadConfig(join(work, "no-project"), false);
  check("defaults load", config.fatal === undefined, config.fatal);
  check("defaults are quiet", config.warnings.length === 0, config.warnings);
  check("nothing is off", config.disabled.length === 0, config.disabled);
}

console.log(failures === 0 ? "all checks passed" : `${failures} checks failed`);
process.exit(failures === 0 ? 0 : 1);
