/**
 * Program names as they appear on the command line, reduced to what a rule
 * matches on.
 *
 * On Windows a shell can name the same program in several ways: `bash.exe`,
 * `C:\Program Files\Git\bin\bash.exe`, `/c/Windows/System32/cmd.exe`, a UNC
 * path. A rule written for `bash` has to match all of them, or a wrapper with
 * a different spelling slips past every rule. Comparison stays case-sensitive
 * on POSIX, where `RM` and `rm` are different programs.
 */

/** Shells whose `-c` script and `-o` values the gate understands. */
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

export const AWK_PROGRAMS = new Set(["awk", "gawk", "mawk", "nawk"]);

const WINDOWS_SUFFIX = /\.(exe|com|cmd|bat|ps1)$/i;

export function normalizeProgram(token: string): string {
  const parts = token.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? token;
  const name = base.replace(WINDOWS_SUFFIX, "");
  return process.platform === "win32" ? name.toLowerCase() : name;
}

/**
 * The group a program shares its option syntax with, where one exists: every
 * `python3.X` reads its options like `python3`, every shell like `bash`.
 */
export function programFamily(program: string): string {
  const name = normalizeProgram(program).toLowerCase();
  if (SHELLS.has(name)) return "shell";
  if (AWK_PROGRAMS.has(name)) return "awk";
  if (name.startsWith("python") || name.startsWith("pypy")) return "python";
  if (name.startsWith("node")) return "node";
  return name;
}
