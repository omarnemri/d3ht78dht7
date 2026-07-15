/**
 * Uniform CMD-style output for the real sandboxed shell.
 *
 * Raw system tools (ls, grep, git, nmap, etc.) often emit their own ANSI
 * color codes (yellow warnings, cyan paths, and — critically — explicit
 * white/black) which clash with whichever terminal theme (light/dark) the
 * user currently has active. Per the REPs design spec, real shell output
 * must be uniform (white text in dark mode / black text in light mode,
 * handled automatically by the terminal's default foreground color) with
 * red reserved for actual errors.
 *
 * We strip any color the underlying tool tried to apply, then explicitly
 * colorize stderr red so real errors stay visually distinct.
 */

// Matches CSI SGR sequences, e.g. \x1b[0m, \x1b[1;32m, \x1b[38;5;214m
const SGR_PATTERN = /\x1b\[[0-9;]*m/g;

/** Remove any color/style escape codes a tool applied to its own output. */
export function stripAnsi(text: string): string {
  return text.replace(SGR_PATTERN, "");
}

const RED = "\x1b[31m";
const RESET = "\x1b[0m";

/** Wrap already-stripped text in red — used for stderr / real errors. */
export function colorizeRed(text: string): string {
  if (!text) return text;
  return `${RED}${text}${RESET}`;
}
