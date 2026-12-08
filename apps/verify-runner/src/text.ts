/* oxlint-disable no-control-regex */
// Characters stripped from untrusted text. Any of them can make text read differently from what
// it holds:
// - terminal escapes, and C0 and C1 controls other than tab and newline;
// - every format character (\p{Cf}): bidirectional overrides and isolates, zero-width characters,
//   the soft hyphen, the Mongolian vowel separator, interlinear annotation marks, tag characters;
// - the line and paragraph separators (U+2028, U+2029);
// - Hangul fillers that render as blank space (U+115F, U+1160, U+3164, U+FFA0), and the rest of
//   the tag block (U+E0000-E007F);
// - lone surrogates (\p{Cs} under the `u` flag), which never pair with anything. Whole surrogate
//   pairs are left as they are.
const ANSI = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B[@-Z\\-_]|\u009B[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const INVISIBLE = /[\p{Cf}\p{Cs}\u2028\u2029\u115F\u1160\u3164\uFFA0\u{E0000}-\u{E007F}]/gu;
/* oxlint-enable no-control-regex */

/** Strips escapes, controls (keeping tab and newline) and invisible characters (see above). */
export function sanitize(text: string): string {
  return text.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(CONTROL, "").replace(INVISIBLE, "");
}

/**
 * Cuts text to at most `max` characters, marking the cut. It never cuts a surrogate pair in two.
 * Redact before cutting, never after.
 */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}
