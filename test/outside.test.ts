import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOutside, compileOutside } from "../src/outside";
import { defaultConfigPath, readJson } from "../src/rulesets";

const shipped = readJson(defaultConfigPath(), [])!.outsideCwd ?? {};

const root = mkdtempSync(join(tmpdir(), "pi-permission-outside-"));
const inside = join(root, "project");
// Outside the workspace, the home directory and the default allow list.
const other = "/pi-permission-not-allowed";
writeFileSync(join(root, "outside.txt"), "x");
mkdirSync(inside, { recursive: true });
symlinkSync(join(other, "outside.txt"), join(inside, "escape-link"));
symlinkSync(inside, join(root, "linked-project"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ask = compileOutside({ mode: "ask" });

describe("checkOutside", () => {
  test("ignores paths inside the workspace", () => {
    expect(checkOutside(ask, "src/app.ts", inside, "write")).toBeUndefined();
    expect(checkOutside(ask, ".", inside, "write")).toBeUndefined();
  });

  test("flags paths outside the workspace", () => {
    expect(checkOutside(ask, other, inside, "write")?.path).toBe(other);
    expect(checkOutside(ask, join(other, "outside.txt"), inside, "write")?.mode).toBe("ask");
  });

  test("reads are not gated", () => {
    expect(checkOutside(ask, other, inside, "read")).toBeUndefined();
    expect(checkOutside(compileOutside({ mode: "block" }), other, inside, "read")).toBeUndefined();
  });

  test("mode allow disables the gate", () => {
    expect(checkOutside(compileOutside({ mode: "allow" }), other, inside, "write")).toBeUndefined();
  });

  test("mode block reports a hit", () => {
    expect(checkOutside(compileOutside({ mode: "block" }), other, inside, "write")?.mode).toBe("block");
  });

  test("the shipped allow list covers tmp and agent dirs", () => {
    const shippedAsk = compileOutside({ ...shipped, mode: "ask" });
    expect(checkOutside(shippedAsk, "/tmp/anything/x", inside, "write")).toBeUndefined();
    expect(checkOutside(shippedAsk, "~/.pi/agent/permission.json", inside, "write")).toBeUndefined();
    expect(checkOutside(shippedAsk, "~/.cache/x", inside, "write")).toBeUndefined();
  });

  test("a user allow list replaces the shipped one", () => {
    const replaced = compileOutside({ mode: "ask", allowPaths: ["/only/this/**"] });
    expect(checkOutside(replaced, "/tmp/anything/x", inside, "write")?.mode).toBe("ask");
    expect(checkOutside(replaced, "/only/this/x", inside, "write")).toBeUndefined();
  });

  test("a symlink inside the workspace pointing outside is gated", () => {
    expect(checkOutside(ask, "escape-link", inside, "write")?.path).toBe(join(inside, "escape-link"));
    expect(checkOutside(ask, "escape-link", inside, "read")).toBeUndefined();
  });

  test("a symlinked workspace is still inside", () => {
    const linked = join(root, "linked-project");
    expect(checkOutside(ask, join(linked, "src", "new.ts"), linked, "write")).toBeUndefined();
    expect(checkOutside(ask, join(inside, "src", "new.ts"), linked, "write")).toBeUndefined();
  });

  test("user allowPaths extend the list", () => {
    const custom = compileOutside({ mode: "ask", allowPaths: ["/pi-permission-vendor/**"] });
    expect(checkOutside(custom, "/pi-permission-vendor/lib.js", inside, "write")).toBeUndefined();
    expect(checkOutside(custom, other, inside, "write")?.mode).toBe("ask");
  });
});

test("the code default is allow: a config that never sets outsideCwd does not gate it", () => {
  // The shipped rules/defaults.json also says allow. If no config names it, the
  // gate has no opinion of its own.
  expect(compileOutside(undefined).mode).toBe("allow");
});
