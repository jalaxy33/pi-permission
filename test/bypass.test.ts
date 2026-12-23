import { afterAll, describe, expect, test } from "bun:test";
import { decide } from "../src/decide";
import { allRulesets, cleanup, workspace } from "./support";

const item = workspace("pi-permission-bypass-");
afterAll(() => cleanup(item));

item.config(allRulesets);
const config = item.load();

function action(command: string): string {
  return decide(command, config.commands, config.defaultPermission.commands, { facts: config.facts }).action;
}

describe("wrappers no longer hide the real program", () => {
  // A wrapper puts its own name where the matched program would be. The gate
  // cannot read through it, so it asks instead of allowing.
  test.each([
    "timeout 60 git push -u origin main",
    "env FOO=1 git push -u origin main",
    "nice -n 5 git push -u origin main",
    "nohup git push -u origin main",
    "setsid git push -u origin main",
    "command git push -u origin main",
    "stdbuf -o0 git push -u origin main",
    "strace git push -u origin main",
    "busybox rm -rf /tmp/x",
  ])("asks about %s", (command) => {
    expect(action(command)).toBe("ask");
  });

  test("asks about shell code passed as a string", () => {
    expect(action(`eval "git push"`)).toBe("ask");
    expect(action("source ./deploy.sh")).toBe("ask");
    expect(action(". ./deploy.sh")).toBe("ask");
  });

  test("asks about arguments built at runtime", () => {
    expect(action("ls | xargs rm -rf")).toBe("ask");
    expect(action("find . -exec rm -f {} +")).toBe("ask");
    expect(action("find . -name x -execdir git push ;")).toBe("ask");
  });
});

describe("inline code the gate cannot read", () => {
  test.each([
    `python3 -c 'import shutil; shutil.rmtree("/tmp/x")'`,
    `python -c 'x'`,
    `node -e 'require("fs")'`,
    `node --eval 'x'`,
    `bun -e 'x'`,
    `bun x some-package`,
    `deno eval 'x'`,
    `perl -e 'x'`,
    `ruby -e 'x'`,
    `php -r 'x'`,
    `awk 'BEGIN{system("rm -rf /tmp/x")}'`,
    `pwsh -Command 'Remove-Item -Recurse x'`,
  ])("asks about %s", (command) => {
    expect(action(command)).toBe("ask");
  });

  test("the same code written against the flag asks the same", () => {
    // The value's spelling must not decide the verdict: `-c'…'` is the same
    // option as `-c '…'` for the programs that accept it.
    expect(action("python3 -c'import os'")).toBe("ask");
    expect(action("perl -e'print 1'")).toBe("ask");
    expect(action("ruby -e'puts 1'")).toBe("ask");
    expect(action("fish -c'git filter-repo --path src'")).toBe("deny");
    expect(action("fish -c'git filter-repo --help'")).toBe("allow");
    // `bash -c'…'` is not a command bash runs, and `node -e'…'` is not one node
    // runs either: the gate does not invent a command the program rejects.
    expect(action("bash -c'git filter-repo --path src'")).toBe("allow");
    expect(action("node -e'1'")).toBe("allow");
  });

  test("a project script is an opaque input, a test runner is not", () => {
    // Source code the gate cannot parse asks once per file; a runner with no
    // script argument reads nothing new.
    expect(action("python3 tools/build.py")).toBe("ask");
    expect(action("node server.js")).toBe("ask");
    expect(action("bun test")).toBe("allow");
    expect(action("git -c user.name=me log")).toBe("allow");
  });
});

describe("substitutions are checked, not dropped", () => {
  test("a command inside double quotes still runs", () => {
    expect(action(`echo "$(git push)"`)).toBe("ask");
    expect(action("echo \"`git push`\"")).toBe("ask");
  });

  test("process substitution runs a command", () => {
    expect(action("diff <(git push) file")).toBe("ask");
    expect(action("git push >(cat)")).toBe("ask");
  });

  test("quoted text stays text", () => {
    expect(action(`echo 'git reset --hard'`)).toBe("allow");
    expect(action(`git commit -m "fix push handling"`)).toBe("ask");
  });

  test("a script that reads a variable is not inspected, so it asks", () => {
    expect(action(`bash -c "$DEPLOY"`)).toBe("ask");
    expect(action("sh -c 'git push'")).toBe("ask");
    expect(action("bash -o pipefail -c 'git status'")).toBe("allow");
  });
});

describe("here strings are data, their substitutions are not", () => {
  test("quoted here string text stays text", () => {
    expect(action(`cat <<< "git push"`)).toBe("allow");
    expect(action("cat <<< 'x'")).toBe("allow");
  });

  test("a substitution in a here string still runs", () => {
    expect(action(`cat <<< "$(git push)"`)).toBe("ask");
  });
});

describe("command relays that only report", () => {
  test.each(["allow", "ask", "deny"] as const)("queries use the %s default, not a grant", (fallback) => {
    for (const command of ["env", "env -i", "env -u FOO", "env | grep PATH", "command -v git", "command -V git"]) {
      const result = decide(command, config.commands, fallback, { facts: config.facts });
      expect([command, result.action, result.matched]).toEqual([command, fallback, false]);
    }
  });

  test("a resolved relay applies the child's rules, not an extra wrapper question", () => {
    expect(action("env -u FOO ls")).toBe("allow");
    expect(action("env -u FOO git push")).toBe("ask");
    expect(action("env FOO=1 git push")).toBe("ask");
    expect(action("command git push")).toBe("ask");
  });
});

describe("text bash never executes is not asked about", () => {
  // An unterminated quote is a syntax error: bash runs nothing, so there is
  // no operation for a rule to gate.
  test.each([
    `echo "unterminated`,
    "echo $(unterminated",
    "echo `unterminated",
    "cat <<EOF\nno closing delimiter",
  ])("does not ask about %s", (command) => {
    expect(action(command)).toBe("allow");
  });

  test("a closed heredoc body is not a command", () => {
    expect(action("cat > /tmp/x.sh <<'EOF'\ngit push\nEOF")).toBe("allow");
  });
});

describe("ordinary commands stay quiet", () => {
  test.each([
    "ls -la",
    "git status",
    "git diff --stat",
    "git log --grep filter-repo",
    "rg -n permission src",
    "echo hello",
    "cat README.md",
  ])("allows %s", (command) => {
    expect(action(command)).toBe("allow");
  });
});

describe("a command another host, container or shell runs", () => {
  test.each([
    "ssh host 'rm -rf /data'",
    "ssh -t me@host git push",
    "ssh -p 2222 me@host git push",
    "docker exec web rm -rf /data",
    "docker compose exec web rm -rf /data",
    "cmd.exe /c del /f /s /q C:\\Users\\me\\x",
  ])("asks about %s", (command) => {
    expect(action(command)).toBe("ask");
  });

  // `ssh host` runs nothing remote. `ssh -p 2222 host` cannot be told apart
  // from `ssh HOST CMD` by text alone, so it asks: erring towards the rule.
  test.each(["ssh host", "docker ps", "docker compose up -d"])("stays quiet about %s", (command) => {
    expect(action(command)).toBe("allow");
  });
});

describe("a global option does not hide the subcommand", () => {
  test.each([
    "docker -H tcp://x:2375 exec c ls",
    "docker --context remote exec -it c sh",
    "gh -R o/r pr create",
    "gh --repo o/r release create v1",
    "npm --registry https://x publish",
    "npm -w pkg publish",
    "kubectl --context prod delete ns x",
    "helm --kube-context prod uninstall app",
  ])("asks about %s", (command) => {
    expect(action(command)).toBe("ask");
  });

  test.each([
    "docker ps",
    "docker logs exec",
    "gh pr view 3",
    "gh issue list --search pr",
    "npm run publish",
    "npm run build",
    "git -C /tmp status",
  ])("stays quiet about %s", (command) => {
    expect(action(command)).toBe("allow");
  });
});
