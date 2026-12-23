import { expect, test } from "bun:test";
import { join } from "node:path";
import { collectTargets } from "../src/shell/ops";
import { compilePrograms } from "../src/shell/programs";

const cwd = process.cwd();
const targets = (command: string) => collectTargets(command, cwd);

test("pattern input files are not patterns, including attached values and stdin", () => {
  const input = { path: "notes.txt", op: "read" } as const;
  for (const command of ["grep -f.env notes.txt", "rg --file=.env notes.txt", "grep -f .env notes.txt"]) {
    expect(targets(command), command).toEqual([{ path: ".env", op: "read" }, input]);
  }
  for (const command of ["grep --regexp=.env notes.txt", "rg -f - notes.txt", "rg -e .env notes.txt"]) {
    expect(targets(command), command).toEqual([input]);
  }
});

test("an option's stream marker is not a global filename exception", () => {
  expect(targets("git commit -F -")).toEqual([]);
  expect(targets("git tag --file=- v1")).toEqual([]);
  expect(targets("git commit -F ./-")).toEqual([{ path: "./-", op: "read" }]);
  expect(targets("git hash-object -")).toEqual([{ path: "-", op: "read" }]);
  expect(targets("git clone local.txt")).toEqual([{ path: "local.txt", op: "read", inferred: true }]);
  expect(targets("goose sqlite3 ./file.db up")).toEqual([{ path: "./file.db", op: "read", inferred: true }]);
  for (const command of ["npm --userconfig=profile.txt whoami", "npm --userconfig profile.txt whoami"]) {
    expect(targets(command)).toEqual([{ path: "profile.txt", op: "read" }]);
  }
});

test("named operands bind only the value, preserving embedded equals and the file operation", () => {
  expect(targets("dd if='a=b' of=copy count=1")).toEqual([
    { path: "a=b", op: "read" }, { path: "copy", op: "write" },
  ]);
  const programs = compilePrograms([{ program: "convert", operands: [
    { filesByKey: { src: "read", dest: "write" }, rest: "text" },
  ] }]);
  expect(collectTargets("convert mode=x.txt dest='file name' src=data", cwd, { programs })).toEqual([
    { path: "file name", op: "write" }, { path: "data", op: "read" },
  ]);
});

test("editing changes the data operands, not the expression or the script file", () => {
  for (const options of ["-i.bak", "--in-place=.bak", "-I .bak", "-I ''", "-i ''"]) {
    expect(targets(`sed ${options} -f changes.sed input`), options).toEqual([
      { path: "changes.sed", op: "read" }, { path: "input", op: "write" },
    ]);
  }
  expect(targets("sed -e '-i' input")).toEqual([{ path: "input", op: "read" }]);
  expect(targets("sed -I '' 's/a/b/' input")).toEqual([{ path: "input", op: "write" }]);
  expect(targets("sed -i $(printf expr) .env")).toEqual([{ path: ".env", op: "write" }]);
  expect(targets("grep $(printf pattern) .env")).toEqual([{ path: ".env", op: "read" }]);
});

test("explicit destinations leave every positional as a source", () => {
  for (const [program, op] of [["cp", "read"], ["mv", "delete"]] as const) {
    expect(targets(`${program} -t out first second`)).toEqual([
      { path: "out", op: "write" }, { path: "first", op }, { path: "second", op },
    ]);
  }
});

test("relative directory changes affect the intended words but never shell redirects or later calls", () => {
  expect(targets("git -C app -C lib hash-object --path=hint.txt source > hash; cat note")).toEqual([
    { path: "hash", op: "write" }, { path: join(cwd, "app/lib/source"), op: "read" }, { path: "note", op: "read" },
  ]);
  for (const archiver of ["tar", "bsdtar"]) {
    expect(targets(`${archiver} -C one -cf bundle.tar first -C two second`)).toEqual([
      { path: join(cwd, "bundle.tar"), op: "write" }, { path: join(cwd, "one/first"), op: "read" },
      { path: join(cwd, "one/two/second"), op: "read" },
    ]);
  }
  const programs = compilePrograms([{ program: "build", options: [
    { names: ["-C"], role: "cwd", scope: "command", repeat: "last" },
  ], operands: [{ rest: "read" }] }]);
  expect(collectTargets("build input -C first -C second", cwd, { programs })).toEqual([
    { path: join(cwd, "second/input"), op: "read" },
  ]);
});
