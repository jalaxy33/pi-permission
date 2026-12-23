# Configuration reference

[Quick start](../README.md) · [Rulesets](#rulesets) · [Defaults](#defaultpermission) · [Commands](#command-rules) · [Paths](#path-rules) · [Facts](#facts) · [Diagnostics](#diagnostics) · [JSON schema](../schema.json)

## Files and precedence

Pi loads JSON in this order:

1. [Shipped defaults](../rules/defaults.json)
2. `~/.pi/agent/permission.json`
3. `<project>/.pi/permission.json` (trusted projects only)

Later files override individual settings, including `enabled.commands` and `outsideCwd.mode`. Ruleset definitions replace earlier definitions by ID. Direct rules override bundled rules and earlier direct rules by ID within the same section.

Run `/permission:reload` after editing. `/permission` shows which files loaded, the effective settings and any warnings.

## `preset`

Set `preset` to a [shipped preset name](../README.md#presets), such as `"standard"`. To exclude whole rulesets, use an object: `id` names the preset and `remove` lists ruleset IDs.

## `include`

`include` selects extra rulesets. Changing the preset preserves inherited extras.

Assume the global config is `{"include": ["deploy", "migrate"]}`. Each row is a separate example for a trusted project.

| Project config | Effective extras |
|---|---|
| `{}` | `deploy`, `migrate` (inherited) |
| `{"include": ["git-state"]}` | `git-state` (replaces the list) |
| `{"include": []}` | None |
| `{"include": {"add": ["git-state"]}}` | `deploy`, `migrate`, `git-state` |
| `{"include": {"remove": ["deploy"]}}` | `migrate` |
| `{"include": {"add": [{"id": "deploy", "remove": ["helm-change"]}]}}` | `deploy` without `helm-change`, plus `migrate` |

`preset.remove` drops preset members. `include.remove` drops extras. Inside a ruleset entry, `remove` takes **rule IDs**. The entry replaces any earlier selection of that ruleset, including its exclusions. Removing a rule does not grant permission.

## Rulesets

Select by effect: `migrate` does not include `database`, and `deploy` does not include `infra`. These examples ask unless marked **deny**. Each link shows the exact rules.

| Ruleset | Example checks |
|---|---|
| [irreversible](../rules/rulesets/irreversible.json) | `git filter-branch` (**deny**), disk formatting, shredding |
| [secrets](../rules/rulesets/secrets.json) | `.env` and private key files by name (**deny**) |
| [privilege](../rules/rulesets/privilege.json) | `sudo`, privileged containers, Docker socket mounts |
| [remote-exec](../rules/rulesets/remote-exec.json) | SSH, `docker exec`, `kubectl exec` |
| [bulk-delete](../rules/rulesets/bulk-delete.json) | Recursive deletion, `git reset --hard`, discarded changes |
| [database](../rules/rulesets/database.json) | Database drops, resets, `TRUNCATE`, Redis flushes |
| [infra](../rules/rulesets/infra.json) | Terraform apply/destroy, Kubernetes deletions, volume removal |
| [remote-write](../rules/rulesets/remote-write.json) | `git push`, pull requests, GitHub resource deletion |
| [publish](../rules/rulesets/publish.json) | Package publishing and GitHub release creation |
| [record](../rules/rulesets/record.json) | Git commits (including `git commit-tree`), forced adds, annotated tags |
| [git-state](../rules/rulesets/git-state.json) | `git update-ref`, merges, rebases, reverts, forced branch deletion |
| [migrate](../rules/rulesets/migrate.json) | Schema migrations and database initialization |
| [deploy](../rules/rulesets/deploy.json) | Kubernetes updates, Helm installs and upgrades |
| [dynamic-exec](../rules/rulesets/dynamic-exec.json) | `eval`, `source`, `bunx`, wrappers whose inner command is unclear |
| [runtime-args](../rules/rulesets/runtime-args.json) | `xargs`, `parallel`, `find -exec` |
| [unreadable](../rules/rulesets/unreadable.json) | The `powershell` tool, `python job.py`, code piped to a shell, arguments built at runtime |

The `infra` rules `compose-remove-volumes` and `standalone-compose-remove-volumes` cover `docker compose down -v` and `docker-compose down -v` respectively. Exclude both IDs to remove both checks. A Compose client preview is different from `docker-compose run web tool --dry-run`, which passes the flag to the container.

`git-state` asks about `git update-ref --stdin` even for a verification-only batch: the command line does not distinguish it from a write. With `irreversible` enabled, its denial of `git update-ref -d` takes precedence.

To reuse the [command rule example](#command-rules), save the entire JSON object as `./rules/team.json` relative to your config. Set `"rulesets": {"team": "./rules/team.json"}` and add `team` to `include`. You can also inline the object. A ruleset accepts only rule arrays, `description` and `$schema`.

## `defaultPermission`

Set `defaultPermission.commands` and `defaultPermission.paths` independently to `allow` (default), `ask` or `deny`.

- For one command or path: **deny → allow → ask → default**. A matching `ask` replaces even a `deny` default.
- Across commands, paths, facts and workspace checks: **block → prompt → allow**. One refusal blocks the whole call. All requests for approval share one prompt.
- A query or dry run can skip a specific rule, not all checks. For example, `git commit --dry-run -F .env` still reads a protected path.

## `enabled`

`enabled.commands` and `enabled.paths` default to `true`. Set either to `false` to disable that check's rules, facts and fallback. Neither switch disables `outsideCwd`.

## `outsideCwd`

To ask about writes and deletes outside the session working directory with no exceptions:

```json
{ "outsideCwd": { "mode": "ask", "allowPaths": [] } }
```

- `mode`: `allow` (default), `ask` or `block`. Reads use path rules only.
- `allowPaths`: replace the [shipped exceptions](../rules/defaults.json), which include `/tmp/**` and caches. Exceptions skip only this check.
- Patterns match the real destination. Relative patterns start at the real workspace root. Use an absolute pattern for another drive or network share.

## Program declarations

Use `programs` in the **global** configuration to describe command syntax. It extends the [shipped declarations](../rules/programs.json), independently of preset and ruleset selection. It never grants permission. A declaration can change what existing rules match, including path rules. A trusted project's config or a ruleset cannot supply it.

For example, the following tells the gate that `dispatch --profile local ship` has verb `ship`, while `dispatch --profile ship status` does not. It checks `--input` against the active read rules even if no command rule names `dispatch`.

```json
{
  "programs": [{
    "program": "dispatch",
    "options": [
      { "names": ["--profile"], "role": "text" },
      { "names": ["-i", "--input"], "role": "read", "attached": true, "stream": "-" }
    ]
  }]
}
```

- Use a basename or an array of basenames, not a wildcard. `versioned: true` also matches numeric suffixes such as `dispatch3.12`, not `dispatch3-config`. Exact names add to family declarations. Names fold case only on Windows; option spellings stay case-sensitive.
- `subcommand` selects one or more verb paths as in [command rules](#command-rules). Options also apply below that scope unless marked `local: true`. Duplicate spellings, conflicting declarations and invalid references are errors, not overrides.
- `flag` consumes no value, `value` consumes an unclassified value, and `text` is not a file. `read` and `write` name files. `attached` accepts a joined short value. `stream` excludes only the exact marker.
- Use `optional: true` for optional attached `text`, never a separate word. For `inline` code, `optional: "next"` takes only a separate word not starting with `-`. In `node -p 42 -r lib`, `42` is code; in `node -p -r lib`, `-r` is still an option. Both load `lib`.
- `names` shares parsing, not switch state. Use `equivalent` for aliases and a local `id` for groups referenced by `sets`, `clears` or conditions. `operands` uses the first matching `ifAny`, then a final unconditional plan. Count from after the matched verb. `last` applies only when at least two operands remain after `skip`.
- On a `value` option, `ifValue` applies `sets` or `clears` only for that exact value. For example, Bash `-o posix` sets the POSIX switch, `+o posix` clears it, and `-o pipefail` leaves it alone.
- A `cwd` option affects following paths and chains by default. Use `scope: "command"` for the whole invocation (last directory wins unless `repeat: "chain"`). Redirects stay relative to the shell. A program's behavior depends on its implementation, not just the host OS.
- Use `wrapper` for a separate command in the remaining arguments, `runner` for interpreters and `task` for delegated execution. A recovered wrapper still gets its own explicit rules; an outer grant never grants the child. `commandEnv`, `settings` and `keyValue` identify values carrying commands or aliases.
- With `wrapper.assignmentsOnly`, declared flags and setup values (`text`, `read`, `write`, `cwd`) may precede `NAME=value` assignments. Unknown options, unclassified values and code do not establish a child boundary. For example, `env -u LANG git status` runs Git, but `env -S 'echo' git status` passes those words to another program.
- Use `afterOperand: "data"` when the first operand ends option parsing, even if the shell supplies its value. A known option value does not count as an operand. Use `afterOperand: {"dataIfSet": "NAME"}` to stop only when `NAME` is set. With `"forward"`, later flags remain available to command rules, not to the interpreter's option parser.
- Set `entry: true` when an option selects what runs instead of a positional script. Inline code does this by default. Use `false` when a script can still follow (`lua -e`). For an inline or module entry that still accepts interpreter options, use `"keep-options"`: `node -e 0 -r lib` loads a module, but `node main.js -r lib` passes arguments to the script.
- A `module` value records `script-module`. Add `modulePath: "path"` to also check explicitly relative or absolute files. Use `"url"` for URL semantics, including local file URLs, escapes, queries and fragments. A bare name like `setup.cjs` is not `./setup.cjs`. The gate does not search packages, append extensions or look up directory entry points.
- Use `stdin: "shell"` to follow available shell input or `stdin: "script"` to record it as unread. `stdinIfAny` names switches that select standard input. A script file's `stream` marker denotes input, not a literal file.
- In an operand plan, `first` selects a code operand or a directory; `rest: "script"` identifies script files. `filesByKey` maps keys in `name=value` operands to file operations. `writeIfAny` turns reads into writes when a named option group is active. If a runtime value leaves only the operation unknown, the path is still checked against rules without `ops` and the path default.
- A file option can require an active group (`ifAny`) or be disabled by one (`unlessAny`). With `repeat: "last"`, only the final value across its names applies. For example, `bash --rcfile one --init-file two -ic true` selects only `two`; `--norc` suppresses both.
- `dashOperands` lists characters that can start the first operand after a single dash. For example, `"wx"` lets `-wx` occupy that position instead of being split into flags. Use `--` before option-looking filenames; implementations differ on trailing options.
- Only unqualified `builtin: true` invocations in the current shell can persist a directory change (`first: "cwd"`) or variable bindings. Use `rest: "assignments"` to set values, `"export"` to make them available to child processes, `"unexport"` to keep them local and `"unset"` to remove them.
- A shell runner can use `shellEnv` with a variable `name` and optional `unlessAny` switch IDs to select a startup script. Use `unlessEnv: "NAME"` on `shellEnv` or a `shell` file option to skip that source when `NAME` is set. A startup script's `cd` affects the shell body and its script path, not the caller's redirects or subsequent commands.
- Environment conditions use only bindings explicitly passed to the program, including empty values. The gate does not inspect the host environment or implicit startup files. In assignment wrappers, use `envEffect: "clear"` on a flag or `"unset"` on a required text option to remove inherited bindings before applying new ones.

The shipped `sed` declaration accepts an attached backup suffix for `-i`. GNU and BSD implementations disagree on a separate suffix: in `sed -i '' 's/a/b/' file` the expression can also be checked as a filename. Use `-i.bak` for a shared spelling if a backup is wanted. See the [schema](../schema.json) for accepted combinations.

Reload and check both an intended match and a near miss. Do not use a declaration to silence a prompt; change the permission rule instead.

## Rule declarations

`commands`, `paths` and `facts` are arrays. Each rule has a unique `id`, a `when` object, an `action` and `examples`. All conditions must hold. Add `reason` to explain the decision.

Commands and paths accept `allow`, `ask` or `deny`. Facts accept `ask` or `deny`. A command denial can also set `"terminate": true` to request a stop after the tool batch. On Pi 1.10 and 1.11, this prevents automatic continuation only when every result in the batch requests it. It does not cancel other calls in that batch.

### Command rules

```json
{
  "commands": [{
    "id": "close-issue",
    "when": { "program": "gh", "subcommand": [["issue", "close"]], "unlessOnlyFlag": ["--help"] },
    "action": "ask",
    "examples": { "match": ["gh issue close 42"], "noMatch": ["gh issue close --help", "gh issue view 42"] }
  }]
}
```

| `when` field | Match |
|---|---|
| `program` (required) | Program basename or list; `*` is a wildcard. Literal names and patterns ignore case on Windows only. |
| `subcommand` | Leading positional words: `["push", "commit"]` means either verb; `[["issue", "close"]]` means both words in order |
| `args` | Any listed word appears as a positional argument |
| `firstArgRegex` | Match the whole first positional word, including a verb if present, before any operand `skip`. A runtime value is unknown. |
| `positionalCount` | Inclusive bounds, e.g. `{"min": 1, "max": 3}` |
| `anyFlag` / `allFlags` | At least one / every listed flag is present |
| `unlessFlag` | Exclude if any listed flag is present |
| `unlessLeadingFlag` | Exclude if a listed flag is active before the first positional word or `--` and remains active |
| `unlessOnlyFlag` | Exclude if a listed flag is the sole argument after the matched verb or program |
| `unlessChildParsed` | Skip only this rule when the wrapper forwards a separately checked child command |
| `unlessPrefix` | Exclude a program and leading positional words, e.g. `[["rails", "runner"]]` |
| `argvRegex` | Regex over one command's arguments joined with spaces, including the program; dynamic words make the result unknown |
| `ignoreArgRegex` | With `argvRegex`, mask matching arguments after the program. The regex must match before and after masking. |

Use `unlessLeadingFlag` when option-looking filenames can follow an operand. For example, `chown -R --help` is a query, but in `chown -R owner --help` the last word can be a filename. In `chown -R --reference --help file` it is the reference file.

The parser skips known option values when finding subcommands. `git -C repo push` matches `push`; `git commit -m --dry-run` uses `--dry-run` as text. Unknown option values can count as positional arguments. `--` normally ends flag parsing. With `separator: "expression"` (as in `find` and `gfind`), the parser skips `--` and still recognizes expression options such as `-name`.

The gate checks nested Bash commands, recognizable wrappers and readable shell scripts. It checks read permissions before opening an explicit script, including a directly invoked executable or a nested source. A denial prevents inspection. For an `ask`, the gate may inspect the file before the single approval prompt so an inner refusal still wins. Paths shown in a prompt are inferred, not a complete list of side effects.

### Path rules

```json
{
  "paths": [{
    "id": "review-config",
    "when": { "patterns": ["config/*.json"], "ops": ["write", "delete"] },
    "action": "ask",
    "examples": { "match": [{ "op": "write", "path": "config/app.json" }] }
  }]
}
```

| `when` field | Meaning |
|---|---|
| `patterns` (required) | Match any listed pattern |
| `except` | Exclude matching names |
| `ops` | List one or more of `read`, `write`, `delete`. Omit to include unknown operations too. |
| `onlyIfExists` | Skip known missing files when `true` (default `false`) |

| Pattern | Scope |
|---|---|
| `*.pem` | Basename at any depth, including outside the workspace |
| `config/*.json` | Relative to the workspace |
| `**` | Entire workspace, not its parent or siblings |
| `~/.ssh/**`, `/etc/**`, `C:/work/**`, `//server/share/**` | Absolute paths after home expansion |

`*` and `?` stay within a directory; `**` can cross directories. Use `/` for portability. A backslash separates directories on Windows but is a filename character on POSIX.

**Links:** Rules check both the written name and the destination. Workspace patterns require both to be inside. For `ask` and `deny`, an exception covers only the matching name: `.env.example` pointing to `.env` is still protected. For `allow`, an exception on either name cancels the grant.

**Pi file tools:** Paths follow the host Pi version, including `file://` URLs. Pi 1.11 preserves a leading `@` and Unicode spaces. `write` uses the path as given; `read`, `edit`, `ls`, `find` and `grep` try alternate spellings if the entry is missing. Pi 1.10 strips a leading `@`, converts Unicode spaces to ordinary spaces and only tries alternate spellings for `read`. Omitting a directory for `ls`, `find` or `grep` selects the working directory.

**Bash:** Paths follow `cd`, `pushd`, local assignments and quoting. `cat '$X'` reads a literal name. In `cat "$DIR/notes.txt"`, only the basename is known. For `touch "../$OUT"`, the workspace check can still resolve the parent directory.

### Facts

A fact records something the gate cannot inspect. Without a matching fact rule it appears as `unread` (`"action": null` in JSON). Other rules and the relevant default still apply.

Use one `when.fact` per rule. `deny` beats `ask`. `option-path` and `path-variable` follow `enabled.paths`; all other facts follow `enabled.commands`.

| Fact | What is unknown |
|---|---|
| `option-path` | Operation on a path in an unfamiliar option |
| `path-variable` | Filename supplied by a variable |
| `program-name` | Program name built by the shell |
| `program-path` | Contents of a non-shell or unreadable executable |
| `runtime-word` | Argument needed to evaluate a rule |
| `runner-operand` | Work delegated to a runner such as `make` |
| `alias-definition` | Command behind an alias |
| `option-command` | Command in an option, variable or Git setting |
| `archive-extract` | Files an archive will write |
| `script-file` | Non-shell or unreadable script file |
| `script-inline` | Inline code in another language |
| `script-heredoc` | Non-shell code in a heredoc |
| `script-stdin` | Code supplied on standard input |
| `script-module` | Code loaded from a module |
| `script-expansion` | Shell script text built at runtime |
| `unparsed-tool` | Command in a tool the gate cannot parse |

For example, Pi's `powershell` tool produces one `unparsed-tool` fact. The gate does not inspect individual commands or paths inside it. Without a matching fact rule, `defaultPermission.commands` decides.

```json
{
  "facts": [{
    "id": "review-powershell",
    "when": { "fact": "unparsed-tool" },
    "action": "ask",
    "examples": { "match": [{ "tool": "powershell", "command": "Get-Date" }] }
  }]
}
```

## Confirmations

`askTimeoutMs` sets the timeout in milliseconds (positive integer, default `90000`). A keypress resets the local TUI timer. A timeout blocks the call. Without a UI, calls needing confirmation are blocked immediately unless forwarded.

To forward prompts, set `PI_PERMISSION_ASK_TO` in the asking process to the receiving session's ID from `/permission`. Both sessions must load the extension and share the same board. The receiving session needs a UI and can only allow or deny. Its ID routes questions; it does not authenticate processes running as the same user.

`PI_PERMISSION_HOME` replaces `~` for the global config and board. `PI_PERMISSION_BOARD` overrides the board directory (`~/.pi/agent/permission/board`).

## Diagnostics

- A fatal error blocks every gated tool. Check `/permission` for invalid JSON, missing rulesets, duplicate IDs or invalid conditions. Fix the file and run `/permission:reload`.
- `/permission:rules [deny|ask|allow]` lists loaded rules and marks disabled checks. `/permission:check <command>` shows the Bash decision, rule IDs, defaults and targets without running the command.

### Checking examples

`examples.match` needs at least one positive case. Add `noMatch` for near misses and `unknown` for commands that depend on runtime values. Examples test one rule, not the final decision. Missing examples warn at load time but fail schema validation and the audit.

From a source checkout, run `bun run audit --file /path/to/permission.json` to check the examples in that file and its named rulesets. The audit neither loads inherited settings nor runs the example commands.
