/**
 * An approval names the object the user saw. Approving one thing must not
 * approve a different thing the same rule could also match.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { evaluate } from "../src/gate";
import { cleanup, workspace } from "./support";
import type { GateDecision } from "../src/gate";

const item = workspace("pi-permission-grants-");
afterAll(() => cleanup(item));

item.config({ preset: "paranoid", outsideCwd: { mode: "allow" } });
const config = item.load();

function decide(command: string, hasGrant: (key: string) => boolean = () => false): GateDecision {
  return evaluate(config, "bash", { command }, item.project, hasGrant);
}

/** The keys one approval would remember, and a grant function that holds them. */
function approve(command: string): (key: string) => boolean {
  const decision = decide(command);
  if (decision.kind !== "prompt") throw new Error(`${command} did not prompt: ${decision.kind}`);
  const keys = decision.grantKeys;
  return (key) => keys.includes(key);
}

const kind = (command: string, hasGrant?: (key: string) => boolean) => decide(command, hasGrant).kind;

describe("an approval names what the user saw", () => {
  test("the same command stays approved", () => {
    expect(kind("rm -r build", approve("rm -r build"))).toBe("allow");
    expect(kind("sudo ls /root", approve("sudo ls /root"))).toBe("allow");
  });

  test("a different object is a different decision", () => {
    expect(kind("rm -r dist", approve("rm -r build"))).toBe("prompt");
    expect(kind("sudo cat /etc/shadow", approve("sudo ls /root"))).toBe("prompt");
    expect(kind("dropdb production", approve("dropdb staging"))).toBe("prompt");
    expect(kind("mkfs.ext4 /dev/sda1", approve("mkfs.ext4 /dev/sdb1"))).toBe("prompt");
  });

  test("a relay approval does not cover another relay", () => {
    expect(kind(`eval "$CMD"`, approve("source ./helper.sh"))).toBe("prompt");
    expect(kind("exec ls", approve("source ./helper.sh"))).toBe("prompt");
    expect(kind("xargs grep x", approve("xargs rm -rf"))).toBe("prompt");
  });

  test("deleting outside the workspace is still a decision of its own", () => {
    // The path layer does not see /home, so the command rule is all there is.
    expect(kind("rm -r /home/dai", approve("rm -r build"))).toBe("prompt");
  });
});

describe("a path approval names the file", () => {
  const logs = workspace("pi-permission-grants-path-");
  afterAll(() => cleanup(logs));
  logs.config({
    preset: "minimal",
    paths: [{ id: "logs", patterns: ["*.log"], action: "ask" }],
  });
  const logConfig = logs.load();

  const read = (name: string, hasGrant: (key: string) => boolean = () => false) =>
    evaluate(logConfig, "read", { path: `${logs.project}/${name}` }, logs.project, hasGrant);

  test("one file approved, another still asks", () => {
    const first = read("a.log");
    expect(first.kind).toBe("prompt");
    const keys = first.kind === "prompt" ? first.grantKeys : [];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^path:logs:read:/);
    expect(read("a.log", (key) => keys.includes(key)).kind).toBe("allow");
    expect(read("b.log", (key) => keys.includes(key)).kind).toBe("prompt");
  });
});

describe("a checkpoint is approved per command line", () => {
  test("one commit does not approve the next", () => {
    expect(kind("git commit -m two", approve("git commit -m one"))).toBe("prompt");
    expect(kind("git commit -m one", approve("git commit -m one"))).toBe("allow");
  });

  test("one staging command does not approve the next", () => {
    expect(kind("git add -A", approve("git add -A"))).toBe("allow");
    expect(kind("git add file.txt", approve("git add -A"))).toBe("prompt");
    expect(kind("git add other.txt", approve("git add file.txt"))).toBe("prompt");
  });
});
