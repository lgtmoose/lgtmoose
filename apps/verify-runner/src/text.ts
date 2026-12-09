import { STEP as STEP_CHARS, runSteps, type Steps } from "./steps.js";

// A module-local copy: hot loops read it on every character, and a test runner can turn an
// imported binding into a property read.
const STEP = STEP_CHARS;

// Untrusted text is made plain before anything else reads it. What's taken out can make text
// read differently from what it holds:
// - terminal escapes: CSI sequences, the other escapes, and control strings (OSC, such as a title
//   or an OSC 8 hyperlink, DCS, SOS, PM and APC) with everything they carry;
// - C0 and C1 controls other than tab and newline (a carriage return becomes a newline);
// - every format character (\p{Cf}): bidirectional overrides and isolates, zero-width characters,
//   the soft hyphen, the Mongolian vowel separator, interlinear annotation marks, tag characters;
// - every default-ignorable character (\p{Default_Ignorable_Code_Point}): the variation selectors
//   (U+FE00-FE0F, U+E0100-E01EF, U+FE0F included, so an emoji shows in its default style), the
//   combining grapheme joiner (U+034F), the Mongolian free variation selectors (U+180B-180F),
//   Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), and the rest of the tag block;
// - the line and paragraph separators (U+2028, U+2029);
// - lone surrogates (\p{Cs} under the `u` flag), which never pair with anything. Whole surrogate
//   pairs are left as they are.
// The scenario format refuses the same characters (@lgtmoose/verify-scenarios, schema.ts).

/** A run of characters that stay as they are: up to 32 Ki of them, so one match stays short. */
const PLAIN =
  // oxlint-disable-next-line no-control-regex -- the controls are what the run stops at.
  /[^\x00-\x08\x0B-\x1F\x7F-\x9F\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]{1,32768}/uy;

const ESC = 0x1b;
const BEL = 0x07;
const CAN = 0x18;
const SUB = 0x1a;
const ST = 0x9c;
const BACKSLASH = 0x5c;

// The sanitizer's states.
const GROUND = 0;
/** Right after ESC. */
const ESCAPE = 1;
/** After ESC and one or more intermediate characters (0x20-0x2F). */
const ESCAPE_MORE = 2;
const CSI = 3;
/** An OSC string: ended by BEL or ST. */
const OSC = 4;
/** A DCS, SOS, PM or APC string: ended by ST only, so a BEL is part of what it carries. */
const STRING = 5;
/** An ESC inside a control string: with `\` it's ST, the end; anything else starts an escape. */
const STRING_ESCAPE = 6;

const isIntermediate = (c: number) => c >= 0x20 && c <= 0x2f;
/** A string introducer after ESC: `P` (DCS), `X` (SOS), `^` (PM), `_` (APC). */
const isStringAfterEsc = (c: number) => c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f;
/** A C1 string introducer: DCS, SOS, PM, APC. */
const isStringC1 = (c: number) => c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f;

/** Options for `sanitizeSteps`. */
export interface SanitizeOptions {
  /**
   * The text starts where longer text was cut, so it can start inside an escape. What's before
   * the first end of a control string is taken out as what that string carried, when it can be
   * (see `edgeEnd`); else a start shaped like the rest of a CSI sequence is.
   */
  startEdge?: boolean;
}

/**
 * The text made plain (see above), in one pass, left to right, in steps. Each escape and control
 * string is read as a terminal reads it: a CSI sequence runs to its final character (0x40-0x7E),
 * or stops before a character that can't be in it; another escape is ESC, any intermediates
 * (0x20-0x2F) and a final character (0x30-0x7E); an OSC string ends at BEL or ST (`ESC \` or
 * U+009C), and a DCS, SOS, PM or APC string only at ST. CAN or SUB ends a string, and an ESC
 * that isn't ST ends it and starts an escape of its own. A sequence the end of the text cuts
 * short is taken out to the end. A carriage return, or a carriage return and newline, becomes one
 * newline.
 */
export function* sanitizeSteps(text: string, options: SanitizeOptions = {}): Steps<string> {
  const out = new Parts();
  const n = text.length;
  let i = options.startEdge ? yield* edgeEnd(text) : 0;
  let state = GROUND;
  let work = 0;
  while (i < n) {
    if (work >= STEP) {
      yield work;
      work = 0;
    }
    if (state === GROUND) {
      PLAIN.lastIndex = i;
      if (PLAIN.test(text)) {
        work += PLAIN.lastIndex - i;
        out.push(text.slice(i, PLAIN.lastIndex));
        i = PLAIN.lastIndex;
        continue;
      }
      work++;
      const c = text.charCodeAt(i);
      if (c === ESC) state = ESCAPE;
      else if (c === 0x9b) state = CSI;
      else if (c === 0x9d) state = OSC;
      else if (isStringC1(c)) state = STRING;
      else if (c === 13) {
        out.push("\n");
        if (text.charCodeAt(i + 1) === 10) i++;
      }
      // A control or an invisible character: the whole code point goes.
      i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
      continue;
    }
    work++;
    const c = text.charCodeAt(i);
    switch (state) {
      case ESCAPE:
        if (c === 0x5b) state = CSI;
        else if (c === 0x5d) state = OSC;
        else if (isStringAfterEsc(c)) state = STRING;
        else if (isIntermediate(c)) state = ESCAPE_MORE;
        else if (c >= 0x30 && c <= 0x7e) state = GROUND;
        else {
          // Not part of the escape: read again as text.
          state = GROUND;
          continue;
        }
        i++;
        break;
      case ESCAPE_MORE:
        if (isIntermediate(c)) i++;
        else {
          if (c >= 0x30 && c <= 0x7e) i++;
          state = GROUND;
        }
        break;
      case CSI:
        // Parameters (0x30-0x3F) and intermediates (0x20-0x2F), then the final character.
        if (c >= 0x20 && c <= 0x3f) i++;
        else {
          if (c >= 0x40 && c <= 0x7e) i++;
          state = GROUND;
        }
        break;
      case OSC:
      case STRING:
        if (c === ESC) state = STRING_ESCAPE;
        else if (c === ST || c === CAN || c === SUB || (c === BEL && state === OSC)) {
          state = GROUND;
        }
        i++;
        break;
      default:
        // STRING_ESCAPE
        if (c === BACKSLASH) {
          state = GROUND;
          i++;
        } else state = ESCAPE;
        break;
    }
  }
  // What the pass did since its last step: reported, so a pass that stopped stepping would show
  // as one long step.
  yield work;
  return out.join();
}

/**
 * Where text cut at its start begins to be read (see `SanitizeOptions.startEdge`):
 * - after the first ST (`ESC \` or U+009C), CAN or SUB, or the first BEL before any newline, when
 *   no other ESC comes before it: what's before is the rest of a control string (a hyperlink's
 *   target, a title), cut from its introducer;
 * - else after a start shaped like the rest of a CSI sequence (`[` if the cut fell after its ESC,
 *   parameters and intermediates up to 256 characters, then a final character), or like the end
 *   of another escape;
 * - else at 0.
 * What this takes out by mistake is only a little text right at a cut.
 */
function* edgeEnd(text: string): Steps<number> {
  let newline = false;
  // The work since the last step, reported at every step and at the end.
  let mark = 0;
  let i = 0;
  for (; i < text.length; i++) {
    if (i - mark >= STEP) {
      yield i - mark;
      mark = i;
    }
    const c = text.charCodeAt(i);
    if (c === 10) newline = true;
    else if (c === ST || c === CAN || c === SUB || (c === BEL && !newline)) {
      yield i + 1 - mark;
      return i + 1;
    } else if (c === ESC) {
      if (text.charCodeAt(i + 1) === BACKSLASH) {
        yield i + 1 - mark;
        return i + 2;
      }
      break;
    }
  }
  yield i - mark;
  // `[` first when the cut fell right after the ESC of `ESC [`.
  i = text.charCodeAt(0) === 0x5b ? 1 : 0;
  while (i < text.length && i < 256 && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x3f) {
    i++;
  }
  const c = text.charCodeAt(i);
  return c >= 0x40 && c <= 0x7e ? i + 1 : 0;
}

/** Text that's plain already: every character one that `PLAIN` keeps. */
const ALL_PLAIN =
  // oxlint-disable-next-line no-control-regex -- the controls are what it rules out.
  /^[^\x00-\x08\x0B-\x1F\x7F-\x9F\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]*$/u;

/**
 * Text made plain (see `sanitizeSteps`) in one go. Text that's plain already comes back as it is,
 * without the steps: building a redactor makes hundreds of thousands of short forms plain.
 */
export function sanitize(text: string, options: SanitizeOptions = {}): string {
  if (!options.startEdge) {
    if (ALL_PLAIN.test(text)) return text;
    // No escape, C1 control or carriage return to read: only characters to take out, each whole.
    if (!SEQUENCE_START.test(text)) return text.replace(NOT_PLAIN, "");
  }
  return runSteps(sanitizeSteps(text, options));
}

/** What starts a sequence `sanitizeSteps` reads: ESC, a C1 control, or a carriage return. */
// oxlint-disable-next-line no-control-regex -- the controls are what it looks for.
const SEQUENCE_START = /[\x1b\x80-\x9f\r]/;

/** One character `PLAIN` doesn't keep, as a whole code point. */
const NOT_PLAIN =
  // oxlint-disable-next-line no-control-regex -- the controls are what it takes out.
  /[\x00-\x08\x0B-\x1F\x7F-\x9F\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

/**
 * Parts of a text joined into chunks as they come, so the text is never one join of millions of
 * short parts.
 */
export class Parts {
  private parts: string[] = [];
  private chunks: string[] = [];

  push(part: string): void {
    if (part === "") return;
    this.parts.push(part);
    if (this.parts.length === 4096) {
      this.chunks.push(this.parts.join(""));
      this.parts = [];
    }
  }

  join(): string {
    this.chunks.push(this.parts.join(""));
    this.parts = [];
    return this.chunks.join("");
  }
}
