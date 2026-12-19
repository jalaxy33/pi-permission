import { describe, expect, test } from "bun:test";
import { RUNTIME_WORD, tokenize, tokenizeDetailed, visible } from "../src/shell/tokenize";

describe("tokenize", () => {
  test("splits on separators", () => {
    const commands = tokenize("git add -A && git commit -m x; ls | wc -l");
    expect(commands.map((c) => c.argv[0])).toEqual(["git", "git", "ls", "wc"]);
  });

  test("keeps quoted words whole", () => {
    expect(tokenize(`echo 'a b' "c d"`)[0]?.argv).toEqual(["echo", "a b", "c d"]);
  });

  test("records redirects outside argv", () => {
    const [first] = tokenize("printf x > /tmp/f");
    expect(first?.argv).toEqual(["printf", "x"]);
    expect(first?.redirects).toMatchObject([{ op: ">", target: "/tmp/f" }]);
  });

  test("appends redirect operator", () => {
    const [first] = tokenize("printf x >> /tmp/f");
    expect(first?.redirects).toMatchObject([{ op: ">>", target: "/tmp/f" }]);
  });

  test("descriptor redirects do not add commands or consume adjacent filenames", () => {
    const commands = tokenize("echo ok <&0 2>&1 > out && cat notes 2>&-");
    expect(commands.map(c => c.argv)).toEqual([["echo", "ok"], ["cat", "notes"]]);
    expect(commands.flatMap(c => c.redirects)).toMatchObject([{ op: ">", target: "out" }]);
    expect(tokenize("echo ok 2>1")[0].redirects).toMatchObject([{ op: ">", target: "1" }]);
  });

  test("skips heredoc bodies", () => {
    const commands = tokenize("cat > /tmp/x.sh <<'EOF'\ngit reset --hard\nEOF\necho done");
    expect(commands.map((c) => c.argv.join(" "))).toEqual(["cat", "echo done"]);
  });

  test("tokenizes command substitution", () => {
    const commands = tokenize("echo $(git clean -fdx)");
    // The built word keeps its slot, so the words after it are not shifted.
    expect(commands.map((c) => c.argv.join(" "))).toEqual([`echo ${RUNTIME_WORD}`, "git clean -fdx"]);
  });

  test("tokenizes backtick substitution", () => {
    const commands = tokenize("echo `git clean -fdx`");
    expect(commands.map((c) => c.argv.join(" "))).toEqual([`echo ${RUNTIME_WORD}`, "git clean -fdx"]);
  });

  test("drops comments", () => {
    expect(tokenize("ls # git push").map((c) => c.argv.join(" "))).toEqual(["ls"]);
  });
});

describe("tokenizeDetailed", () => {
  test("resolves substitutions inside double quotes", () => {
    const { commands, hazards } = tokenizeDetailed('echo "$(git push)" "`id`"');
    expect(hazards).toEqual([]);
    expect(commands[0]?.argv[0]).toBe("echo");
    expect(commands.slice(1).map((c) => c.argv.join(" "))).toEqual(["git push", "id"]);
  });

  test("keeps single-quoted text literal", () => {
    const { commands, hazards } = tokenizeDetailed("echo '$(git push)'");
    expect(hazards).toEqual([]);
    expect(commands.map((c) => c.argv.join(" "))).toEqual(["echo $(git push)"]);
  });

  test("resolves process substitution", () => {
    const { commands } = tokenizeDetailed("diff <(git push) >(cat)");
    expect(commands.map((c) => visible(c.argv).join(" "))).toEqual(["diff $(…) $(…)", "git push", "cat"]);
  });

  test("keeps the words after a built word where they are written", () => {
    const [command] = tokenize("git -C $(pwd) push --force");
    expect(visible(command?.argv ?? [])).toEqual(["git", "-C", "$(…)", "push", "--force"]);
  });

  test("a built word does not mark the next command", () => {
    const commands = tokenize("cd $(pwd) && cat f");
    expect(commands.map((c) => visible(c.argv).join(" "))).toEqual(["cd $(…)", "cat f", "pwd"]);
    // The mark used to run past the separator and make `cat` look built.
    expect(commands.find((c) => c.argv[0] === "cat")?.words[0]?.expansion).toBe(false);
  });

  test("a redirect target built by the shell is a built word", () => {
    const [command] = tokenize("echo hi > $(rm -rf build)");
    expect(command?.redirects.map((redirect) => visible([redirect.target])[0])).toEqual(["$(…)"]);
    expect(tokenize("echo hi > $(rm -rf build)").map((c) => c.argv[0])).toEqual(["echo", "rm"]);
  });

  test.each([
    ['echo "x', "unterminated quote"],
    ["echo 'x", "unterminated quote"],
    ["echo $(x", "unterminated command substitution"],
    ["echo `x", "unterminated backtick"],
    ["diff <(x", "unterminated process substitution"],
    ["cat <<EOF\nbody", "unterminated heredoc"],
  ])("reports a hazard for %s", (input, hazard) => {
    expect(tokenizeDetailed(input).hazards).toContain(hazard);
  });

  test("a closed command reports no hazard", () => {
    expect(tokenizeDetailed("git status").hazards).toEqual([]);
  });
});
