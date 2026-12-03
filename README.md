# pi-permission

A permission gate for pi. Every tool call gets one of three answers: run it, ask the user, or block it.

Three gates, checked in order:

1. **Path rules** — file tools and bash paths are matched by operation: `read`, `write`, `delete`. A match can deny, ask, or allow.
2. **Outside the workspace** — a write or delete outside the session `cwd` asks first, unless the path is on the allow list.
3. **Commands** — each command in a bash string is matched against command rules. Text inside heredocs, quotes and comments is never matched, and a command the splitter cannot resolve (an unterminated quote, `$(` or heredoc) asks instead of guessed at.

When nothing matches, `defaultPermission` decides: `allow` (default), `ask`, or `deny`.

## Install

```bash
pi install npm:@jalaxy33/pi-permission
```

From the repository:

```bash
pi install git:github.com/jalaxy33/pi-permission
```

Then run `/reload`.

## Keys

| Key | Action |
|---|---|
| `y` / `Enter` | allow once |
| `a` | allow this rule with these flags, this rule and operation, or this exact path, for the rest of the session |
| `n` / `Esc` / `Ctrl+C` | deny; the turn continues |
| `s` | deny and stop the turn |
| `j` / `k` / `↑` / `↓` · `o` | scroll · expand the command view |

Without a UI the gate fails closed: a call that would ask is blocked instead.

## Commands

| Command | Action |
|---|---|
| `/permission` | show the active preset, selected rulesets, removals, defaults, sources and warnings |
| `/permission:reload` | re-read the config without restarting pi |

## Concepts

| Concept | What it is |
|---|---|
| **ruleset** | A leaf bundle of rules. It never includes another ruleset, so references cannot form a cycle. |
| **preset** | A permission level: `minimal`, `standard`, `cautious`, `paranoid`. A flat list of rulesets. |
| **config file** | Picks one preset, adds rulesets, and may override rules. |

Presets and include lists are single values: the last config file that declares one replaces the value below it. Rules merge, and a config rule overrides a bundled rule with the same `id`.

## Configuration

| File | Scope |
|---|---|
| `~/.pi/agent/permission.json` | all projects |
| `<project>/.pi/permission.json` | one project, only after the project is trusted |

```json
{
  "preset": { "id": "cautious", "remove": ["bulk-delete"] },
  "include": [
    "git-local",
    { "id": "git-remote", "remove": ["gh-delete"] }
  ],
  "defaultPermission": { "commands": "allow", "paths": "allow" },
  "outsideCwd": { "mode": "ask", "allowPaths": ["~/work/shared/**"] },
  "rulesets": {
    "local": "./rules/local.json"
  },
  "commands": {
    "allow": [{ "id": "git-push", "program": "git", "args": ["push"] }]
  },
  "paths": [
    { "id": "prod-config", "patterns": ["config/prod*.yml"], "action": "ask" }
  ]
}
```

- `remove` on a `preset` entry drops rulesets; on an `include` entry it drops rule ids from that ruleset. It never reaches another ruleset.
- A ruleset file contains only `description`, `commands` and `paths`. To replace a shipped ruleset, define it under the same name in `rulesets`; `/permission` reports the shadow.
- A config rule with the same `id` as a bundled rule replaces it. Changing a `deny` rule into `ask` or `allow` is reported as a warning.

Field-by-field reference and matching rules: [docs/configuration.md](docs/configuration.md).

## Shipped rulesets

| Ruleset | Contents |
|---|---|
| `irreversible` | git history rewrites and ref deletion (deny), `dd of=`, `mkfs*`, `wipefs`, `blkdiscard`, `fdisk` family, `shred` |
| `secrets` | `.env` files and private keys (path rules, deny) |
| `privilege` | `sudo`/`doas`/`pkexec`, privileged containers, recursive `chmod 777`/`chown` |
| `bulk-delete` | `rm -r`, `find -delete`, `xargs rm`, `truncate`, `rsync --delete`, `git clean`, stash drop, worktree remove |
| `git-local` | `git add`, `commit`, `merge`, `reset --hard`, discard, branch/tag delete |
| `git-remote` | `git push`; `--force-with-lease` stays allowed |
| `publish` | package publishing (`npm`, `bun`, `pnpm`, `yarn`, `cargo`, `gem`), `gh delete` |
| `database` | `dropdb`, SQL `DROP`/`TRUNCATE`, Redis `FLUSH` |
| `infra` | terraform apply/destroy, kubectl delete/drain, helm uninstall, docker volume/prune |
| `dynamic-exec` | programs whose real command cannot be read: `env` with flags, `eval`, `source`, `exec`, `strace`, `xargs`, `busybox`, `find -exec`/`-delete`, `python -c`, `node -e`, `deno eval`, `perl -e`, `awk 'BEGIN{system(...)}'`, `pwsh` |

## Presets

| Preset | Level | Adds |
|---|---|---|
| `minimal` | 1 | `irreversible`, `secrets` |
| `standard` | 2 | `minimal` + `privilege` |
| `cautious` | 3 | `standard` + `bulk-delete`, `database`, `infra`, `git-remote`, `publish` |
| `paranoid` | 4 | `cautious` + `git-local` |

Every preset also includes `dynamic-exec`. It does not add risk levels, it closes a hole in reading the command: a program can hide the real command behind another one, and asking about the wrapper is the only answer that works for the ones with no closed option table.

The shipped default is `standard`: `git add`/`commit` and `rm -rf node_modules` stay quiet, while `sudo`, `.env`, device writes and git history rewrites are still gated. Move up a level for more prompts, or list the rulesets you want.

Wrappers with a closed option table are peeled before matching, so the inner command decides and the prompt names it: `timeout 60 git push` asks because it is a push, `time ls` runs because it is `ls`. Peeling covers `time`, `nice`, `nohup`, `setsid`, `timeout`, `stdbuf`, `command`, and `env` in its `VAR=VAL` form. `env -S`, `xargs`, `find -exec`, `busybox`, `eval` and `source` stay whole: their command exists only at runtime.

Shell keywords are peeled the same way, so `if …; then rm -rf x; fi` and `for f in *; do rm -rf "$f"; done` are judged by the command they run.

If you do not want the remaining prompts, drop the ruleset for your config and accept that those programs run unguarded:

```json
{ "preset": { "id": "paranoid", "remove": ["dynamic-exec"] } }
```

## Upgrading to 0.5.0

The release is a fix for commands that slipped past the gate, and it changes what you see:

- Programs are normalized before matching: `bash.exe`, `git.exe`, `C:/bin/bash.exe` are now the programs they name.
- `if`, `for`, `then`, `do`, `!` and `{` no longer hide the command they precede.
- Wrappers with a closed option table are peeled, so `timeout 60 git push` asks because it is a push and `time ls` runs. The same wrapper approvals no longer cover other commands.
- A program name built from a substitution, escape or glob (`"$CMD"`, `\rm`, `r[m]`) asks instead of falling through.
- A program's script input is judged: `bash deploy.sh` and `bash <<EOF` are read, `python job.py` asks once per file content, and stdin (`curl … | bash`) asks without a grant.
- The `powershell` tool asks and cannot be granted, rather than being read as bash.
- A config file that is not valid JSON is fatal instead of dropping its rules.
- An outside-workspace grant names the exact path, not its directory.

## Limits

A guard, not a sandbox. The strongest thing it can promise is that nothing the command text leaves unreadable runs silently. It cannot promise to block everything that should be blocked: a program resolves its own behaviour once it runs.

- It only reads the command text. A program name built from a substitution, escape or glob asks instead of matching (`"$CMD"`, `\rm`, `r[m]`); a name in quotes is still a name.
- A shell script is read and judged like a command line: `bash deploy.sh`, `bash <<EOF` and `sh -c '...'` (three levels) are followed. `-n` is not followed, since it runs nothing.
- Another language is asked about, not parsed: `python job.py` asks once per file content, and `python -c`, `node -e`, `awk 'BEGIN{system(...)}'` are covered by `dynamic-exec`. Once allowed, the script can still read anything the user can, `.env` included.
- A script on stdin is not visible in the command text, so `curl … | bash`, `bash < deploy.sh`, `sh -s` and `<<<` ask and cannot be granted for the session.
- Not covered at all: downloaded code run later (`npx some-package`, `at`, `cron`), remote or nested execution (`ssh host '…'`, `docker exec`, `flock`), project-defined scripts (`make`, `npm run`, `bun run`), and `rm` without `-r`.
- Shell aliases and functions are not expanded; `shellCommandPrefix` from Pi's settings is executed but never judged, and the gate warns when it is set.
- Reads outside the workspace are not gated: a path rule is the only check on what the agent may read.
- Symlinks are followed: a link inside the workspace that points outside is treated as outside, and a path rule matches the file the link resolves to.
- Only `bash`, `powershell` and the file tools (`read`, `grep`, `find`, `ls`, `write`, `edit`) are inspected. The `codemode` script itself is not judged — its nested tool calls are — and `models.classify` inside a script never reaches the gate.

## Development

```bash
bun test
```

`pi-tui`, `pi-coding-agent` and `ajv` come from symlinks in `node_modules/`. The first two are peer dependencies that pi provides at runtime.

## Similar extensions

- [`@aliou/pi-guardrails`](https://pi.dev/packages/%40aliou/pi-guardrails): which inspires this plugin.
