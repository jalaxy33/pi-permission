# pi-permission

A permission gate for pi. Every tool call gets one of three answers: run it, ask the user, or block it.

Three gates, checked in order:

1. **Path rules** — file tools and bash paths are matched by operation: `read`, `write`, `delete`. A match can deny, ask, or allow.
2. **Outside the workspace** — a write or delete outside the session `cwd` asks first, unless the path is on the allow list.
3. **Commands** — each command in a bash string is matched against command rules. Text inside heredocs, quotes and comments is never matched.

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
| `a` | allow this rule with these flags, this rule and operation, or this directory, for the rest of the session |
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

## Presets

| Preset | Level | Adds |
|---|---|---|
| `minimal` | 1 | `irreversible`, `secrets` |
| `standard` | 2 | `minimal` + `privilege` |
| `cautious` | 3 | `standard` + `bulk-delete`, `database`, `infra`, `git-remote`, `publish` |
| `paranoid` | 4 | `cautious` + `git-local` |

The shipped default is `standard`: `git add`/`commit` and `rm -rf node_modules` stay quiet, while `sudo`, `.env`, device writes and git history rewrites are still gated. Move up a level for more prompts, or list the rulesets you want.

## Limits

A guard, not a sandbox. It sees the command text and the paths in it, so anything a program resolves on its own is out of reach.

- `python -c "open('.env')"` passes.
- Shell aliases, functions and `eval` are not expanded. `sh -c '...'` is followed, but a wrapper in front of a command (`env`, `command`, `nice`, `nohup`, …) is not unwrapped.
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
