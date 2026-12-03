import { describe, expect, test } from "bun:test";
import { tokenize, tokenizeDetailed } from "../src/tokenize";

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
    expect(first?.redirects).toEqual([{ op: ">", target: "/tmp/f" }]);
  });

  test("appends redirect operator", () => {
    const [first] = tokenize("printf x >> /tmp/f");
    expect(first?.redirects).toEqual([{ op: ">>", target: "/tmp/f" }]);
  });

  test("skips heredoc bodies", () => {
    const commands = tokenize("cat > /tmp/x.sh <<'EOF'\ngit reset --hard\nEOF\necho done");
    expect(commands.map((c) => c.argv.join(" "))).toEqual(["cat", "echo done"]);
  });

  test("tokenizes command substitution", () => {
    const commands = tokenize("echo $(git clean -fdx)");
    expect(commands.map((c) => c.argv.join(" "))).toEqual(["echo", "git clean -fdx"]);
  });

  test("tokenizes backtick substitution", () => {
    const commands = tokenize("echo `git clean -fdx`");
    expect(commands.map((c) => c.argv.join(" "))).toEqual(["echo", "git clean -fdx"]);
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
    expect(commands.map((c) => c.argv.join(" "))).toEqual(["diff", "git push", "cat"]);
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
