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

/**
 * The most characters `cleanCut` reads while stripping leaves too little text. Past it, the cut
 * stays clear of the end of what was read, so the text can come out shorter than asked.
 */
export const MAX_CLEAN_WINDOW = 4 * 1024 * 1024;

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
   * `clean`, cut to `max` characters. Only the first `max + maxMatchLength` characters are read
   * (more while stripping leaves less than that, up to `MAX_CLEAN_WINDOW`), so a huge page text
   * costs no more than a short one, and a value running across the cut is still replaced whole.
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
   * The longest stretch of text one value can take up in any form it's matched in, through every
   * decoded view (see `views`). A buffer that keeps this much text past a cut can always tell
   * whether a value runs across the cut.
   */
  readonly maxMatchLength: number;
  /**
   * How much redacted, stripped text the part of a value before the end of the text read can take
   * up, in UTF-8 bytes. Text kept this far from where reading stopped never holds part of a value
   * that ran past it.
   */
  readonly edgeBytes: number;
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
 * was percent-encoded and then backslash-escaped (the `%` itself escaped), a value an app
 * deliberately transforms, and text inside images (screenshots). Text escaped and then
 * percent-encoded is caught: percent decoding comes first.
 *
 * Matching is a plain multi-string search, not a regular expression, so no value, however long,
 * can make building the redactor fail, and no error can quote a value.
 */
export function createRedactor(values: Iterable<string>): Redactor {
  const long = new Set<string>();
  const short = new Set<string>();
  for (const value of values) {
    if (value.trim() === "") continue;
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
        found.push(view.map ? [view.map.starts[start]!, view.map.ends[end - 1]!] : [start, end]);
      }
    }
    return merge(found);
  };
  const text = (value: string) => applyRanges(value, ranges(value));
  // Redacted, stripped, then matched again: the ranges of the second pass are on the stripped
  // text, so a value split by an invisible character or a terminal escape is found whole.
  const stripped = (value: string) => sanitize(text(value));
  const clean = (value: string) => text(stripped(value));
  const forms = [...long, ...short];
  const maxMatchLength = Math.max(0, ...forms.map(matchSpan));
  // A match takes at least as many characters as the shortest form, and becomes the 10-character
  // marker; any other character stays one character, of at most 3 bytes.
  const growth =
    forms.length === 0 ? 1 : Math.ceil(REDACTED.length / Math.min(...forms.map((f) => f.length)));
  const edgeBytes = maxMatchLength * Math.max(3, growth);
  const edgeChars = maxMatchLength * Math.max(1, growth);
  // On text already redacted once: the values left, and the markers, which a cut mustn't split.
  const cutRanges = (value: string) => merge([...ranges(value), ...markerRanges(value)]);
  return {
    text,
    clean,
    cleanCut: (value, max) => {
      if (value.length <= max) return clean(value);
      // Only the start is read: the cap plus the longest match, after stripping. The window grows
      // while stripping leaves less than that (a page full of invisible characters), up to
      // MAX_CLEAN_WINDOW characters.
      const need = max + maxMatchLength;
      let size = need;
      let pre = stripped(value.slice(0, size));
      while (pre.length < need && size < value.length && size < MAX_CLEAN_WINDOW) {
        size = Math.min(MAX_CLEAN_WINDOW, size * 2);
        pre = stripped(value.slice(0, size));
      }
      const whole = size >= value.length;
      const found = cutRanges(pre);
      if (whole && pre.length <= max) return applyRanges(pre, found);
      // Where reading stopped short, the end of `pre` can hold the start of a value no form
      // matches any more, so the cut stays clear of it.
      const at = whole ? max : Math.min(max, Math.max(0, pre.length - edgeChars));
      const kept = applyRanges(pre.slice(0, cutOutside(found, at)), found);
      // A value at the cut is replaced whole, so the text can run a marker's length past `max`.
      return kept.length > max + REDACTED.length ? cut(kept, max) : `${kept}…`;
    },
    ranges,
    cutRanges,
    maxMatchLength,
    edgeBytes,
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

/**
 * The most characters of text a match of `form` can stand for, in any view. A character of a view
 * stands for at most 18 of the text: a `\uXXXX` escape (6), each of whose characters is
 * percent-encoded (3 each). A percent-decoded character stands for at most 12 (4 UTF-8 bytes). A
 * space of a collapsed view stands for a run of up to 8 whitespace characters, each up to 18.
 */
function matchSpan(form: string): number {
  let spaces = 0;
  for (let i = 0; i < form.length; i++) if (form.charCodeAt(i) === 32) spaces++;
  return 18 * form.length + (144 - 18) * spaces;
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

/** Where each character of a view comes from in the original: [starts[i], ends[i]). */
interface ViewMap {
  starts: Int32Array;
  ends: Int32Array;
}

/**
 * A decoded view of text, with each decoded character's range in the original. The ranges are
 * typed arrays, 8 bytes a character, so a view of megabytes of text stays a few times its size.
 */
interface View {
  text: string;
  map?: ViewMap;
}

/** Builds a view's text and map one character at a time. */
class ViewBuilder {
  private parts: string[] = [];
  private starts: Int32Array;
  private ends: Int32Array;
  private length = 0;

  constructor(capacity: number) {
    this.starts = new Int32Array(Math.max(16, capacity));
    this.ends = new Int32Array(Math.max(16, capacity));
  }

  push(chars: string, start: number, end: number): void {
    this.parts.push(chars);
    for (let k = 0; k < chars.length; k++) {
      if (this.length === this.starts.length) this.grow();
      this.starts[this.length] = start;
      this.ends[this.length] = end;
      this.length++;
    }
  }

  /** Copies `text[from, to)` as it is: each character from its own position. */
  copy(text: string, from: number, to: number): void {
    if (to <= from) return;
    this.parts.push(text.slice(from, to));
    while (this.length + (to - from) > this.starts.length) this.grow();
    for (let at = from; at < to; at++) {
      this.starts[this.length] = at;
      this.ends[this.length] = at + 1;
      this.length++;
    }
  }

  view(): View {
    return {
      text: this.parts.join(""),
      map: {
        starts: this.starts.subarray(0, this.length),
        ends: this.ends.subarray(0, this.length),
      },
    };
  }

  private grow(): void {
    const starts = new Int32Array(this.starts.length * 2);
    const ends = new Int32Array(this.ends.length * 2);
    starts.set(this.starts);
    ends.set(this.ends);
    this.starts = starts;
    this.ends = ends;
  }
}

const PERCENT = /%[0-9A-Fa-f]{2}/;
const ESCAPED = /\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|[\\/"'bfnrt])/;

/**
 * The text as it is, and decoded in each way a value might be encoded inside it: percent
 * decoding (with `+` as a space or not), backslash unescaping, and both, percent first; and each
 * of those with every run of whitespace as one space. Made one at a time, so only a few are held
 * at once.
 */
function* views(text: string): Generator<View> {
  yield* withDerived({ text });
  if (PERCENT.test(text) || text.includes("+")) {
    yield* withDerived(percentDecoded(text, false));
    if (text.includes("+")) yield* withDerived(percentDecoded(text, true));
  }
}

/** A view, unescaped, and both with their whitespace collapsed, where they have any to change. */
function* withDerived(base: View): Generator<View> {
  yield base;
  const escaped = ESCAPED.test(base.text) ? through(unescaped(base.text), base) : undefined;
  if (escaped) yield escaped;
  for (const view of [base, escaped]) {
    if (view && LOOSE_WHITESPACE.test(view.text)) yield through(collapsedView(view.text), view);
  }
}

/** A view of `outer`'s text, mapped through `outer` into the original. */
function through(inner: View, outer: View): View {
  if (!outer.map) return inner;
  const { starts, ends } = inner.map!;
  const mapped = { starts: new Int32Array(starts.length), ends: new Int32Array(ends.length) };
  for (let i = 0; i < starts.length; i++) {
    mapped.starts[i] = outer.map.starts[starts[i]!]!;
    mapped.ends[i] = outer.map.ends[ends[i]! - 1]!;
  }
  return { text: inner.text, map: mapped };
}

/** Whitespace other than a single space: a tab, a newline, or a run of several. */
const LOOSE_WHITESPACE = /[^\S ]|\s{2,}/;

/**
 * The text with each run of whitespace as one space. A run counts up to 8 characters, the bound
 * `matchSpan` assumes.
 */
function collapsedView(text: string): View {
  const out = new ViewBuilder(text.length);
  const run = /\s{1,8}/g;
  let i = 0;
  for (let match = run.exec(text); match; match = run.exec(text)) {
    out.copy(text, i, match.index);
    out.push(" ", match.index, match.index + match[0].length);
    i = match.index + match[0].length;
  }
  out.copy(text, i, text.length);
  return out.view();
}

const HEX2 = /^[0-9A-Fa-f]{2}$/;

/** Decodes %XX runs as UTF-8 (and `+` as a space when asked), one character at a time. */
function percentDecoded(text: string, plusIsSpace: boolean): View {
  const out = new ViewBuilder(text.length);
  const special = plusIsSpace ? /[%+]/g : /%/g;
  let i = 0;
  while (i < text.length) {
    // Characters up to the next `%` (or `+`) stand for themselves.
    special.lastIndex = i;
    const next = special.exec(text)?.index ?? text.length;
    if (next > i) {
      out.copy(text, i, next);
      i = next;
      continue;
    }
    if (text[i] === "%" && HEX2.test(text.slice(i + 1, i + 3))) {
      const lead = parseInt(text.slice(i + 1, i + 3), 16);
      const length = utf8Length(lead);
      const bytes: number[] = [];
      let j = i;
      while (bytes.length < length && text[j] === "%" && HEX2.test(text.slice(j + 1, j + 3))) {
        bytes.push(parseInt(text.slice(j + 1, j + 3), 16));
        j += 3;
      }
      out.push(Buffer.from(bytes).toString("utf8"), i, j);
      i = j;
    } else if (plusIsSpace && text[i] === "+") {
      out.push(" ", i, i + 1);
      i += 1;
    } else {
      out.push(text[i]!, i, i + 1);
      i += 1;
    }
  }
  return out.view();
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
  const out = new ViewBuilder(text.length);
  const escape = /\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|([\\/"'bfnrt]))/y;
  let i = 0;
  while (i < text.length) {
    // Characters up to the next backslash stand for themselves.
    const next = text.indexOf("\\", i);
    const stop = next === -1 ? text.length : next;
    if (stop > i) {
      out.copy(text, i, stop);
      i = stop;
      continue;
    }
    escape.lastIndex = i;
    const match = text[i] === "\\" ? escape.exec(text) : null;
    if (match) {
      const single = match[3];
      const char =
        single === undefined
          ? String.fromCharCode(parseInt(match[1] ?? match[2]!, 16))
          : (SINGLE_ESCAPES[single] ?? single);
      out.push(char, i, i + match[0].length);
      i += match[0].length;
    } else {
      out.push(text[i]!, i, i + 1);
      i += 1;
    }
  }
  return out.view();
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
