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

## Limits

A guard, not a sandbox. It sees the command text and the paths in it, so anything a program resolves on its own is out of reach.

- Downloaded code is not inspected: `npx some-package`, `curl … | sh` and `at`/`cron` hand off to something the gate never reads.
- Shell aliases and functions are not expanded. `sh -c '...'` is followed three levels deep and then treated as unreadable, and a script that reads a variable (`sh -c "$DEPLOY"`) asks.
- A word that contains an expansion cannot name a program: `"$CMD" rm -rf x` asks instead of matching a program called `$CMD`.
- A program can read anything the user can once it runs: `python tools/build.py` is allowed, and the script may open `.env` itself. `dynamic-exec` only covers inline code (`python -c`), which is why the pack exists.
- Reads outside the workspace are not gated: a path rule is the only check on what the agent may read.
- Symlinks are followed: a link inside the workspace that points outside is treated as outside, and a path rule matches the file the link resolves to.
- Tools other than `bash`, `powershell` and the file tools (`read`, `grep`, `find`, `ls`, `write`, `edit`) are not inspected.

## Development

```bash
bun test
```

`pi-tui`, `pi-coding-agent` and `ajv` come from symlinks in `node_modules/`. The first two are peer dependencies that pi provides at runtime.

## Similar extensions

- [`@aliou/pi-guardrails`](https://pi.dev/packages/%40aliou/pi-guardrails): which inspires this plugin.
