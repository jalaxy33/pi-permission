import { afterAll, describe, expect, test } from "bun:test";
import { decide } from "../src/decide";
import { allRulesets, cleanup, workspace } from "./support";

const item = workspace("pi-permission-checkpoint-");
afterAll(() => cleanup(item));

item.config(allRulesets);
const config = item.load();

const action = (command: string) =>
  decide(command, config.commands, config.defaultPermission.commands, { facts: config.facts }).action;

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

test("the shipped checks ask once for the commit itself", () => {
  const askIds = config.commands.ask.map((rule) => rule.id);
  expect(askIds.filter((id) => id === "git-commit")).toHaveLength(1);
  expect(action("git commit -m x")).toBe("ask");
});
