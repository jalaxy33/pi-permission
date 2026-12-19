import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkOutside, compileOutside } from "../src/outside";
import { createPathResolver } from "../src/paths";
import { builtin, tempDir } from "./support";

const root = tempDir("pi-permission-outside-");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const inside = join(root, "project");
const other = join(root, "other");
mkdirSync(other);
mkdirSync(inside);

const ask = compileOutside({ mode: "ask" });
const fromProject = createPathResolver(inside);

describe("checkOutside", () => {
  test("ignores paths inside the workspace", () => {
    expect(checkOutside(ask, fromProject("src/app.ts"), "write")).toBeUndefined();
    expect(checkOutside(ask, fromProject("."), "write")).toBeUndefined();
  });

  test("flags paths outside the workspace", () => {
    expect(checkOutside(ask, fromProject(other), "write")?.path).toBe(other);
    expect(checkOutside(ask, fromProject(join(other, "outside.txt")), "write")?.mode).toBe("ask");
  });

  test("reads are not gated", () => {
    expect(checkOutside(ask, fromProject(other), "read")).toBeUndefined();
    expect(checkOutside(compileOutside({ mode: "block" }), fromProject(other), "read")).toBeUndefined();
  });

  test("mode allow disables the gate", () => {
    expect(checkOutside(compileOutside({ mode: "allow" }), fromProject(other), "write")).toBeUndefined();
  });

  test("mode block reports a hit", () => {
    expect(checkOutside(compileOutside({ mode: "block" }), fromProject(other), "write")?.mode).toBe("block");
  });

  test("the shipped list names /tmp, the agent directory and the home cache", () => {
    expect(builtin.outsideCwd?.allowPaths).toEqual(expect.arrayContaining(["/tmp/**", "~/.pi/agent/**", "~/.cache/**"]));
  });

  test("an absolute exception covers its own subtree only", () => {
    const shared = join(root, "shared");
    const rule = compileOutside({ mode: "ask", allowPaths: [join(shared, "**")] });
    expect(checkOutside(rule, fromProject(join(shared, "lib", "x")), "write")).toBeUndefined();
    expect(checkOutside(rule, fromProject(join(root, "shared-copy", "x")), "write")?.mode).toBe("ask");
  });

  if (process.platform !== "win32") {
    test("a literal backslash in a POSIX name does not place it under an allowed directory", () => {
      const rule = compileOutside({ mode: "ask", allowPaths: ["../shared/**"] });
      expect(checkOutside(rule, fromProject("../shared\\report.txt"), "write")?.mode).toBe("ask");
    });
  }
});

test("the code default is allow: a config that never sets outsideCwd does not gate it", () => {
  // The shipped rules/defaults.json also says allow. If no config names it, the
  // gate has no opinion of its own.
  expect(compileOutside(undefined).mode).toBe("allow");
});
