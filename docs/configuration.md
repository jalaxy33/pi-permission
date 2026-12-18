# Configuration reference

All config is JSON.

## Files and precedence

| File | Scope |
|---|---|
| `~/.pi/agent/permission.json` | all projects |
| `<project>/.pi/permission.json` | one project, only after the project is trusted |

Files load in that order on top of the shipped `rules/defaults.json`. `PI_PERMISSION_HOME` replaces the home directory used for the global file (handy for tests and portable setups). Published asks live in `~/.pi/agent/permission/board`; `PI_PERMISSION_BOARD` overrides that directory, and `PI_PERMISSION_HOME` moves it with the global file.

What merges how:

| Data | Merge |
|---|---|
| `rulesets` definitions | by id; a later file replaces an earlier one |
| `preset` | single value; the last file that declares it wins |
| `include` | single list; the last file that declares it replaces the whole list |
| config `commands` / `paths` | by rule id; a later file replaces an earlier rule |
| `defaultPermission`, `outsideCwd`, `enabled`, `askTimeoutMs` | by key; a later file wins |

A config rule with the same `id` as a bundled rule replaces it. Moving a `deny` rule to `ask` or `allow` is reported.

Config is re-read on session start; `/permission:reload` reloads it without restarting pi.

## Concepts

### Preset

A permission level. Only the shipped defaults define presets; a user config selects one.

```json
{ "preset": "cautious" }
```

```json
{ "preset": { "id": "cautious", "remove": ["bulk-delete"] } }
```

`remove` lists **ruleset ids** to drop from that preset. Dropping a ruleset the preset does not contain is a warning.

A preset never contains rules and never includes another preset. That keeps the reference graph two levels deep, so a cycle cannot be written.

### Ruleset

A leaf bundle of rules:

```json
{
  "description": "local tweaks",
  "commands": { "ask": [{ "id": "x", "program": "x" }] },
  "paths": [{ "id": "my-env", "patterns": [".env"] }]
}
```

A ruleset file may contain only `description`, `commands`, `paths` and `facts` (plus `$schema`). A config field such as `include` in a ruleset file is an error. A ruleset never references another ruleset.

Named rulesets are defined in a config file, either inline or as a path:

```json
{
  "rulesets": {
    "local": "./rules/local.json",
    "mine": { "commands": { "ask": [{ "id": "x", "program": "x" }] } }
  },
  "include": ["local", "mine"]
}
```

A file path resolves from the file that names it. Redefining a shipped ruleset id is allowed and reported; use it to replace a ruleset.

### include

`include` adds rulesets to the active preset:

```json
{ "preset": "standard", "include": ["git-state", { "id": "publish", "remove": ["publish"] }] }
```

`remove` lists **rule ids of that ruleset**. It cannot reach another ruleset, so equal ids in unrelated rulesets cannot cause a cross-ruleset deletion. Removing an id the ruleset does not define is a warning.

`remove` does not mean allow: another ruleset may still ask the same command, and the decision falls to that rule or to `defaultPermission`. Command rules and fact rules are separate namespaces, so a rule under `commands` with the same id does not override one under `facts`.

The same ruleset id cannot appear twice in one `include` list. To turn one rule of a preset member off, list that member in `include` with `remove`; the include entry replaces the preset's copy of that ruleset.

## Shipped rulesets and presets

See [README](../README.md#rulesets) for what each ruleset gates and [README](../README.md#presets) for the four levels. The shipped default is `preset: "standard"`.

### Execution checks

Only `paranoid` includes `unreadable`, `dynamic-exec` and `runtime-args`. To keep those checks on `standard` but leave script files to other rules and the default permission:

```json
{
  "preset": "standard",
  "include": [
    "dynamic-exec",
    "runtime-args",
    { "id": "unreadable", "remove": ["unreadable-script-file"] }
  ]
}
```

To keep all three checks, use `"unreadable"` without a removal. On `minimal`, also add `remote-exec` to keep remote execution checks. `find -delete` and `gfind -delete` now belong to `bulk-delete` (rule `find-delete`, from `cautious`), not `runtime-args`.

- `dynamic-exec` asks about wrappers the gate cannot peel. `env FOO=1 ls`, `time make` and `command ls` are judged by the inner command. `env` and `env -i` without operands and name queries (`command -v`, `command -V`) fall to `defaultPermission.commands` unless another rule matches. `env -S` and `env --split-string` can carry a command in the option itself and still ask.
- `remote-exec` asks when the command runs elsewhere: `ssh`, `docker exec`, `kubectl exec`, `docker compose run`.
- `runtime-args` asks when the arguments are built at runtime: `xargs`, `find -exec`. A runner's operand (`npx`, `make`, `npm run`, `docker run`) is recorded as `runner-operand` and falls to `defaultPermission.commands`.

If you remove rules by id, drop `env-print`, `command-query` and `git-push-lease` from your removal lists. The `env` and `command` cases of `exec-relay` now have separate ids: `exec-env`, `exec-env-split` and `exec-command`.

### Changes to shipped command rules

**PowerShell:** 0.7.1 asked under every preset. Now only `paranoid` includes that check. The gate does not parse PowerShell as bash: it records the entire tool call as `unparsed-tool`. With no matching fact rule, `defaultPermission.commands` decides (shipped: `allow`). To keep asking on the other presets, add:

```json
{ "facts": { "ask": [{ "id": "ask-powershell", "fact": "unparsed-tool" }] } }
```

If you select rulesets individually or remove rules by id, move `git-reset-hard` from `git-state` to `bulk-delete`, `gh-pr` from `record` to `remote-write`, and `gh-release` from `record` to `publish`. All three now ask from `cautious`. The `fdisk` part of `disk-partition` is now `fdisk-partition`.

`irreversible` now denies `git reflog drop` as well as `expire` and `delete`. A ref named `delete` in `git reflog show delete` and `git gc --prune=never` no longer trigger those rules.

The shipped Git checks skip `--dry-run` for commit, forced add, push, clean and reflog expiry/deletion. `-n` does the same except on commit, where it skips hooks. Other rules still apply, then the defaults. For example, `git commit --dry-run -F .env` still triggers the `.env` path rule. There is no general dry-run exemption: `gh pr create --dry-run` can still push.

## Command rules

```json
{
  "commands": {
    "deny": [{ "id": "git-history", "program": "git", "subcommand": ["filter-repo"], "terminate": true }],
    "ask": [{ "id": "git-push", "program": "git", "subcommand": ["push"], "reason": "updates the remote" }],
    "allow": [{ "id": "git-status", "program": "git", "subcommand": ["status"] }]
  }
}
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | identity for overrides, removals and diagnostics |
| `program` | yes | program basename, or a list; `*` wildcard allowed (`mkfs.*`) |
| `args` | no | matches when any of these is a positional argument |
| `subcommand` | no | alternatives: a first positional or a sequence of leading positionals after known options |
| `anyFlag` | no | matches when any of these flags is present |
| `allFlags` | no | matches only when all of these flags are present |
| `unlessFlag` | no | never matches when any of these flags is present |
| `positionalCount` | no | bounds the number of positional arguments (`{ "min": 2 }`), after global options that take a value |
| `argvRegex` | no | regex over the joined argv of one simple command (`$()` is written `$(…)` there). A command in which the shell builds a word never matches an `argvRegex` rule: the text has a hole in it. That loss is a `runtime-word` fact instead |
| `reason` | no | shown in the prompt and in block messages |
| `instead` | no | `deny` only: what the model should do instead of retrying, appended to the block message. Empty text suppresses the default sentence |
| `terminate` | no | `deny` only: end the turn instead of letting the agent retry |

Matching notes:

- `"subcommand": ["push", "commit"]` matches either verb. `"subcommand": [["pr", "create"], ["pr", "merge"]]` matches `gh -R org/repo pr merge 42`, not `gh pr view merge` or `gh "pr merge"`. A subcommand never skips an unknown word. In `git $(printf log) push` the verb is unknown; in `git -C $(pwd) push` only the option value is unknown. A sequence cannot cross `--`.
- `-rf` is expanded to `-r` and `-f`; `--hard` is also available as `hard`; `--force-with-lease=origin/main` also answers to `--force-with-lease`.
- `docker container exec` is judged as `docker exec`: object words (`container`, `image`, `volume`, `system`, `network`) are skipped by rules and by the unread test in the same way, for docker, podman and nerdctl.
- Redirects, and the operands of read/write/delete programs, are paths by grammar: a bare name in a directory reached by `cd` is still a path. `grep` and `awk` take a pattern first, so their first operand is not one.
- A target can live in a parameter: `dd if=`/`of=`, `curl -o`, `openssl -in`/`-out`, `unzip -d`, `sort -o`, `git commit -F`, `git add --pathspec-from-file`, `kubectl --client-key` (read), `kubectl --profile-output` (write) or the destination of `git clone`.
- A value may be written after its option, against it, or at the end of a cluster, and the gate reads all three the same way: `curl -o out`, `curl -oout`, `curl -sSLo out`, `python3 -c '…'`, `python3 -c'…'`, `sed -i`, `sed -i.bak`, `git --git-dir=/repo/.git`. A spelling the program itself rejects stays opaque (`bash -c'…'` is an error in bash, `openssl -out/x` in openssl), so the gate does not read a command that would not run.
- A program that runs what it reads on stdin is judged by that text: `ssh host < f`, `ssh host <<< '…'`, `ssh host <<EOF`, `mosh`, `at`, `batch`. The heredoc body is the same script as the redirect, and its paths go through the path rules. When the text cannot be read, it is a `script-stdin` fact.
- A crontab is the exception: its stdin (`crontab -`, a pipe, a heredoc) holds cron lines, not shell, so the text is a `script-stdin` fact instead of being judged as a command line. `crontab -l`/`-e` read no file, and `crontab file` produces a `script-file` fact.
- An assignment in the same command text is followed: `X=~/.ssh/id_rsa; cat "$X"` resolves, while a value from the environment does not. A quoted literal (`'$X'`) is not expanded.
- Only known options have their values skipped. For example, `git -C dir push` matches `push`, but the message in `git commit -m --dry-run` is not a flag. Both `--message notes.md` and `--message=notes.md` are text; `--file=notes.md` is a file read. On Git commands with dry-run checks, a later `--no-dry-run` cancels the dry-run flag. Unknown options can leave their values in the positional list.
- `args` matches any positional, so for programs without a value-flag table it also matches flag values. Use it for operands, not for subcommands.
- One string can hold several commands (`&&`, `;`, `|`, substitutions); the strictest verdict wins.
- `sh -c '...'` and other shell `-c` scripts are checked like top-level commands. The same text is judged once, so a script that names itself stops instead of repeating; there is no fixed depth. A `-c` script the shell builds (`sh -c "$DEPLOY"`, `bash -c "$(cat p.sh)"`) is a `script-expansion` fact.
- A `trap` body is the command line the shell runs when it leaves, so it is judged like one, and its paths go through the path rules. `trap -`, `trap ''`, `trap -l` and `trap -p` carry no command. A body the shell gets from elsewhere (a function, a sourced file) is not in the text.
- `$(...)`, backticks, `<(...)` and `>(...)` are parsed as commands and checked with the same rules, including inside double quotes. Single-quoted text stays text. The word a substitution builds keeps its place, so the option it belongs to and the subcommand after it are read where they are written (`git -C $(pwd) push` is a push). Where the gate reads that word — a flag or subcommand, the value of an option it reads, a shell's script, a redirect target — the loss is a `runtime-word` fact; where no rule reads it (`echo $(date)`), it takes no part in the decision. A substitution glued into a word keeps the literal part, which is read as that path (`cat /tmp/$(…)`).
- Text the splitter cannot resolve — an unterminated quote, `$(` or heredoc — is a syntax error bash refuses to run, so it is not asked about. The splitter still reports it, and a heredoc body that was closed is judged like a command line.
- Wrappers with a closed option table are peeled before matching, so the inner command decides: `time`, `nice`, `nohup`, `setsid`, `timeout`, `stdbuf`, `command`, and `env` when it only carries `VAR=VAL` words. A shape the table does not cover (`env -C dir`, `env -S`, `timeout -v`, `strace -o file`) is left whole. `dynamic-exec` asks about these forms when enabled.
- Shell keywords are peeled too: `then`, `do`, `else`, `elif`, `if`, `while`, `until`, `!`, `{` and `coproc` precede a command; `for`, `in`, `case`, `fi`, `done`, `esac` and `}` never carry one. Word-exact and position zero only, so `cp a in` keeps its operand. A `)` ends the command before it, so a subshell or a `case` arm is judged like any other command.
- Bash syntax that names the command is read the way bash reads it: `$(...)`, backticks, `<(...)` and `>(...)` are commands; `$'...'` is decoded; a backslash-newline joins lines; `2>file` is a descriptor, not an argument; `${x:-a)b}` stays one word; a lone `[` is the test builtin, not a glob.
- A program word containing an expansion, escape or glob (`"$CMD"`, `\rm`, `r[m]`) produces a `program-name` fact. Quoting a literal name (`'git'`) does not.
- A program's script input is judged when the gate can see it. When a here-string and a heredoc are on one command, the here-string is what the program reads.
  - a shell script in a file (`bash deploy.sh`) or a heredoc body on a shell (`bash <<EOF`) is tokenized and judged like the command line, and its paths go through the path rules;
  - a script in another language (`python job.py`) produces a `script-file` fact;
  - an inline heredoc in another language (`python3 - <<'PY'`) produces a `script-heredoc` fact;
  - a script that arrives on stdin (`curl … | bash`, `bash < f`, `sh -s`, `<<<`, `<(…)`) produces a `script-stdin` fact.
- `-c` names inline code and is followed instead of read; when that code also reads stdin (`bash -c 'sh' <<EOF`), it is a `script-stdin` fact. `-n`/`--noexec` parses without running, so neither the script nor its paths are followed. A clustered option keeps working: `bash -euo pipefail -c '…'` is still followed, and `bash -euo pipefail f.sh` still reads `f.sh`. The value against the flag is the same option where the program accepts it (`python3 -c'…'`, `fish -c'…'`, `sed -i.bak`); `bash` does not, so `bash -c'…'` is left opaque rather than judged. A bare operand that names a file is a script (`bash build`), and one that does not is left to the shell (`bash missing` is not a prompt).
- Precedence inside one simple command: `deny` → `allow` → `ask` → `defaultPermission.commands`.
- There is no session approval: a rule marked `ask` asks on every call, and the prompt offers one call only (allow, deny, deny and stop). A deny rule still blocks.

## Facts

Some commands cannot be read: the program name is built at runtime, or the script is in a language the gate does not parse. The gate reports that as a **fact**, and a rule here decides whether it asks or is refused. A fact no rule names is not acted on. A fact both lists name is refused: the stricter answer wins, so a config edit cannot loosen it by accident.

```json
{
  "facts": {
    "ask": [{ "id": "ask-opaque", "fact": "opaque-code", "reason": "code the gate cannot read" }],
    "deny": [
      {
        "id": "no-inline-code",
        "fact": "opaque-inline",
        "reason": "inline, streamed or shell-built code is disabled"
      }
    ]
  }
}
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | identity for overrides, removals and diagnostics |
| `fact` | yes | which fact the rule gates |
| `reason` | no | shown in the prompt, and in the block message for a deny |
| `instead` | no | `deny` only: what the model should do instead, appended to the block message. Empty text suppresses the default sentence |

| `fact` | Reported when |
|---|---|
| `program-name` | the program word is a substitution, escape or glob (`"$CMD"`, `\rm`, `r[m]`) |
| `program-path` | the program word names a file (`./deploy`, `/usr/local/bin/x`) and its first line names no shell, or the file is binary or unreadable |
| `runner-operand` | the program runs what its arguments name (`npx`, `make`, `npm run`, `docker run`) |
| `runtime-word` | a word the shell builds where the gate reads it (`git $(printf push)`, `bash $(printf -- -c)`, `sed -f $(…)`, `> $(…)`); the slot is kept, so the words after it are read where they are written |
| `alias-definition` | an alias is defined in the command text (`git -c alias.x=…`, `git config alias.x …`, `alias x=…`) |
| `option-command` | a command is carried in an option, a variable or a git config write (`tar --to-command=…`, `rsync -e …`, `git -c core.pager=…`, `git config core.pager …`, `GIT_PAGER=… cmd`) |
| `option-path` | a path sits in an option of a program whose options the gate does not read (`git archive --output=x`, `prog --include=.env`); read or write is not known |
| `archive-extract` | `tar` extracts paths named by the archive (`tar -xf a.tar`); what it writes is not known until it runs |
| `path-variable` | a path is built from a variable and nothing of it is literal (`cat "$KEY"`, `> "$OUT"`) |
| `script-file` | a script file is not shell code, or cannot be read (`python job.py`, `bash missing.sh`); also a program file named by an option (`gawk -f`, `sed -f`, `vim -S`), and a `crontab` file. That file is a path read as well, so a path rule on it still decides. `at -f`/`batch -f` name a shell script, so they are read and judged like one, and are `script-file` only when the file cannot be read |
| `script-heredoc` | inline code in another language (`python3 - <<'PY'`) |
| `script-stdin` | the script arrives on stdin: a pipe, `-s`, `-`, `<(…)`, or inline code that also reads stdin |
| `script-inline` | code written into the command line of a runner (`python3 -c'…'`, `node -e '…'`, `deno eval '…'`) |
| `script-module` | code loaded from a module (`python3 -m …`, `perl -M…`, `ruby -r…`, `node --require …`) |
| `script-expansion` | `-c` code the shell builds at runtime (`bash -c "$(cat p.sh)"`, `bash -c 'cat $X'`) |
| `unparsed-tool` | a tool whose text is not this grammar (the `powershell` tool) |

A rule may name one of these kinds, or a group of them:

| Group | Covers |
|---|---|
| `opaque-code` | code the gate cannot read, whatever form it arrives in: `script-file`, `script-heredoc`, `script-inline`, `script-stdin`, `script-expansion`, `program-name`, `runtime-word`, `unparsed-tool` |
| `opaque-inline` | the forms with no file to review: `script-heredoc`, `script-inline`, `script-stdin`, `script-expansion` |
| `unread-work` | the work behind a program: `runner-operand`, `program-path`, `script-module`, `option-command`, `alias-definition`, `archive-extract`, `option-path`, `path-variable` |

A group says which facts a rule covers, never what to do with them: the section it sits in (`deny`/`ask`) still decides. A deny that names a group beats an ask that names one of its members.

- Without a matching fact rule the fact remains in the trace. If no other rule matches, `defaultPermission.commands` decides for commands (including the PowerShell tool) and `defaultPermission.paths` for paths.
- Facts are part of command gating: `enabled.commands: false` turns them off with the command rules.
- `path-variable` and `option-path` are decided by the fact rules as well: a rule that names one of them asks or refuses where the path shows up, and the default permission closes the case when no rule names it.
- `unreadable` asks about each member of `opaque-code` with its own rule, named `unreadable-<fact>`. The group selector still works in custom rules. If you removed or overrode the old `unreadable-opaque` rule, remove the ruleset or target the new ids instead.
- An ask from a `script-file` rule shows a preview when the interpreter's script was read. Removing that rule affects all `script-file` cases, including missing scripts and crontab files, not just Python and Node.
- An unknown `fact` value is fatal: the loader reports it and every gated tool is blocked, because a rule nobody can honor would otherwise loosen the gate silently.

## Path rules

```json
{
  "paths": [
    {
      "id": "secrets-env",
      "patterns": [".env", ".env.*"],
      "except": [".env.example"],
      "action": "ask",
      "ops": ["read", "write", "delete"],
      "onlyIfExists": false,
      "message": "ask the user to handle .env files"
    }
  ]
}
```

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | identity for overrides, removals and messages |
| `patterns` | yes | globs; matching rules below |
| `except` | no | patterns that cancel the rule |
| `action` | no | `deny` (default), `ask`, `allow` |
| `ops` | no | operations covered: `read`, `write`, `delete`; default all three |
| `onlyIfExists` | no | protect existing files only; default `false` |
| `message` | no | text returned when the rule denies or asks |

Precedence for one path: **deny → allow → ask → `defaultPermission.paths`**. A deny rule on the same path beats an allow or ask rule wherever either sits in the array. A rule that an `allow` rule matches is not asked about.

Matching:

| Pattern | Compared against |
|---|---|
| `**` | every path under the project; never `../outside` |
| no slash (`.env`, `*.pem`) | the basename, at any depth |
| starts with `~`, `/`, `C:/` or `//` | the absolute path |
| anything else (`config/*.yml`) | the path relative to the project; never `../outside` |

- The target is resolved to an absolute path first: `~` expanded, `..` normalized, and a path reached through `cd` in the same command pinned to that directory.
- A path in an option with an unknown operation (`git archive --output=build/x.tar`) produces an `option-path` fact. A rule for all operations can still deny the path, even if the fact asks. A rule for `read` alone does not apply.
- If the path exists, its real path is matched as well, so symlinks do not bypass a rule. A symlink whose target does not exist yet is followed too.
- `*` does not cross `/`; `**` does.

For bash commands the gate reads redirections, path arguments of known programs, path-looking arguments of unknown ones, `sed -i`, `mv` sources (as deletes), nested `sh -c` and script files, stopping when a script repeats; `cd` inside the string changes the directory for later commands. Globs are expanded before matching, so `cat .env*` is caught for files that exist; `$VAR` operands match by basename only, with or without a file extension.

Every ask rule asks every time: approving one call does not approve the next, whatever it is about.

## `defaultPermission`

```json
{ "defaultPermission": { "commands": "allow", "paths": "allow" } }
```

What happens when no rule matches:

| Value | Commands | Paths |
|---|---|---|
| `allow` | run (default) | allowed (default) |
| `ask` | prompt for the program | prompt for the path |
| `deny` | block the unmatched command | block the unmatched path |

- Config-level only: a ruleset that carries it is rejected, and a preset never has one.
- No grants are remembered: every ask prompts, and the path fallback is no exception.
- Commands, paths and `outsideCwd` are independent. A block from any check stops the call. Otherwise all checks that ask share one prompt for that call. For example, with `commands: "deny"` and `paths: "ask"`, an unmatched `cat notes.txt` is blocked, not offered for approval.
- With `paths: "deny"`, use an allow rule for the workspace: `{ "id": "workspace", "patterns": ["**"], "action": "allow" }`.

## `outsideCwd`

```json
{ "outsideCwd": { "mode": "ask", "allowPaths": ["~/work/shared/**"] } }
```

| Field | Meaning |
|---|---|
| `mode` | what writes and deletes outside the workspace do: `ask`, `block`, `allow` |
| `allowPaths` | globs allowed outside the workspace; relative patterns compare against the project. A list here replaces the shipped one; it does not add to it |

With no `outsideCwd` in any config the guard has no opinion: it allows, and the shipped `rules/defaults.json` also says `allow`. Set `ask` or `block` to gate these writes; the shipped allow list is what keeps the caches and `/tmp` quiet when you do: `/tmp/**`, `/dev/**`, `~/.pi/agent/**`, `~/.cache/**`, `~/.bun/**`, `~/.npm/**`, `~/.local/share/**`.

Only writes and deletes are checked. Reads outside the workspace are not gated, and `mode: block` does not stop them either; use a path rule for files that must never be read.

Paths are resolved to their real location first, so a symlink inside the workspace that points outside is outside, and the allow list is matched against where the write lands rather than the link itself. A symlinked workspace stays inside. With `ask` or `block`, a directory you want quiet belongs in `outsideCwd.allowPaths`, where it is written down and visible.

## `enabled`

```json
{ "enabled": { "commands": true, "paths": true } }
```

Both default to `true`. Turning `paths` off skips path rules and the path fallback but leaves `outsideCwd` active. Turning `commands` off skips command rules, fact rules and the command fallback.

## `askTimeoutMs`

```json
{ "askTimeoutMs": 90000 }
```

How long a confirmation waits, in milliseconds. The default is 90000; the last config that sets it wins. It bounds two things:

- A local prompt: after this long without input it closes and the call is blocked with `confirmation failed`; the call is not performed, and the agent is told to ask the user. Any input restarts the clock; a dialog that cannot report input (`select`) keeps its one deadline. Either way the prompt is bounded.
- A delivered ask: the asking session waits this long for the named session, and the answering session stops offering the question after this long.

It must be a positive integer. A bad value is reported as a warning and the previous value stays. Config-level only: a ruleset that carries it is rejected.

## Diagnostics

Problems are reported as notifications at load time and listed by `/permission`.

Fatal — the config cannot be honored and every gated tool is blocked:

- a `ruleset` that contains `include`, `preset`, `rulesets` or another config field;
- an unknown `include` or `preset` id, or two equal ids in one `include` list;
- the same rule id defined twice inside one ruleset or one config file;
- the same rule id in two selected rulesets;
- a config file that is not valid JSON or cannot be read; a selected ruleset file that is missing or invalid;
- a fact rule with an unknown `fact` value, or without an id.

Warnings (the ones a config is likely to meet; the loader reports every problem it finds):

- a `remove` id that matches nothing;
- a shadowed ruleset id;
- a config rule that moves a bundled `deny` rule to `ask` or `allow`, and a fact rule dropped from `deny` the same way;
- an unknown field name;
- an `askTimeoutMs` that is not a positive integer;
- a `defaultPermission` value other than `allow`, `ask` or `deny`;
- a command rule without `id` or `program`, a path rule without `id`, and a path rule without patterns: the rule is dropped;
- a bad `argvRegex` (the rule is dropped);
- `presets` in a user file (ignored; presets are shipped only).

## Schema

`$schema` is optional and only helps editors. The loader reports field names it does not read as warnings. A ruleset file uses the smaller `$defs/ruleSet` shape from [`schema.json`](../schema.json).
