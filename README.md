# pi-permission

A permission gate for pi. Every call this plugin inspects is allowed, asks, or is blocked, checked in this order:

1. **Path rules** — file tools and bash paths, by operation: `read`, `write`, `delete`.
2. **Outside the workspace** — writes and deletes outside the session `cwd`.
3. **Commands** — every command in a bash string.

Unmatched calls fall to `defaultPermission`, `allow` by default.

## Install

```bash
pi install npm:@jalaxy33/pi-permission
```

Or from github:

```bash
pi install git:github.com/jalaxy33/pi-permission
```

Then run `/reload`.

## Keys

| Key | Action |
|---|---|
| `y` / `Enter` | allow once |
| `n` / `Esc` / `Ctrl+C` | deny; the turn continues |
| `s` | deny and stop the turn (the prompt that raised the ask only) |
| `j` / `k` / `↑` / `↓` · `o` | scroll · expand the command |

A prompt in a session that was named to answer someone else's ask offers allow or deny only.

A TUI prompt with no input for `askTimeoutMs` (90 seconds by default) closes and blocks with `confirmation failed`; any key restarts the clock. The call is not performed.

Without a UI, a call that would ask is blocked at once unless the session names another session to answer it.

## Commands

| Command | Action |
|---|---|
| `/permission` | active preset, rulesets, defaults, sources, session id, ask route, ask timeout, warnings |
| `/permission:check <command>` | explain one decision: the rules that matched and the trace behind it |
| `/permission:rules [deny\|ask\|allow]` | list the rule ids of one section |
| `/permission:reload` | re-read the config without restarting pi |

## Configuration

| File | Scope |
|---|---|
| `~/.pi/agent/permission.json` | all projects |
| `<project>/.pi/permission.json` | one project, after the project is trusted |

An example configuration:

```json
{
  "preset": { "id": "cautious", "remove": ["bulk-delete"] },
  "include": ["git-local", { "id": "publish", "remove": ["gh-delete"] }],
  "defaultPermission": { "commands": "allow", "paths": "allow" },
  "outsideCwd": { "mode": "ask", "allowPaths": ["~/work/shared/**"] },
  "askTimeoutMs": 90000,
  "rulesets": { "local": "./rules/local.json" },
  "commands": {
    "allow": [{ "id": "git-push", "program": "git", "args": ["push"] }]
  },
  "paths": [
    { "id": "prod-config", "patterns": ["config/prod*.yml"], "action": "ask" }
  ]
}
```

### Shipped defaults

When no config file overrides them:

| Key | Default |
|---|---|
| `preset` | `standard` |
| `defaultPermission` | `allow` for commands and paths |
| `outsideCwd` | `allow` for writes and deletes outside the workspace |
| `askTimeoutMs` | 90000 ms (90 seconds) |
| `enabled` | `true` for commands and paths |

The shipped allow list (`/tmp/**`, `/dev/**`, `~/.pi/agent/**`, `~/.cache/**`, `~/.bun/**`, `~/.npm/**`, `~/.local/share/**`) applies when `outsideCwd` is `ask` or `block`. Reads outside the workspace are not gated.

Full reference: [`docs/configuration.md`](docs/configuration.md).

## Presets

| Preset | Includes |
|---|---|
| `minimal` | `irreversible`, `secrets`, `unreadable`, `dynamic-exec` |
| `standard` | `minimal` + `privilege` |
| `cautious` | `standard` + `bulk-delete`, `database`, `infra`, `git-remote`, `publish` |
| `paranoid` | `cautious` + `git-local`, `checkpoint` |

## Rulesets

| Ruleset | Guards |
|---|---|
| `irreversible` | git history rewrites, `dd of=`, `mkfs*`, `wipefs`, `blkdiscard`, `fdisk`, `shred` |
| `secrets` | `.env` files and private keys |
| `privilege` | `sudo`, `doas`, `pkexec`, privileged containers, recursive `chmod 777`/`chown` |
| `bulk-delete` | `rm -r`, `truncate`, `rsync --delete`, `git clean`, stash drop, worktree remove (find/xargs are covered by `dynamic-exec`) |
| `git-local` | `commit`, `merge`, `reset --hard`, discard, branch and tag delete |
| `git-remote` | `git push`; `--force-with-lease` stays allowed |
| `publish` | package publishing, `gh delete` |
| `database` | `dropdb`, SQL `DROP`/`TRUNCATE`, Redis `FLUSH` |
| `infra` | terraform, kubectl delete/drain, helm uninstall, docker prune |
| `unreadable` | commands the gate can see but not read: a program name built at runtime, a script file, an inline heredoc, a script on stdin, `-c` code the shell builds, an unparsed shell. A program named by path, a runner's operand and an alias defined in the command are recorded the same way but are not asked by default |
| `checkpoint` | moments that package a change, so it can still be reviewed: `git add`, `rebase`/`revert`/`cherry-pick`, annotated tags, `gh pr create`/`merge`, `gh release create`, database migrations, `kubectl apply`, `helm upgrade` |
| `dynamic-exec` | commands whose real program cannot be read: `env -S`, `xargs`, `find -exec`, `eval`, `source`, `python -c`, `node -e`, `pwsh`, `cmd`, `busybox`, `ssh host cmd`, `docker exec`, `docker container exec`, `docker compose run`/`exec`, `docker-compose run`/`exec`, `kubectl exec` |
| `codemode-first` | Not in any preset. A workflow choice, not a safety level: inline interpreters (`python -c`, `node`/`bun`/`deno`/`perl`/`ruby`/`php`/`lua`/`pwsh` inline code, a heredoc script) and in-place rewrites (`sed -i`, `vim -c`) are refused, and the message names codemode or the edit tool instead. Filters whose normal interface is the command string (`awk`, `jq`, `sqlite3`) and runners (`npx`, `make`, `docker run`) stay with `dynamic-exec`: the filters are never judged, and a runner's operand is recorded but falls to the default permission. Neither is part of this pack |

`codemode-first` is the only ruleset that is not a safety level, so no preset
contains it: include it by name, and remove or override single rules by id when
one of them does not fit the work (`include` with `remove`, or a rule with the
same id in your config). Its rules cover what `dynamic-exec` already asks about,
and a deny wins, so those asks stop firing while it is included.

## Asks addressed to another session

By default, an ask is answered where it is raised: in this session's prompt, or blocked at once when no dialog is available and the agent asks you.

- `PI_PERMISSION_ASK_TO=<session id>` names the session that answers this session's asks; unset or empty keeps the ask here, and nothing is inferred or broadcast. A launcher that starts a pi process sets its own session id; a shell command run by pi can copy `PI_SESSION_ID`.
- Only the named session is offered the question; it must be running this extension and able to show prompts. The prompt names the asking session (when it has an id), cwd and mode, and offers allow or deny; deny and stop stays in the asking session. Only an answer carrying the named session's id counts, and the first answer ends the question. If the session is not there or does not answer within `askTimeoutMs` (90 seconds by default), the ask is withdrawn and blocked, never allowed by timeout.
- The board is a convenience, not a boundary: its directory is private to the user (`0700`), but any process of the same user can write to it. The answering session's id is recorded to discard a mixed-up answer, not to authenticate it.
- A session takes part only if this extension is loaded; a launcher that starts pi with `--no-extensions` has no gate at all.

## Limits

A guard, not a sandbox: it reads the command line, not what the program does.

- **Unreadable code.**
  - **The work behind a program.** `npx`, `uvx`, `make`, `npm run`, `docker run`, a program named by path (`./deploy`), an alias, a command in an option, a variable or a git config write, and the paths an archive extraction writes. They are recorded and fall to `defaultPermission.commands` (allow in the shipped config); a fact rule can ask about one or refuse it.
  - **Schedulers.** `at`/`crontab` are not command-matched; an `-f`/file argument asks as a script.
  - **Other languages.** Inline code asks as the interpreter, but its paths and semantics are invisible (`python3 -c`); `sed '1e'` runs a command from sed's own language, and `sed -f` asks about its file. A script file (`python job.py`) asks each time.
- **Runtime values.** A path or command built from a variable with no literal part is recorded and falls to the default permission; a literal basename is matched by that basename. A line of assignments is allowed and leaves no trace.
- **Policy, not capability.** Reads outside the workspace pass; only a path rule stops them. `rm` without `-r` is not named (`rm -r` is `bulk-delete` in cautious and above). A fact with no fact rule falls to the default permission. Writes outside follow `outsideCwd` (see the shipped defaults).
- **Fail closed.** A config file that exists but cannot be read blocks every tool; an input that cannot be read asks; a script on a pipe, a redirect or a here-string asks.
- **Scope.** Only `bash`, `powershell` and the file tools are inspected. The local prompt timeout covers the TUI dialog only; an RPC `select` prompt has no timeout of its own. Windows is not verified.

## Development

```bash
bun test
bun run typecheck
```

`bun run typecheck` checks `index.ts` and `src/`; the tests run under bun and are not part of it.

From a source checkout, `bun run src/explain.ts -- '<command>'` prints the same decision and trace outside a session; `--json`, `--cwd DIR`, `--home DIR` and `--trusted` are available.

`pi-tui`, `pi-coding-agent` and `ajv` are symlinks in `node_modules/`; the first two are peer dependencies that pi provides at runtime.

What a change is checked against is in [`docs/principles.md`](docs/principles.md).

## Similar extensions

- [`@aliou/pi-guardrails`](https://pi.dev/packages/%40aliou/pi-guardrails) — the inspiration for this plugin.
