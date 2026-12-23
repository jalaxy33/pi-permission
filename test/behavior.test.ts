import { afterAll, expect, test } from "bun:test";
import { evaluate } from "../src/gate";
import type { ConfigFile, ResolvedConfig, TraceEntry } from "../src/types";
import { allRulesets, builtin, cleanup, onlyRulesets, workspace } from "./support";

const item = workspace("pi-permission-behavior-");
afterAll(() => cleanup(item));

function load(settings: ConfigFile) {
  item.config({ defaultPermission: { commands: "allow", paths: "allow" }, ...settings });
  const config = item.load();
  expect(config.fatal).toBeUndefined();
  expect(config.warnings).toEqual([]);
  return config;
}

// These operations belong to one ruleset each. Preset membership is tested
// independently in audit.test.ts, not repeated with every command.
const operations = [
  ["irreversible", "block", ["git filter-repo --path src"]],
  ["secrets", "block", ["cat .env", "cat test.key"]],
  ["remote-exec", "prompt", ["docker exec app pwd", "docker-compose run web tool --dry-run"]],
  ["bulk-delete", "prompt", [
    "git reset --hard", "git checkout -- src/a.ts", "git restore .", "git restore --staged --worktree src/a.ts",
    "find . -delete", "gfind . -delete",
  ]],
  ["git-state", "prompt", ["git merge topic", "git update-ref refs/heads/topic HEAD", "git update-ref --stdin"]],
  ["database", "prompt", [
    "sqlx db drop", "sqlx database reset", "prisma migrate reset", "prisma db push --force-reset",
    "rails db:drop", "rake db:reset", "flyway clean",
  ]],
  ["migrate", "prompt", ["sqlx database create", "prisma db push", "prisma migrate deploy", "rails db:migrate", "flyway migrate"]],
  ["infra", "prompt", [
    "docker compose down -v", "docker-compose down --volumes",
    "kubectl replace --force -f pod.yaml", "kubectl apply --prune -f deploy/ -l app=demo", "kubectl apply --force -f app.yaml",
  ]],
  ["deploy", "prompt", [
    "kubectl replace -f pod.yaml", "kubectl apply --force-conflicts -f app.yaml", "helm upgrade app chart",
    "kubectl set env deployment/web MODE=prod --list=false",
  ]],
  ["dynamic-exec", "prompt", ["bun x tsx", "bunx tsx", "eval echo"]],
  ["record", "prompt", ["git commit -m msg", "LANG=C timeout 5 git commit -m msg", "git commit-tree HEAD^{tree}"]],
  ["remote-write", "prompt", ["gh pr create --fill", "gh pr merge 12"]],
  ["publish", "prompt", ["gh release create v1"]],
  ["runtime-args", "prompt", ["find . -exec echo {} +", "xargs echo"]],
  ["unreadable", "prompt", ["python job.py", "echo text | bash"]],
  ["privilege", "prompt", ["sudo ls", "chmod -R 777 tree", "chown -R --reference --help target"]],
] as const;

const presets = Object.entries(builtin.presets ?? {}).map(([preset, { include }]) => ({
  preset, include, config: load({ preset }),
}));

for (const [name, expected, commands] of operations) {
  test(`${name} controls its own operations independently of preset membership`, () => {
    const alone = load(onlyRulesets(name));
    const without = load(onlyRulesets(...allRulesets.include.filter((id) => id !== name)));
    for (const command of commands) {
      const check = (config: ResolvedConfig) => evaluate(config, "bash", { command }, item.project).kind;
      expect(check(alone), command).toBe(expected);
      expect(check(without), command).toBe("allow");
      for (const { preset, include, config } of presets) {
        expect(check(config), `${preset}: ${command}`).toBe(include.includes(name) ? expected : "allow");
      }
    }
  });
}

test("excluding a query from one rule does not authorize it or its other operations", () => {
  const view = "kubectl apply view-last-applied";
  const full = load(allRulesets);
  const run = (config: ResolvedConfig, command: string) => evaluate(config, "bash", { command }, item.project).kind;
  expect(run(full, view + " -f .env")).toBe("block");
  expect(run(full, "docker-compose --dry-run -f .env run app tool")).toBe("block");
  expect(run(full, "chmod -R --reference=.env 777")).toBe("block");
  expect(run(full, "chown -R --ref=.env target")).toBe("block");
  expect(run(full, "kubectl set env -f .env --list")).toBe("block");
  expect(run(full, `psql -c "SELECT 'DROP TABLE demo'" > .env`)).toBe("block");
  expect(run(full, `awk 'BEGIN {print "system("}' && git push`)).toBe("prompt");
  expect(run(full, view + " -f app.yml && git push")).toBe("prompt");
  const custom = load({
    ...allRulesets,
    commands: [{
      id: "inspect", action: "deny", when: { program: "kubectl", subcommand: [["apply", "view-last-applied"]] },
      examples: { match: [view + " -f app.yml"] },
    }],
  });
  expect(run(custom, view + " -f app.yml")).toBe("block");
});

test("Rails runner arguments are not tasks and still produce an unread fact", () => {
  const config = load(onlyRulesets("database", "migrate"));
  for (const command of ["rails runner 'puts ARGV[0]' db:drop", "rails r 'puts ARGV[0]' db:migrate"]) {
    const trace: TraceEntry[] = [];
    const decision = evaluate(config, "bash", { command }, item.project, (entry) => trace.push(entry));
    expect(decision.kind, command).toBe("allow");
    expect(trace).toContainEqual(expect.objectContaining({ source: { kind: "fact", fact: "runner-operand" } }));
    expect(trace).toContainEqual(expect.objectContaining({ source: { kind: "default", scope: "commands" } }));
  }
});

test("previews and ordinary queries use the command default, not an explicit grant", () => {
  const full = load(allRulesets);
  for (const [commands, verdict] of [["allow", "allow"], ["ask", "prompt"], ["deny", "block"]] as const) {
    const config = { ...full, defaultPermission: { commands, paths: "allow" as const } };
    for (const command of [
      "git status", "LC_ALL=C command git status", "git add src/main.ts", "git commit --short", "git push --dry-run", "docker exec --help", "npm run",
      "docker-compose --dry-run exec web pwd", "docker-compose --dry-run down -v",
      "chmod -R 755 777", "chown -R --help",
      "kubectl rollout status deployment/web", "kubectl -n demo apply view-last-applied deployment/web",
      "kubectl set env deployment/web --list", `psql -c "SELECT 'DROP TABLE demo'"`, `awk 'BEGIN {print "system("}'`,
      "rails routes -g db:drop", "rails routes --grep db:migrate", "rake -T db:drop", "prisma migrate status",
    ]) {
      const trace: TraceEntry[] = [];
      const result = evaluate(config, "bash", { command }, item.project, (entry) => trace.push(entry));
      expect(result.kind, command).toBe(verdict);
      expect(trace, command).toContainEqual(expect.objectContaining({
        action: commands, source: { kind: "default", scope: "commands" },
      }));
      expect(trace.some((entry) => entry.source.kind === "rule"), command).toBe(false);
    }
  }
});
