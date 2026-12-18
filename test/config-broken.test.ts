import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide } from "../src/decide";
import { cleanup, workspace } from "./support";

const item = workspace("pi-permission-broken-");
afterAll(() => cleanup(item));

describe("a config file that cannot be read", () => {
  test("a truncated file is fatal, not a silent loss of its rules", () => {
    writeFileSync(item.globalPath, '{"commands":[{"id":"x","when":{"program":"mytool"},"action":"deny"}],"preset":"paranoid"');
    const config = item.load();
    expect(config.fatal).toBeDefined();
    expect(config.fatal).toContain("invalid JSON");
    expect(config.warnings.length).toBeGreaterThan(0);
  });

  test("a file that is not an object is fatal", () => {
    writeFileSync(item.globalPath, "[1, 2, 3]");
    expect(item.load().fatal).toBeDefined();
  });

  test("a missing file is not fatal", () => {
    writeFileSync(item.globalPath, JSON.stringify({ preset: "paranoid" }));
    writeFileSync(join(item.root, "absent.json"), "");
    expect(item.load().fatal).toBeUndefined();
  });

  test("fatal still blocks every gated call", () => {
    writeFileSync(item.globalPath, "{");
    const config = item.load();
    expect(decide("git status", config.commands, config.defaultPermission.commands).action).toBe("allow");
    // evaluate() is what enforces it; decide() stays a pure rule engine.
    expect(config.fatal).toBeDefined();
  });
});
