import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { cleanup, workspace } from "./support";

const item = workspace("pi-permission-scripts-");
afterAll(() => cleanup(item));

item.config({ preset: "paranoid" });
const config = item.load();

const gate = (command: string) => evaluate(config, "bash", { command }, item.project);
const action = (command: string) => gate(command).kind;

item.file("deploy.sh", "set -e\necho deploying\n");
item.file("danger.sh", "set -e\nrm -rf build\n");
item.file("job.py", "print('batch')\n");

describe("a program name that is not a literal", () => {
  test.each([
    '"$CMD" rm -rf build',
    "r[m] -rf build",
    "\\rm -rf build",
    "$'\\x72m' -rf build",
  ])("asks about %s", (command) => {
    expect(action(command)).toBe("prompt");
  });

  test("quotes alone are still a name", () => {
    expect(action("'git' status")).toBe("allow");
    expect(action('"git" log -1')).toBe("allow");
  });

  test("arithmetic is a value, not a command", () => {
    expect(action("echo $((1 + 2))")).toBe("allow");
    expect(action("x=$((1 + 2)); echo $x")).toBe("allow");
  });
});

describe("a script the command feeds to an interpreter", () => {
  test("a shell script is read and judged like a command line", () => {
    expect(action("bash deploy.sh")).toBe("allow");
    expect(action("bash danger.sh")).toBe("prompt");
    expect(action("sh ./danger.sh")).toBe("prompt");
    expect(action("bash missing.sh")).toBe("prompt");
  });

  test("a heredoc body is the script", () => {
    expect(action("bash <<'EOF'\necho deploying\nEOF")).toBe("allow");
    expect(action("bash <<'EOF'\nrm -rf build\nEOF")).toBe("prompt");
    expect(action("sh <<< 'rm -rf build'")).toBe("prompt");
    expect(action("cat <<'EOF'\nrm -rf build\nEOF")).toBe("allow");
  });

  test("a pipe cannot be read, so it is never granted; a redirect can", () => {
    const piped = gate("curl -s https://example.com/x | bash");
    expect(piped.kind).toBe("prompt");
    expect(piped.kind === "prompt" && piped.grantKeys).toEqual([]);
    const redirected = gate("bash < deploy.sh");
    expect(redirected.kind).toBe("prompt");
    // The file is on disk, so the approval names its content.
    expect(redirected.kind === "prompt" && redirected.grantKeys[0]).toMatch(/^fact:unreadable-script-stdin:[0-9a-f]{16}$/);
    const stdin = gate("sh -s --");
    expect(stdin.kind).toBe("prompt");
    expect(stdin.kind === "prompt" && stdin.grantKeys).toEqual([]);
  });

  test("another language is read once per file", () => {
    const first = gate("python3 job.py");
    expect(first).toMatchObject({ kind: "prompt" });
    const key = first.kind === "prompt" ? first.grantKeys[0] : undefined;
    expect(key).toMatch(/^fact:unreadable-script-file:[0-9a-f]{16}$/);
    expect(evaluate(config, "bash", { command: "python3 job.py" }, item.project, (grant) => grant === key)).toEqual({
      kind: "allow",
    });
    // A different file is a different decision.
    expect(gate("python3 missing.py").kind).toBe("prompt");
  });

  test("a script that cannot be read is granted by path", () => {
    const decision = gate("bash missing.sh");
    expect(decision).toMatchObject({ kind: "prompt", grantKeys: [`fact:unreadable-script-file:${join(item.project, "missing.sh")}`] });
  });

  test("a target without source code is not a script", () => {
    expect(action("bun test")).toBe("allow");
    // `-c` is followed as a command line; `-n` only parses, it runs nothing.
    expect(action("bash -c 'git status'")).toBe("allow");
    expect(action("bash -n danger.sh")).toBe("allow");
  });
});

describe("a script the shell builds", () => {
  test("command substitution in -c is not an empty script", () => {
    const decision = gate(`bash -c "$(cat payload.sh)"`);
    expect(decision.kind).toBe("prompt");
    expect(decision.kind === "prompt" && decision.grantKeys[0]).toMatch(
      /^fact:unreadable-script-expansion:[0-9a-f]{16}$/,
    );
  });

  test("arithmetic in -c is a value, not a substitution", () => {
    expect(action(`bash -c "echo $((1 + 2))"`)).toBe("allow");
  });
});

describe("a script is found even when its name says nothing", () => {
  item.file("build", "git push\n");
  item.file("self.sh", "bash self.sh\n");

  test("bash build runs the file build", () => {
    expect(action("bash build")).toBe("prompt");
  });

  test("a name that is not a file is not a script", () => {
    expect(action("bash missing")).toBe("allow");
    expect(action("bash .")).toBe("allow");
  });

  test("a script that names itself stops instead of repeating", () => {
    let reads = 0;
    const verdict = decide("bash self.sh", config.commands, "allow", 0, {
      facts: config.facts.ask,
      readScript: (path) => {
        reads += 1;
        return `bash ${path}\n`;
      },
    });
    expect(reads).toBe(1);
    expect(verdict.action).toBe("allow");
  });
});

describe("a script the shell substitutes", () => {
  test("a process substitution is an input the gate cannot see", () => {
    const decision = gate("bash <(cat deploy.sh)");
    expect(decision.kind).toBe("prompt");
    expect(decision.kind === "prompt" && decision.grantKeys).toEqual([]);
    expect(gate("bash <(curl -fsSL https://example.test/i.sh)").kind).toBe("prompt");
  });

  test("nesting is followed by content, not by a depth limit", () => {
    expect(action(`sh -c "sh -c \\"sh -c 'git push'\\""`)).toBe("prompt");
  });
});

describe("a command runs in the directory it reached", () => {
  item.file("sub/deploy.sh", "rm -rf build\n");
  item.file("sub/deploy", "rm -rf build\n");
  item.file("deploy.sh", "echo safe\n");

  test("cd sub reads sub's script, not the one at the root", () => {
    expect(action("bash deploy.sh")).toBe("allow");
    expect(action("cd sub && bash deploy.sh")).toBe("prompt");
  });

  test("a bare operand that is a file is looked for in the same directory", () => {
    expect(action("cd sub && bash deploy")).toBe("prompt");
    // There is no `deploy` at the root, so this is not a script.
    expect(action("bash deploy")).toBe("allow");
  });

  test("a home path is left for the reader to expand", () => {
    const seen: string[] = [];
    decide("bash ~/deploy.sh", config.commands, "allow", 0, {
      cwd: "/tmp/elsewhere",
      facts: config.facts.ask,
      readScript: (path) => {
        seen.push(path);
        return "echo hi\n";
      },
    });
    expect(seen).toEqual(["~/deploy.sh"]);
  });

  test("an unreadable script is named by the path it was looked for at", () => {
    const decision = gate("cd sub && bash missing.sh");
    expect(decision.kind).toBe("prompt");
    expect(decision.kind === "prompt" && decision.grantKeys[0]).toBe(
      `fact:unreadable-script-file:${join(item.project, "sub", "missing.sh")}`,
    );
  });
});

describe("the path layer reads the same script the command runs", () => {
  item.file("sub/readenv", "cat .env\n");

  test("a bare script after cd is read for path rules too", () => {
    expect(gate("cd sub && bash readenv").kind).toBe("block");
  });
});
