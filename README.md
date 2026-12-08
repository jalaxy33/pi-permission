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

A prompt with no input for `askTimeoutMs` (90 seconds by default) closes and blocks with `confirmation failed`; any key restarts the clock in the TUI dialog, and a dialog that cannot report keys keeps its one deadline. The call is not performed.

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
  "include": ["git-state", { "id": "publish", "remove": ["publish"] }],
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
| `cautious` | `standard` + `bulk-delete`, `database`, `infra`, `remote-write`, `publish` |
| `paranoid` | `cautious` + `record`, `git-state`, `migrate`, `deploy` |

## Rulesets

| Ruleset | Guards |
|---|---|
| `irreversible` | git history rewrites, `dd of=`, `mkfs`/`mkfs.*`, `wipefs`, `blkdiscard`, `fdisk`/`parted`/`sgdisk`, `shred` |
| `secrets` | `.env` files and private key files, matched by name |
| `privilege` | `sudo`, `doas`, `pkexec`, privileged containers, recursive `chmod 777`/`chown` |
| `bulk-delete` | `rm -r`, `truncate -s 0`, `rsync --delete`, `git clean -f`, stash drop, worktree remove (`find -exec` and `xargs` are in `runtime-args`) |
| `git-state` | `merge`, `reset --hard`, discard, branch delete (`-D`), tag delete, `rebase`/`revert`/`cherry-pick` |
| `remote-write` | `git push`, `gh delete`; `--force-with-lease` without `-f`/`--force` stays allowed |
| `publish` | package publishing |
| `database` | `dropdb`, SQL `DROP`/`TRUNCATE`, Redis `FLUSH` |
| `infra` | `terraform apply`/`destroy`, kubectl delete/drain, helm uninstall, docker prune |
| `unreadable` | commands the gate can see but not read: a program name built at runtime, code written into the command (`python3 -c'…'`), a script file, an inline heredoc, a script on stdin, `-c` code the shell builds, an unparsed shell. One rule names the `opaque-code` group; the facts outside it are recorded the same way and fall to the default permission |
| `record` | packages a change so it can be reviewed: `git add -f`, `git commit`, annotated tags, `gh pr create`/`merge`, `gh release create` |
| `migrate` | a database migration: prisma, alembic, rails, goose, sqlx, flyway, knex, django |
| `deploy` | applies a deployment change: `kubectl apply`/`patch`/`rollout`/`scale`/`create`, `helm install`/`upgrade`/`rollback` |
| `dynamic-exec` | runs another command in a shape the gate cannot peel: `eval`, `source`, `timeout`, `busybox`, `bun x`, and `awk` calling `system()` |
| `remote-exec` | runs a command on another machine or inside a container: `ssh`, `docker exec`, `kubectl exec`, `docker compose run` |
| `runtime-args` | builds the arguments at runtime: `xargs`, `parallel` |
| `opaque` | **opt-in**: refuses code written into a command or a stream (`python3 -c'…'`, a heredoc, a script on stdin, shell code the gate builds). A file stays an ask, and `instead` names the three ways out |
| `no-inplace` | **opt-in**: refuses `sed -i`, `perl -i`, `vim -c`/`+cmd`, `ed`/`ex`, `awk -i`: they rewrite a file without showing what changed |

## Asks addressed to another session

By default, an ask is answered where it is raised: in this session's prompt, or blocked at once when no dialog is available and the agent asks you.

- `PI_PERMISSION_ASK_TO=<session id>` names the session that answers this session's asks; unset or empty keeps the ask here, and nothing is inferred or broadcast. A launcher that starts a pi process sets its own session id; a shell command run by pi can copy `PI_SESSION_ID`.
- Only the named session is offered the question; it must be running this extension and able to show prompts. The prompt names the asking session (when it has an id), cwd and mode, and offers allow or deny; deny and stop stays in the asking session. Only an answer carrying the named session's id counts, and the first answer ends the question. If the session is not there or does not answer within `askTimeoutMs` (90 seconds by default), the ask is withdrawn and blocked, never allowed by timeout.
- The board is a convenience, not a boundary: its directory is private to the user (`0700`), but any process of the same user can write to it. The answering session's id is recorded to discard a mixed-up answer, not to authenticate it.
- A session takes part only if this extension is loaded; a launcher that starts pi with `--no-extensions` has no gate at all.

## Limits

A guard, not a sandbox: it reads the command line, not what the program does.

- **Unreadable code.**
  - **The work behind a program.** `npx`, `uvx`, `make`, `npm run`, `docker run`, an alias, a command in an option, a variable or a git config write, and the paths an archive extraction writes. They are recorded and fall to `defaultPermission.commands` (allow in the shipped config); a fact rule can ask about one or refuse it. A program named by path (`./deploy`) is in this list only when its first line names no shell and the file is not readable as one: a shell script, and a file with no shebang at all, are judged like a command line.
  - **Schedulers.** `crontab` reads cron lines, not shell, so the text it takes on stdin is recorded and asks; `at`/`batch` run their stdin as a shell script, so that body is judged like a command line. `crontab file` asks as a script; `at -f file` is read and judged as a shell script too, and asks as a script only when the file cannot be read.
  - **Other languages.** Code written into a command (`python3 -c'…'`) is a `script-inline` fact, so the ask names the code rather than an interpreter option. A module (`python3 -m …`, `node --require …`) is a `script-module` fact and falls to the default permission (allow in the shipped config). A script file (`python job.py`) asks each time, and the ask shows its first lines and how many it did not show. A program file named by an option (`gawk -f`, `vim -S`) is read as a path and recorded as `script-file`; `sed -f rules.sed` asks about its file. `sed '1e'` runs a command from sed's own language, which is not read: the text is a pattern to the gate, so it passes.
- **Runtime values.** A path or command built from a variable with no literal part is recorded and falls to the default permission; a literal basename is matched by that basename. A line of assignments is allowed and leaves no trace.
- **Built words.** A substitution keeps its place in the command, so the words after it are read where they are written (`git -C $(pwd) push` is a push). Where the gate reads that word — a flag or a subcommand, the value of an option it reads, a shell's script, a redirect target — the loss is a `runtime-word` fact and asks. Where no rule reads it (`echo $(date)`), it is not part of the decision and leaves no trace. A substitution glued into a word (`cat /tmp/$(…)`) keeps its literal part, which is read as that path: a rule that names the part the shell builds does not match it, so a directory (`~/.ssh`) is what a rule can cover. `trap '…' EXIT` is a command line the shell runs, so its body is judged like one; a body the shell supplies from elsewhere (a function, a sourced file) is not in the text.
- **Shapes not read.** A program file in another language reached by path (`./x.py`) is recorded as `program-path` and falls to the default permission, while naming its interpreter (`python3 x.py`) asks.
- **Policy, not capability.** Reads outside the workspace pass; only a path rule stops them. `rm` without `-r` is not named (`rm -r` is `bulk-delete` in cautious and above). A fact with no fact rule falls to the default permission. Writes outside follow `outsideCwd` (see the shipped defaults); a path inside an option of a program whose options the gate does not read (`git archive --output=x`) is recorded as `option-path` and not itself followed, so a write it names is stopped only by a path rule or by binding that fact.
- **Opt-in refusals.** `opaque` refuses code written into a command or a stream and names three ways out (a file, a shell script, codemode); `no-inplace` refuses the tools that rewrite a file unseen. Neither is in a preset: `"include": ["opaque", "no-inplace"]` adds them.
- **Fail closed.** A config file that exists but cannot be read blocks every tool; an input that cannot be read asks; a script on a pipe, a redirect or a here-string asks.
- **Scope.** Only `bash`, `powershell` and the file tools are inspected. Every prompt the plugin shows is bounded by `askTimeoutMs`; Windows is not verified. A handler that runs after this one (an extension loaded later) can rewrite a command this gate already allowed before it executes, so the verdict covers the text that was judged, not the text that runs.

## Development

```bash
bun test
bun run typecheck
```

`bun run typecheck` checks `index.ts` and `src/`; the tests run under bun and are not part of it.

From a source checkout, `bun run src/explain.ts -- '<command>'` prints the same decision and trace outside a session; `--json`, `--tool`, `--cwd DIR`, `--home DIR` and `--trusted` are available.

`pi-tui`, `pi-coding-agent` and `ajv` are symlinks in `node_modules/`; the first two are peer dependencies that pi provides at runtime.

What a change is checked against is in [`docs/principles.md`](docs/principles.md).

## Similar extensions

- [`@aliou/pi-guardrails`](https://pi.dev/packages/%40aliou/pi-guardrails) — the inspiration for this plugin.
