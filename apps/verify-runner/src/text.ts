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
const ANSI = new RegExp(
  [
    // OSC (a title, an OSC 8 hyperlink), ended by BEL or ST, payload included; up to 2000
    // characters, so it never stands for more than a run of stripped characters may.
    "\\u001B\\][^\\u0007\\u001B]{0,2000}(?:\\u0007|\\u001B\\\\)",
    "\\u009D[^\\u0007\\u009C]{0,2000}(?:\\u0007|\\u009C)",
    // DCS, SOS, PM and APC, ended by ST, payload included.
    "\\u001B[PX^_][^\\u001B]{0,2000}\\u001B\\\\",
    "[\\u0090\\u0098\\u009E\\u009F][^\\u009C]{0,2000}\\u009C",
    // CSI, and the other two-character escapes.
    "\\u001B\\[[0-?]*[ -/]*[@-~]",
    "\\u001B[@-Z\\\\-_]",
    "\\u009B[0-?]*[ -/]*[@-~]",
  ].join("|"),
  "g",
);
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const INVISIBLE = /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
/**
 * An escape that the end of a text cut short: its introducer and parameters, with no final
 * character. Before a redacted value it's the escape that took the value's first character.
 */
const DANGLING_ESCAPE = /(?:\x1B\[|\x9B)[0-?]*[ -/]*$|\x1B$/;
/* oxlint-enable no-control-regex */

/**
 * Everything `sanitize` strips, in one pass, left to right: a terminal escape, a carriage return
 * (with the newline after it, written back as one newline), a control or an invisible character.
 */
export const STRIPPED = new RegExp(
  `${ANSI.source}|\\r\\n?|${CONTROL.source}|${INVISIBLE.source}`,
  "gu",
);

/**
 * As `STRIPPED`, but a terminal escape loses only its introducer (ESC, `ESC [` or CSI), never the
 * characters after it. An escape's final character can be a value's own (`ESC [` before `K...`),
 * so the redactor also looks for values in text stripped this way.
 */
export const INTRODUCERS = new RegExp(
  `\\x1B\\[?|\\x9B|\\r\\n?|${CONTROL.source}|${INVISIBLE.source}`,
  "gu",
);

/** What `STRIPPED` or `INTRODUCERS` leaves for a match: a newline for a carriage return. */
export function strippedTo(match: string): string {
  return match.charCodeAt(0) === 13 ? "\n" : "";
}

/** Strips escapes, controls (keeping tab and newline) and invisible characters (see above). */
export function sanitize(text: string): string {
  return text.replace(STRIPPED, strippedTo);
}

/** `text` with a cut-short escape at its end taken out (see `DANGLING_ESCAPE`). */
export function dropDanglingEscape(text: string): string {
  return text.replace(DANGLING_ESCAPE, "");
}
