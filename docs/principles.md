# Design Rules and Working Rules

Two parts. The design rules constrain the plugin; the working rules constrain the
person doing the work. Each rule has to stand on its own, so the text carries no
file names, line numbers or current state of the code; the examples only make a
rule concrete.

## Revising these rules

Before changing this document, show the user the proposed changes, the reasons
for them and their effects. Make the changes only after the user has reviewed
and explicitly approved them.

Approval covers only what the user reviewed. This requirement also applies to
changes to this section.

## What may be written here

Three tests, all at once:

1. The answer does not change when the implementation changes.
2. It is met or broken, with nothing in between.
3. A concrete behaviour can be named that breaks it.

Two format rules: no file names, line numbers or current data; no repetition of
another rule.

**Good example.** Judge only the rules in effect: whatever the implementation,
the requirement holds; a push that passes because a flag was spelled differently
breaks it.

**Bad example.** Every decision must be explainable: change how it is shown
(prompt, log, command output) and the verdict changes, so it fails the first
test; "explainable" has no boundary, so it fails the second.

Whether a change is needed at all is working rule 1; this section only answers
whether a sentence qualifies as a rule.

## Part one: design rules

### 1. Judge only the rules in effect

**Rule.** A decision rests only on the rules in effect. Rules that do not exist
take no part in it.

**Comment.** A rule in effect cannot be got around by wrapping the command, by
writing it another way, or by another spelling, and the match has to be exact:
one command is not another. When rules disagree, they are read in this order:
deny, then allow, then ask, then the default permission.

**Good examples.** A rule "git push asks" covers `git push`, `git push origin
main`, `bash -c 'git push'` and `env X=1 git push`. A rule "publishing asks"
(program npm, pnpm, yarn and the like; first argument publish, unpublish or push)
matches `npm publish` and does not match `npm run publish`.

**Bad examples.** Adding "a push with `--force-with-lease` is allowed" to "git
push asks" lets `git push --force --force-with-lease` through. Writing the
publishing rule as "the word publish appears among the arguments" makes
`npm run publish` ask as well.

### 2. What cannot be read has to show up, and falls to the default permission

**Rule.** Where a decision rests on content the plugin cannot read, that content
enters the decision as an unread item; it is never passed over in silence. When
the plugin cannot tell, the default permission decides.

**Comment.** A default of allow means no check at all. An unread item has to be
distinguishable from "no rule names this"; both end in the same answer, so
mixing them hides a missed decision. Content no rule reads cannot change an
answer, so leaving it out is not a missed decision: `git $(printf push)` rests a
subcommand rule on a built word and produces an item, while `echo $(date)` rests
nothing on its operand and produces none.

**Good examples.** `bash -c "$DEPLOY"` produces an unread item saying the program
name and the script are built at runtime. `curl … | bash` produces an unread item
saying the script arrives on standard input. A rule then decides whether that
item asks, is refused, or passes.

**Bad examples.** `npx cowsay`, `docker run nginx` and `./deploy` are treated as
ordinary programs and pass, with no unread item recorded.

### 3. Config defines rules; source code provides only general mechanisms

**Rule.** The config defines the entire content of each rule. Source code
provides only general mechanisms for interpreting and applying rules. It
contains no specific rules.

**Comment.** Rules include individual entries, rulesets, presets and the
specific declarations they need to take effect, not just permission decisions.
How a rule is represented does not change what it is.

Adding, changing or removing a rule that the existing mechanisms can express
must not require a source code change. If they cannot express a rule, extend
the general mechanisms rather than writing code for that particular rule.

**Good examples.** Declaring that an option of a new program takes a file path
and setting the corresponding permission rule requires only a config change.
A new way of supplying option values that cannot yet be expressed calls for
extending the general parser.

**Bad examples.** Adding a rule for a program also requires registering its
options in source code. Changing a preset also requires editing a list of
rulesets in source code. Storing these details in constant tables or other
data structures still breaks the rule.

### 4. An ask asks every time

**Rule.** An operation marked as an ask is asked every time; no answer is
remembered.

**Comment.** Operations are not all idempotent: the same operation in another
directory, at another time or in another situation can have a different result.
Allow and deny are stable answers; an ask is not.

**Good examples.** The same command run twice is asked twice. A retry after a
deny is asked again.

**Bad examples.** Remembering one allow and passing the second call. Keeping an
answer for the session, keyed by command text or by rule field.

### 5. The permission mechanism belongs entirely to this plugin

**Rule.** Deciding and asking are implemented inside this plugin, and neither
depend on another plugin nor block one.

**Comment.** There is no way to know which plugins a user has installed.
Depending on one fails wherever it is absent; blocking one hangs, for example
when a side that waits for confirmation waits forever.

**Good examples.** With no way to show a question and no other session to show it
in, an ask ends as a deny. The plugin does not require the caller to supply an
approval.

**Bad examples.** Reading a launcher's auto-approve switch to decide. Hanging the
question on another plugin's channel and waiting for it. Requiring a particular
collaboration plugin before any check happens.

## Part two: working rules

### 1. Three questions before a plan

**Rule.** Before a plan is proposed, and again before it is settled, answer three
questions about every part of it: what problem does it solve; does that problem
really exist; does it fit the design rules.

**Comment.** The questions cover motive, fact and fit. A part that fails one of
them is dropped, not reworded. Asking before proposing keeps an unfinished plan
from leaving the room; asking again before settling keeps a later edit from
moving the conclusion.

**Good examples.** Before proposing "record an unread item for commands whose
content cannot be read", say which missed decision it prevents, show one command
that proves the problem exists, and check it against design rule 2.

**Bad examples.** Giving an action with no problem behind it, such as "add an
allow rule to silence this prompt". Answering the first question only, guessing
at the second, and skipping the third.

### 2. A claim comes with its evidence

**Rule.** A conclusion or a plan comes with the evidence behind it.

**Comment.** The evidence is a repeatable command with its output, or a place in
the code. What has not been checked is marked as unchecked. Evidence stays out of
the rule text, because the rule has to stand on its own and the evidence changes
with the code.

**Good examples.** Saying a command will be asked, with the command and its
output. Saying a rule can be got around, with a spelling that reproduces it.

**Bad examples.** Concluding with "should", "probably" or "usually". Writing an
unchecked behaviour as the current state. Putting line numbers or a one-time
result into the rules themselves.

### 3. A change names what it moves

**Rule.** A plan is settled only when each part of it names what moves: a decision
the plugin makes, a shipped default, a document, a config a user wrote, a file the
plugin left behind, or what the change asks of the code that carries it — a
dependency, a read per decision. A part that names none is a move, and says so.

**Comment.** A diff records what was edited; what people live with is what moved.

**Good examples.** A plan that moves a default names the preset and what a user who
never edits a config now gets. A plan that renames a file names the documents and
the stored paths that still use the old name. A plan that reads one more file per
decision says so, because every gated call now pays for it.

**Bad examples.** "This is additive, nothing else changes", while every command the
new item reaches gets a different answer. "The documentation is updated", which
names an artifact and nothing that moves.

### 4. Identify the reader before deciding what to write

**Rule.** Before writing, identify the intended readers and the problem they
are trying to solve. For each item, name the task it helps them complete, the
decision it helps them make or the specific mistake it helps them avoid. If you
cannot, leave it out.

**Comment.** Accuracy alone does not make information necessary. Let the
readers' needs determine what to include, not how much the author knows or how
complex the implementation is. Explain each fact in full in one place and refer
to it elsewhere as needed. Usage instructions describe current behaviour, not
how it evolved.

**Good examples.** A quick start shows first-time users how to install the
plugin, use it and verify that it works. A configuration reference explains
settings and their effects to users adjusting permissions. Development rules
tell maintainers which design constraints and working practices to follow.

**Bad examples.** Explaining parser internals in a quick start. Recounting
changes from release to release in a configuration reference. Maintaining the
same list of rules separately in several documents.
