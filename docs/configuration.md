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
| `include` | omit to inherit extras, use an array to replace them or an object to add and remove entries by id |
| config `commands` / `paths` / `facts` | by rule id within each section; a later file replaces an earlier rule |
| `defaultPermission`, `outsideCwd`, `enabled`, `askTimeoutMs` | by key; a later file wins |

A config rule with the same `id` as a bundled rule replaces it. Moving a `deny` rule to `ask` or `allow` is reported.

Config is re-read on session start; `/permission:reload` reloads it without restarting pi.

## Upgrade checklist

From 0.7 to 0.8, the default preset is still `standard`, but its coverage changed. Check both [config files](#files-and-precedence) and any rulesets they load.

- **Presets:** Only `paranoid` now includes `dynamic-exec`, `runtime-args` and `unreadable`. On lower levels, add the ones you need to [`include`](#include); on `minimal`, add `remote-exec` too if you relied on it. Without another match, scripts and PowerShell follow the command default (shipped: `allow`).
- **Command defaults:** The shipped `env-print`, `command-query` and `git-push-lease` grants are gone. For example, `command -v sh` now follows the default unless another rule matches, and `git push --force-with-lease` asks under `remote-write`.
- **Custom rules:** Convert `commands.ask`, `commands.deny`, `commands.allow` and the corresponding fact lists into [declaration arrays](#rule-declarations). Move conditions under `when`, put `action` on each rule and add `examples.match`. For [paths](#path-rules), make an implicit `deny` explicit and rename `message` to `reason`. Remove `instead`.
- **Removed selectors:** Replace the `opaque` and `no-inplace` rulesets with explicit rules if needed. Replace the `opaque-code`, `opaque-inline` and `unread-work` groups with one rule per [fact](#facts). The old `unreadable-opaque` rule is now eight `unreadable-<fact>` rules.
- **Overrides and exclusions:** Recheck rule ids against [the shipped rulesets](../rules/rulesets/). For example, `git-reset-hard` and `git-discard` moved to `bulk-delete`. Overriding `kubectl-change` no longer covers `kubectl-update`, `kubectl-set-env` or `kubectl-delete-on-update`.
- **JSON traces:** An unread fact without a rule now has `"action": null`. Read the separate default entry for the fallback, and [`targets`](#command-targets) for command operands.

After updating, run `/reload`, inspect `/permission` for [errors and warnings](#diagnostics), then use `/permission:check <command>` to verify decisions without executing the command.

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
  "commands": [
    { "id": "x", "when": { "program": "x" }, "action": "ask", "examples": { "match": ["x"] } }
  ]
}
```

A ruleset file may contain only `description`, `commands`, `paths` and `facts` (plus `$schema`). A config field such as `include` in a ruleset file is an error. A ruleset never references another ruleset.

Named rulesets are defined in a config file, either inline or as a path:

```json
{
  "rulesets": {
    "local": "./rules/local.json",
    "mine": {
      "commands": [
        { "id": "x", "when": { "program": "x" }, "action": "ask", "examples": { "match": ["x"] } }
      ]
    }
  },
  "include": ["local", "mine"]
}
```

A file path resolves from the file that names it. Redefining a shipped ruleset id is allowed and reported; use it to replace a ruleset.

### include

Changing `preset` does not change the extra rulesets in `include`. For example, with global extras `["record", "unreadable", "migrate"]`, a trusted project's `.pi/permission.json` can select:

| Project config | Result |
|---|---|
| `{"preset":"standard"}` | `standard` plus all three extras |
| `{"preset":"standard","include":[]}` | `standard` alone |
| `{"include":["record"]}` | inherited preset plus only `record` |
| `{"include":{"remove":["unreadable"]}}` | inherited preset plus `record` and `migrate` |

Use `add`, `remove` or both to keep following global changes. This project also switches presets:

```json
{
  "preset": "standard",
  "include": {
    "add": [{ "id": "git-state", "remove": ["git-merge"] }],
    "remove": ["unreadable"]
  }
}
```

- `include.add` takes the same entries as an array: a ruleset id or an object like the one above. A new id appends; an inherited id is replaced in place, including its rule exclusions.
- `include.remove` drops **extra rulesets** only. If the preset also supplies one, its original rules still apply. Use `preset.remove` to drop the preset's copy.
- The `remove` **inside an entry** drops individual **rules** from that ruleset. The entry overrides the preset's copy.

Removing a rule or ruleset never grants permission. Other active rules and the configured defaults still apply.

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

Use `"unreadable"` without a removal to include the script-file check. Add `remote-exec` on `minimal` to check remote execution.

- `dynamic-exec` asks about wrappers the gate cannot peel. `env FOO=1 ls`, `time make` and `command ls` are judged by the inner command. This also holds through nested wrappers and leading assignments: `LANG=C timeout 5 git commit` is still a commit. `env` and `env -i` without operands and name queries (`command -v`, `command -V`) fall to `defaultPermission.commands` unless another rule matches. `env -S` and `env --split-string` can carry a command in the option itself and still ask.
- `remote-exec` asks when the command runs elsewhere: `ssh`, `docker exec`, `kubectl exec`, `docker compose run`.
- `runtime-args` asks when the arguments are built at runtime: `xargs`, `find -exec`. A runner's operand (`npx demo`, `make`, `npm run build`, `docker run image`) is recorded as `runner-operand`. Without a matching rule the command default applies.

### Queries and forwarded arguments

The gate does not record `runner-operand` for a runner's own help, a script listing such as `npm run`, or a Compose dry run. `docker exec --help` asks Docker for help. `docker exec web app --help` runs an application and passes it the flag. The same distinction applies to `bun x --help` versus `bun x tsc --help`.

The Rails checks distinguish task lists (`rake routes db:drop`) from filter text (`rails routes -g db:drop`) and arguments passed to `rails runner` or `rails r` (recorded as `runner-operand`). `kubectl apply view-last-applied` reads an annotation; `kubectl apply -f view-last-applied` applies a file.

The SQL and awk rules ignore a complete argument that only prints a simple string, such as `SELECT 'DROP TABLE demo'` or `BEGIN {print "system("}`. They still check additional statements and other arguments. Escapes, expressions and more complex syntax may still prompt; the gate does not parse either language.

There is no general permission for queries. Custom rules, nested commands, redirections, path checks and the defaults still apply. Even a preview can run code: `make -n` can run recursive builds and `npm publish --dry-run` can run lifecycle scripts.

The `rsync-delete` rule checks destination deletions, including `--del` and the `--delete-*` modes, except during a dry run. It does not cover `--remove-source-files`. Disk checks separate `sfdisk-partition` and `parted-partition` from `disk-partition` because query flags differ between programs.

### PowerShell

The gate records the whole `powershell` tool call as `unparsed-tool` rather than parsing it as bash. Only `paranoid` asks by default. With no matching fact rule, `defaultPermission.commands` decides. To ask on other presets:

```json
{
  "facts": [
    {
      "id": "ask-powershell",
      "when": { "fact": "unparsed-tool" },
      "action": "ask",
      "examples": { "match": [{ "tool": "powershell", "command": "Get-Date" }], "noMatch": ["date"] }
    }
  ]
}
```

### Git checks

`irreversible` denies `git reflog drop`, `expire` and `delete`. It does not match a ref named `delete` in `git reflog show delete` or the pruning policy `git gc --prune=never`.

The shipped Git checks skip `--dry-run` for commit, forced add, push, clean and reflog expiry/deletion. `-n` does the same except on commit, where it skips hooks. Commit status formats (`--short`, `--porcelain`, `--long`, `-z`, `--null`) also imply a preview. Other rules still apply, then the defaults. For example, `git commit --dry-run -F .env` still triggers the `.env` path rule. There is no general dry-run exemption: `gh pr create --dry-run` can still push.

From `cautious`, `bulk-delete` asks about paths restored by checkout (`git-discard`), forced checkout or a pathspec file (`git-checkout-force`), and implicit or explicit working tree restores (`git-restore`, `git-restore-worktree`). This includes `git restore --staged --worktree`, not `--staged` alone, interactive `--patch`, or ordinary branch switches. History operations such as rebase remain in `git-state`.

`record` covers annotated tags, including those implied by a message file, trailer or signing key. `git tag -m .env v1` uses literal text; `git tag -F.env v1` reads a file. `git archive --output=.env HEAD` writes a file. Path rules apply independently of `record`.

### Infrastructure and migrations

Select by effect, not by CLI. `cautious` includes `database` and `infra`; `paranoid` also includes `migrate` and `deploy`. Adding only `migrate` or `deploy` to a lower preset does **not** add the corresponding destructive checks.

| From | Ruleset | Examples |
|---|---|---|
| `cautious` | `database` | SQLx database drop/reset, `prisma migrate reset`, `prisma db push --force-reset`, Rails/Rake database drops and resets, `flyway clean` |
| `paranoid` | `migrate` | SQLx create/setup, ordinary Prisma deploy/push, Rails migrations, Goose rollback, Flyway migrate |
| `cautious` | `infra` | `kubectl delete`/ `drain`, forced apply/replace, apply with pruning, `helm uninstall`, `terraform apply`/ `destroy` |
| `paranoid` | `deploy` | ordinary `kubectl apply`/ `replace`, rollout changes, `helm upgrade` |

`kubectl-delete-on-update` covers updates that can remove resources. `--force-conflicts` does not mean `--force`. The final switch value counts: `kubectl replace --force=false` is an ordinary update (`kubectl-update`). A kubectl or Helm dry run is distinct from `--dry-run=false` or `--dry-run=none`. Server-side previews can still contact the cluster.

Within `deploy`, `kubectl-set-env` handles `kubectl set env` separately from `kubectl-change`. Only that subcommand treats `--list` as a preview. A final `--list=false` restores the update check. If you removed or replaced `kubectl-change` to cover all `set` operations, review `kubectl-set-env` too.

Other rules and defaults still apply. For example, `python manage.py migrate` can match both a migration and an unread script. `--plan` skips the migration rule only. With `migrate` alone the gate can ask about the migration without asking about every Python script.

## Rule declarations

`commands`, `paths` and `facts` are arrays. An `id` identifies one rule, `when` supplies the conditions, and `action` says what a match does. Use `allow`, `ask` or `deny` for commands and paths; facts support only `ask` and `deny`. An optional `reason` explains the action. Only a command denial can end the turn (`"terminate": true`).

```json
{
  "commands": [
    {
      "id": "git-push",
      "when": {
        "program": "git",
        "subcommand": ["push"],
        "unlessFlag": ["-n", "--dry-run"],
        "unlessOnlyFlag": ["-h", "--help"]
      },
      "action": "ask",
      "reason": "updates the remote",
      "examples": {
        "match": ["git push origin main", "bash -c 'git push'"],
        "noMatch": ["git push --help", "git push --dry-run", "git log --grep push"],
        "unknown": ["git $(printf push)"]
      }
    }
  ]
}
```

### Checking examples

- `match`: at least one input that should trigger this rule. Include equivalent spellings when relevant.
- `noMatch`: optional close counterexamples. A miss is **not** an authorization. Other rules and then the configured default still apply.
- `unknown` (commands only): the rule depends on a word the gate cannot determine. This does not apply the action. The unread fact remains available to fact rules.

Use bash command strings for command and fact examples, or a PowerShell tool input for a fact. For a compound command, any match wins; otherwise an unknown outweighs a miss. Path examples name an operation and path. Do not repeat an input within or across lists. Use dummy data, not real secrets.

The schema and audit require examples. Missing or malformed examples warn at load time but never disable a rule. The gate discards examples when compiling the policy. It does not run the audit on tool calls.

From the source checkout:

```sh
bun run audit
bun run audit --failed
bun run audit --conditions
bun run audit --ruleset bulk-delete
bun run audit --rule git-push --json
bun run audit --file /path/to/permission.json
```

By default the audit reads the shipped index, not the user's config. `--file` reads direct declarations and named rulesets in that file, not inherited presets or user overrides. It tests declarations individually, not the final verdict. Examples are parsed, never executed. Script files are treated as unavailable. Path checks use the working directory and its filesystem. Failures and empty selections exit nonzero. `bun test` also checks preset membership, actions, precedence and defaults. Each shipped rule needs at least one positive example whose protection disappears when that rule is removed from its own ruleset. Independent rulesets may still cover the same input.

`--conditions` reruns a passing command rule’s examples after removing one optional condition at a time. For example, `git add -fn build.log` checks the dry run, not whether force is required. Include `git add src/main.ts` as a separate counterexample. Removing `argvRegex` also removes its dependent `ignoreArgRegex`.

If the examples still pass, the audit reports a gap and exits nonzero. It also checks individual entries in multi-item lists. Unchanged subcommands, task arguments, excluded prefixes and required flags count as gaps. Other unchanged alternatives are review notes: the parser may treat two spellings as aliases. `bun test` runs these checks on shipped rules. Neither the audit nor these omissions run on tool calls.

## Command rules

Conditions inside `when` all have to hold:

| Field | Required | Meaning |
|---|---|---|
| `program` | yes | program basename, or a list; `*` wildcard allowed (`mkfs.*`) |
| `args` | no | matches when any of these is a positional argument |
| `subcommand` | no | alternatives: a first positional or a sequence of leading positionals after known options |
| `anyFlag` | no | matches when any of these flags is present |
| `allFlags` | no | matches only when all of these flags are present |
| `unlessFlag` | no | never matches when any of these flags is present |
| `unlessPrefix` | no | exclude a literal program name and one or more leading positional words after known options |
| `unlessOnlyFlag` | no | exclude a single literal flag as the entire argument list after the matched subcommand (or program if no subcommand is specified) |
| `positionalCount` | no | bounds the number of positional arguments (`{ "min": 2 }`), after global options that take a value |
| `argvRegex` | no | regex over the joined argv of one simple command (`$()` is written `$(…)` there). A command in which the shell builds a word never matches an `argvRegex` rule: the text has a hole in it. That loss is a `runtime-word` fact instead |
| `ignoreArgRegex` | no | requires `argvRegex`; mask each complete argument matching this pattern and require the regex to match both before and after masking |

Matching notes:

- `"subcommand": ["push", "commit"]` matches either verb. `"subcommand": [["pr", "create"], ["pr", "merge"]]` matches `gh -R org/repo pr merge 42`, not `gh pr view merge` or `gh "pr merge"`. A subcommand never skips an unknown word. In `git $(printf log) push` the verb is unknown; in `git -C $(pwd) push` only the option value is unknown. A sequence cannot cross `--`.
- `"unlessPrefix": [["rails", "runner"], ["rails", "r"]]` excludes just those prefixes, including `bin/rails runner`. The program name matters when one rule covers both Rails and Rake. Excluding a prefix does not grant permission.
- `ignoreArgRegex` applies only to arguments after the program and only to that rule. It cannot join two words into one exception, remove another rule's match or suppress a path check.
- `unlessOnlyFlag: ["--help"]` excludes `git -C repo push --help` from the push rule, not `git push origin --help`, `git push -o --help` or `git push -- --help`. A short flag inside a cluster is not a standalone flag.
- `-rf` is expanded to `-r` and `-f`; `--hard` is also available as `hard`; `--force-with-lease=origin/main` also answers to `--force-with-lease`.
- `exec-container` covers both `docker exec` and `docker container exec`, not `docker container inspect exec`. After the image, container or service name, flags for the forwarded command are not Docker options. `docker-privileged` checks elevated options, `docker-socket` checks engine socket mounts.
- Known text options support value checks: `--pid host` also matches `--pid=host`. For recognized boolean switches the last setting wins, including aliases: `docker compose down -v --volumes=false` does not match `compose-remove-volumes`.
- `find -name -delete` uses a pattern, not a deletion action. A later `-delete` still matches.
- Redirects, and the operands of read/write/delete programs, are paths by grammar: a bare name in a directory reached by `cd` is still a path. Without a pattern or script option, the first operand of `grep` or `awk` is not a path. Multiple `-f` options in `awk` and `sed` each name a script to check, followed by the data files.
- A target can live in a parameter: `dd if=`/`of=`, `curl -o`, `openssl -in`/`-out`, `unzip -d`, `sort -o`, `git commit -F`, `git add --pathspec-from-file`, `kubectl --client-key` (read), `kubectl --profile-output` (write) or the destination of `git clone`.
- A value may be written after its option, against it, or at the end of a cluster, and the gate reads all three the same way: `curl -o out`, `curl -oout`, `curl -sSLo out`, `python3 -c '…'`, `python3 -c'…'`, `sed -i`, `sed -i.bak`, `git --git-dir=/repo/.git`. A spelling the program itself rejects stays opaque (`bash -c'…'` is an error in bash, `openssl -out/x` in openssl), so the gate does not read a command that would not run.
- A program that runs what it reads on stdin is judged by that text: `ssh host < f`, `ssh host <<< '…'`, `ssh host <<EOF`, `mosh`, `at`, `batch`. The heredoc body is the same script as the redirect, and its paths go through the path rules. When the text cannot be read, it is a `script-stdin` fact.
- A crontab is the exception: its stdin (`crontab -`, a pipe, a heredoc) holds cron lines, not shell, so the text is a `script-stdin` fact instead of being judged as a command line. `crontab -l`/`-e` read no file, and `crontab file` produces a `script-file` fact.
- The gate follows assignments in the same command text: `X=~/notes; cat "$X"` resolves. It does not read environment variables to guess a path. `cat '$X'`, `cat \$X` and `cat "\$X"` name a file literally called `$X`. A dollar in an assigned value is not expanded a second time. If a script's name or parent depends on an unknown variable, the gate does not open a similarly named local file to inspect it.
- In Bash paths, `~/notes` starts at home even after `cd`; `'~/notes'` starts in a directory named `~` under the current directory. Quoted or escaped glob characters are literal: `cat '*.txt' *.txt` checks the literal name and the expanded matches separately. This does not change glob syntax in permission rules.
- Only known options have their values skipped. For example, `git -C dir push` matches `push`, but the message in `git commit -m --dry-run` is not a flag. Both `--message notes.md` and `--message=notes.md` are text; `--file=notes.md` is a file read. On Git commands with dry-run checks, a later `--no-dry-run` cancels the dry-run flag. Unknown options can leave their values in the positional list.
- `args` matches any positional, so for programs without a value-flag table it also matches flag values. Use it for operands, not for subcommands.
- One string can hold several commands (`&&`, `;`, `|`, substitutions); the strictest verdict wins.
- `sh -c '...'` and other shell `-c` scripts are checked like top-level commands. Within one call, the gate caches file contents but checks the same script separately in each working directory. A recursive call to an active script file stops the cycle; there is no fixed depth. A `-c` script the shell builds (`sh -c "$DEPLOY"`, `bash -c "$(cat p.sh)"`) is a `script-expansion` fact.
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

A fact describes what the gate could not inspect. Each rule names one fact. If both `deny` and `ask` match it, `deny` wins. For example, to ask about interpreter scripts but refuse inline code:

```json
{
  "facts": [
    {
      "id": "review-script",
      "when": { "fact": "script-file" },
      "action": "ask",
      "examples": { "match": ["python job.py"], "noMatch": ["python --version"] }
    },
    {
      "id": "no-inline",
      "when": { "fact": "script-inline" },
      "action": "deny",
      "examples": { "match": ["python -c 'print(1)'"], "noMatch": ["python job.py"] }
    }
  ]
}
```

| `fact` | Reported when |
|---|---|
| `program-name` | the program word is a substitution, escape or glob (`"$CMD"`, `\rm`, `r[m]`) |
| `program-path` | the program word names a file (`./deploy`, `/usr/local/bin/x`) and its first line names no shell, or the file is binary or unreadable |
| `runner-operand` | the program runs work the gate cannot inspect, e.g. `npx demo`, `make`, `npm run build`, `docker run image` |
| `runtime-word` | a word the shell builds where the gate reads it (`git $(printf push)`, `bash $(printf -- -c)`, `sed -f $(…)`, `> $(…)`); the slot is kept, so the words after it are read where they are written |
| `alias-definition` | an alias is defined in the command text (`git -c alias.x=…`, `git config alias.x …`, `alias x=…`) |
| `option-command` | a command is carried in an option, a variable or a git config write (`tar --to-command=…`, `rsync -e …`, `git -c core.pager=…`, `git config core.pager …`, `GIT_PAGER=… cmd`) |
| `option-path` | a path sits in an option of a program whose options the gate does not read (`other --output=x`, `prog --include=.env`); read or write is not known |
| `archive-extract` | `tar` extracts paths named by the archive (`tar -xf a.tar`); what it writes is not known until it runs |
| `path-variable` | a variable leaves no usable filename for matching (`cat "$KEY"`, `> "$OUT"`); a quoted or escaped literal dollar does not produce this fact |
| `script-file` | a script file is not shell code, or cannot be read (`python job.py`, `bash missing.sh`); also a program file named by an option (`gawk -f`, `sed -f`, `vim -S`), and a `crontab` file. That file is a path read as well, so a path rule on it still decides. `at -f`/`batch -f` name a shell script, so they are read and judged like one, and are `script-file` only when the file cannot be read |
| `script-heredoc` | inline code in another language (`python3 - <<'PY'`) |
| `script-stdin` | the script arrives on stdin: a pipe, `-s`, `-`, `<(…)`, or inline code that also reads stdin |
| `script-inline` | code written into the command line of a runner (`python3 -c'…'`, `node -e '…'`, `deno eval '…'`) |
| `script-module` | code loaded from a module (`python3 -m …`, `perl -M…`, `ruby -r…`, `node --require …`) |
| `script-expansion` | `-c` code the shell builds at runtime (`bash -c "$(cat p.sh)"`, `bash -c 'cat $X'`) |
| `unparsed-tool` | a tool whose text is not this grammar (the `powershell` tool) |

- An unbound fact appears as `unread` in the trace (`"action": null` in JSON), not as a decision. An applied default has its own entry. If no other rule matches, `defaultPermission.commands` decides for commands (including the PowerShell tool) and `defaultPermission.paths` for paths.
- `path-variable` and `option-path` follow `enabled.paths`. All other facts follow `enabled.commands`.
- `unreadable` has separate ask rules named `unreadable-<fact>` for its [execution checks](#execution-checks).
- The `script-file` trace names the file, not a hash of its contents. A non-shell interpreter file is read for preview only if its fact asks and the call is not blocked. Removing that rule affects all `script-file` cases, including missing scripts and crontab files, not just Python and Node.
- An unknown `fact` value is fatal: the loader reports it and every gated tool is blocked, because a rule nobody can honor would otherwise loosen the gate silently.

## Path rules

```json
{
  "paths": [
    {
      "id": "secrets-env",
      "when": { "patterns": [".env", ".env.*"], "except": [".env.example"], "ops": ["read", "write", "delete"] },
      "action": "ask",
      "reason": "ask the user to handle .env files",
      "examples": {
        "match": [{ "op": "read", "path": ".env" }],
        "noMatch": [{ "op": "read", "path": ".env.example" }]
      }
    }
  ]
}
```

Conditions inside `when`:

| Field | Required | Meaning |
|---|---|---|
| `patterns` | yes | globs; matching rules below |
| `except` | no | patterns that cancel the rule |
| `ops` | no | operations covered: `read`, `write`, `delete`; omit to include unknown operations too |
| `onlyIfExists` | no | protect existing files only; default `false` |

Precedence for one path: **deny → allow → ask → `defaultPermission.paths`**. A deny rule on the same path beats an allow or ask rule wherever either sits in the array. A rule that an `allow` rule matches is not asked about.

Use `/` in portable patterns. On Windows, `\\` in a JSON string also denotes a separator. On POSIX a backslash is part of the filename: `docs/*.md` matches `docs/report.md`, not `docs\report.md`. The same distinction applies to `except` and `outsideCwd.allowPaths`.

| Pattern | Compared against |
|---|---|
| `**` | every path under the project; never `../outside` |
| no slash (`.env`, `*.pem`) | the basename, at any depth |
| starts with `~`, `/`, `C:/` or `//` | the absolute path |
| anything else (`config/*.yml`) | the path relative to the project; never `../outside` |

A relative rule requires both the named path and its destination to be inside the project. If the working directory is a link, its name and its real location both identify the project. Other links into it do not extend a workspace grant.

- The target is resolved to an absolute path first: `~` expanded, `..` normalized, and a path reached through `cd` in the same command pinned to that directory.
- For Pi file tools, the gate checks the path Pi selects. It strips one leading `@`, normalizes Unicode spaces, decodes `file://` URLs and, on Windows, recognizes drive paths such as `/c/`, `/mnt/c/` and `/cygdrive/c/`. These conventions do not apply to Bash operands or rule patterns.
- An invalid file URL is marked unresolved and falls to `defaultPermission.paths`. Pi rejects it before accessing a file.
- `ls`, `find` and `grep` use the working directory when no path is supplied. Only `read` tries existing alternate spellings (screenshot spacing, decomposed Unicode and curly quotes) when the exact name is missing.
- A path in an option with an unknown operation (`other --output=build/x.tar`) produces an `option-path` fact. Only a rule without `ops` can match that path. Explicitly listing all three known operations still excludes an unknown one.
- Rules check both a link's name and its destination, even when the target file is missing. For `ask` and `deny`, an exception applies only to the name it matches: a link named `.env.example` pointing to `.env` is still protected. For `allow`, an exception on either name cancels the grant.
- `*` does not cross `/`; `**` does.

For bash commands the gate reads redirections, path arguments of known programs, path-looking arguments of unknown ones, `sed -i`, `mv` sources (as deletes), nested `sh -c` and script files. The path and command checks share the directory reached by `cd` or `pushd`. After `cd sub`, `./task.sh`, `bash task.sh` and `at -f task.sh now` all look for `sub/task.sh`. Globs are expanded before matching. When a variable leaves the parent unknown, only basename rules can match: `cat "$DIR/report.txt"` and `cd "$DIR" && cat report.txt` both retain `report.txt` without following a local link of that name. A known prefix such as `.env.` in `".env.$MODE"` can still match `.env.*`.

### Command targets

`/permission:check` groups recognized paths under the command that uses them. For `rm -r cache logs && rm notes`, the recursive delete asks about `cache` and `logs`, not `notes`. The JSON trace exposes these groups as `targets` on command entries. Identical shell text reached in different directories has separate entries with its own targets.

Paths are inferred from the command, not observed on disk after execution. A partial name or an unresolved operand is not a confirmed path. Path-like arguments of unfamiliar programs appear as possible paths in the trace, not as confirmed reads in the prompt. No path implies ownership or permission to remove it.

One confirmation covers the whole call. For bash, it shows the original command, all path checks requesting approval, and the previews of any scripts that asked. Long details scroll with the command. Approving one call never approves the next.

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
- With `paths: "deny"`, use an allow rule for the workspace: `{ "id": "workspace", "when": { "patterns": ["**"] }, "action": "allow", "examples": { "match": [{ "op": "read", "path": "notes.txt" }] } }`.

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

The guard checks where the write lands, not the link used to reach it. For a linked workspace, `../shared/**` refers to a sibling of the real project directory, not a sibling of the link. On Windows, either separator works in `allowPaths`; `*` stays within one directory. An exception on another drive or share needs an absolute pattern.

For a variable write, only the directory before the first unknown expansion can be resolved. `touch "../$OUT"` still checks the parent directory. `touch "$DIR/out"` does not follow a local link named `$DIR` or `out`. The guard cannot predict where a variable will point.

## `enabled`

```json
{ "enabled": { "commands": true, "paths": true } }
```

Both default to `true`. Each switch controls the rules, facts and default permission for that check. Neither disables `outsideCwd`.

`/permission` and `/permission:check` distinguish loaded counts from the checks in effect. They show the outside allow list when the mode is `ask` or `block`. The JSON `composition` includes `enabled`, `defaultPermission` and `outsideCwd`. `/permission:rules` groups IDs by action and check, marks disabled groups, and pairs each fact rule with its fact.

## `askTimeoutMs`

```json
{ "askTimeoutMs": 90000 }
```

How long a confirmation waits, in milliseconds. The default is 90000; the last config that sets it wins. It bounds two things:

- A local prompt: the gate starts the deadline when requesting the dialog. Mounting the TUI and pressing a key each restart it. A select dialog keeps its initial deadline. The call is blocked on timeout even if the UI never opens or does not acknowledge cancellation.
- A delivered ask: each session uses its own timeout. The asking session withdraws the question at its deadline. The answering session closes the dialog on withdrawal, expiry or shutdown and ignores late replies.

It must be a positive integer. A bad value is reported as a warning and the previous value stays. Config-level only: a ruleset that carries it is rejected.

## Diagnostics

Problems are reported as notifications at load time and listed by `/permission`. After a fatal error, `/permission:reload` reports the error instead of a successful count. Correct the file and reload to resume.

Fatal — the config cannot be honored and every gated tool is blocked:

- a non-object `enabled`, `outsideCwd` or `defaultPermission`, a non-boolean switch in `enabled`, an invalid `outsideCwd.mode` or an `outsideCwd.allowPaths` value other than an array of strings;
- a `ruleset` that contains `include`, `preset`, `rulesets` or another config field;
- an unknown preset or selected ruleset, duplicate ids in an `include` array or `include.add`, or the same id in both `add` and `remove` in one file;
- an `include` object with neither `add` nor `remove`, or a non-list value for either;
- the same rule id defined twice inside one ruleset or one config file;
- the same rule id in two selected rulesets;
- a config file that is not valid JSON or cannot be read; a selected ruleset file that is missing or invalid;
- a rule list that is not an array, a missing `id`, invalid `action`, unknown or malformed condition, unknown fact or invalid `argvRegex` or `ignoreArgRegex`.

Warnings (the ones a config is likely to meet; the loader reports every problem it finds):

- a `remove` id that matches nothing;
- a shadowed ruleset id;
- a config rule that moves a bundled `deny` rule to `ask` or `allow`;
- missing, duplicated or malformed example inputs;
- an unknown field name;
- an `askTimeoutMs` that is not a positive integer;
- a `defaultPermission` value other than `allow`, `ask` or `deny`;
- `presets` in a user file (ignored; presets are shipped only).

## Schema

`$schema` is optional and only helps editors. The loader reports field names it does not read as warnings. A ruleset file uses the smaller `$defs/ruleSet` shape from [`schema.json`](../schema.json).
