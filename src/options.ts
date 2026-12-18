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
  /** The flag takes a value, but we do not know whether it names a file. */
  value?: string[];
  /** Values that are text even when they look like paths. */
  text?: string[];
  /**
   * Single-letter flags whose value may be written against them: `sed -i.bak`,
   * `python3 -c'…'`, `curl -o/x`. A shell is not here: `bash -c'…'` is not a
   * command bash accepts, so the gate must not read it as one.
   */
  attached?: string[];
  /** Letters that take a value as they end a cluster: `-euo pipefail`, `-lc '…'`. */
  cluster?: string[];
  /** Operations on files named by option values. */
  files?: Record<string, "read" | "write">;
  abbreviate?: boolean;
  /** A later option can cancel earlier spellings, including short aliases. */
  cancels?: Record<string, string[]>;
  subcommands?: Record<string, OptionTable>;
}

const CANCEL_DRY_RUN = { "--no-dry-run": ["--dry-run", "-n"] };
const DOCKER_VALUE_FLAGS = ["-H", "--host", "--context", "--config", "--log-level"];
const KUBECTL_VALUE_FLAGS = [
  "--context", "--kubeconfig", "-n", "--namespace", "--cluster", "--user", "-v", "--v",
  "--as", "--as-group", "--as-uid", "--as-user-extra", "--cache-dir", "--password", "--profile",
  "--proxy-url", "--request-timeout", "-s", "--server", "--tls-server-name", "--token", "--username", "--vmodule",
  "--storage-driver-buffer-duration", "--storage-driver-db", "--storage-driver-host",
  "--storage-driver-password", "--storage-driver-table", "--storage-driver-user",
];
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
  "--repository-cache",
  "--kube-as-user",
  "--kube-as-group",
  "--kube-tls-server-name",
  "--qps",
  "--burst-limit",
  "--color",
  "--colour",
  "--content-cache",
];
const SHELL_VALUE_FLAGS = ["-o", "+o", "-O", "+O", "-c", "--init-file", "--rcfile"];
const SHELL_CLUSTER_LETTERS = ["o", "O", "c"];
const PATTERN_VALUE_FLAGS = ["-e", "--regexp", "-f", "--file"];

const TABLES: Record<string, OptionTable> = {
  shell: { value: SHELL_VALUE_FLAGS, cluster: SHELL_CLUSTER_LETTERS },
  env: { value: ["-S", "--split-string"], attached: ["S"] },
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
  fdisk: {
    value: ["-b", "-o", "-t", "-w", "-W", "-C", "-H", "-S"],
    attached: ["b", "o", "t", "w", "W", "C", "H", "S", "c", "L", "u"],
  },
  git: {
    value: ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"],
    subcommands: {
      add: {
        text: ["-U", "--unified", "--inter-hunk-context", "--chmod"],
        files: { "--pathspec-from-file": "read" },
        abbreviate: true,
        attached: ["U"],
        cancels: CANCEL_DRY_RUN,
      },
      clean: { text: ["-e", "--exclude"], attached: ["e"], abbreviate: true, cancels: CANCEL_DRY_RUN },
      commit: {
        text: [
          "-m", "--message", "-c", "--reedit-message", "-C", "--reuse-message", "--author", "--date",
          "--fixup", "--squash", "--trailer", "--cleanup", "-U", "--unified", "--inter-hunk-context",
        ],
        files: { "-F": "read", "--file": "read", "-t": "read", "--template": "read", "--pathspec-from-file": "read" },
        abbreviate: true,
        attached: ["m", "c", "C", "F", "t", "U", "S", "u"],
        // Here -n skips hooks, it does not mean --dry-run.
        cancels: { "--no-dry-run": ["--dry-run"] },
      },
      push: {
        text: ["-o", "--push-option", "--recurse-submodules"],
        value: ["--repo", "--receive-pack", "--exec"],
        attached: ["o"],
        abbreviate: true,
        cancels: CANCEL_DRY_RUN,
      },
      reflog: { text: ["--grep"], abbreviate: true, cancels: CANCEL_DRY_RUN },
      stash: { text: ["-m", "--message"], attached: ["m"], abbreviate: true },
    },
  },
  docker: { value: DOCKER_VALUE_FLAGS },
  podman: { value: DOCKER_VALUE_FLAGS },
  nerdctl: { value: DOCKER_VALUE_FLAGS },
  gh: { value: ["-R", "--repo"] },
  npm: { value: ["-w", "--workspace", "--prefix", "--registry", "--userconfig", "--cache"] },
  pnpm: { value: ["-C", "--dir", "--filter", "-F"] },
  yarn: { value: ["--cwd"] },
  kubectl: {
    value: KUBECTL_VALUE_FLAGS,
    files: {
      "--certificate-authority": "read", "--client-certificate": "read", "--client-key": "read",
      "--kuberc": "read", "--profile-output": "write",
    },
  },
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
  sort: { files: { "-o": "write", "--output": "write" }, attached: ["o"] },
  curl: { files: { "-o": "write", "--output": "write" }, attached: ["o"] },
  // `openssl -out/x` is rejected by openssl, so its values are separate only.
  openssl: { files: { "-in": "read", "-out": "write" } },
  unzip: { files: { "-d": "write" } },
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

export function tableOf(program: string, subcommand?: string): OptionTable | undefined {
  const name = normalizeProgram(program);
  const key = Object.hasOwn(TABLES, name) ? name : programFamily(name);
  if (!Object.hasOwn(TABLES, key)) return undefined;
  const table = TABLES[key];
  const commands = table?.subcommands;
  if (commands && subcommand !== undefined && Object.hasOwn(commands, subcommand)) return commands[subcommand];
  return table;
}

function valueNames(table: OptionTable): string[] {
  return [...(table.value ?? []), ...(table.text ?? []), ...Object.keys(table.files ?? {})];
}

/** The options this program is known to take a value for. */
export function valueFlags(program: string): Set<string> {
  const table = tableOf(program);
  return new Set(table && valueNames(table));
}

/**
 * Reads one token as an option with a value, in every spelling: the word after
 * it (`-o out`), the value against it (`-oout`), the value at the end of a
 * cluster (`-sSLo out`), or the long form (`--output=out`).
 */
export function optionValue(program: string, token: string): OptionValue | undefined {
  return readOption(tableOf(program), token);
}

/** Git accepts unambiguous prefixes, including for options that consume the next word. */
export function expandOption(table: OptionTable | undefined, token: string): string {
  if (!table?.abbreviate || !token.startsWith("--")) return token;
  const equals = token.indexOf("=");
  const name = equals < 0 ? token : token.slice(0, equals);
  const candidates = [...valueNames(table), ...Object.keys(table.cancels ?? {})];
  const matches = candidates.filter((flag) => flag.startsWith(name));
  return matches.length === 1 ? matches[0] + token.slice(name.length) : token;
}

export function readOption(table: OptionTable | undefined, token: string): OptionValue | undefined {
  if (!table || token === "-" || token === "--" || !token.startsWith("-")) return undefined;
  const takesValue = (flag: string) =>
    table.value?.includes(flag) || table.text?.includes(flag) || table.files?.[flag] !== undefined;

  if (token.startsWith("--")) {
    const equals = token.indexOf("=");
    if (equals > 2) return { flag: token.slice(0, equals), inline: token.slice(equals + 1), takesWord: false, letters: [] };
    return takesValue(token) ? { flag: token, takesWord: true, letters: [] } : undefined;
  }
  if (takesValue(token)) return { flag: token, takesWord: true, letters: [] };

  const body = token.slice(1);
  const letters: string[] = [];
  for (let at = 0; at < body.length; at += 1) {
    const letter = body[at] as string;
    const flag = `-${letter}`;
    const attached = table.attached?.includes(letter) ?? false;
    // An attached value may also sit in a cluster: `-ni.bak`, `-lc '…'`.
    const takes = takesValue(flag) || attached || (table.cluster?.includes(letter) ?? false);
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
    return { flag, takesWord: takesValue(flag) || (table.cluster?.includes(letter) ?? false), letters };
  }
  return undefined;
}

/** Whether this token takes its value from the word after it. */
export function takesNextWord(program: string, token: string): boolean {
  return optionValue(program, token)?.takesWord === true;
}
