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

const WINDOWS_SUFFIX = /\.(exe|com|cmd|bat|ps1)$/i;

export function foldProgramCase(name: string): string {
  return process.platform === "win32" ? name.toLowerCase() : name;
}

export function normalizeProgram(token: string): string {
  const parts = token.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? token;
  return foldProgramCase(base.replace(WINDOWS_SUFFIX, ""));
}
