import { describe, expect, test } from "bun:test";
import { parseArgs } from "../src/shell/argv";

describe("parseArgs", () => {
  test("keeps positionals and expands short flags", () => {
    const args = parseArgs(["rm", "-rf", "build"]);
    expect(args?.program).toBe("rm");
    expect(args?.positional).toEqual(["build"]);
    expect([...(args?.flags ?? [])].sort()).toEqual(["-f", "-r", "-rf"]);
  });

  test("keeps long flags in both forms", () => {
    const args = parseArgs(["git", "reset", "--hard"]);
    expect(args?.positional).toEqual(["reset"]);
    expect(args?.flags.has("--hard")).toBe(true);
    expect(args?.flags.has("hard")).toBe(true);
  });

  test("keeps the flag name of an attached value", () => {
    const args = parseArgs(["git", "push", "--force-with-lease=origin/main"]);
    expect(args?.positional).toEqual(["push"]);
    expect(args?.flags.has("--force-with-lease")).toBe(true);
    expect(args?.flags.has("force-with-lease")).toBe(true);
  });

  test("keeps non-letter flags", () => {
    const args = parseArgs(["find", ".", "-delete"]);
    expect(args?.flags.has("-delete")).toBe(true);
  });

  test("a later switch replaces its aliases and its earlier explicit value", () => {
    const flags = parseArgs(["docker", "compose", "down", "-v", "--volumes=true", "--volumes=false"])!.flags;
    expect(flags.has("-v")).toBe(false);
    expect(flags.has("--volumes")).toBe(false);
    expect(flags.has("--volumes=true")).toBe(false);
    expect(flags.has("--volumes=false")).toBe(true);
  });

  test("stops parsing flags after double dash", () => {
    const args = parseArgs(["rm", "--", "-weird-name"]);
    expect(args?.positional).toEqual(["-weird-name"]);
    expect(args?.flags.size).toBe(0);
  });

  test("skips env assignments and strips program path", () => {
    const args = parseArgs(["DEBUG=1", "/usr/bin/rm", "-r", "x"]);
    expect(args?.program).toBe("rm");
    expect(args?.positional).toEqual(["x"]);
  });

  test("keeps global options before subcommands as positionals", () => {
    const args = parseArgs(["git", "-C", "/repo", "reset", "--hard"]);
    expect(args?.positional).toContain("reset");
  });
});

describe("global options that take a value", () => {
  test.each([
    ["docker", "-H", "tcp://x:2375", ["exec", "c", "ls"], "exec"],
    ["docker", "--context", "prod", ["exec", "c", "sh"], "exec"],
    ["podman", "--host", "tcp://x", ["exec"], "exec"],
    ["nerdctl", "--context", "prod", ["exec"], "exec"],
    ["gh", "-R", "o/r", ["pr", "create"], "pr"],
    ["npm", "--registry", "https://x", ["publish"], "publish"],
    ["npm", "-w", "pkg", ["publish"], "publish"],
    ["pnpm", "--filter", "pkg", ["add", "x"], "add"],
    ["yarn", "--cwd", "/repo", ["add", "x"], "add"],
    ["kubectl", "--context", "prod", ["delete", "ns", "x"], "delete"],
    ["helm", "--kube-context", "prod", ["uninstall", "app"], "uninstall"],
    ["terraform", "-chdir", "/repo", ["apply"], "apply"],
    ["cargo", "--manifest-path", "Cargo.toml", ["publish"], "publish"],
    ["git", "-C", "/repo", ["push"], "push"],
    ["grep", "-e", "TODO", ["app.ts"], "app.ts"],
    ["awk", "-f", "prog.awk", ["data.txt"], "data.txt"],
    ["ssh", "-p", "2222", ["host"], "host"],
    ["curl", "-o", "out.bin", ["http://e"], "http://e"],
    ["openssl", "-out", "key.pem", ["genrsa"], "genrsa"],
    ["unzip", "-d", "dir", ["a.zip"], "a.zip"],
  ])("%s %s %s keeps %s first", (program, flag, value, rest, first) => {
    const args = parseArgs([program as string, flag as string, value as string, ...(rest as string[])]);
    expect(args?.positional[0]).toBe(first);
  });
  test("keeps the operand after an attached value", () => {
    const args = parseArgs(["sed", "-i.bak", "s/a/b/", "f"]);
    expect(args?.positional).toEqual(["s/a/b/", "f"]);
    expect(args?.flags.has("-i")).toBe(true);
  });

  test("stops a cluster at the option that takes a value", () => {
    const args = parseArgs(["curl", "-sSLo", "out.bin", "http://e"]);
    expect(args?.positional).toEqual(["http://e"]);
    expect(args?.flags.has("-s")).toBe(true);
    expect(args?.flags.has("-o")).toBe(true);
  });

  test("keeps a single dash as a flag, not an operand", () => {
    const args = parseArgs(["git", "checkout", "-"]);
    expect(args?.positional).toEqual(["checkout"]);
    expect(args?.flags.has("-")).toBe(true);
  });

  test("a predicate consumes its pattern even when the pattern looks like an action", () => {
    const args = parseArgs(["find", ".", "-name", "-delete", "-print"]);
    expect(args?.positional).toEqual(["."]);
    expect(args?.flags.has("-delete")).toBe(false);
    expect(args?.flags.has("-print")).toBe(true);
  });

  test("leaves a word-shaped flag to its letters when the program is unknown", () => {
    const args = parseArgs(["other", ".", "-name", "x"]);
    expect(args?.positional).toEqual([".", "x"]);
    expect(args?.flags.has("-name")).toBe(true);
  });
});
