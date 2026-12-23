import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { collectTargets, looksLikePath } from "../src/shell/ops";
import { bashPath, tempDir } from "./support";

const root = tempDir("pi's ops-");
const project = join(root, "project");
mkdirSync(join(project, "src"), { recursive: true });
mkdirSync(join(project, "build"), { recursive: true });
writeFileSync(join(project, ".env"), "SECRET=1\n");
writeFileSync(join(project, "src", "app.ts"), "export {};\n");
writeFileSync(join(project, "notes"), "text\n");
writeFileSync(join(project, "server.pem"), "key\n");

afterAll(() => rmSync(root, { recursive: true, force: true }));

const targets = (command: string) => collectTargets(command, project);

describe("looksLikePath", () => {
  test("accepts paths and rejects plain words", () => {
    expect(looksLikePath(".env", project)).toBe(true);
    expect(looksLikePath("src/app.ts", project)).toBe(true);
    expect(looksLikePath("notes", project)).toBe(true); // exists on disk
    expect(looksLikePath("--force", project)).toBe(false);
    expect(looksLikePath("*.env", project)).toBe(false);
    expect(looksLikePath("cost$day.txt", project)).toBe(true);
  });
});

describe("collectTargets", () => {
  test("Git reads message and input files, not messages, tag patterns or archive prefixes", () => {
    for (const command of [
      "git tag -F .env v1", "git tag -F.env v1", "git tag --file=.env v1",
      "git tag -aF.env v1", "git archive --add-file=.env HEAD",
      "git commit-tree HEAD^{tree} -F .env", "git commit-tree -F.env -m .env HEAD^{tree}",
    ]) {
      expect([command, targets(command)]).toEqual([command, [{ path: ".env", op: "read" }]]);
    }
    for (const command of ["git archive --output=.env HEAD", "git archive -o.env HEAD", "git archive -o .env HEAD"]) {
      expect([command, targets(command)]).toEqual([command, [{ path: ".env", op: "write" }]]);
    }
    for (const command of [
      "git tag -m .env v1", "git tag --message=.env v1", "git tag --list .env", "git tag --format=.env -l",
      "git archive --prefix=.env HEAD", "git update-ref -m .env refs/heads/topic HEAD",
      "git commit-tree -p refs/heads/main -m .env HEAD^{tree}", "git commit-tree refs/heads/main -m.env",
      "git commit-tree HEAD^{tree} -F -", "git commit-tree -F- HEAD^{tree}",
    ]) expect([command, targets(command)]).toEqual([command, []]);
  });

  test("reads operands of read commands", () => {
    expect(targets("cat .env")).toEqual([{ path: ".env", op: "read" }]);
    expect(targets("grep -rn TODO src/app.ts")).toEqual([{ path: "src/app.ts", op: "read" }]);
  });

  test("marks deletes", () => {
    expect(targets("rm -rf .env")).toEqual([{ path: ".env", op: "delete" }]);
  });

  test("splits copy sources and destinations", () => {
    expect(targets("cp src/app.ts .env")).toEqual([
      { path: "src/app.ts", op: "read" },
      { path: ".env", op: "write" },
    ]);
  });

  test("handles sed in place", () => {
    expect(targets("sed -i 's/a/b/' .env")).toEqual([{ path: ".env", op: "write" }]);
    expect(targets("sed 's/a/b/' .env")).toEqual([{ path: ".env", op: "read" }]);
  });

  test("reads every positional as a file when sed names its script by flag", () => {
    expect(targets("sed -i.bak 's/a/b/' .env")).toEqual([{ path: ".env", op: "write" }]);
    expect(targets("sed -e 's/a/b/' .env")).toEqual([{ path: ".env", op: "read" }]);
    // The script file is read too, so a deny on it still decides.
    expect(targets("sed -f rules.sed .env")).toEqual([
      { path: "rules.sed", op: "read" },
      { path: ".env", op: "read" },
    ]);
  });

  test("includes redirection targets", () => {
    expect(targets("echo x > .env")).toEqual([{ path: ".env", op: "write" }]);
    expect(targets("wc -l < .env")).toEqual([{ path: ".env", op: "read" }]);
  });

  test("reads clobber and combined redirects", () => {
    expect(targets("echo x >| .env")).toEqual([{ path: ".env", op: "write" }]);
    expect(targets("echo x &> .env")).toEqual([{ path: ".env", op: "write" }]);
    expect(targets("echo x &>> .env")).toEqual([{ path: ".env", op: "write" }]);
  });

  test("unknown programs fall back to treating operands as reads", () => {
    expect(targets("mytool .env")).toEqual([{ path: ".env", op: "read", inferred: true }]);
  });

  test("pins targets to the directory reached by cd", () => {
    expect(collectTargets("cd build && cat ../.env", project)).toEqual([{ path: join(project, ".env"), op: "read" }]);
    expect(collectTargets("cd src && cat app.ts", project)).toEqual([{ path: join(project, "src", "app.ts"), op: "read" }]);
    expect(collectTargets("cd build && echo x > out.txt", project)).toEqual([
      { path: join(project, "build", "out.txt"), op: "write" },
    ]);
  });
});

describe("gap fixes", () => {
  test("reads a bare name as a path for a read command", () => {
    expect(collectTargets("cat notes", project)).toEqual([{ path: "notes", op: "read" }]);
  });

  test("keeps a redirect that has no program word", () => {
    expect(collectTargets("> .env", project)).toEqual([{ path: ".env", op: "write" }]);
  });

  test("does not read grep's pattern as a path", () => {
    expect(collectTargets("grep TODO notes", project)).toEqual([{ path: "notes", op: "read" }]);
  });

  test("reads dd's if= as a read and of= as a write", () => {
    expect(collectTargets("dd if=.env of=out.bin", project)).toEqual([
      { path: ".env", op: "read" },
      { path: "out.bin", op: "write" },
    ]);
  });

  test("reads a target that lives in a parameter", () => {
    expect(collectTargets("curl -o out.bin http://e", project)).toEqual([{ path: "out.bin", op: "write" }]);
    expect(collectTargets("openssl genrsa -out key.pem 2048", project)).toEqual([{ path: "key.pem", op: "write" }]);
  });

  test("reads a parameter whose value is written against the flag", () => {
    expect(collectTargets("curl -oout.bin http://e", project)).toEqual([{ path: "out.bin", op: "write" }]);
    expect(collectTargets("curl -sSLo out.bin http://e", project)).toEqual([{ path: "out.bin", op: "write" }]);
    expect(collectTargets("sort -o build/sorted notes", project)).toEqual([
      { path: "build/sorted", op: "write" },
      { path: "notes", op: "read" },
    ]);
  });

  test("taking a flag value out of the operands does not lose a file or count it twice", () => {
    for (const command of [
      "git commit --dry-run -F .env", "git commit -F.env", "git commit --file=.env",
      "git add -nf --pathspec-from-file=.env", "kubectl --client-key .env get pods",
    ]) {
      expect(collectTargets(command, project)).toEqual([{ path: ".env", op: "read" }]);
    }
    for (const message of ["-m .env", "--message .env", "--message=.env", "--mess=.env", "-m --file=.env"]) {
      expect(collectTargets(`git commit --dry-run ${message}`, project)).toEqual([]);
    }
    expect(collectTargets("curl --output=out.bin https://example.org", project)).toEqual([
      { path: "out.bin", op: "write" },
    ]);
    expect(collectTargets("kubectl --profile=cpu --profile-output=cpu.out get pods", project)).toEqual([
      { path: "cpu.out", op: "write" },
    ]);
  });

  test("reads the destination of git clone, not its url", () => {
    expect(collectTargets("git clone https://x/y dir", project)).toEqual([{ path: "dir", op: "write" }]);
  });

  test("expands a variable assigned in the same command text", () => {
    expect(targets('X=~/.ssh/id_rsa; cat "$X"')).toEqual([{ path: join(homedir(), ".ssh", "id_rsa"), op: "read" }]);
    expect(targets('X="~/notes"; cat "$X"')).toEqual([{ path: join(project, "~", "notes"), op: "read" }]);
  });

  test("does not expand a prefix assignment", () => {
    // The shell expands `$X` before the prefix assignment applies.
    expect(collectTargets('X=~/.ssh/id_rsa cat "$X"', project)).toEqual([{ path: "$X", op: "read", unresolved: true }]);
  });

  test("single quotes, escapes and assigned literals do not introduce another expansion", () => {
    for (const command of ["X=other; cat '$X'", "cat \\$X", 'cat "\\$X"', "cat $'$X'", "F='$X'; cat \"$F\""]) {
      expect(targets(command), command).toEqual([{ path: "$X", op: "read" }]);
    }
    expect(targets('D=src; X=wrong; cat "$D/\\$X"')).toEqual([{ path: "src/$X", op: "read" }]);
    expect(targets('F="$UNKNOWN"; cat "$F"')).toEqual([{ path: "$UNKNOWN", op: "read", unresolved: true }]);
    expect(targets('cat "$DIR/\\$X"')).toEqual([{ path: "$X", op: "read", basenameOnly: true }]);
  });

  test("follows tar's -C and the archive's direction", () => {
    const archive = join(root, "x.tar");
    expect(collectTargets(`tar -C protected -cf ${bashPath(archive)} secret.txt`, project)).toEqual([
      { path: archive, op: "write" },
      { path: join(project, "protected", "secret.txt"), op: "read" },
    ]);
    expect(collectTargets("tar -xf a.tar", project)).toEqual([{ path: join(project, "a.tar"), op: "read" }]);
  });

  test("expands visible globs", () => {
    expect(collectTargets("cat *.pem", project)).toEqual([{ path: "server.pem", op: "read" }]);
  });

  test("equal spellings keep separate glob intent through wrappers and assignments", () => {
    const literal = { path: "*.pem", op: "read" } as const;
    const expanded = { path: "server.pem", op: "read" } as const;
    expect(targets("env LANG=C cat '*.pem' *.pem")).toEqual([literal, expanded]);
    expect(targets("cat *.pem \\*.pem")).toEqual([expanded, literal]);
    expect(targets('X="*.pem"; cat "$X" $X')).toEqual([literal, expanded]);
  });

  test("literal brackets stay literal next to an active wildcard", () => {
    writeFileSync(join(project, "log[1].txt"), "demo");
    writeFileSync(join(project, "log1.txt"), "demo");
    expect(targets("cat 'log[1]'*.txt")).toEqual([{ path: "log[1].txt", op: "read" }]);
  });

  test("quoted output paths stay literal in redirects and file options", () => {
    for (const command of ["echo ok > '*.pem'", ">> \\*.pem", 'curl -o "*.pem"', "curl --output='*.pem'", "dd of='*.pem'"]) {
      expect(targets(command), command).toEqual([{ path: "*.pem", op: "write" }]);
    }
    expect(targets("cd build && echo ok > ~/out")).toEqual([{ path: join(homedir(), "out"), op: "write" }]);
  });

  test("expands dotfile globs", () => {
    expect(collectTargets("cat .env*", project)).toEqual([{ path: ".env", op: "read" }]);
  });

  test("recurses into sh -c", () => {
    const found = collectTargets('sh -c "cat .env"', project);
    expect(found.some((target) => target.path === ".env" && target.op === "read")).toBe(true);
  });

  test("keeps the cd of a `sh -c` script", () => {
    expect(collectTargets("cd src && sh -c 'cat app.ts'", project)).toEqual([
      { path: join(project, "src", "app.ts"), op: "read" },
    ]);
  });

  test("recurses into bash -c deletes", () => {
    const found = collectTargets(`bash -c "rm -f .env"`, project);
    expect(found.some((target) => target.path === ".env" && target.op === "delete")).toBe(true);
  });

  test("keeps the basename of unresolved variables", () => {
    const found = collectTargets("cat ${HOME}/x/.env", project);
    expect(found).toEqual([{ path: ".env", op: "read", basenameOnly: true }]);
  });

  test("records a variable with no literal part instead of dropping it", () => {
    expect(collectTargets("cat ${UNSET}", project)).toEqual([{ path: "${UNSET}", op: "read", unresolved: true }]);
  });
});

test("absolute cd replaces an earlier directory and ordinary commands preserve it", () => {
  expect(targets(`cd src && cd ${bashPath(root)} && echo ok && cat notes`)).toEqual([
    { op: "read", path: join(root, "notes") },
  ]);
});

describe("a body or a program file the gate reads", () => {
  test("the trap body is walked instead of being taken for a path", () => {
    expect(collectTargets("trap 'cat .env' EXIT", project).map(({ path, op }) => ({ path, op }))).toEqual([
      { path: ".env", op: "read" },
    ]);
    expect(collectTargets("trap - EXIT", project)).toEqual([]);
    expect(collectTargets("trap '' INT", project)).toEqual([]);
  });

  test("script options and data operands name distinct reads, not inferred paths", () => {
    const reads = (...paths: string[]) => paths.map((path) => ({ path, op: "read" as const }));
    for (const program of ["awk", "gawk", "mawk", "nawk"]) {
      expect(targets(`${program} -f one.awk -ftwo.awk records`)).toEqual(reads("one.awk", "two.awk", "records"));
      expect(targets(`${program} -v label=value '{print label}' records`)).toEqual(reads("records"));
    }
    expect(targets("sed -f one.sed --file=two.sed names")).toEqual(reads("one.sed", "two.sed", "names"));
    expect(targets("at -f job.sh now")).toEqual(reads("job.sh"));
    expect(targets("crontab -u alice schedule.txt")).toEqual(reads("schedule.txt"));
  });
});
