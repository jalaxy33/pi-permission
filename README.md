# pi-permission

A permission gate for pi. Every call this plugin inspects is allowed, asks, or is blocked, checked in this order:

1. **Path rules** — file tools and bash paths, by operation: `read`, `write`, `delete`.
2. **Outside the workspace** — writes and deletes outside the session `cwd`.
3. **Commands** — every command in a bash string.

Any refusal blocks the call. Otherwise, requests for confirmation share one prompt. The shipped rulesets do not grant command permissions. Unmatched commands and paths follow their own `defaultPermission` (both ship as `allow`).

## Install

**Upgrading from 0.7?** [Check your configuration first](docs/configuration.md#upgrade-checklist). Version 0.8 changes which operations prompt, even with no config file. Old custom rule formats block gated tools until migrated.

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
| `/permission` | loaded rules, enabled checks, workspace policy, defaults, sources, session, ask route, timeout and warnings |
| `/permission:check <command>` | show the decision, matching rules and paths attributed to each command without executing it |
| `/permission:rules [deny\|ask\|allow]` | list command, path and fact rules by action, marking disabled groups |
| `/permission:reload` | reload the config and show counts and switches, or report the error |

A bash confirmation always shows the full command, even when only a path needs approval. Details list the paths awaiting approval and preview up to four targets of commands that asked, unresolved names first. Scroll with `j`/`k` or the arrow keys. These are inferred targets, not an inventory of everything a program might touch.

## Configuration

| File | Scope |
|---|---|
| `~/.pi/agent/permission.json` | all projects |
| `<project>/.pi/permission.json` | one project, after the project is trusted |

A project can change `preset` without repeating global extras. Omit `include` to inherit them, use `[]` to clear them, or [change only selected extras](docs/configuration.md#include) with `"include": { "add": ["git-state"], "remove": ["record"] }`.

For example, to ask about local commits on top of `cautious`:

```json
{ "preset": "cautious", "include": ["record"] }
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

For custom rules, keep [matching conditions, action and examples](docs/configuration.md#rule-declarations) together. From a source checkout, `bun run audit` checks the shipped rules; `bun run audit --file /path/to/permission.json` checks your declarations without executing any sample command.

Full reference: [`docs/configuration.md`](docs/configuration.md).

## Presets

| Preset | Includes |
|---|---|
| `minimal` | `irreversible`, `secrets` |
| `standard` (default) | `minimal` + `privilege`, `remote-exec` |
| `cautious` | `standard` + `bulk-delete`, `database`, `infra`, `remote-write`, `publish` |
| `paranoid` | `cautious` + `record`, `git-state`, `migrate`, `deploy`, `dynamic-exec`, `runtime-args`, `unreadable` |

Higher levels add checks. With a custom `deny` default, a matching `ask` rule replaces that default with a prompt, not a refusal.

Below `paranoid`, running a script file, piping code to a shell, using `eval` or building arguments with `xargs` does not by itself trigger a prompt. Other matching rules still apply. Otherwise the command follows `defaultPermission.commands` (shipped: `allow`). [Select individual checks](docs/configuration.md#execution-checks) with `include`.

A tool's own help is distinct from help passed to a program it runs. For example, `docker exec --help` follows the command default unless another rule matches, while `docker exec web app --help` runs a command in the container. [Queries and forwarded arguments](docs/configuration.md#queries-and-forwarded-arguments).

The `powershell` tool is recorded as `unparsed-tool`. Only `paranoid` asks about it by default. [Configure it separately](docs/configuration.md#powershell).

## Rulesets

| Ruleset | Guards |
|---|---|
| `irreversible` | git history rewrites, `dd of=`, `mkfs`/`mkfs.*`, `wipefs`, `blkdiscard`, partition editors (not `fdisk -l`), `shred` |
| `secrets` | `.env` files and private key files, matched by name |
| `privilege` | `sudo`, `doas`, `pkexec`, privileged containers, recursive `chmod 777`/`chown` |
| `bulk-delete` | `rm -r`, `find -delete`, `truncate -s 0`, `rsync --delete`, `git clean -f`, `git reset --hard`, checkout/restore discards, stash drop, worktree remove |
| `git-state` | `merge`, forced branch delete (`-D`), tag delete, `rebase`/`revert`/`cherry-pick` |
| `remote-write` | `git push` (including `--force-with-lease`), `gh pr create`/`merge`, GitHub resource deletion |
| `publish` | package publishing, `gh release create` |
| `database` | `dropdb`, SQL `DROP`/`TRUNCATE`, Redis `FLUSH`, destructive SQLx, Prisma, Rails/Rake and Flyway operations |
| `infra` | `terraform apply`/`destroy`, kubectl delete/drain and updates that can delete resources, Helm uninstall, container pruning and volume removal |
| `unreadable` | separate checks for program names, runtime words, unparsed shells, and scripts supplied as files, inline code, heredocs, stdin or shell expansions |
| `record` | `git add -f`, `git commit`, annotated tags |
| `migrate` | routine migrations, schema updates and initialization; explicit drops and database resets belong to `database` |
| `deploy` | ordinary kubectl updates and rollout changes, `helm install`/`upgrade`/`rollback`; [destructive updates](docs/configuration.md#infrastructure-and-migrations) belong to `infra` |
| `dynamic-exec` | runs another command in a shape the gate cannot peel: `eval`, `source`, `timeout`, `busybox`, `bun x` / `bunx`, and `awk` calling `system()` |
| `remote-exec` | runs a command on another machine or inside a container: `ssh`, `docker exec`, `kubectl exec`, `docker compose run` |
| `runtime-args` | `xargs`, `parallel`, `find -exec` / `-execdir` / `-ok` / `-okdir` |

## Asks addressed to another session

By default, an ask is answered where it is raised: in this session's prompt, or blocked at once when no dialog is available and the agent asks you.

- `PI_PERMISSION_ASK_TO=<session id>` names the session that answers this session's asks; unset or empty keeps the ask here, and nothing is inferred or broadcast. A launcher that starts a pi process sets its own session id; a shell command run by pi can copy `PI_SESSION_ID`.
- Only the named session is offered the question; it must be running this extension and able to show prompts. The prompt names the asking session (when it has an id), cwd and mode, and offers allow or deny; deny and stop stays in the asking session. Only an answer carrying the named session's id counts, and the first answer ends the question. If the session is not there or does not answer within `askTimeoutMs` (90 seconds by default), the ask is withdrawn and blocked, never allowed by timeout.
- The board is a convenience, not a boundary: its directory is private to the user (`0700`), but any process of the same user can write to it. The answering session's id is recorded to discard a mixed-up answer, not to authenticate it.
- A session takes part only if this extension is loaded; a launcher that starts pi with `--no-extensions` has no gate at all.

## Limits

A guard, not a sandbox: it reads the command line, not what the program does.

- **Unreadable code.**
  - **The work behind a program.** `npx demo`, `uvx tool`, `make`, `npm run build`, `docker run image`, an alias, a command in an option, a variable or a git config write, and the paths an archive extraction writes. They are recorded and fall to `defaultPermission.commands` (allow in the shipped config); a fact rule can ask about one or refuse it. A program named by path (`./deploy`) is in this list only when its first line names no shell and the file is not readable as one: a shell script, and a file with no shebang at all, are judged like a command line.
  - **Schedulers.** `crontab` takes cron lines, recorded as `script-stdin` or `script-file`. `at` and `batch` take shell scripts, so the gate checks their commands when it can read them.
  - **Other languages.** The gate records `python -c '…'` as `script-inline`, `python -m …` as `script-module`, and `python job.py` or `sed -f rules.sed` as `script-file`. It checks the file path, not what the program does. The gate reads a non-shell interpreter script for preview only if the final prompt asks about that script.
- **Runtime values.** A path or command built from a variable with no literal part is recorded and falls to the default permission; a literal basename is matched by that basename. A line of assignments is allowed and leaves no trace.
- **Built words.** A substitution keeps its place in the command, so the words after it are read where they are written (`git -C $(pwd) push` is a push). Where the gate reads that word — a flag or a subcommand, the value of an option it reads, a shell's script, a redirect target — the gate records a `runtime-word` fact. Where no rule reads it (`echo $(date)`), it is not part of the decision and leaves no trace. A substitution glued into a word (`cat /tmp/$(…)`) keeps its literal part, which is read as that path: a rule that names the part the shell builds does not match it, so a directory (`~/.ssh`) is what a rule can cover. `trap '…' EXIT` is a command line the shell runs, so its body is judged like one; a body the shell supplies from elsewhere (a function, a sourced file) is not in the text.
- **Programs named by path.** A non-shell executable such as `./x.py` with a Python shebang produces `program-path`. Running it as `python3 x.py` produces `script-file`. Only the latter is covered by `unreadable`.
- **Policy, not capability.** Reads outside the workspace pass; only a path rule stops them. `rm` without `-r` is not named (`rm -r` is `bulk-delete` in cautious and above). A fact with no fact rule falls to the default permission. Writes outside follow `outsideCwd` (see the shipped defaults); a path inside an option of a program whose options the gate does not read (`other --output=x`) is recorded as `option-path` and not itself followed, so a write it names is stopped only by a path rule or by binding that fact.
- **Config errors.** A config file that exists but cannot be read blocks every gated tool. An unreadable script is a fact, not a config error.
- **Scope.** Only `bash`, `powershell` and the file tools are inspected. Every prompt the plugin shows is bounded by `askTimeoutMs`. A handler that runs after this one (an extension loaded later) can rewrite a command this gate already allowed before it executes, so the verdict covers the text that was judged, not the text that runs.

## Development

From a clean checkout (tested with Bun 1.4.5):

```bash
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run audit --conditions --failed
bun test
```

Pi supplies the runtime peers. The development dependencies pin Pi and its TUI to the same version for tests; no global installation or manual symlinks are required. With the packages already cached, add `--offline` to the install command.

Run `bun run audit` for individual declarations, `bun run audit --conditions` to [check what the examples distinguish](docs/configuration.md#checking-examples), and `bun test test/behavior.test.ts` for decisions with and without each ruleset and across shipped presets. The examples are inputs, not shell commands to execute. `bun run typecheck` checks the extension, tests and fixtures.

From a source checkout, `bun run src/explain.ts -- '<command>'` prints the decision and trace outside a session. For a file tool, pass a path instead: `bun run src/explain.ts --tool read -- '@notes.txt'`. Options include `--json`, `--cwd DIR`, `--home DIR` and `--trusted`.

Linux has been tested natively. The Windows path fixture simulates path syntax, not NTFS or Git Bash. Native Windows and macOS remain unverified.

- Link tests create real file and directory links. Missing privileges fail those tests, not the rest of the suite. For a **partial** run without links, use `bun test --path-ignore-patterns="**/links.test.ts"`.
- With just Bun and the `src/`, `rules/` and `test/` directories, run `bun test/audit.ts --conditions --failed` for the rules. For a **partial** suite without Pi or Ajv, use `bun test --path-ignore-patterns="**/{extension,integration,prompt,schema}.test.ts"`.

What a change is checked against is in [`docs/principles.md`](docs/principles.md).

## Similar extensions

- [`@aliou/pi-guardrails`](https://pi.dev/packages/%40aliou/pi-guardrails) — the inspiration for this plugin.
