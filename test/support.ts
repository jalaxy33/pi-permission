import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { defaultConfigPath, readJson } from "../src/rulesets";
import type { IncludeRef } from "../src/types";

export const builtin = readJson(defaultConfigPath(), [])!;

// include replaces extras, not preset members. Remove just the inherited members.
export function onlyRulesets(...include: IncludeRef[]) {
  const id = typeof builtin.preset === "string" ? builtin.preset : builtin.preset?.id;
  return id ? { preset: { id, remove: builtin.presets![id]!.include }, include } : { include };
}

export const allRulesets = onlyRulesets(...Object.keys(builtin.rulesets ?? {}));

export interface Workspace {
  root: string;
  home: string;
  project: string;
  globalPath: string;
  projectPath: string;
  global: (data: unknown) => void;
  config: (data: unknown) => void;
  file: (rel: string, text: string) => void;
  load: (trusted?: boolean) => ReturnType<typeof loadConfig>;
}

// Only tests that create a directory link should depend on a linked workspace.
export function tempDir(prefix: string): string {
  return mkdtempSync(join(realpathSync(tmpdir()), prefix));
}

export function bashPath(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

export function workspace(prefix = "pi-permission-test-"): Workspace {
  const root = tempDir(prefix);
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  mkdirSync(join(project, ".pi"), { recursive: true });
  const globalPath = join(home, ".pi", "agent", "permission.json");
  const projectPath = join(project, ".pi", "permission.json");
  return {
    root,
    home,
    project,
    globalPath,
    projectPath,
    global: (data) => writeFileSync(globalPath, JSON.stringify(data)),
    config: (data) => writeFileSync(projectPath, JSON.stringify(data)),
    file: (rel, text) => {
      const path = join(project, rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, text);
    },
    load: (trusted = true) => loadConfig(project, trusted, { globalPath, projectPath }),
  };
}

export function cleanup(workspace: Workspace): void {
  rmSync(workspace.root, { recursive: true, force: true });
}
