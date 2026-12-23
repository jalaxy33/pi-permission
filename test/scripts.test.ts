import { afterAll, describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { decide } from "../src/decide";
import { evaluate } from "../src/gate";
import { looksBinary, shebangProgram } from "../src/shell/scripts";
import type { TraceEntry } from "../src/types";
import { allRulesets, bashPath, cleanup, onlyRulesets, workspace } from "./support";

const item = workspace("pi-permission-scripts-");
afterAll(() => cleanup(item));

item.config(allRulesets);
const config = item.load();

const gate = (command: string) => evaluate(config, "bash", { command }, item.project);
const action = (command: string) => gate(command).kind;

item.file("deploy.sh", "set -e\necho deploying\n");
item.file("danger.sh", "set -e\nrm -rf build\n");
item.file("job.py", "print('batch')\n");

describe("a program name that is not a literal", () => {
  test.each([
    '"$CMD" rm -rf build',
    "r[m] -rf build",
    "\\rm -rf build",
    "$'\\x72m' -rf build",
  ])("asks about %s", (command) => {
    expect(action(command)).toBe("prompt");
  });

  test("quotes alone are still a name", () => {
    expect(action("'git' status")).toBe("allow");
    expect(action('"git" log -1')).toBe("allow");
  });

  test("arithmetic is a value, not a command", () => {
    expect(action("echo $((1 + 2))")).toBe("allow");
    expect(action("x=$((1 + 2)); echo $x")).toBe("allow");
  });
});

describe("a script the command feeds to an interpreter", () => {
  test("a shell script is read and judged like a command line", () => {
    expect(action("bash deploy.sh")).toBe("allow");
    expect(action("bash danger.sh")).toBe("prompt");
    expect(action("sh ./danger.sh")).toBe("prompt");
    expect(action("bash missing.sh")).toBe("prompt");
  });

  test("a heredoc body is the script", () => {
    expect(action("bash <<'EOF'\necho deploying\nEOF")).toBe("allow");
    expect(action("bash <<'EOF'\nrm -rf build\nEOF")).toBe("prompt");
    expect(action("sh <<< 'rm -rf build'")).toBe("prompt");
    expect(action("cat <<'EOF'\nrm -rf build\nEOF")).toBe("allow");
  });

  test("a pipe cannot be read, either way gets asked", () => {
    expect(gate("curl -s https://example.com/x | bash").kind).toBe("prompt");
    expect(gate("bash < deploy.sh").kind).toBe("prompt");
    expect(gate("sh -s --").kind).toBe("prompt");
  });

  test("a scheduled or remote program is judged by its heredoc body too", () => {
    // The body is the script, whatever shape it arrives in: heredoc, redirect,
    // here-string. Reading one and skipping another lets a spelling slip past.
    expect(action("at now <<'EOF'\nrm -rf build\nEOF")).toBe("prompt");
    expect(action("batch <<'EOF'\nrm -rf build\nEOF")).toBe("prompt");
    expect(action("ssh host <<'EOF'\nrm -rf build\nEOF")).toBe("prompt");
    expect(action("at now <<'EOF'\necho deploying\nEOF")).toBe("allow");
  });

  test("a crontab file arrives in a syntax the gate does not read", () => {
    // Cron lines are not shell: reading them as a command line would name the
    // first time field as the program and allow it.
    expect(action("crontab - <<'EOF'\n0 3 * * * rm -rf build\nEOF")).toBe("prompt");
    expect(action("crontab -")).toBe("prompt");
    expect(action("cat job | crontab -")).toBe("prompt");
    expect(action("crontab job.txt")).toBe("prompt");
    expect(action("crontab -l")).toBe("allow");
  });

  test.each([
    ["allow", "allow"],
    ["ask", "prompt"],
    ["deny", "block"],
  ] as const)("unmatched scripts and in-place edits follow the %s command default", (commands, expected) => {
    const ws = workspace("pi-permission-script-default-");
    try {
      ws.config({ ...onlyRulesets(), defaultPermission: { commands } });
      ws.file("job.py", "print(1)\n");
      ws.file("job.js", "console.log(1)\n");
      const policy = ws.load();
      for (const [command, fact] of [
        ["python job.py", "script-file"],
        ["node job.js", "script-file"],
        ["python -c 'print(1)'", "script-inline"],
        ["python - <<'PY'\nprint(1)\nPY", "script-heredoc"],
      ] as const) {
        const trace: TraceEntry[] = [];
        const decision = evaluate(policy, "bash", { command }, ws.project, (entry) => trace.push(entry));
        expect(decision.kind).toBe(expected);
        expect(trace).toContainEqual(expect.objectContaining({ source: { kind: "fact", fact } }));
      }
      expect(evaluate(policy, "bash", { command: "sed -i 's/a/b/' f" }, ws.project).kind).toBe(expected);
    } finally {
      cleanup(ws);
    }
  });

  test("another language is read once per file", () => {
    expect(gate("python3 job.py")).toMatchObject({ kind: "prompt" });
    // A different file is a different decision.
    expect(gate("python3 missing.py").kind).toBe("prompt");
  });

  test("a script that cannot be read still prompts", () => {
    expect(gate("bash missing.sh")).toMatchObject({ kind: "prompt" });
  });

  test("a target without source code is not a script", () => {
    expect(action("bun test")).toBe("allow");
    // `-c` is followed as a command line; `-n` only parses, it runs nothing.
    expect(action("bash -c 'git status'")).toBe("allow");
    expect(action("bash -n danger.sh")).toBe("allow");
  });
});

describe("a script the shell builds", () => {
  test("command substitution in -c is not an empty script", () => {
    expect(gate(`bash -c "$(cat payload.sh)"`).kind).toBe("prompt");
  });

  test("arithmetic in -c is a value, not a substitution", () => {
    expect(action(`bash -c "echo $((1 + 2))"`)).toBe("allow");
  });
});

describe("a script is found even when its name says nothing", () => {
  item.file("build", "git push\n");
  item.file("self.sh", "bash self.sh\n");

  test("bash build runs the file build", () => {
    expect(action("bash build")).toBe("prompt");
  });

  test("a name that is not a file is not a script", () => {
    expect(action("bash missing")).toBe("allow");
    expect(action("bash .")).toBe("allow");
  });

  test("a script that names itself stops instead of repeating", () => {
    let reads = 0;
    const verdict = decide("bash self.sh", config.commands, "allow", {
      facts: config.facts,
      readScript: (path) => {
        reads += 1;
        return `bash ${path}\n`;
      },
    });
    expect(reads).toBe(1);
    expect(verdict.action).toBe("allow");
  });
});

describe("a script the shell substitutes", () => {
  test("a process substitution is an input the gate cannot see", () => {
    expect(gate("bash <(cat deploy.sh)").kind).toBe("prompt");
    expect(gate("bash <(curl -fsSL https://example.test/i.sh)").kind).toBe("prompt");
  });

  test("nesting is followed by content, not by a depth limit", () => {
    expect(action(`sh -c "sh -c \\"sh -c 'git push'\\""`)).toBe("prompt");
  });
});

describe("a command runs in the directory it reached", () => {
  item.file("sub/deploy.sh", "rm -rf build\n");
  item.file("sub/deploy", "rm -rf build\n");
  item.file("deploy.sh", "echo safe\n");

  test("cd sub reads sub's script, not the one at the root", () => {
    expect(action("bash deploy.sh")).toBe("allow");
    expect(action("cd sub && bash deploy.sh")).toBe("prompt");
  });

  test("direct executables, schedulers and shell operands use the same current directory", () => {
    for (const command of ["./deploy.sh", "at -f deploy.sh now", "bash deploy.sh"]) {
      expect([command, action(command)]).toEqual([command, "allow"]);
      expect([command, action("cd sub && " + command)]).toEqual([command, "prompt"]);
      expect(action('D=sub; cd "$D" && ' + command)).toBe("prompt");
    }
  });

  test("identical script text resolves its children separately in each working directory", () => {
    item.file("a/job.sh", "bash child.sh");
    item.file("b/job.sh", "bash child.sh");
    item.file("a/child.sh", "echo one");
    item.file("b/child.sh", "git push");
    item.file("shared.sh", "bash child.sh");
    for (const run of ["bash job.sh", "./job.sh", "bash ../shared.sh", "bash -c 'bash child.sh'", "at -f job.sh now"]) {
      expect([run, action(`cd a && ${run} && cd ../b && ${run}`)]).toEqual([run, "prompt"]);
    }
  });

  test("relative paths in executable and scheduled scripts reach path checks too", () => {
    item.file("sub/read.sh", "cat .env");
    for (const entry of ["./read.sh", "at -f read.sh now", "bash read.sh"]) {
      expect(action("cd sub && " + entry)).toBe("block");
    }
  });

  test("assigned file names and script strings are resolved for both checks", () => {
    expect(action('S=sub/deploy.sh; bash "$S"')).toBe("prompt");
    expect(action('S=sub/read.sh; bash "$S"')).toBe("block");
    expect(action('S="cat .env"; bash -c "$S"')).toBe("block");
    expect(action("S=sub/deploy.sh; bash '$S'")).toBe("allow");
  });

  test("a literal file is not the script selected by an unknown variable", () => {
    item.file("$DIR/job.sh", "git push");
    item.file("$FILE.sh", "git push");
    const settings = { ...config, facts: { ask: [], deny: [] } };
    const run = (command: string) => evaluate(settings, "bash", { command }, item.project).kind;
    for (const command of ["bash", "at -f"]) {
      expect(run(`${command} '$FILE.sh'`)).toBe("prompt");
      expect(run(`${command} "$FILE.sh"`)).toBe("allow");
    }
    expect(run("cd '$DIR' && bash job.sh")).toBe("prompt");
    expect(run('cd "$DIR" && bash job.sh')).toBe("allow");
    expect(action('bash "$FILE.sh"')).toBe("prompt");
  });

  test("the same file is read once but can run in two directories", () => {
    const reads: string[] = [];
    const result = decide("cd a && bash ../shared.sh && cd ../b && bash ../shared.sh", config.commands, "allow", {
      cwd: item.project,
      readScript: (file) => {
        reads.push(file);
        if (file === join(item.project, "shared.sh")) return "bash child.sh";
        return file === join(item.project, "b/child.sh") ? "git push" : "echo ok";
      },
    });
    expect(result.action).toBe("ask");
    expect(reads).toEqual(["shared.sh", "a/child.sh", "b/child.sh"].map((file) => join(item.project, file)));
  });

  test("a recursive script cannot restart itself indefinitely by changing directories", () => {
    const file = join(item.project, "loop.sh");
    const result = decide("bash loop.sh", config.commands, "allow", {
      cwd: item.project,
      readScript: () => `cd sub && bash ${bashPath(file)} && git push`,
    });
    expect(result.action).toBe("ask");
  });

  test("a bare operand that is a file is looked for in the same directory", () => {
    expect(action("cd sub && bash deploy")).toBe("prompt");
    // There is no `deploy` at the root, so this is not a script.
    expect(action("bash deploy")).toBe("allow");
  });

  test("script reads distinguish home from a quoted directory named tilde", () => {
    const seen: string[] = [];
    decide("cd sub && bash ~/deploy.sh && bash '~/deploy.sh'", config.commands, "allow", {
      cwd: item.project,
      facts: config.facts,
      readScript: (path) => {
        seen.push(path);
        return "echo hi\n";
      },
    });
    expect(seen).toEqual([join(homedir(), "deploy.sh"), join(item.project, "sub", "~", "deploy.sh")]);
  });

  test("an unreadable script is looked for in the directory the command reached", () => {
    const trace: TraceEntry[] = [];
    evaluate(config, "bash", { command: "cd sub && bash missing.sh" }, item.project, (entry) => trace.push(entry));
    expect(
      trace.some(
        (entry) => entry.source.kind === "rule" && entry.subject === join(item.project, "sub", "missing.sh"),
      ),
    ).toBe(true);
  });
});

describe("the path layer reads the same script the command runs", () => {
  item.file("sub/readenv", "cat .env\n");

  test("a bare script after cd is read for path rules too", () => {
    expect(gate("cd sub && bash readenv").kind).toBe("block");
  });

  test("a heredoc body reaches the path rules for every program that runs it", () => {
    // The command layer judges these bodies, so the path layer reads them too.
    for (const program of ["bash", "ssh host", "at now", "batch"]) {
      expect(gate(`${program} <<'EOF'\ncat .env\nEOF`).kind).toBe("block");
    }
  });
});

describe("code the runner wrote into its own command", () => {
  const factsOf = (command: string): string[] => {
    const seen: TraceEntry[] = [];
    evaluate(config, "bash", { command }, item.project, (entry) => seen.push(entry));
    return seen.map((entry) =>
      entry.source.kind === "fact" ? entry.source.fact : entry.source.kind === "rule" ? entry.source.id : entry.source.kind,
    );
  };

  test("inline code is recorded, however it is written", () => {
    for (const command of ["python3 -c'print(1)'", "python3 -c 'print(1)'", "node --eval '1'", "perl -E'1'", "deno eval 'x'"]) {
      expect(factsOf(command)).toContain("unreadable-script-inline");
    }
  });

  test("Lua version suffixes select the interpreter, not other Lua tools", () => {
    expect(factsOf("lua5.5 -e 'print(1)'")).toContain("unreadable-script-inline");
    expect(factsOf("lua5.5.exe job.lua")).toContain("unreadable-script-file");
    expect(factsOf("luac5.5 job.lua")).not.toContain("unreadable-script-file");
    expect(factsOf("lua-language-server -e 'print(1)'")).not.toContain("unreadable-script-inline");
  });

  test("a module is recorded as the code it loads", () => {
    expect(factsOf("python3 -m http.server 8000")).toContain("script-module");
    expect(factsOf("python3 -mpip install x")).toContain("script-module");
    expect(factsOf("node --require ./p.js app.js")).toContain("script-module");
    // The file the runner also names is still decided on its own.
    const decision = evaluate(config, "bash", { command: "node --require ./p.js app.js" }, item.project);
    expect(decision).toMatchObject({ kind: "prompt", reason: "the gate cannot inspect this script file" });
  });

  test("one command can carry a module and inline code", () => {
    const facts = factsOf("ruby -rjson -e'puts 1'");
    expect(facts).toContain("script-module");
    expect(facts).toContain("unreadable-script-inline");
  });

  test("a custom inline denial leaves files, heredocs and modules to their own rules", () => {
    const bound = workspace("pi-permission-inline-");
    afterAll(() => cleanup(bound));
    bound.config({
      ...onlyRulesets("unreadable"),
      facts: [{
        id: "no-inline", when: { fact: "script-inline" }, action: "deny", examples: { match: ["python -c 'print(1)'"] },
      }],
    });
    const guarded = bound.load();
    expect(guarded.fatal).toBeUndefined();
    const verdict = (command: string) => evaluate(guarded, "bash", { command }, bound.project).kind;
    expect(verdict("python3 -c'print(1)'")).toBe("block");
    expect(verdict("python3 job.py")).toBe("prompt");
    expect(verdict("python3 - <<'PY'\nprint(1)\nPY")).toBe("prompt");
    expect(verdict("python3 -m http.server 8000")).toBe("allow");
  });
});

describe("a program named by a path", () => {
  item.file("mkfs-script", "set -e\nmkfs.ext4 /dev/sda\n");
  item.file("node-script", "#!/usr/bin/env node\nrequire('fs')\n");
  item.file("env-script.sh", "#!/usr/bin/env -S bash -e\nmkfs.ext4 /dev/sda\n");

  test("the interpreter on the first line or its absence decides", () => {
    expect(shebangProgram("#!/bin/bash\necho hi\n")).toBe("bash");
    expect(shebangProgram("#!/usr/bin/env -S bash -e\necho hi\n")).toBe("bash");
    expect(shebangProgram("#!/usr/bin/env FOO=1 sh\n")).toBe("sh");
    expect(shebangProgram("#!/usr/bin/python3\nprint(1)\n")).toBe("python3");
    expect(shebangProgram("#! /bin/dash\r\necho hi\r\n")).toBe("dash");
    expect(shebangProgram("echo hi\n")).toBeUndefined();
    expect(looksBinary("\u0000\u0001ELF")).toBe(true);
    expect(looksBinary("#!/bin/sh\n")).toBe(false);
  });

  test("a shell script is judged like a command line, however it is called", () => {
    // The kernel runs a shebang-less file with sh, so `./x` and `bash x` agree.
    expect(action("./mkfs-script")).toBe("prompt");
    expect(action("./env-script.sh")).toBe("prompt");
  });

  test("a program in another language stays an unread program", () => {
    expect(action("./node-script")).toBe("allow");
  });
});

describe("an ask that runs a script shows it", () => {
  item.file("job.py", "import os\nos.system('rm -rf build')\nprint('done')\n");

  test("the preview carries the first lines and the count", () => {
    const decision = gate("python3 job.py");
    expect(decision).toMatchObject({ kind: "prompt" });
    const detail = decision.kind === "prompt" ? decision.detail : undefined;
    expect(detail).toContain("1  import os");
    expect(detail).toContain("os.system");
  });

  test("a combined prompt names both files and retains both previews", () => {
    item.file("first.py", "print(101)");
    item.file("second.py", "print(202)");
    const result = gate("python first.py && python second.py");
    if (result.kind !== "prompt") throw new Error("expected a prompt");
    for (const part of ["first.py", "print(101)", "second.py", "print(202)"]) expect(result.detail).toContain(part);
  });

  test("a long script says how much it did not show", () => {
    item.file("long.py", Array.from({ length: 30 }, (_, i) => `print(${i})`).join("\n"));
    const decision = gate("python3 long.py");
    const detail = decision.kind === "prompt" ? decision.detail : undefined;
    expect(detail).toContain("more lines");
  });
});

describe("a fact rule that refuses an unparsed shell", () => {  test("the shell is blocked, not asked", () => {
    const guarded = workspace("pi-permission-pwsh-");
    afterAll(() => cleanup(guarded));
    guarded.config({
      ...onlyRulesets("unreadable"),
      facts: [{
        id: "no-shell", when: { fact: "unparsed-tool" }, action: "deny",
        examples: { match: [{ tool: "powershell", command: "Get-Date" }] },
      }],
    });
    const config = guarded.load();
    const decision = evaluate(config, "powershell", { command: "Remove-Item x" }, guarded.project);
    expect(decision.kind).toBe("block");
    expect(decision.kind === "block" && decision.reason).toContain("no-shell");
  });
});

describe("a program file named by an option", () => {
  test("separate and attached options report each script in execution order", () => {
    for (const [command, expected] of [
      ["sed -f a.sed -fb.sed --file=c.sed input", ["a.sed", "b.sed", "c.sed"]],
      ["gawk -f a.awk --file b.awk data", ["a.awk", "b.awk"]],
      ["awk -fa.awk data", ["a.awk"]],
      ["mawk -f a.awk data", ["a.awk"]],
      ["nawk -f a.awk data", ["a.awk"]],
      ["vim -S init.vim notes", ["init.vim"]],
      ["nvim -S init.vim notes", ["init.vim"]],
      ["at -ftask.sh now", ["task.sh"]],
      ["batch -f task.sh", ["task.sh"]],
      ["crontab -u alice schedule", ["schedule"]],
    ] as const) {
      const trace: TraceEntry[] = [];
      expect(evaluate(config, "bash", { command }, item.project, (entry) => trace.push(entry)).kind, command).toBe("prompt");
      const scripts = trace.filter(({ source }) => source.kind === "rule" && source.id === "unreadable-script-file");
      expect(scripts.map(({ subject }) => subject), command).toEqual(expected.map((path) => join(item.project, path)));
    }
  });

  test("option values and words after -- never supply a script flag", () => {
    for (const command of ["sed -e '-f' data.txt", "vim -c '-S' notes.txt", "awk -- '-f' data.txt", "crontab -u alice -l"]) {
      expect(action(command), command).toBe("allow");
    }
  });

  test("an unread script ask does not replace path checks on subsequent files", () => {
    for (const command of ["sed -f rules.sed -f .env notes", "awk -f rules.awk -f .env data"]) {
      expect(action(command), command).toBe("block");
    }
  });
});

describe("a scheduler that runs the file it names", () => {
  test("the body is judged like a command line", () => {
    // The prompt names the operation in the body, not the script file.
    expect(gate("at -f danger.sh now")).toMatchObject({ kind: "prompt", reason: "recursive delete" });
    expect(gate("batch -f danger.sh now")).toMatchObject({ kind: "prompt", reason: "recursive delete" });
    // A readable body that says nothing dangerous is allowed, which a recorded
    // script file never is.
    expect(action("at -f deploy.sh now")).toBe("allow");
  });

  test("a file the gate cannot read falls back to script-file", () => {
    expect(gate("at -f missing.sh now")).toMatchObject({ kind: "prompt", reason: "the gate cannot inspect this script file" });
  });
});
