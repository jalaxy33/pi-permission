import { afterAll, describe, expect, test } from "bun:test";
import { decide } from "../src/decide";
import type { Verdict } from "../src/types";
import { cleanup, workspace } from "./support";

const item = workspace("pi-permission-decide-");
afterAll(() => cleanup(item));

item.config({ preset: "paranoid" });
const config = item.load();

function run(command: string): Verdict {
  return decide(command, config.commands, config.defaultPermission.commands, 0, { facts: config.facts.ask });
}

function action(command: string): string {
  return run(command).action;
}

describe("decide", () => {
  test("denies history rewriting", () => {
    expect(action("git filter-repo --path secrets.txt")).toBe("deny");
    expect(action("git reflog expire --all")).toBe("deny");
    expect(action("git gc --prune=now")).toBe("deny");
    expect(action("git update-ref -d refs/heads/x")).toBe("deny");
    expect(action("echo $(git gc --prune=now)")).toBe("deny");
    expect(action("bash -c 'git filter-repo --path x'")).toBe("deny");
  });

  test("allows the harmless half of update-ref", () => {
    expect(action("git update-ref refs/heads/x abc")).toBe("allow");
  });

  test("a flag value cannot pass for a subcommand", () => {
    expect(action('git commit -m "reflog delete"')).toBe("ask");
    expect(action("git commit -m filter-repo")).toBe("ask");
    expect(action("git log --grep filter-repo")).toBe("allow");
    expect(action("git -C lib filter-repo")).toBe("deny");
  });

  test("asks before git writes", () => {
    for (const command of [
      "git commit -m x",
      "cd repo && git commit -m x",
      "git push origin main",
      "git push --force",
      "git -C /repo reset --hard",
      "sh -lc 'git push origin main'",
      "bash -o pipefail -c 'git push origin main'",
      "git restore .",
      "git checkout -- src/a.ts",
      "git clean -fdx",
      "git branch -D feat",
      "git tag -d v1",
      "git tag --delete v1",
      "git stash clear",
      "git worktree remove x",
      "git merge feature",
    ]) {
      expect([command, action(command)]).toEqual([command, "ask"]);
    }
  });

  test("asks before destructive shell commands", () => {
    for (const command of [
      "rm -r build",
      "rm -rf node_modules",
      "rsync -a --delete a/ b/",
      "find . -delete",
      "find . -name x -exec rm -f {} +",
      "ls | xargs rm",
      "truncate -s 0 db.sqlite",
      "truncate --size 0 db.sqlite",
      "sudo ls",
      "dropdb prod",
      "redis-cli flushall",
      "psql -c 'DROP TABLE users'",
      "sqlite3 app.db 'DROP TABLE users'",
      "terraform destroy",
      "kubectl delete ns x",
      "helm uninstall x",
      "docker volume prune -a",
      "npm publish",
      "bun publish",
      "gh release delete v1",
    ]) {
      expect([command, action(command)]).toEqual([command, "ask"]);
    }
  });

  test("asks before disk and container escalation", () => {
    for (const command of [
      "dd if=/dev/zero of=/dev/sda",
      "mkfs.ext4 /dev/sdb1",
      "wipefs -a /dev/sdb",
      "blkdiscard /dev/nvme0n1",
      "fdisk /dev/sda",
      "parted /dev/sdb mklabel gpt",
      "shred -u secrets.txt",
      "chmod -R 777 /var/www",
      "chown -R nobody /srv",
      "docker run --privileged img",
      "podman run --pid=host img",
    ]) {
      expect([command, action(command)]).toEqual([command, "ask"]);
    }
  });

  test("allows harmless variants", () => {
    for (const command of [
      "git status",
      "git checkout main",
      "git checkout -b feature",
      "git restore --staged .",
      "git clean -n",
      "git reset HEAD file.ts",
      "git stash list",
      "git branch feature",
      "git push --force-with-lease",
      "rm a.txt",
      "rm -f lockfile",
      "rsync -av a/ b/",
      "kubectl get pods",
      "docker compose down",
      "chmod 755 script.sh",
      "chmod -R 755 www",
      "chown alice file.txt",
      "mkfs-tool --version",
      "docker run img",
      "SELECT * FROM users",
    ]) {
      expect([command, action(command)]).toEqual([command, "allow"]);
    }
  });

  test("ignores text that is not a command", () => {
    for (const command of [
      `echo 'git reset --hard'`,
      "cat > /tmp/x.sh <<'EOF'\n#!/bin/sh\ngit reset --hard\ngit clean -fdx\nEOF",
      "grep -r 'rm -rf' docs/",
      "# git push --force",
    ]) {
      expect([command, action(command)]).toEqual([command, "allow"]);
    }
  });

  test("grant keys ignore combined short-flag order", () => {
    const first = run("rm -fr dist");
    const second = run("rm -rf dist");
    expect(first.grants).toEqual(second.grants);
    expect(first.grants[0]).toMatch(/^rule:rm-recursive:[0-9a-f]{16}$/);
  });

  test("reports reasons and terminate for deny rules", () => {
    const verdict = run("git filter-branch --all");
    expect(verdict.reasons.length).toBeGreaterThan(0);
    expect(verdict.terminate).toBe(true);
  });
});

describe("defaultPermission.commands", () => {
  test("allow is the shipped default", () => {
    expect(config.defaultPermission.commands).toBe("allow");
    expect(action("mytool --x")).toBe("allow");
  });

  test("ask prompts for unmatched programs", () => {
    const verdict = decide("mytool --x a", config.commands, "ask");
    expect(verdict.action).toBe("ask");
    expect(verdict.matched).toBe(false);
    expect(verdict.grants).toHaveLength(1);
    expect(verdict.grants[0]).toMatch(/^default:[0-9a-f]{16}$/);
    expect(verdict.reasons).toEqual(["no command rule allows mytool"]);
  });

  test("a matched rule keeps its own grant", () => {
    const verdict = decide("git push", config.commands, "ask");
    expect(verdict.action).toBe("ask");
    expect(verdict.matched).toBe(true);
    expect(verdict.grants).toHaveLength(1);
    expect(verdict.grants[0]).toMatch(/^rule:git-push:[0-9a-f]{16}$/);
  });

  test("cd is structural and never blocked", () => {
    expect(decide("cd sub && mytool", config.commands, "deny").action).toBe("deny");
    expect(decide("cd sub", config.commands, "deny").action).toBe("allow");
    expect(decide("pushd sub", config.commands, "deny").action).toBe("allow");
  });

  test("deny blocks unmatched programs but not matched asks", () => {
    expect(decide("mytool", config.commands, "deny").action).toBe("deny");
    const sudo = decide("sudo ls", config.commands, "deny");
    expect(sudo.action).toBe("ask");
    expect(sudo.matched).toBe(true);
  });

  test("the strictest command in a chain wins", () => {
    const verdict = decide("mytool && sudo ls", config.commands, "ask");
    expect(verdict.action).toBe("ask");
    expect(verdict.grants.some((key) => key.startsWith("default:"))).toBe(true);
    expect(verdict.grants.some((key) => key.startsWith("rule:sudo:"))).toBe(true);
  });
});
