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

## Asks addressed to another session

By default, an ask is answered where it is raised: in this session's prompt, or blocked at once when no dialog is available and the agent asks you.

- `PI_PERMISSION_ASK_TO=<session id>` names the session that answers this session's asks. Unset or empty keeps the ask here. The question goes to `~/.pi/agent/permission/board` (`PI_PERMISSION_BOARD` points that elsewhere), and only the named session is offered it.
- The value is the answering session's id: a launcher that starts a pi process sets its own; a shell command run by pi can copy `PI_SESSION_ID`.
- The named session must be running this extension and be able to show prompts. If it is not there, or does not answer within `askTimeoutMs` (90 seconds by default), the ask is withdrawn and blocked, never allowed by timeout.
- The prompt names where it came from: the asking session's id, cwd and mode.
- The prompt in the named session offers allow or deny. Deny and stop is offered only in the session that raised the ask.
- Only an answer carrying the named session's id counts. Any other answer is ignored, and the first answer ends the question.
- Nothing is remembered: each ask is a new question.
- No address is inferred and no ask is broadcast. Not setting the variable is how a launcher leaves its asks local.
- The board is a convenience, not a boundary: the directory is private to the user (`0700`), but any process of the same user can write to it. The answering session's id is recorded to discard a mixed-up answer, not to authenticate it.
- A session takes part only if this extension is loaded. A launcher that starts pi with `--no-extensions` has no gate at all.

## Limits

A guard, not a sandbox: it reads the command text, and a program's own behaviour is out of reach.

- Code the gate cannot read is recorded and passes unless a fact rule asks: `npx`, `uvx`, `make`, `npm run`, `docker run`, a program named by path (`./deploy`), an alias defined in the command, and a command carried in an option, a variable or a git config write (`tar --to-command=…`, `rsync -e …`, `git -c core.pager=…`, `git config core.pager …`, `GIT_PAGER=… git log`), and the paths an archive extraction writes (`tar -xf a.tar`).
- `at`, `crontab` and `rm` without `-r` are not named by any command rule.
- Inline code in another language asks as a command, but its paths are invisible to the path rules (`python3 -c …`); `sed '1e …'` runs a command from sed's own language, and an inline script is not parsed (`sed -f` asks about its file).
- A path built from a variable with no literal part is recorded and passes unless a fact rule asks; one with a literal basename is matched by that basename (`cat "$HOME/.ssh/id_rsa"`).
- Reads outside the workspace pass; only a path rule stops them.
- A line of assignments is allowed, inside a chain too, and leaves no trace entry.
- Writes outside the workspace pass: `outsideCwd` is its own setting and ships as `allow`. A config that wants them checked sets `ask` or `block`.
- A config file that exists but cannot be read blocks every tool rather than opening the gate.
- A script on a pipe (`curl … | bash`) asks, and so does a redirect or a here-string; `python job.py` asks each time.
- Every `ask` asks on every call: nothing is remembered between calls.
- The local prompt timeout applies to the TUI dialog only. An RPC `select` prompt has no timeout of its own; whether a turn abort closes it depends on the RPC host.
- Only `bash`, `powershell` and the file tools are inspected.
- A fact with no fact rule in the config is recorded in the trace and allowed; adding a fact rule makes that kind ask.
- An input that cannot be read asks: `ssh host < /dev/null` asks because `/dev/null` is not a readable file, while `ssh host < empty.txt` passes.

Windows is not verified: path separators and the board's file polling have not been exercised there.

## Checking one command

`/permission:check <command>` in a session, or `bun src/explain.ts -- '<command>'` outside it, prints the decision and the trace behind it: the rules that matched, the facts, and which rulesets are active. `--json`, `--cwd DIR`, `--home DIR` and `--trusted` are available.

## Development

```bash
bun test
bun run typecheck
```

`bun run typecheck` checks `index.ts` and `src/`; the tests run under bun and are not part of it.

`pi-tui`, `pi-coding-agent` and `ajv` are symlinks in `node_modules/`; the first two are peer dependencies that pi provides at runtime.

What a change is checked against is in [`docs/principles.md`](docs/principles.md).

## Similar extensions

- [`@aliou/pi-guardrails`](https://pi.dev/packages/%40aliou/pi-guardrails) — the inspiration for this plugin.
