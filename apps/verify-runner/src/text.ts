/* oxlint-disable no-control-regex */
// Characters stripped from untrusted text: terminal escapes, C0 and C1 controls other than tab
// and newline, bidirectional overrides and isolates, and zero-width characters. Any of them can
// make text read differently from what it holds.
const ANSI = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B[@-Z\\-_]|\u009B[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const INVISIBLE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
/* oxlint-enable no-control-regex */

/** Strips escapes, controls (keeping tab and newline), bidi and zero-width characters. */
export function sanitize(text: string): string {
  return text.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(CONTROL, "").replace(INVISIBLE, "");
}

/** Cuts text to `max` characters, marking the cut. Redact before cutting, never after. */
export function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
