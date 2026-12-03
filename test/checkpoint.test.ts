import { afterAll, describe, expect, test } from "bun:test";
import { decide } from "../src/decide";
import { cleanup, workspace } from "./support";

const item = workspace("pi-permission-checkpoint-");
afterAll(() => cleanup(item));

item.config({ preset: "paranoid" });
const paranoid = item.load();

const action = (command: string) =>
  decide(command, paranoid.commands, paranoid.defaultPermission.commands, 0, { facts: paranoid.facts.ask }).action;

describe("a change is visible before it leaves the working tree", () => {
  test.each([
    "gh pr create --fill",
    "gh pr merge 12 --squash",
    "gh release create v1.0.0",
    "git rebase -i HEAD~3",
    "git revert HEAD",
    "git cherry-pick 1a2b3c",
    "git tag -a v1 -m release",
    "prisma migrate deploy",
    "alembic upgrade head",
    "rails db:migrate",
    "goose up",
    "sqlx migrate run",
    "flyway migrate",
    "knex migrate:latest",
    "manage.py migrate",
    "kubectl apply -f k8s/",
    "helm upgrade --install app ./chart",
  ])("asks about %s", (command) => {
    expect(action(command)).toBe("ask");
  });
});

describe("reading is not a checkpoint", () => {
  test.each([
    "gh pr view 12",
    "gh pr list",
    "gh pr checkout 12",
    "git rebase --continue",
    "git rebase --abort",
    "git tag",
    "git tag v1.0.0",
    "git tag -l",
    "prisma migrate status",
    "alembic current",
    "sqlx migrate info",
    "kubectl get pods",
    "kubectl describe pod web",
    "helm list",
  ])("stays quiet about %s", (command) => {
    expect(action(command)).toBe("allow");
  });
});

describe("the checkpoint pack belongs to the strictest level", () => {
  test("standard does not ask about commits or pull requests", () => {
    const standard = workspace("pi-permission-checkpoint-standard-");
    try {
      standard.config({ preset: "standard" });
      const config = standard.load();
      const verdict = decide("gh pr create --fill", config.commands, config.defaultPermission.commands, 0, {
        facts: config.facts.ask,
      });
      expect(verdict.action).toBe("allow");
      expect(config.rulesets.map((entry) => entry.id)).not.toContain("checkpoint");
      expect(paranoid.rulesets.map((entry) => entry.id)).toContain("checkpoint");
    } finally {
      cleanup(standard);
    }
  });

  test("the commit itself already asked, so commit is not duplicated here", () => {
    const askIds = paranoid.commands.ask.map((rule) => rule.id);
    expect(askIds).toContain("git-commit");
    expect(askIds.filter((id) => id === "git-commit")).toHaveLength(1);
    expect(action("git commit -m x")).toBe("ask");
  });
});
