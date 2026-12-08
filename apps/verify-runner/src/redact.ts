import { cut, sanitize } from "./text.js";

/** What a redacted value is replaced with. */
export const REDACTED = "[REDACTED]";

/**
 * Values this long or longer are redacted wherever they appear, even inside other text. Shorter
 * ones are redacted only as a whole token, so a value such as `on` doesn't blank out "button".
 */
export const MIN_SUBSTRING_LENGTH = 6;

/**
 * Base64 of a value is matched once at least this many of its characters are fixed. A 6-character
 * value has 7 fixed characters at its worst alignment inside longer base64.
 */
const MIN_BASE64_CORE = 7;

/** A half-open range of character positions, [start, end). */
export type Range = [number, number];

/** Replaces environment values in text. */
export interface Redactor {
  /** The text with every value, in every form below, replaced by `[REDACTED]`. */
  text: (value: string) => string;
  /**
   * For untrusted text: redacted, stripped of controls and invisible characters (see
   * `sanitize`), then redacted again, so a value split by an invisible character is caught too.
   */
  clean: (value: string) => string;
  /**
   * `clean`, cut to `max` characters. Only the first `max + maxMatchLength` characters are read,
   * so a huge page text costs no more than a short one, and a value running across the cut is
   * still replaced whole.
   */
  cleanCut: (value: string, max: number) => string;
  /** The merged ranges of `text` that hold a value. */
  ranges: (value: string) => Range[];
  /**
   * For text that was redacted once and stripped: the ranges of the values left and of the
   * `[REDACTED]` markers, so a cut moved outside them splits neither.
   */
  cutRanges: (value: string) => Range[];
  /**
   * The longest stretch of text one value can take up in any form it's matched in (percent
   * encoding can make a value up to 9 times longer). A buffer that keeps this much text past a cut
   * can always tell whether a value runs across the cut.
   */
  readonly maxMatchLength: number;
  /** A template tag that redacts each interpolated string (numbers are left as they are). */
  tag: (strings: TemplateStringsArray, ...values: unknown[]) => string;
}

/**
 * Builds a redactor for these values. Each value is matched:
 *
 * - as it is, and JSON-escaped;
 * - percent-encoded, with `+` for a space or not, fully or partly (the text is decoded and
 *   matched, then the matching stretch of the original is replaced);
 * - with backslash escapes for any of its characters: `\uXXXX`, `\xXX`, and the single-character
 *   escapes of JSON and JavaScript (`\/`, `\"`, `\'`, `\\`, `\n` ...), decoded the same way, and
 *   also after percent decoding, so a value with both kinds mixed is caught;
 * - base64-encoded, standard or URL-safe, at any alignment inside longer base64 text;
 * - for a multi-line value (a PEM key), line by line;
 * - trimmed, and with each run of whitespace inside it as any run of whitespace, so a value that
 *   an app trims, or that a page's text collapses (a tab shown as a space), is still matched. The
 *   trimmed value's base64 is matched too.
 *
 * Values shorter than 6 characters are matched only as a whole token, and only as they are or
 * once decoded. What isn't covered: other encodings (hex, HTML entities, compression), text that
 * was escaped and then percent-encoded, a value an app deliberately transforms, and text inside
 * images (screenshots).
 *
 * Matching is a plain multi-string search, not a regular expression, so no value, however long,
 * can make building the redactor fail, and no error can quote a value.
 */
export function createRedactor(values: Iterable<string>): Redactor {
  const long = new Set<string>();
  const short = new Set<string>();
  let longest = 0;
  for (const value of values) {
    if (value.trim() === "") continue;
    longest = Math.max(longest, value.length);
    const forms = [value, JSON.stringify(value).slice(1, -1), value.trim(), collapse(value)];
    if (value.includes("\n")) {
      forms.push(
        ...value.split(/\r?\n/).filter((line) => line.trim().length >= MIN_SUBSTRING_LENGTH),
      );
    }
    for (const form of forms) {
      if (form.trim() === "") continue;
      (form.length >= MIN_SUBSTRING_LENGTH ? long : short).add(form);
    }
    // Base64 of the value as it is, and trimmed, as an app that trims it would encode it.
    for (const encoded of new Set([value, value.trim()])) {
      if (encoded.length < MIN_SUBSTRING_LENGTH) continue;
      for (const core of base64Cores(encoded)) long.add(core);
    }
  }
  const find = matcher(long, short);

  const ranges = (text: string): Range[] => {
    if (text === "" || (long.size === 0 && short.size === 0)) return [];
    const found: Range[] = [];
    for (const view of views(text)) {
      for (const [start, end] of find(view.text)) {
        found.push(view.map ? [view.map[start]![0], view.map[end - 1]![1]] : [start, end]);
      }
    }
    return merge(found);
  };
  const text = (value: string) => applyRanges(value, ranges(value));
  // Redacted, stripped, then matched again: the ranges of the second pass are on the stripped
  // text, so a value split by an invisible character or a terminal escape is found whole.
  const stripped = (value: string) => sanitize(text(value));
  const clean = (value: string) => text(stripped(value));
  const maxMatchLength = longest * 9 + 16;
  // On text already redacted once: the values left, and the markers, which a cut mustn't split.
  const cutRanges = (value: string) => merge([...ranges(value), ...markerRanges(value)]);
  return {
    text,
    clean,
    cleanCut: (value, max) => {
      if (value.length <= max) return clean(value);
      // Only the start is read: the cap plus the longest match, after stripping. The window grows
      // while stripping leaves less than that (a page full of invisible characters).
      const need = max + maxMatchLength;
      let size = need;
      let pre = stripped(value.slice(0, size));
      while (pre.length < need && size < value.length) {
        size *= 2;
        pre = stripped(value.slice(0, size));
      }
      const found = cutRanges(pre);
      if (size >= value.length && pre.length <= max) return applyRanges(pre, found);
      const kept = applyRanges(pre.slice(0, cutOutside(found, max)), found);
      // A value at the cut is replaced whole, so the text can run a marker's length past `max`.
      return kept.length > max + REDACTED.length ? cut(kept, max) : `${kept}…`;
    },
    ranges,
    cutRanges,
    maxMatchLength,
    tag: (strings, ...values) =>
      strings.reduce((out, part, i) => {
        if (i >= values.length) return out + part;
        const value = values[i];
        return out + part + (typeof value === "string" ? text(value) : String(value));
      }, ""),
  };
}

/**
 * Where to cut text at about `at` so no range runs across the cut: `at`, or the end of the range
 * that holds it. The ranges must be merged and sorted.
 */
export function cutOutside(ranges: readonly Range[], at: number): number {
  for (const [start, end] of ranges) if (start < at && at < end) return end;
  return at;
}

/** Where `[REDACTED]` already stands in text. */
function markerRanges(text: string): Range[] {
  const found: Range[] = [];
  for (let at = text.indexOf(REDACTED); at !== -1; at = text.indexOf(REDACTED, at + 1)) {
    found.push([at, at + REDACTED.length]);
  }
  return found;
}

/** A value trimmed, with each run of whitespace inside it as one space. */
function collapse(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** Replaces each range of `text` with `[REDACTED]`. The ranges must be merged and sorted. */
export function applyRanges(text: string, ranges: readonly Range[]): string {
  if (ranges.length === 0) return text;
  let out = "";
  let at = 0;
  for (const [start, end] of ranges) {
    if (start >= text.length) break;
    out += text.slice(at, start) + REDACTED;
    at = end;
  }
  return out + text.slice(at);
}

/** Whether the character at `index` is a token character (a letter, digit or `_`). */
function isToken(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const c = text.charCodeAt(index);
  return (
    (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 // 0-9 A-Z a-z _
  );
}

/**
 * Finds every occurrence of every form, overlapping ones included. Long forms are found anywhere,
 * by their first few characters and then compared whole; short forms only as a whole token.
 */
function matcher(long: Set<string>, short: Set<string>): (text: string) => Range[] {
  const anchor = MIN_SUBSTRING_LENGTH;
  const byPrefix = new Map<string, string[]>();
  const longFirst = new Set<number>();
  for (const form of long) {
    const key = form.slice(0, anchor);
    const list = byPrefix.get(key);
    if (list) list.push(form);
    else byPrefix.set(key, [form]);
    longFirst.add(form.charCodeAt(0));
  }
  const byLength = new Map<number, Set<string>>();
  const shortFirst = new Set<number>();
  for (const form of short) {
    const set = byLength.get(form.length) ?? new Set<string>();
    set.add(form);
    byLength.set(form.length, set);
    shortFirst.add(form.charCodeAt(0));
  }
  return (text) => {
    const found: Range[] = [];
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (longFirst.has(c)) {
        for (const form of byPrefix.get(text.slice(i, i + anchor)) ?? []) {
          if (text.startsWith(form, i)) found.push([i, i + form.length]);
        }
      }
      if (shortFirst.has(c) && !isToken(text, i - 1)) {
        for (const [length, forms] of byLength) {
          if (forms.has(text.slice(i, i + length)) && !isToken(text, i + length)) {
            found.push([i, i + length]);
          }
        }
      }
    }
    return found;
  };
}

function merge(ranges: Range[]): Range[] {
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Range[] = [];
  for (const [start, end] of ranges) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** A decoded view of text, with each decoded character's range in the original. */
interface View {
  text: string;
  map?: Range[];
}

const PERCENT = /%[0-9A-Fa-f]{2}/;
const ESCAPED = /\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|[\\/"'bfnrt])/;

/**
 * The text as it is, and decoded in each way a value might be encoded inside it: percent
 * decoding (with `+` as a space or not), backslash unescaping, and both, percent first.
 */
function views(text: string): View[] {
  const bases: View[] = [{ text }];
  if (PERCENT.test(text) || text.includes("+")) {
    bases.push(percentDecoded(text, false), percentDecoded(text, true));
  }
  const out = [...bases];
  for (const base of bases) {
    if (!ESCAPED.test(base.text)) continue;
    const decoded = unescaped(base.text);
    out.push(base.map ? { text: decoded.text, map: compose(decoded.map!, base.map) } : decoded);
  }
  // Each view again with every run of whitespace as one space, where it has any other kind.
  for (const view of out.slice()) {
    if (!LOOSE_WHITESPACE.test(view.text)) continue;
    const collapsed = collapsedView(view.text);
    out.push(
      view.map ? { text: collapsed.text, map: compose(collapsed.map!, view.map) } : collapsed,
    );
  }
  return out;
}

/** Whitespace other than a single space: a tab, a newline, or a run of several. */
const LOOSE_WHITESPACE = /[^\S ]|\s{2,}/;

/**
 * The text with each run of whitespace as one space. A run counts up to 8 characters, so a match
 * here never spans more than 9 characters of the text per character of the value, the bound
 * `maxMatchLength` assumes.
 */
function collapsedView(text: string): View {
  let decoded = "";
  const map: Range[] = [];
  const run = /\s{1,8}/y;
  let i = 0;
  while (i < text.length) {
    run.lastIndex = i;
    const match = run.exec(text);
    if (match) {
      decoded += " ";
      map.push([i, i + match[0].length]);
      i += match[0].length;
    } else {
      decoded += text[i];
      map.push([i, i + 1]);
      i += 1;
    }
  }
  return { text: decoded, map };
}

/** A map into a view, followed through that view's own map into the original text. */
function compose(inner: Range[], outer: Range[]): Range[] {
  return inner.map(([start, end]) => [outer[start]![0], outer[end - 1]![1]]);
}

const HEX2 = /^[0-9A-Fa-f]{2}$/;

/** Decodes %XX runs as UTF-8 (and `+` as a space when asked), one character at a time. */
function percentDecoded(text: string, plusIsSpace: boolean): View {
  let decoded = "";
  const map: Range[] = [];
  const push = (chars: string, start: number, end: number) => {
    decoded += chars;
    for (let k = 0; k < chars.length; k++) map.push([start, end]);
  };
  let i = 0;
  while (i < text.length) {
    if (text[i] === "%" && HEX2.test(text.slice(i + 1, i + 3))) {
      const lead = parseInt(text.slice(i + 1, i + 3), 16);
      const length = utf8Length(lead);
      const bytes: number[] = [];
      let j = i;
      while (bytes.length < length && text[j] === "%" && HEX2.test(text.slice(j + 1, j + 3))) {
        bytes.push(parseInt(text.slice(j + 1, j + 3), 16));
        j += 3;
      }
      push(Buffer.from(bytes).toString("utf8"), i, j);
      i = j;
    } else if (plusIsSpace && text[i] === "+") {
      push(" ", i, i + 1);
      i += 1;
    } else {
      push(text[i]!, i, i + 1);
      i += 1;
    }
  }
  return { text: decoded, map };
}

/** How many bytes a UTF-8 sequence starting with this byte has (1 for a stray byte). */
function utf8Length(lead: number): number {
  if (lead >= 0xf0) return 4;
  if (lead >= 0xe0) return 3;
  if (lead >= 0xc0) return 2;
  return 1;
}

const SINGLE_ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** Decodes `\uXXXX`, `\xXX` and single-character backslash escapes. */
function unescaped(text: string): View {
  let decoded = "";
  const map: Range[] = [];
  const escape = /\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|([\\/"'bfnrt]))/y;
  let i = 0;
  while (i < text.length) {
    escape.lastIndex = i;
    const match = text[i] === "\\" ? escape.exec(text) : null;
    if (match) {
      const single = match[3];
      decoded +=
        single === undefined
          ? String.fromCharCode(parseInt(match[1] ?? match[2]!, 16))
          : (SINGLE_ESCAPES[single] ?? single);
      map.push([i, i + match[0].length]);
      i += match[0].length;
    } else {
      decoded += text[i];
      map.push([i, i + 1]);
      i += 1;
    }
  }
  return { text: decoded, map };
}

/**
 * The characters of a value's base64 that don't depend on what comes before or after it, at each
 * of the three alignments it can have inside longer base64 text, in both alphabets. Where the
 * value ends the base64, its last character and the padding are fixed too, so those forms are
 * added as well.
 */
function base64Cores(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  const forms: string[] = [bytes.toString("base64")];
  for (const offset of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const encoded = padded.replace(/=+$/, "");
    // Characters that mix in the bytes before, or whatever follows after.
    const skip = [0, 2, 3][offset]!;
    const drop = (offset + bytes.length) % 3 === 0 ? 0 : 1;
    const core = encoded.slice(skip, encoded.length - drop);
    if (core.length < MIN_BASE64_CORE) continue;
    forms.push(core);
    if (drop) forms.push(padded.slice(skip), encoded.slice(skip));
  }
  return forms.flatMap((form) => [form, form.replace(/\+/g, "-").replace(/\//g, "_")]);
}
