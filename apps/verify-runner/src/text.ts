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
    // OSC (a title, an OSC 8 hyperlink), ended by BEL or ST, and DCS, SOS, PM and APC, ended by
    // ST, each with what it carries: up to 2000 characters, so it never stands for more than a
    // run of stripped characters may. What it carries holds no ESC and no C1 control, so a scan
    // stops at the next one, and a flood of introducers is read in linear time.
    "\\u001B\\][^\\u0007\\u001B\\u0080-\\u009F]{0,2000}(?:\\u0007|\\u001B\\\\|\\u009C)",
    "\\u009D[^\\u0007\\u001B\\u0080-\\u009F]{0,2000}(?:\\u0007|\\u001B\\\\|\\u009C)",
    "\\u001B[PX^_][^\\u001B\\u0080-\\u009F]{0,2000}(?:\\u001B\\\\|\\u009C)",
    "[\\u0090\\u0098\\u009E\\u009F][^\\u001B\\u0080-\\u009F]{0,2000}(?:\\u001B\\\\|\\u009C)",
    // CSI, and the other two-character escapes.
    "\\u001B\\[[0-?]*[ -/]*[@-~]",
    "\\u001B[@-Z\\\\-_]",
    "\\u009B[0-?]*[ -/]*[@-~]",
  ].join("|"),
  "g",
);
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
const INVISIBLE = /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;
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

/**
 * Where an escape that the end of `text` cut short starts: its introducer (`ESC [` or CSI) and
 * parameters with no final character, or a lone ESC. Before a redacted value it's the escape
 * that took the value's first character; at a cut, it's half an escape. `text.length` when there
 * is none. It reads back only over the escape's own characters.
 */
export function danglingEscapeStart(text: string): number {
  const code = (at: number) => text.charCodeAt(at);
  let i = text.length;
  if (i > 0 && code(i - 1) === 0x1b) return i - 1;
  // Intermediate characters (0x20-0x2F), then parameters (0x30-0x3F), read backwards.
  while (i > 0 && code(i - 1) >= 0x20 && code(i - 1) <= 0x2f) i--;
  while (i > 0 && code(i - 1) >= 0x30 && code(i - 1) <= 0x3f) i--;
  if (i > 0 && code(i - 1) === 0x9b) return i - 1;
  if (i > 1 && code(i - 1) === 0x5b && code(i - 2) === 0x1b) return i - 2;
  return text.length;
}
