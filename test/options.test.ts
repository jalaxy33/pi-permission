import { describe, expect, test } from "bun:test";
import { optionValue, takesNextWord } from "../src/shell/options";

describe("an option's value, however it is written", () => {
  test.each([
    // separate
    ["curl", "-o", undefined, true],
    ["python3", "-c", undefined, true],
    ["openssl", "-in", undefined, true],
    // against the flag
    ["python3", "-cprint(1)", "print(1)", false],
    ["perl", "-eprint 1", "print 1", false],
    ["fish", "-cecho f", "echo f", false],
    ["sed", "-i.bak", ".bak", false],
    ["curl", "-o/x", "/x", false],
    ["sort", "-o/tmp/out", "/tmp/out", false],
    ["ssh", "-iL", "L", false],
    // long form
    ["git", "--git-dir=/repo/.git", "/repo/.git", false],
  ])("%s %s", (program, token, inline, takesWord) => {
    const option = optionValue(program as string, token as string);
    expect(option?.inline).toBe(inline);
    expect(option?.takesWord).toBe(takesWord);
  });

  test("a value at the end of a cluster is the next word", () => {
    expect(optionValue("curl", "-sSLo")).toEqual({ flag: "-o", takesWord: true, letters: ["-s", "-S", "-L"] });
    expect(optionValue("bash", "-euo")).toEqual({ flag: "-o", takesWord: true, letters: ["-e", "-u"] });
  });

  test("sed -i takes no word: its suffix is optional and attached", () => {
    expect(takesNextWord("sed", "-i")).toBe(false);
    expect(takesNextWord("sed", "-n")).toBe(false);
    expect(takesNextWord("sed", "-e")).toBe(true);
  });

  test("a shell does not take its script against -c, fish does", () => {
    expect(takesNextWord("bash", "-c")).toBe(true);
    // `bash -c'…'` is not a command bash accepts, so the token stays opaque.
    expect(optionValue("bash", "-cecho f")).toBeUndefined();
    expect(optionValue("fish", "-cecho f")).toEqual({ flag: "-c", inline: "echo f", takesWord: false, letters: [] });
  });

  test("a token that only starts like an option stays opaque", () => {
    expect(optionValue("openssl", "-inkey")).toBeUndefined();
    expect(optionValue("openssl", "-out/x")).toBeUndefined();
    expect(optionValue("git", "-ccore.pager=cat")).toBeUndefined();
  });

  test("a program with no table reads no values", () => {
    expect(optionValue("other", "-name")).toBeUndefined();
    expect(optionValue("rm", "-rf")).toBeUndefined();
  });
});
