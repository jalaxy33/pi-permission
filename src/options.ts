/**
 * Where an option's value is written.
 *
 * `git -C /repo`, `sed -i.bak`, `python3 -c'…'` and `curl -sSLo /x` each name a
 * value; only the spelling differs. Which option takes one is syntax — the
 * config cannot say it — so a single table answers it for every reader: the
 * argv splitter, the path layer, and the script finder.
 *
 * A program missing here keeps the old behaviour (its option values count as
 * operands), which is visible as a rule that misses its subcommand.
 */

import { normalizeProgram, programFamily } from "./program";

export interface OptionTable {
  /** Flags whose value is the word after them. */
  value: string[];
  /**
   * Single-letter flags whose value may be written against them: `sed -i.bak`,
   * `python3 -c'…'`, `curl -o/x`. A shell is not here: `bash -c'…'` is not a
   * command bash accepts, so the gate must not read it as one.
   */
  attached?: string[];
  /** Letters that take a value as they end a cluster: `-euo pipefail`, `-lc '…'`. */
  cluster?: string[];
}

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
const SHELL_VALUE_FLAGS = ["-o", "+o", "-O", "+O", "-c", "--init-file", "--rcfile"];
const SHELL_CLUSTER_LETTERS = ["o", "O", "c"];
const PATTERN_VALUE_FLAGS = ["-e", "--regexp", "-f", "--file"];

const TABLES: Record<string, OptionTable> = {
  shell: { value: SHELL_VALUE_FLAGS, cluster: SHELL_CLUSTER_LETTERS },
  // fish takes the value against the flag, the other shells only after it.
  fish: { value: SHELL_VALUE_FLAGS, cluster: SHELL_CLUSTER_LETTERS, attached: ["c"] },
  python: {
    value: ["-m", "-c", "-W", "-X", "-Q", "--check-hash-based-pycs"],
    attached: ["c", "m", "W", "X", "Q"],
    cluster: ["m", "W", "X", "Q"],
  },
  // `node -e'…'` is rejected by node itself, so no attached value here.
  node: { value: ["-r", "--require", "--loader", "--import", "-e", "--eval", "-p", "--print", "--inspect-port"] },
  bun: { value: ["-e", "--eval", "-p", "--print"], attached: ["e"] },
  perl: { value: ["-I", "-M", "-e", "-E"], attached: ["I", "M", "e", "E"], cluster: ["I", "M", "e", "E"] },
  ruby: { value: ["-I", "-r", "-e"], attached: ["I", "r", "e"], cluster: ["I", "r", "e"] },
  php: { value: ["-r"], attached: ["r"], cluster: ["r"] },
  lua: { value: ["-e"], attached: ["e"], cluster: ["e"] },
  osascript: { value: ["-e"], attached: ["e"], cluster: ["e"] },
  pwsh: { value: ["-Command", "-EncodedCommand", "-File"] },
  powershell: { value: ["-Command", "-EncodedCommand", "-File"] },
  git: {
    value: ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"],
  },
  docker: { value: DOCKER_VALUE_FLAGS },
  podman: { value: DOCKER_VALUE_FLAGS },
  nerdctl: { value: DOCKER_VALUE_FLAGS },
  gh: { value: ["-R", "--repo"] },
  npm: { value: ["-w", "--workspace", "--prefix", "--registry", "--userconfig", "--cache"] },
  pnpm: { value: ["-C", "--dir", "--filter", "-F"] },
  yarn: { value: ["--cwd"] },
  kubectl: { value: KUBECTL_VALUE_FLAGS },
  helm: { value: HELM_VALUE_FLAGS },
  terraform: { value: ["-chdir"] },
  cargo: { value: ["--manifest-path"] },
  ssh: {
    value: [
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
    ],
    attached: ["b", "c", "D", "E", "e", "F", "I", "i", "J", "L", "l", "m", "O", "o", "P", "p", "Q", "R", "S", "W", "w"],
  },
  grep: { value: PATTERN_VALUE_FLAGS, attached: ["e", "f"] },
  egrep: { value: PATTERN_VALUE_FLAGS, attached: ["e", "f"] },
  rg: { value: PATTERN_VALUE_FLAGS, attached: ["e", "f"] },
  ag: { value: PATTERN_VALUE_FLAGS, attached: ["e", "f"] },
  // The awk family takes its script from `-f`; `gawk`/`mawk`/`nawk` are the
  // same syntax, and without these entries the named file is unreadable.
  awk: { value: ["-f", "--file"], attached: ["f"] },
  gawk: { value: ["-f", "--file"], attached: ["f"] },
  mawk: { value: ["-f", "--file"], attached: ["f"] },
  nawk: { value: ["-f", "--file"], attached: ["f"] },
  // `at -f file` and `batch -f file` hand the file to a shell; without the
  // entry the file is neither read nor recorded.
  at: { value: ["-f"], attached: ["f"] },
  batch: { value: ["-f"], attached: ["f"] },
  // The editor runs the script `-S` names.
  vim: { value: ["-S", "--cmd", "-c", "-u"] },
  nvim: { value: ["-S", "--cmd", "-c", "-u"] },
  sed: {
    value: ["-e", "-f", "--expression", "--file"],
    attached: ["e", "f", "i"],
    cluster: ["e", "f"],
  },
  sort: { value: ["-o", "--output"], attached: ["o"] },
  curl: { value: ["-o", "--output"], attached: ["o"] },
  // `openssl -out/x` is rejected by openssl, so its values are separate only.
  openssl: { value: ["-in", "-out"] },
  unzip: { value: ["-d"] },
};

export interface OptionValue {
  /** The option this token names: `-c`, `-o`, `--output`. */
  flag: string;
  /** The value written against the option; absent when the value is the next word. */
  inline?: string;
  /** Whether the word after the option is its value. */
  takesWord: boolean;
  /** Letters of a cluster before the value-taking one: `-lc` also names `-l`. */
  letters: string[];
}

function tableOf(program: string): OptionTable | undefined {
  const name = normalizeProgram(program);
  return TABLES[name] ?? TABLES[programFamily(name)];
}

/** The options this program is known to take a value for. */
export function valueFlags(program: string): Set<string> {
  return new Set(tableOf(program)?.value ?? []);
}

/**
 * Reads one token as an option with a value, in every spelling: the word after
 * it (`-o out`), the value against it (`-oout`), the value at the end of a
 * cluster (`-sSLo out`), or the long form (`--output=out`).
 */
export function optionValue(program: string, token: string): OptionValue | undefined {
  if (token === "-" || token === "--" || !token.startsWith("-")) return undefined;
  const table = tableOf(program);
  if (!table) return undefined;
  const value = new Set(table.value);

  if (token.startsWith("--")) {
    const equals = token.indexOf("=");
    if (equals > 2) return { flag: token.slice(0, equals), inline: token.slice(equals + 1), takesWord: false, letters: [] };
    return value.has(token) ? { flag: token, takesWord: true, letters: [] } : undefined;
  }
  if (value.has(token)) return { flag: token, takesWord: true, letters: [] };

  const body = token.slice(1);
  const letters: string[] = [];
  for (let at = 0; at < body.length; at += 1) {
    const letter = body[at] as string;
    const flag = `-${letter}`;
    const attached = table.attached?.includes(letter) ?? false;
    // An attached value may also sit in a cluster: `-ni.bak`, `-lc '…'`.
    const takes = value.has(flag) || attached || (table.cluster?.includes(letter) ?? false);
    if (!takes) {
      // `-name` and friends are clusters of letters, not options with values;
      // any other punctuation is not an option this table can speak about.
      if (!/^[A-Za-z0-9]$/.test(letter)) return undefined;
      letters.push(flag);
      continue;
    }
    const rest = body.slice(at + 1);
    if (rest !== "") {
      // The value is written against the option. Where the table does not say
      // that this flag accepts one, the token is not a shape the gate can read,
      // and it stays opaque (`openssl -inkey`, `git -ccore.pager=cat`).
      return attached ? { flag, inline: rest, takesWord: false, letters } : undefined;
    }
    // Nothing against it: a value-taking flag reads the next word (`-o out`),
    // an option whose value is optional does not (`sed -i`).
    return { flag, takesWord: value.has(flag) || (table.cluster?.includes(letter) ?? false), letters };
  }
  return undefined;
}

/** Whether this token takes its value from the word after it. */
export function takesNextWord(program: string, token: string): boolean {
  return optionValue(program, token)?.takesWord === true;
}
