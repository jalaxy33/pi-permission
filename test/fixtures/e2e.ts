/**
 * End-to-end check of the composition model: presets, includes, removals,
 * layer precedence and the fatal paths. Run by test/integration.test.ts in a
 * child process with its own PI_PERMISSION_HOME.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../src/config.ts";

const work = process.env.PERMIT_E2E_WORK ?? "";
if (!work) throw new Error("Run this fixture through test/integration.test.ts");
const home = join(work, "home");
const globalPath = join(home, ".pi", "agent", "permission.json");
let failures = 0;

function check(name: string, ok: boolean, detail?: unknown): void {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -> ${JSON.stringify(detail)}`}`);
}

interface Project {
  proj: string;
  configPath: string;
  config: (data: unknown) => void;
  global: (data: unknown) => void;
  file: (rel: string, text: string) => void;
  load: (trusted?: boolean) => ReturnType<typeof loadConfig>;
}

function project(name: string): Project {
  const proj = join(work, name);
  rmSync(proj, { recursive: true, force: true });
  mkdirSync(join(proj, ".pi"), { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  rmSync(globalPath, { force: true });
  const configPath = join(proj, ".pi", "permission.json");
  return {
    proj,
    configPath,
    config: (data) => writeFileSync(configPath, JSON.stringify(data, null, 2)),
    global: (data) => writeFileSync(globalPath, JSON.stringify(data, null, 2)),
    file: (rel, text) => {
      const path = join(proj, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, text);
    },
    load: (trusted = true) =>
      loadConfig(proj, trusted, { globalPath, projectPath: configPath }),
  };
}

const ids = (rules: Array<{ id: string }>) => rules.map((rule) => rule.id);

// Shipped defaults.
{
  const p = project("defaults");
  const config = p.load();
  check("defaults load", config.fatal === undefined, config.fatal);
  check("defaults are quiet", config.warnings.length === 0, config.warnings);
  check("default preset is standard", config.preset?.name === "standard" && config.preset?.level === 2, config.preset);
  check("default deny rules", ids(config.commands.deny).length === 4, ids(config.commands.deny));
  check("default ask rules avoid git workflow", !ids(config.commands.ask).includes("git-commit"), ids(config.commands.ask));
  check("default path rules", ids(config.paths).join(",") === "secrets-env,private-keys", ids(config.paths));
}

// Preset selection and layer precedence.
{
  const p = project("presets");
  p.global({ preset: "cautious" });
  let config = p.load();
  check("global preset applies", config.preset?.name === "cautious", config.preset);
  check("cautious asks before push", ids(config.commands.ask).includes("git-push"), ids(config.commands.ask));

  p.config({ preset: "minimal" });
  config = p.load();
  check("project preset replaces the global one", config.preset?.name === "minimal", config.preset);
  check("minimal has no sudo", !ids(config.commands.ask).includes("sudo"), ids(config.commands.ask));
  check("minimal still blocks secrets", ids(config.paths).includes("secrets-env"), ids(config.paths));
}

// An include array replaces the inherited list.
{
  const p = project("includes");
  p.global({ include: ["git-state"] });
  let config = p.load();
  check("global include applies", config.rulesets.some((entry) => entry.id === "git-state"), config.rulesets);

  p.config({ include: ["secrets"] });
  config = p.load();
  check("project include replaces the list", !config.rulesets.some((entry) => entry.id === "git-state"), config.rulesets);
  check("selected include contributes", ids(config.paths).includes("secrets-env"), ids(config.paths));
  check("the preset still applies", config.preset?.name === "standard", config.preset);
}

// Removing a rule or a whole ruleset.
{
  const p = project("remove");
  p.config({ preset: { id: "cautious", remove: ["bulk-delete"] }, include: [{ id: "git-state", remove: ["git-merge"] }] });
  const config = p.load();
  check("preset member removed", !config.rulesets.some((entry) => entry.id === "bulk-delete"), config.rulesets);
  check("rule removed from include", !ids(config.commands.ask).includes("git-merge"), ids(config.commands.ask));
  check("other rules stay", ids(config.commands.ask).includes("git-rebase"), ids(config.commands.ask));
  check("removal is reported", config.rulesets.find((entry) => entry.id === "git-state")?.removed.includes("git-merge") === true, config.rulesets);
}

// User rulesets: inline and files.
{
  const p = project("rulesets");
  p.file(".pi/rules/mine.json", JSON.stringify({
    commands: [{ id: "mine-ask", when: { program: "x" }, action: "ask", examples: { match: ["x"] } }],
    paths: [{
      id: "mine-path", when: { patterns: ["*.secret"] }, action: "deny",
      examples: { match: [{ op: "read", path: "demo.secret" }] },
    }],
  }));
  p.config({ rulesets: { mine: "./rules/mine.json" }, include: ["mine"] });
  const config = p.load();
  check("ruleset file loads", ids(config.commands.ask).includes("mine-ask"), ids(config.commands.ask));
  check("ruleset path rule loads", ids(config.paths).includes("mine-path"), ids(config.paths));
  check("ruleset file is quiet", config.warnings.length === 0, config.warnings);
}

// Config rules override bundled ones by id.
{
  const p = project("override");
  p.config({ preset: "cautious", commands: [{ id: "git-push", when: { program: "git", args: ["push"] }, action: "allow", examples: { match: ["git push"] } }] });
  const config = p.load();
  check("override moves the rule", ids(config.commands.allow).includes("git-push") && !ids(config.commands.ask).includes("git-push"), config);
}

// Defaults.
{
  const p = project("defaults-command");
  p.config({ defaultPermission: { commands: "ask", paths: "deny" } });
  const config = p.load();
  check("defaults are read", config.defaultPermission.commands === "ask" && config.defaultPermission.paths === "deny", config.defaultPermission);
  p.config({ defaultPermission: { commands: "maybe" } });
  const bad = p.load();
  check(
    "a bad value warns",
    bad.defaultPermission.commands === "allow" && bad.warnings.some((warning) => warning.includes("defaultPermission.commands")),
    bad.warnings,
  );
}

// Fatal composition errors.
{
  const p = project("fatal-unknown");
  p.config({ include: ["nope"] });
  check("unknown include is fatal", p.load().fatal?.includes('unknown ruleset "nope"') === true, p.load().fatal);
}
{
  const p = project("fatal-include");
  p.config({ rulesets: { mine: { include: ["secrets"] } }, include: ["mine"] });
  check("a ruleset cannot nest", p.load().fatal?.includes("a ruleset must not contain") === true, p.load().fatal);
}
{
  const p = project("fatal-collision");
  p.config({
    rulesets: {
      a: { commands: [{ id: "same", when: { program: "a" }, action: "ask", examples: { match: ["a"] } }] },
      b: { commands: [{ id: "same", when: { program: "b" }, action: "ask", examples: { match: ["b"] } }] },
    },
    include: ["a", "b"],
  });
  check("cross-ruleset id collision is fatal", p.load().fatal?.includes("defined by both") === true, p.load().fatal);
}
{
  const p = project("fatal-duplicate");
  p.config({ include: ["secrets", { id: "secrets", remove: ["secrets-env"] }] });
  check("duplicate include is fatal", p.load().fatal?.includes("listed twice") === true, p.load().fatal);
}

// Shadowing a shipped ruleset is allowed but reported.
{
  const p = project("shadow");
  p.config({ rulesets: { secrets: { paths: [{ id: "only-env", when: { patterns: [".env"] }, action: "deny", examples: { match: [{ op: "read", path: ".env" }] } }] } }, include: ["secrets"] });
  const config = p.load();
  check("shadow replaces the ruleset", ids(config.paths).join(",") === "only-env", ids(config.paths));
  check("shadow warns", config.warnings.some((warning) => warning.includes('ruleset "secrets" redefines')), config.warnings);
}

// Untrusted projects cannot change the composition.
{
  const p = project("untrusted");
  p.config({ preset: "minimal", include: ["git-state"] });
  const config = p.load(false);
  check("untrusted preset ignored", config.preset?.name === "standard", config.preset);
  check("untrusted include ignored", !config.rulesets.some((entry) => entry.id === "git-state"), config.rulesets);
}

// Broken JSON drops that file only.
{
  const p = project("broken");
  writeFileSync(p.configPath, "{ paths: [ }");
  const config = p.load();
  check("broken JSON warns", config.warnings.some((warning) => warning.includes("invalid JSON")), config.warnings);
  check("shipped rules survive", ids(config.paths).includes("secrets-env"), ids(config.paths));
}

console.log(failures === 0 ? "all checks passed" : `${failures} checks failed`);
process.exit(failures === 0 ? 0 : 1);
