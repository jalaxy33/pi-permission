import { afterAll, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { globalConfigPath, projectConfigPath } from "../src/config";
import { cleanup, workspace } from "./support";

const defaults = join(import.meta.dirname, "..", "rules", "defaults.json");
const created: Array<ReturnType<typeof workspace>> = [];

afterAll(() => {
  for (const item of created) cleanup(item);
});

function project(prefix = "pi-permission-config-") {
  const item = workspace(prefix);
  created.push(item);
  return item;
}

describe("config", () => {
  test("malformed switches and workspace guards fail at load time, not during evaluation", () => {
    const item = project();
    for (const [data, field] of [
      [{ enabled: [] }, "enabled"],
      [{ enabled: { commands: "false" } }, "enabled.commands"],
      [{ enabled: { paths: 0 } }, "enabled.paths"],
      [{ enabled: { commands: null } }, "enabled.commands"],
      [{ outsideCwd: null }, "outsideCwd"],
      [{ outsideCwd: { mode: "deny" } }, "outsideCwd.mode"],
      [{ outsideCwd: { allowPaths: "tmp" } }, "outsideCwd.allowPaths"],
      [{ outsideCwd: { allowPaths: ["tmp", null] } }, "outsideCwd.allowPaths"],
      [{ defaultPermission: "ask" }, "defaultPermission"],
    ] as const) {
      item.config(data);
      const config = item.load();
      expect(config.fatal).toContain(item.projectPath);
      expect(config.fatal).toContain(field);
    }
    item.config({ enabled: { commands: false }, outsideCwd: { mode: "block", allowPaths: [] } });
    expect(item.load().fatal).toBeUndefined();
  });

  test("loads the shipped defaults for a project with no config", () => {
    const item = project();
    const config = item.load();
    expect(config.fatal).toBeUndefined();
    expect(config.warnings).toEqual([]);
    expect(config.enabled).toEqual({ commands: true, paths: true });
    expect(config.defaultPermission).toEqual({ commands: "allow", paths: "allow" });
    expect(config.preset).toEqual({ name: "standard", level: 2 });
    expect(config.commands.deny.length).toBe(4);
    expect(config.facts.ask).toEqual([]);
    expect(config.commands.allow).toEqual([]);
    expect(config.paths.length).toBe(2);
    expect(config.sources).toEqual([defaults]);
  });

  test("resolves config paths next to pi's own settings", () => {
    const home = process.env.PI_PERMISSION_HOME ?? homedir();
    expect(globalConfigPath()).toBe(join(home, ".pi", "agent", "permission.json"));
    const item = project();
    expect(projectConfigPath(item.project)).toBe(item.projectPath);
  });

  test("does not read project config when the project is not trusted", () => {
    const item = project();
    item.config({ preset: "minimal" });
    const trusted = item.load(true);
    const untrusted = item.load(false);
    expect(untrusted.sources).toEqual([defaults]);
    expect(untrusted.preset).toEqual({ name: "standard", level: 2 });
    expect(trusted.preset).toEqual({ name: "minimal", level: 1 });
  });

  test("reads the global config before the project config", () => {
    const item = project();
    item.global({ defaultPermission: { commands: "ask" } });
    item.config({ defaultPermission: { commands: "deny" } });
    const config = item.load();
    expect(config.defaultPermission.commands).toBe("deny");
    expect(config.sources).toEqual([
      config.sources[0]!,
      item.globalPath,
      item.projectPath,
    ]);
  });

  test("askTimeoutMs defaults to the shipped 90 seconds and the last file wins", () => {
    const item = project();
    expect(item.load().askTimeoutMs).toBe(90_000);
    item.global({ askTimeoutMs: 120_000 });
    expect(item.load().askTimeoutMs).toBe(120_000);
    item.config({ askTimeoutMs: 60_000 });
    expect(item.load().askTimeoutMs).toBe(60_000);
  });

  test("a bad askTimeoutMs warns and keeps the previous value", () => {
    const item = project();
    item.global({ askTimeoutMs: 120_000 });
    item.config({ askTimeoutMs: 0 });
    const config = item.load();
    expect(config.askTimeoutMs).toBe(120_000);
    expect(config.warnings).toContain(`${item.projectPath}: askTimeoutMs must be a positive integer`);
  });

  test("a bad defaultPermission value warns and keeps the default", () => {
    const item = project();
    item.config({ defaultPermission: { commands: "maybe", paths: "ask" } });
    const config = item.load();
    expect(config.defaultPermission).toEqual({ commands: "allow", paths: "ask" });
    expect(config.warnings).toContain(
      `${item.projectPath}: defaultPermission.commands must be allow, ask or deny`,
    );
  });

  test("enabled turns a gate off without dropping its rules", () => {
    const item = project();
    item.config({ enabled: { commands: false, paths: false } });
    const config = item.load();
    expect(config.enabled).toEqual({ commands: false, paths: false });
    expect(config.commands.deny.length).toBe(4);
    expect(config.paths.length).toBe(2);
  });

  test("broken JSON is fatal instead of silently dropping the file's rules", () => {
    const item = project();
    item.file(".pi/permission.json", "{ paths: [ }");
    const config = item.load();
    expect(config.warnings.some((warning) => warning.includes("invalid JSON"))).toBe(true);
    expect(config.fatal).toBeDefined();
  });

  test("a project config is ignored while the project is untrusted", () => {
    const item = project();
    item.config({ include: ["git-state"] });
    const config = item.load(false);
    expect(config.rulesets.map((entry) => entry.id)).not.toContain("git-state");
  });
});
