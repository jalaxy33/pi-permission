import { afterAll, describe, expect, test } from "bun:test";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { cleanup, workspace } from "./support";

/** Cases found by reviewing the implementation, kept so they cannot come back. */
const item = workspace("pi-permission-review-");
afterAll(() => cleanup(item));

item.config({ preset: "paranoid" });
const config = item.load();

item.file(".env", "SECRET=1\n");
item.file("readenv.sh", "cat .env\n");
item.file("danger.sh", "set -e\nrm -rf build\n");
item.file("safe.sh", "set -e\necho safe\n");
item.file("job.py", "print(1)\n");

const gate = (command: string) => evaluate(config, "bash", { command }, item.project).kind;
const action = (command: string) => decide(command, config.commands, config.defaultPermission.commands).action;
const grants = (command: string) => decide(command, config.commands, config.defaultPermission.commands).grants;

describe("bash syntax that used to hide the command", () => {
  test("a subshell is the command inside it", () => {
    expect(action("(rm -rf junk)")).toBe("ask");
    expect(action("(cd x; rm -rf junk)")).toBe("ask");
  });

  test("a line continuation joins the words", () => {
    expect(action("git \\\npush --force")).toBe("ask");
  });

  test("ANSI-C quoting is decoded, not skipped", () => {
    expect(action("rm $'-rf' junk")).toBe("ask");
    expect(action("$'\\x72m' -rf junk")).toBe("ask");
    expect(action("echo $'a\\tb'")).toBe("allow");
  });

  test("a file descriptor is not an argument", () => {
    expect(action("git 2>/dev/null push --force")).toBe("ask");
    expect(action("echo 2 > /tmp/f")).toBe("allow");
  });

  test("a function body and coproc run a command", () => {
    expect(action("f() { rm -rf junk; }")).toBe("ask");
    expect(action("coproc rm -rf junk")).toBe("ask");
  });

  test("a case arm runs a command", () => {
    expect(action("case $x in a) rm -rf junk;; esac")).toBe("ask");
  });

  test("arithmetic stays a value inside quotes", () => {
    expect(action('bash -c "echo $((1 + 2))"')).toBe("allow");
    expect(action("echo $((1 + 2))")).toBe("allow");
  });

  test("a quote inside a substitution does not break the scan", () => {
    expect(action(`echo $(grep ")" f.txt)`)).toBe("allow");
  });

  test("the test builtin is not a glob", () => {
    expect(action("[ -f x ] && echo hi")).toBe("allow");
    expect(action("[[ -f x ]] && echo hi")).toBe("allow");
  });
});

describe("a script file is judged, together with what else the command runs", () => {
  test("a heredoc belongs to the command that declared it", () => {
    expect(gate("bash <<'EOF' && echo hi\ncat .env\nEOF")).toBe("block");
  });

  test("a file operand and a heredoc are both judged", () => {
    expect(gate("bash danger.sh <<'EOF'\necho safe\nEOF")).toBe("prompt");
  });

  test("options after the script name belong to the script", () => {
    expect(gate("bash danger.sh -n")).toBe("prompt");
    expect(gate("bash danger.sh -c 'echo safe'")).toBe("prompt");
    expect(gate("bash -n danger.sh")).toBe("allow");
    expect(gate("bash -o pipefail -c 'git push'")).toBe("prompt");
  });

  test("an option value is not the script", () => {
    expect(gate("bash --init-file safe.sh danger.sh")).toBe("prompt");
    expect(gate("bash --init-file safe.sh safe.sh")).toBe("allow");
  });

  test("the path layer sees what a script reads", () => {
    expect(gate("bash readenv.sh")).toBe("block");
    expect(gate("bash <<'EOF'\ncat .env\nEOF")).toBe("block");
  });

  test("a test runner or a module is not a script file", () => {
    expect(gate("bun test ./test/x.test.ts")).toBe("allow");
    expect(gate("bun run build")).toBe("allow");
    expect(gate("node --test test/x.js")).toBe("allow");
    expect(gate("python3 -m pytest test/x.py")).toBe("allow");
    expect(gate("python3 job.py")).toBe("prompt");
  });
});

describe("an approval names what was approved", () => {
  test("a rule matched on a subcommand or argument keeps it in the key", () => {
    expect(grants("terraform apply")).toEqual(["rule:terraform-apply:apply:"]);
    expect(grants("terraform destroy")).toEqual(["rule:terraform-apply:destroy:"]);
    expect(grants("git push origin main")).toEqual(["rule:git-push:push:"]);
  });

  test("a rule without a subcommand still covers its whole flag set", () => {
    expect(grants("rm -r build")).toEqual(grants("rm -r dist"));
  });

  test("an unreadable command is keyed by its text", () => {
    expect(grants('"$CMD" --version')).not.toEqual(grants('"$CMD" rm -rf junk'));
    expect(grants("r[m] a")).not.toEqual(grants("r[m] b"));
  });
});
