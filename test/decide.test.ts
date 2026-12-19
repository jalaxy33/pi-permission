import { afterAll, describe, expect, test } from "bun:test";
import { decide } from "../src/decide";
import type { TraceEntry, Verdict } from "../src/types";
import { allRulesets, cleanup, workspace } from "./support";

const item = workspace("pi-permission-decide-");
afterAll(() => cleanup(item));

item.config(allRulesets);
const config = item.load();

function run(command: string): Verdict {
  return decide(command, config.commands, config.defaultPermission.commands, { facts: config.facts });
}

function action(command: string): string {
  return run(command).action;
}

describe("decide", () => {
  test("denies history rewriting", () => {
    expect(action("git filter-repo --path secrets.txt")).toBe("deny");
    expect(action("git reflog expire --all")).toBe("deny");
    expect(action("git -C repo reflog delete HEAD@{0}")).toBe("deny");
    expect(action("git reflog drop --all")).toBe("deny");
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

  test("queries and previews leave the decision to the command default", () => {
    for (const command of [
      "fdisk -l", "fdisk --list-details /dev/sda", "sfdisk --dump disk.img", "parted --list", "wipefs disk.img",
      "git commit --help", "git -C repo push -h", "git filter-repo --help", "git stash drop --help",
      "sudo --help", "npm publish --help", "gh pr create --help", "xargs --version", "dropdb --help",
      "terraform apply -help", "docker container exec --help", "kubectl exec --help", "bun x --help",
      "mkfs --version", "shred --version", "blkdiscard --version", "cfdisk --version", "find . -name -delete",
      "docker exec --help", "docker system prune --help", "docker compose down --volumes=false",
      "kubectl apply -f plan.yaml --dry-run=server", "kubectl delete pod app --dry-run=client",
      "helm uninstall demo --dry-run", "helm upgrade demo chart --dry-run=client",
      "kubectl apply --prune --dry-run=client -f deploy/", "kubectl replace --force --help",
      "rake -T db:reset", "rake -n db:drop", "prisma migrate reset --help", "sqlx db drop --help",
      "bunx --version", "bunx --help",
      "alembic -c app.ini current", "goose sqlite3 up status", "sqlx database --help", "manage.py migrate --plan",
      "docker run --privileged=false image", "docker run image echo --privileged", "git checkout main --",
      "git update-ref -m -d refs/heads/topic HEAD", "git tag -l --format=.env",
      "sudo --version", "git commit --short", "git commit --porcelain", "git commit -z", "git rebase --show-current-patch",
      "rsync -an --delete src/ dst/", "docker container inspect exec", "docker ps --format 'system prune'",
      "redis-cli GET FLUSHDB", "bun run x", "git -C . checkout main", "truncate -s 1024 report-s0.txt",
      "git -C repo commit --dry-run -m msg", "git push --dry-run --force", "git push -n",
      "git add -fn file", "git clean -nf", "git clean --force --dry-run",
      "git reflog expire -n --all", "git reflog delete --dry-run HEAD@{0}", "git gc --prune=never",
      "git reflog show delete", "git stash -m drop", "git stash push -m clear", "git stash -- drop",
      "git worktree add remove", "gh -R org/repo pr view merge", "gh release view create",
      "gh repo view delete", "gh 'pr merge'", "terraform show destroy", "helm status uninstall",
      "kubectl get pod delete", "kubectl rollout status deploy/app", "kubectl -n ns rollout history deploy/restart",
    ]) {
      for (const fallback of ["allow", "ask", "deny"] as const) {
        const verdict = decide(command, config.commands, fallback);
        expect([command, verdict.action, verdict.matched]).toEqual([command, fallback, false]);
      }
    }
  });

  test("asks before git writes", () => {
    for (const command of [
      "git commit -m x",
      "cd repo && git commit -m x",
      "git commit -n", "git commit -m --dry-run", "git commit -am --dry-run",
      "git push -o -n", "git push --push-option --dry-run", "git push -ooption",
      "git add -f -- --dry-run", "git clean -feignored", "git clean -f -e -n",
      "git push -n --no-dry-run", "git commit --dry-run --no-dry-run",
      "git clean -fn --no-dry", "git commit --mess --dry-run", "git push --push-o -n",
      "git push origin main",
      "git push --force",
      "git push --force-with-lease",
      "git push --force-with-lease=origin main",
      "git push -u --force-with-lease origin main",
      "git -C /repo reset --hard",
      "sh -lc 'git push origin main'",
      "bash -o pipefail -c 'git push origin main'",
      "git restore .", "git restore notes.txt", "git restore -SW .", "git restore --staged --worktree .",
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
      "kubectl --as user drain node", "kubectl rollout -n ns restart deployment/x",
      "kubectl --profile-output profile.pprof delete pod app", "helm --kube-as-user user uninstall app",
      "kubectl rollout undo deploy/app", "kubectl apply --dry-run=none -f app.yaml",
      "gh pr -R org/repo merge 1", "gh pr create --dry-run", "gh release new v1",
      "gh repo deploy-key delete 42",
      "helm uninstall x",
      "docker volume prune -a",
      "npm publish",
      "bun publish",
      "gh release delete v1",
      "git push --force --force-with-lease",
      "git push -f --force-with-lease",
      "git push --force-with-lease=origin main --force",
      "docker compose run svc sh",
      "docker-compose run svc sh",
      "docker compose --profile prod run svc sh",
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
      "fdisk /dev/sda", "fdisk -walways /dev/sda", "sgdisk -l backup /dev/sda",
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
      "git restore --staged .", "git restore -S .", "git restore --patch notes.txt",
      "git clean -n",
      "git reset HEAD file.ts",
      "git stash list",
      "git branch feature",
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
      "docker compose up",
      "docker compose logs exec",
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
    expect(verdict.reasons).toEqual(["no command rule allows mytool"]);
  });

  test("an earlier assignment or grant does not relabel a later fallback as a matching rule", () => {
    for (const command of ["X=ok; echo ok", "git status && echo ok"]) {
      const rules = { ...config.commands, allow: [{ id: "status", program: "git", subcommand: ["status"] }] };
      const result = decide(command, rules, "ask");
      expect([result.action, result.matched]).toEqual(["ask", false]);
    }
  });

  test("a matched rule keeps its own reason", () => {
    const verdict = decide("git push", config.commands, "ask");
    expect(verdict.action).toBe("ask");
    expect(verdict.matched).toBe(true);
    expect(verdict.reasons).toEqual(["updates the remote"]);
  });

  test("cd is an ordinary command", () => {
    expect(decide("cd sub", config.commands, "allow").action).toBe("allow");
    expect(decide("cd sub", config.commands, "deny").action).toBe("deny");
    expect(decide("pushd sub", config.commands, "deny").action).toBe("deny");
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
    expect(verdict.reasons).toEqual(["no command rule allows mytool", "privilege escalation"]);
  });
});

describe("a word the shell builds", () => {
  const run = (command: string) =>
    decide(command, config.commands, config.defaultPermission.commands, { facts: config.facts });

  test("is asked about where a rule or a reader needs it", () => {
    // The word was deleted, so the subcommand rule could not decide.
    expect(run("git $(printf filter-repo) --force").action).toBe("ask");
    expect(run("git $(printf push) --force").action).toBe("ask");
    // `-c` was built at runtime, so the script was never read.
    expect(run("bash $(printf -- -c) 'rm -rf build'").action).toBe("ask");
    // The value of an option the gate reads.
    expect(run("sed -f $(printf x) f").action).toBe("ask");
    // A redirect target the shell builds.
    expect(run("echo hi > $(rm -rf build)").action).toBe("ask");
  });

  test("keeps the words after it in the option they belong to", () => {
    expect(run("git -C /repo push --force").action).toBe("ask");
    expect(run("git -C $(pwd) push --force").action).toBe("ask");
    // The global value does not hide a literal verb, but it leaves a hole for a regex.
    expect(run("git -C $(pwd) reflog expire --all").action).toBe("deny");
    expect(run("git -C $(pwd) checkout -- .").action).toBe("ask");
  });

  test("is left to the default where the gate reads nothing", () => {
    const trace: TraceEntry[] = [];
    const verdict = decide("echo $(date)", config.commands, config.defaultPermission.commands, {
      facts: config.facts,
      trace: (entry) => trace.push(entry),
    });
    expect(verdict.action).toBe("allow");
    expect(trace.some((entry) => entry.source.kind === "fact")).toBe(false);
  });
});

describe("a trap body", () => {
  test("is judged like a command line", () => {
    expect(action("trap 'rm -rf build' EXIT")).toBe("ask");
    expect(action("bash -c \"trap 'rm -rf build' EXIT\"")).toBe("ask");
    expect(action("set -e; trap 'rm -rf build' EXIT")).toBe("ask");
  });

  test("is skipped where the shell reads none", () => {
    expect(action("trap - EXIT")).toBe("allow");
    expect(action("trap '' EXIT")).toBe("allow");
    expect(action("trap -l")).toBe("allow");
    expect(action("trap -p EXIT")).toBe("allow");
  });
});
