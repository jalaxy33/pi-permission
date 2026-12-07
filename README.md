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
| `s` | deny and stop the turn |
| `j` / `k` / `↑` / `↓` · `o` | scroll · expand the command |

Without a UI, a call that would ask is blocked unless another session answers it.

## Commands

| Command | Action |
|---|---|
| `/permission` | active preset, rulesets, defaults, sources, warnings |
| `/permission:check <command>` | explain one decision: the rules that matched and the trace behind it |
| `/permission:rules [deny\|ask\|allow]` | list the rule ids of one section |
| `/permission:reload` | re-read the config without restarting pi |

## Configuration

| File | Scope |
|---|---|
| `~/.pi/agent/permission.json` | all projects |
| `<project>/.pi/permission.json` | one project, after the project is trusted |

```json
{
  "preset": { "id": "cautious", "remove": ["bulk-delete"] },
  "include": ["git-local", { "id": "publish", "remove": ["gh-delete"] }],
  "defaultPermission": { "commands": "allow", "paths": "allow" },
  "outsideCwd": { "mode": "ask", "allowPaths": ["~/work/shared/**"] },
  "rulesets": { "local": "./rules/local.json" },
  "commands": {
    "allow": [{ "id": "git-push", "program": "git", "args": ["push"] }]
  },
  "paths": [
    { "id": "prod-config", "patterns": ["config/prod*.yml"], "action": "ask" }
  ]
}
```

The shipped defaults, when no file overrides them: `defaultPermission` allows commands and paths, and `outsideCwd` asks for writes and deletes outside the workspace, allowing `/tmp/**`, `/dev/**`, `~/.pi/agent/**`, `~/.cache/**`, `~/.bun/**`, `~/.npm/**` and `~/.local/share/**`. With no `outsideCwd` in any file the outside gate allows. Reads outside the workspace are not gated.

Full reference: [`docs/configuration.md`](docs/configuration.md).

## Presets

| Preset | Includes |
|---|---|
| `minimal` | `irreversible`, `secrets`, `unreadable`, `dynamic-exec` |
| `standard` | `minimal` + `privilege` |
| `cautious` | `standard` + `bulk-delete`, `database`, `infra`, `git-remote`, `publish` |
| `paranoid` | `cautious` + `git-local`, `checkpoint` |

The default is `standard`.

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
| `dynamic-exec` | commands whose real program cannot be read: `env -S`, `xargs`, `find -exec`, `eval`, `source`, `python -c`, `node -e`, `pwsh`, `cmd`, `busybox`, `ssh host cmd`, `docker exec`, `docker container exec`, `kubectl exec` |

## Asks from another session

An ask can be answered from any session on the machine, so a headless or unattended session does not hang on a prompt nobody can see.

- Every ask from a session with an id is published to `~/.pi/agent/permission/board`; `PI_PERMISSION_BOARD` points that elsewhere. Any session that shows prompts offers pending questions, and the first answer ends the question everywhere.
- The prompt names where it came from: session id, cwd and mode. `PI_PERMISSION_LABEL` adds a launcher-provided name.
- A session never offers its own question, so one window shows it once.
- `deny` is never published. An ask nobody answers in 90 seconds is withdrawn and blocked, never allowed by timeout.
- Nothing is remembered: each ask is a new question.
- Two attended sessions may both show the same question; answering one closes the other.
- The board is a convenience, not a boundary: the directory is private to the user (`0700`), but any process of the same user can write to it.
- A session takes part only if this extension is loaded. A launcher that starts pi with `--no-extensions` has no gate at all.

## Limits

A guard, not a sandbox: it reads the command text, and a program's own behaviour is out of reach.

- Run but not read: `npx`, `uvx`, `make`, `npm run`, `docker run`, a program named by path (`./deploy`). Each is recorded as an unread item and passes unless a fact rule asks. `at`, `crontab` and `rm` without `-r` are not named by any command rule; their file operands still go through the path rules.
- `ssh host cmd` and `docker exec …` ask, together with `cmd.exe` and `pwsh`; a bare `ssh host`, `ssh -p 2222 host` and `ssh -L … host` do not. `ssh -o`, `-F`, `-S` and `-J` ask, because they reach outside the command text: a command, a config file, another host or a control socket. `ssh host < file` and `ssh host <<< …` are judged by the text they read, like `bash < file`; `docker container exec` and `kubectl exec` ask, and `docker compose run` does not.
- `git -c alias.<name>='<command>' <name>`, `git config alias.<name> …` and the shell's `alias` pass: the alias is not expanded. The definition is recorded as an unread item, so a fact rule can ask.
- A path built from an environment variable, one not assigned in the same command text, cannot be resolved: only a literal basename is matched. `X=~/.ssh/id_rsa; cat "$X"` is resolved, `cat "$HOME/.ssh/id_rsa"` is not.
- A target that a program names with an option is read only for the programs in the parameter table (`dd`, `curl`, `openssl`, `unzip`, `git clone`); elsewhere the option value stays an ordinary operand, as with `tar -C dir`.
- Inline code in another language asks as a command (`python3 -c …`), but the paths inside it are invisible to the path rules.
- A line of assignments (`FOO=1`) is allowed, inside a chain too, and leaves no trace entry.
- A fact with no fact rule in the config is recorded in the trace and allowed; adding a fact rule makes that kind ask.
- An empty config still asks for writes outside the workspace, because the shipped data sets `outsideCwd` to ask; an empty list also needs `outsideCwd: { "mode": "allow" }`.
- A config file that exists but cannot be read blocks every tool rather than opening the gate.
- A script on a pipe (`curl … | bash`) asks; so does a redirect or a here-string, because the gate reads what it can see. `python job.py` asks each time; a changed file asks again as a different decision.
- Every `ask` asks on every call: nothing is remembered between calls.
- Reads outside the workspace pass; only a path rule stops them.
- Only `bash`, `powershell` and the file tools are inspected.

## Checking one command

`/permission:check <command>` in a session, or `bun src/explain.ts -- '<command>'` outside it, prints the decision and the trace behind it: the rules that matched, the facts, and which rulesets are active. `--json`, `--cwd DIR`, `--home DIR` and `--trusted` are available.

## Development

```bash
bun test
```

`pi-tui`, `pi-coding-agent` and `ajv` are symlinks in `node_modules/`; the first two are peer dependencies that pi provides at runtime.

What a change is checked against is in [`docs/principles.md`](docs/principles.md).

## Similar extensions

- [`@aliou/pi-guardrails`](https://pi.dev/packages/%40aliou/pi-guardrails) — the inspiration for this plugin.
