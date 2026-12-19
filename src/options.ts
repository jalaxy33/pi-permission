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

/** Both kinds of script are reads. Only shell bodies can be followed. */
export type FileRole = "read" | "write" | "script" | "shell";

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
  files?: Record<string, FileRole>;
  abbreviate?: boolean;
  /** A wrapper's remaining words belong to the command it runs. */
  stopAtOperand?: boolean;
  /** find starts parsing its expression after paths, even with a leading --. */
  expressionAfterSeparator?: boolean;
  /** Aliases and equivalent positive spellings. The last switch wins. */
  switches?: string[][];
  /** Optional positional prefix before a verb, e.g. goose DRIVER DBSTRING. */
  beforeVerb?: { first: string[]; count: number };
  caseInsensitiveVerb?: boolean;
  /** Shorthand options that set multiple options at once. */
  implies?: Record<string, string[]>;
  /** A later option can cancel earlier spellings, including short aliases. */
  cancels?: Record<string, string[]>;
  /** Leading options that select a verb instead of modifying the following one. */
  verbFlags?: Record<string, string>;
  subcommands?: Record<string, OptionTable>;
}

const CANCEL_DRY_RUN = { "--no-dry-run": ["--dry-run", "-n"] };
const DOCKER_VALUE_FLAGS = ["-H", "--host", "--context", "--config", "--log-level"];
const DOCKER_EXEC = {
  text: ["-e", "--env", "-u", "--user", "-w", "--workdir", "--detach-keys"],
  files: { "--env-file": "read" },
  attached: ["e", "u", "w"],
  switches: [["--help"], ["--privileged"]],
  stopAtOperand: true,
} satisfies OptionTable;

// The first operand is the image. Options after it belong to the container,
// so a value before the image must not be mistaken for the image itself.
const DOCKER_RUN: OptionTable = {
  ...DOCKER_EXEC,
  switches: [...DOCKER_EXEC.switches, ["--use-api-socket"]],
  text: [
    ...DOCKER_EXEC.text, "-a", "--attach", "-c", "--cpu-shares", "-h", "--hostname", "-l", "--label",
    "-m", "--memory", "-p", "--publish", "--add-host", "--annotation", "--blkio-weight", "--blkio-weight-device",
    "--cap-add", "--cap-drop", "--cgroup-parent", "--cgroupns", "--cpu-count", "--cpu-percent", "--cpu-period",
    "--cpu-quota", "--cpu-rt-period", "--cpu-rt-runtime", "--cpus", "--cpuset-cpus", "--cpuset-mems",
    "--device-cgroup-rule", "--dns", "--dns-option", "--dns-search", "--domainname", "--entrypoint", "--expose",
    "--gpus", "--group-add", "--health-cmd", "--health-interval", "--health-retries", "--health-start-interval",
    "--health-start-period", "--health-timeout", "--io-maxbandwidth", "--io-maxiops", "--ip", "--ip6", "--ipc",
    "--isolation", "--link", "--link-local-ip", "--log-driver", "--log-opt", "--mac-address", "--memory-reservation",
    "--memory-swap", "--memory-swappiness", "--name", "--net", "--network", "--network-alias", "--oom-score-adj",
    "--pid", "--pids-limit", "--platform", "--pull", "--restart", "--runtime", "--security-opt", "--shm-size",
    "--stop-signal", "--stop-timeout", "--storage-opt", "--sysctl", "--tmpfs", "--ulimit", "--umask", "--userns",
    "--uts", "--volume-driver", "--volumes-from",
  ],
  value: ["-v", "--volume", "--mount", "--device", "--device-read-bps", "--device-read-iops",
    "--device-write-bps", "--device-write-iops"],
  files: { ...DOCKER_EXEC.files, "--label-file": "read", "--cidfile": "write" },
  attached: [...DOCKER_EXEC.attached, "a", "c", "h", "l", "m", "p", "v"],
};
const COMPOSE_EXEC = {
  ...DOCKER_EXEC,
  text: [...DOCKER_EXEC.text, "--index"],
  switches: [["--help"], ["--dry-run"]],
};
const COMPOSE: OptionTable = {
  text: ["--ansi", "--parallel", "--profile", "--progress", "-p", "--project-name"],
  files: { "-f": "read", "--file": "read", "--env-file": "read", "--project-directory": "read" },
  attached: ["f", "p"],
  switches: [["--help"], ["--dry-run"]],
  subcommands: {
    exec: COMPOSE_EXEC,
    run: {
      ...COMPOSE_EXEC,
      text: [...COMPOSE_EXEC.text, "--cap-add", "--cap-drop", "--entrypoint", "-l", "--label",
        "--name", "-p", "--publish", "--pull", "-v", "--volume"],
      files: { "--env-from-file": "read" },
      attached: ["e", "u", "w", "l", "p", "v"],
    },
    down: {
      text: ["--rmi", "-t", "--timeout"],
      switches: [["--help"], ["--dry-run"], ["-v", "--volumes"]],
    },
  },
};
const CONTAINER = { exec: DOCKER_EXEC, run: DOCKER_RUN, create: DOCKER_RUN };
const DOCKER: OptionTable = {
  value: DOCKER_VALUE_FLAGS,
  switches: [["--help"]],
  subcommands: { ...CONTAINER, container: { subcommands: CONTAINER, switches: [["--help"]] }, compose: COMPOSE },
};
const FIND: OptionTable = {
  expressionAfterSeparator: true,
  text: ["-name", "-iname", "-lname", "-ilname", "-path", "-ipath", "-wholename", "-iwholename",
    "-regex", "-iregex", "-printf"],
};
const DRY_RUN_MODES = ["--dry-run", "--dry-run=client", "--dry-run=server"];
const KUBECTL_VALUE_FLAGS = [
  "--context", "--kubeconfig", "-n", "--namespace", "--cluster", "--user", "-v", "--v",
  "--as", "--as-group", "--as-uid", "--as-user-extra", "--cache-dir", "--password", "--profile",
  "--proxy-url", "--request-timeout", "-s", "--server", "--tls-server-name", "--token", "--username", "--vmodule",
  "--storage-driver-buffer-duration", "--storage-driver-db", "--storage-driver-host",
  "--storage-driver-password", "--storage-driver-table", "--storage-driver-user",
];
const KUBECTL = {
  value: KUBECTL_VALUE_FLAGS,
  switches: [DRY_RUN_MODES, ["--help", "-h"], ["--force"], ["--prune"], ["--list"]],
  text: ["-l", "--selector", "--field-selector", "-o", "--output", "--field-manager", "--patch", "-p",
    "--timeout", "--grace-period", "--cascade", "--template", "--pod-selector"],
  files: {
    "-f": "read", "--filename": "read", "-k": "read", "--kustomize": "read", "--patch-file": "read",
    "--certificate-authority": "read", "--client-certificate": "read", "--client-key": "read",
    "--kuberc": "read", "--profile-output": "write",
  },
} satisfies OptionTable;
const KUBECTL_SET_ENV: OptionTable = {
  ...KUBECTL,
  text: [...KUBECTL.text, "-c", "--containers", "--from", "--prefix", "-e", "--env", "--keys"],
};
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

const PNPM_OPTIONS = {
  value: ["-C", "--dir", "--filter", "-F"],
  switches: [["--recursive", "-r"], ["--dry-run"], ["--help", "-h"]],
};

const SCRIPT_FILES = { "-f": "script", "--file": "script" } as const;
const SCHEDULED_SCRIPT: OptionTable = { files: { "-f": "shell" }, attached: ["f"] };
const VIM: OptionTable = { files: { "-S": "script" }, value: ["--cmd", "-c", "-u"] };

const TABLES: Record<string, OptionTable> = {
  shell: { value: SHELL_VALUE_FLAGS, cluster: SHELL_CLUSTER_LETTERS },
  env: {
    value: ["-S", "--split-string"],
    files: { "-C": "read", "--chdir": "read", "--env0-from": "read" },
    text: ["-u", "--unset", "-a", "--argv0"],
    attached: ["S", "C", "u", "a"],
    stopAtOperand: true,
  },
  sudo: {
    text: ["-u", "--user", "-g", "--group", "-p", "--prompt", "-h", "--host", "-C", "--close-from"],
    attached: ["u", "g", "p", "h", "C"],
    stopAtOperand: true,
  },
  doas: { value: ["-u", "-C"], stopAtOperand: true },
  pkexec: { value: ["--user"], stopAtOperand: true },
  rsync: {
    text: ["-e", "--rsh", "-f", "--filter", "--exclude", "--include", "--suffix", "--out-format",
      "--rsync-path", "--backup-dir", "--partial-dir", "-M", "--remote-option", "-B", "--block-size"],
    files: { "--exclude-from": "read", "--include-from": "read", "--files-from": "read", "--log-file": "write" },
    attached: ["e", "f", "M", "B"],
  },
  wipefs: { text: ["-o", "--offset", "-O", "--output", "-t", "--types"], attached: ["o", "O", "t"] },
  sfdisk: { text: ["-o", "--output", "-X", "--label", "-Y", "--label-nested"], attached: ["o", "X", "Y"] },
  "redis-cli": {
    text: ["-h", "-p", "-a", "-u", "-n", "-r", "-i", "--user", "--sni", "--repeat", "--interval", "-d", "-D"],
    files: { "-s": "read", "--cert": "read", "--key": "read", "--cacert": "read", "--cacertdir": "read" },
    caseInsensitiveVerb: true,
    stopAtOperand: true,
  },
  alembic: {
    files: { "-c": "read", "--config": "read" },
    text: ["-n", "--name", "-x"], attached: ["c", "n", "x"],
  },
  goose: {
    beforeVerb: {
      first: ["postgres", "mysql", "sqlite3", "spanner", "mssql", "azuresql", "redshift",
        "tidb", "clickhouse", "ydb", "starrocks", "turso"],
      count: 2,
    },
    files: {
      "-dir": "read", "--dir": "read", "-env": "read", "--env": "read", "-certfile": "read", "--certfile": "read",
      "-ssl-cert": "read", "--ssl-cert": "read", "-ssl-key": "read", "--ssl-key": "read",
    },
    text: ["-table", "--table", "-timeout", "--timeout"],
  },
  prisma: {
    files: { "--schema": "read", "--config": "read" },
    text: ["--name", "-n"],
  },
  rake: {
    files: { "-f": "read", "--rakefile": "read" },
    text: ["-I", "--libdir", "-r", "--require"],
    attached: ["f", "I", "r"],
  },
  sqlx: { files: { "--source": "read" }, text: ["--database-url", "-D"] },
  // fish takes the value against the flag, the other shells only after it.
  fish: { value: SHELL_VALUE_FLAGS, cluster: SHELL_CLUSTER_LETTERS, attached: ["c"] },
  python: {
    value: ["-m", "-c", "-W", "-X", "-Q", "--check-hash-based-pycs"],
    attached: ["c", "m", "W", "X", "Q"],
    cluster: ["m", "W", "X", "Q"],
  },
  // `node -e'…'` is rejected by node itself, so no attached value here.
  node: { value: ["-r", "--require", "--loader", "--import", "-e", "--eval", "-p", "--print", "--inspect-port"] },
  bun: {
    value: ["-e", "--eval", "-p", "--print"], attached: ["e"],
    files: { "--cwd": "read", "--config": "read" },
  },
  perl: { value: ["-I", "-M", "-e", "-E"], attached: ["I", "M", "e", "E"], cluster: ["I", "M", "e", "E"] },
  ruby: { value: ["-I", "-r", "-e"], attached: ["I", "r", "e"], cluster: ["I", "r", "e"] },
  php: { value: ["-r"], attached: ["r"], cluster: ["r"] },
  lua: { value: ["-e"], attached: ["e"], cluster: ["e"] },
  osascript: { value: ["-e"], attached: ["e"], cluster: ["e"] },
  pwsh: { value: ["-Command", "-EncodedCommand", "-File"] },
  powershell: { value: ["-Command", "-EncodedCommand", "-File"] },
  find: FIND,
  gfind: FIND,
  shred: {
    text: ["-n", "--iterations", "-s", "--size"], attached: ["n", "s"],
    files: { "--random-source": "read" },
  },
  fdisk: {
    value: ["-b", "-o", "-t", "-w", "-W", "-C", "-H", "-S"],
    attached: ["b", "o", "t", "w", "W", "C", "H", "S", "c", "L", "u"],
  },
  git: {
    verbFlags: { "-h": "help", "--help": "help", "-v": "version", "--version": "version" },
    value: ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"],
    subcommands: {
      add: {
        text: ["-U", "--unified", "--inter-hunk-context", "--chmod"],
        files: { "--pathspec-from-file": "read" },
        abbreviate: true,
        attached: ["U"],
        cancels: CANCEL_DRY_RUN,
      },
      archive: {
        text: ["--format", "--prefix", "--add-virtual-file", "--mtime", "--remote", "--exec"],
        files: { "-o": "write", "--output": "write", "--add-file": "read" },
        attached: ["o"], abbreviate: true,
      },
      branch: {
        implies: { "-D": ["--delete", "--force"], "-d": ["--delete"], "-f": ["--force"] },
        cancels: { "--no-force": ["-D", "-f", "--force"], "--no-delete": ["-D", "-d", "--delete"] },
      },
      checkout: {
        text: ["-b", "-B", "--orphan", "--conflict", "-U", "--unified", "--inter-hunk-context"],
        attached: ["b", "B", "U"],
        files: { "--pathspec-from-file": "read" },
        cancels: { "--no-patch": ["-p", "--patch"], "--no-force": ["-f", "--force"] },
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
        cancels: {
          "--no-dry-run": ["--dry-run"], "--no-short": ["--short"], "--no-long": ["--long"],
          "--no-porcelain": ["--porcelain"], "--no-null": ["-z", "--null"],
        },
      },
      push: {
        text: ["-o", "--push-option", "--recurse-submodules"],
        value: ["--repo", "--receive-pack", "--exec"],
        attached: ["o"],
        abbreviate: true,
        cancels: CANCEL_DRY_RUN,
      },
      reflog: { text: ["--grep"], abbreviate: true, cancels: CANCEL_DRY_RUN },
      restore: {
        text: ["-s", "--source", "--conflict", "-U", "--unified", "--inter-hunk-context"],
        attached: ["s", "U"],
        files: { "--pathspec-from-file": "read" },
        cancels: {
          "--no-staged": ["--staged", "-S"], "--no-worktree": ["--worktree", "-W"],
          "--no-patch": ["--patch", "-p"],
        },
      },
      stash: { text: ["-m", "--message"], attached: ["m"], abbreviate: true },
      tag: {
        text: ["-m", "--message", "-u", "--local-user", "--trailer", "--format", "--sort",
          "--cleanup", "--points-at"],
        files: { "-F": "read", "--file": "read" },
        attached: ["F", "m", "u"], abbreviate: true,
        cancels: {
          "--no-annotate": ["-a", "--annotate"], "--no-sign": ["-s", "--sign"],
          "--no-trailer": ["--trailer"], "--no-local-user": ["-u", "--local-user"],
        },
      },
      "update-ref": { text: ["-m"], attached: ["m"] },
    },
  },
  docker: DOCKER,
  podman: DOCKER,
  nerdctl: DOCKER,
  "docker-compose": COMPOSE,
  gh: { value: ["-R", "--repo"] },
  npm: { value: ["-w", "--workspace", "--prefix", "--registry", "--userconfig", "--cache"] },
  pnpm: {
    ...PNPM_OPTIONS,
    subcommands: { run: { ...PNPM_OPTIONS, stopAtOperand: true } },
  },
  yarn: { value: ["--cwd"] },
  kubectl: {
    ...KUBECTL,
    subcommands: { set: { ...KUBECTL, subcommands: { env: KUBECTL_SET_ENV } } },
  },
  helm: {
    value: HELM_VALUE_FLAGS,
    switches: [DRY_RUN_MODES, ["-h", "--help"]],
    text: ["--description", "--timeout", "--cascade", "--set", "--set-string", "--set-json",
      "--set-literal", "--version", "--repo", "--username", "--password"],
    files: { "-f": "read", "--values": "read", "--key-file": "read", "--cert-file": "read" },
  },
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
  awk: {
    files: SCRIPT_FILES,
    text: ["-v", "--assign", "-F", "--field-separator", "-e", "--source"],
    attached: ["f", "v", "F", "e"],
  },
  at: SCHEDULED_SCRIPT,
  batch: SCHEDULED_SCRIPT,
  crontab: { text: ["-u"], attached: ["u"] },
  vim: VIM,
  nvim: VIM,
  sed: {
    files: SCRIPT_FILES,
    text: ["-e", "--expression"],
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

export function tableOf(program: string): OptionTable | undefined {
  const name = normalizeProgram(program);
  const key = Object.hasOwn(TABLES, name) ? name : programFamily(name);
  if (!Object.hasOwn(TABLES, key)) return undefined;
  return TABLES[key];
}

function valueNames(table: OptionTable): string[] {
  return [...(table.value ?? []), ...(table.text ?? []), ...Object.keys(table.files ?? {})];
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
