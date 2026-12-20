# pi-permission

Set permissions for Pi’s Bash, PowerShell and file tools: allow a call, ask for approval or block it.

## Install and check

```sh
pi install npm:@jalaxy33/pi-permission
```

Or install from GitHub: `pi install git:github.com/jalaxy33/pi-permission`.

In Pi, run `/reload`, then `/permission` to see the active settings. No configuration file is required.

`/permission:check` explains a Bash command **without running it**.

| Try in Pi | Default decision |
|---|---|
| `/permission:check git status` | `ALLOW` — no rule matches |
| `/permission:check sudo ls` | `PROMPT` — elevated privileges |
| `/permission:check cat .env` | `BLOCK` — protected file |

## Presets

A preset only selects [rulesets](docs/configuration.md#rulesets). Each row adds to the ones above it. You can [add or remove checks](docs/configuration.md#include) on any preset.

| Preset | Rulesets added |
|---|---|
| `minimal` | `irreversible`, `secrets` |
| `standard` (default) | `privilege`, `remote-exec` |
| `cautious` | `bulk-delete`, `database`, `infra`, `remote-write`, `publish` |
| `paranoid` | `record`, `git-state`, `migrate`, `deploy`, `dynamic-exec`, `runtime-args`, `unreadable` |

Unmatched commands and paths default to `allow`. The separate check for [writes outside the workspace](docs/configuration.md#outsidecwd) also defaults to `allow`.

## Customize permissions

Edit `~/.pi/agent/permission.json` globally or `.pi/permission.json` in a trusted project.

For example, start with `standard` and add just `remote-write` from `cautious`:

```json
{
  "preset": "standard",
  "include": { "add": ["remote-write"] }
}
```

Run `/permission:reload`, then `/permission:check git push`. The example changes the default result from `ALLOW` to `PROMPT`. `/permission:check git status` still shows `ALLOW`.

Use any preset and ruleset names from the table above. Omit `preset` to keep the inherited one. [More options](docs/configuration.md).

## Answer a prompt

Approval covers the whole tool call, once. A refusal from any check blocks the call.

| Key | Action |
|---|---|
| `y` or `Enter` | Allow once |
| `n`, `Esc` or `Ctrl+C` | Deny |
| `s` | Deny and stop the turn (local prompts only) |
| `j` / `k` or `↓` / `↑` | Scroll |
| `o` | Expand or collapse |

An unanswered prompt blocks the call. [Timeouts and forwarding](docs/configuration.md#confirmations).

This is not a sandbox. The extension checks tool inputs, not everything a program might do. Native testing covers Linux only.

[Design principles](docs/principles.md) · [Inspired by pi-guardrails](https://pi.dev/packages/%40aliou/pi-guardrails)
