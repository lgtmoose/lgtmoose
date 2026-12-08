/* oxlint-disable no-control-regex */
// Characters stripped from untrusted text. Any of them can make text read differently from what
// it holds:
// - terminal escapes, and C0 and C1 controls other than tab and newline;
// - every format character (\p{Cf}): bidirectional overrides and isolates, zero-width characters,
//   the soft hyphen, the Mongolian vowel separator, interlinear annotation marks, tag characters;
// - every default-ignorable character (\p{Default_Ignorable_Code_Point}): the variation selectors
//   (U+FE00-FE0F, U+E0100-E01EF, U+FE0F included, so an emoji shows in its default style), the
//   combining grapheme joiner (U+034F), the Mongolian free variation selectors (U+180B-180F),
//   Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), and the rest of the tag block;
// - the line and paragraph separators (U+2028, U+2029);
// - lone surrogates (\p{Cs} under the `u` flag), which never pair with anything. Whole surrogate
//   pairs are left as they are.
// The scenario format refuses the same set (@lgtmoose/verify-scenarios, schema.ts).
const ANSI = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B[@-Z\\-_]|\u009B[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const INVISIBLE = /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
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
