/** Turns the argv of one simple command into the pieces rules match on. */

import { normalizeProgram } from "./program";

export interface Args {
  program: string;
  positional: string[];
  flags: Set<string>;
  joined: string;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Options that consume the next token, so a subcommand keeps its position. */
const DOCKER_VALUE_FLAGS = ["-H", "--host", "--context", "--config", "--log-level"];
const KUBECTL_VALUE_FLAGS = ["--context", "--kubeconfig", "-n", "--namespace", "--cluster", "--user", "-v", "--v"];
const HELM_VALUE_FLAGS = [
  "--kube-context",
  "--kubeconfig",
  "-n",
  "--namespace",
  "--kube-apiserver",
  "--kube-token",
  "--kube-ca-file",
  "--registry-config",
  "--repository-config",
];

/**
 * Options that take a value, per program, so the word after them is not a
 * subcommand. This is syntax, not policy: rules still say what a program means.
 * A program missing here keeps the old behaviour (its option values count as
 * positionals), which is visible as a rule that misses its subcommand.
 */
export const VALUE_FLAGS: Record<string, Set<string>> = {
  git: new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"]),
  docker: new Set(DOCKER_VALUE_FLAGS),
  podman: new Set(DOCKER_VALUE_FLAGS),
  nerdctl: new Set(DOCKER_VALUE_FLAGS),
  gh: new Set(["-R", "--repo"]),
  npm: new Set(["-w", "--workspace", "--prefix", "--registry", "--userconfig", "--cache"]),
  pnpm: new Set(["-C", "--dir", "--filter", "-F"]),
  yarn: new Set(["--cwd"]),
  kubectl: new Set(KUBECTL_VALUE_FLAGS),
  helm: new Set(HELM_VALUE_FLAGS),
  terraform: new Set(["-chdir"]),
  cargo: new Set(["--manifest-path"]),
  ssh: new Set([
    "-b",
    "-c",
    "-D",
    "-E",
    "-e",
    "-F",
    "-I",
    "-i",
    "-J",
    "-L",
    "-l",
    "-m",
    "-O",
    "-o",
    "-P",
    "-p",
    "-Q",
    "-R",
    "-S",
    "-W",
    "-w",
  ]),
  grep: new Set(["-e", "--regexp", "-f", "--file"]),
  egrep: new Set(["-e", "--regexp", "-f", "--file"]),
  rg: new Set(["-e", "--regexp", "-f", "--file"]),
  ag: new Set(["-e", "--regexp", "-f", "--file"]),
  awk: new Set(["-f", "--file"]),
  curl: new Set(["-o", "--output"]),
  openssl: new Set(["-in", "-out"]),
  unzip: new Set(["-d"]),
};

/** Index of the word that names the program; -1 for a line of assignments only. */
export function programWordIndex(argv: string[]): number {
  for (let i = 0; i < argv.length; i++) {
    if (!ASSIGNMENT.test(argv[i] as string)) return i;
  }
  return -1;
}

function programOf(argv: string[]): { program: string; index: number } | undefined {
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (ASSIGNMENT.test(token)) continue;
    return { program: normalizeProgram(token), index: i };
  }
  return undefined;
}

export function parseArgs(argv: string[]): Args | undefined {
  const head = programOf(argv);
  if (!head) return undefined;

  const positional: string[] = [];
  const flags = new Set<string>();
  const valueFlags = VALUE_FLAGS[head.program];
  let afterDoubleDash = false;

  for (let i = head.index + 1; i < argv.length; i++) {
    const token = argv[i] as string;
    if (afterDoubleDash) {
      positional.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (valueFlags?.has(token) && i + 1 < argv.length) {
      i += 1;
      continue;
    }
    if (token.startsWith("--")) {
      flags.add(token);
      flags.add(token.slice(2));
      // `--flag=value` also answers to its flag name, so a rule can name it
      // whatever value the caller attaches.
      const equals = token.indexOf("=");
      if (equals > 2) {
        flags.add(token.slice(0, equals));
        flags.add(token.slice(2, equals));
      }
      continue;
    }
    if (/^-[A-Za-z0-9]+$/.test(token)) {
      flags.add(token);
      for (const letter of token.slice(1)) flags.add(`-${letter}`);
      continue;
    }
    if (token.startsWith("-")) {
      flags.add(token);
      continue;
    }
    positional.push(token);
  }

  return { program: head.program, positional, flags, joined: argv.join(" ") };
}
