import { INTRODUCERS, STRIPPED, dropDanglingEscape, sanitize, strippedTo } from "./text.js";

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
 * The most characters `cleanCut` reads. Past it, the cut stays clear of the end of what was read,
 * so the text can come out shorter than asked.
 */
export const MAX_CLEAN_WINDOW = 4 * 1024 * 1024;

/** Long forms longer than this are compared by hash, so a long run of one character is linear. */
const HASHED_FORM_LENGTH = 32;

/** A half-open range of character positions, [start, end). */
export type Range = [number, number];

/** Replaces environment values in text. */
export interface Redactor {
  /** The text with every value, in every form below, replaced by `[REDACTED]`. */
  text: (value: string) => string;
  /**
   * For untrusted text: redacted, then searched again with escapes, controls and invisible
   * characters taken out (see `sanitize`), and with only escapes' introducers taken out, so a
   * value split by an invisible character, or by an escape that took one of its characters, is
   * caught too. Then stripped, the markers kept whole.
   */
  clean: (value: string) => string;
  /**
   * `clean`, cut to at most `max` characters (plus the `…` that marks a cut), never through a
   * `[REDACTED]` marker. Only the first `max + edgeChars` characters are read, more while
   * stripping leaves less than that, up to `MAX_CLEAN_WINDOW`; so a huge page text costs no more
   * than a short one, and a value running across the cut is still replaced whole. With
   * `complete: false`, `value` is only the start of the text.
   */
  cleanCut: (value: string, max: number, options?: { complete?: boolean }) => string;
  /** The merged ranges of `text` that hold a value. */
  ranges: (value: string) => Range[];
  /**
   * The longest stretch of text one value can take up in any form it's matched in, through every
   * decoded view (see `views`). A buffer that keeps this much text past a cut can always tell
   * whether a value runs across the cut.
   */
  readonly maxMatchLength: number;
  /**
   * How much cleaned text the part of a value before the end of the text read can take up, in
   * UTF-8 bytes (`edgeBytes`) and in characters (`edgeChars`). Text kept this far from where
   * reading stopped never holds part of a value that ran past it.
   */
  readonly edgeBytes: number;
  readonly edgeChars: number;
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
 *   also after percent decoding, so a value with both kinds mixed is caught; escaped twice (JSON
 *   inside JSON, `\\u00e9` as Python's `ensure_ascii` writes it twice);
 * - percent-encoded twice (`encodeURIComponent` of a URL that holds it, as `next=` and
 *   `return_to=` parameters do);
 * - base64-encoded, standard or URL-safe, at any alignment inside longer base64 text;
 * - for a multi-line value (a PEM key), line by line;
 * - trimmed, and with each run of whitespace inside it as any run of whitespace, so a value that
 *   an app trims, or that a page's text collapses (a tab shown as a space), is still matched. The
 *   trimmed value's base64 is matched too.
 *
 * Values shorter than 6 characters are matched only as a whole token, and only as they are or
 * once decoded. What isn't covered: other encodings (hex, HTML entities, compression), text that
 * was percent-encoded and then backslash-escaped (the `%` itself escaped), escapes and percent
 * encoding nested deeper than above, a value an app deliberately transforms, and text inside
 * images (screenshots). Text escaped and then percent-encoded is caught: percent decoding comes
 * first.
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
  // The ranges of `view`'s text that hold a value, mapped back into the text it was made from.
  const rangesThrough = (view: View, into: Range[]) => {
    for (const [start, end] of ranges(view.text)) {
      into.push([view.map!.starts[start]!, view.map!.ends[end - 1]!]);
    }
  };
  const clean = (value: string) => {
    const marked = text(value);
    // Searched again where stripping would change the text: with everything stripped, and with
    // only escapes' introducers taken out. Matches map back into `marked`, then it's stripped
    // around the markers, so an escape before a marker can't eat into it.
    if (!hasStripped(marked)) return marked;
    const found: Range[] = [];
    rangesThrough(strippedView(marked, STRIPPED), found);
    if (HAS_INTRODUCER.test(marked)) rangesThrough(strippedView(marked, INTRODUCERS), found);
    return sanitizeAround(found.length === 0 ? marked : applyRanges(marked, merge(found)));
  };
  const forms = [...long, ...short];
  const maxMatchLength = Math.max(0, ...forms.map(matchSpan));
  // Part of a value cut off by the end of what was read spans at most `maxMatchLength` characters
  // of the text, and less once cleaned, except where markers replaced values inside it. Matches
  // next to each other merge into one marker, so each marker stands for at least one character
  // more than the shortest form; any other character stays one character, of at most 3 bytes.
  const shortest = forms.length === 0 ? 1 : Math.min(...forms.map((f) => f.length));
  const markers = Math.floor(maxMatchLength / (shortest + 1)) + 1;
  const edgeChars = maxMatchLength + REDACTED.length * markers;
  const edgeBytes = 3 * maxMatchLength + REDACTED.length * markers;
  return {
    text,
    clean,
    cleanCut: (value, max, options = {}) => {
      // Only the start is read: the cap plus the edge margin, once cleaned. The window grows
      // while stripping leaves less than that (a page full of invisible characters), up to
      // MAX_CLEAN_WINDOW characters.
      const need = max + edgeChars;
      let size = Math.min(value.length, need, MAX_CLEAN_WINDOW);
      let cleaned = clean(value.slice(0, size));
      while (cleaned.length < need && size < value.length && size < MAX_CLEAN_WINDOW) {
        size = Math.min(value.length, MAX_CLEAN_WINDOW, size * 2);
        cleaned = clean(value.slice(0, size));
      }
      const whole = size >= value.length && options.complete !== false;
      if (whole && cleaned.length <= max) return cleaned;
      // Where reading stopped short, the end of `cleaned` can hold the start of a value no form
      // matches any more, so the cut stays clear of it.
      const at = whole ? max : Math.min(max, Math.max(0, cleaned.length - edgeChars));
      return `${cleaned.slice(0, cutBefore(markerRanges(cleaned), cleaned, at))}…`;
    },
    ranges,
    maxMatchLength,
    edgeBytes,
    edgeChars,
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
 * Where to cut `text` at or before `at`: before any range that holds `at`, and never between the
 * two halves of a surrogate pair.
 */
export function cutBefore(ranges: readonly Range[], text: string, at: number): number {
  for (const [start, end] of ranges) if (start < at && at < end) return start;
  const code = text.charCodeAt(at - 1);
  return at > 0 && code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

/** A pattern for whether text holds anything `sanitize` would change. */
const ANY_STRIPPED = new RegExp(STRIPPED.source, "u");
const hasStripped = (text: string) => ANY_STRIPPED.test(text);
// oxlint-disable-next-line no-control-regex -- ESC and CSI start a terminal escape.
const HAS_INTRODUCER = /[\x1B\x9B]/;

/** `sanitize`, with each `[REDACTED]` marker kept whole: an escape before one can't eat into it. */
function sanitizeAround(text: string): string {
  if (!text.includes(REDACTED)) return sanitize(text);
  const parts = text.split(REDACTED);
  // An escape cut short just before a marker took the value's first character: it goes too, so
  // its introducer doesn't stay behind as a stray `[`.
  return parts
    .map((part, index) => sanitize(index < parts.length - 1 ? dropDanglingEscape(part) : part))
    .join(REDACTED);
}

/** The text with what `pattern` matches taken out (a carriage return kept as a newline). */
function strippedView(text: string, pattern: RegExp): View {
  const out = new ViewBuilder(text.length);
  const find = new RegExp(pattern.source, pattern.flags);
  let at = 0;
  for (let match = find.exec(text); match; match = find.exec(text)) {
    out.copy(text, at, match.index);
    const kept = strippedTo(match[0]);
    if (kept) out.push(kept, match.index, match.index + match[0].length);
    at = match.index + match[0].length;
  }
  out.copy(text, at, text.length);
  return out.view();
}

/**
 * The most characters of text a match of `form` can stand for, in any view (see `views`). A
 * character of a view stands for at most 36 of the text: a `\uXXXX` escape whose characters are
 * escaped again (6 times 6), or 4 UTF-8 bytes percent-encoded twice with every character of the
 * inner encoding encoded (4 times 9). A space of a collapsed view stands for a run of up to 8
 * whitespace characters, each up to 36.
 */
function matchSpan(form: string): number {
  let spaces = 0;
  for (let i = 0; i < form.length; i++) if (form.charCodeAt(i) === 32) spaces++;
  return 36 * form.length + (288 - 36) * spaces;
}

/** Where `[REDACTED]` already stands in text. */
export function markerRanges(text: string): Range[] {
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
 * by their first few characters and then compared whole; short forms only as a whole token. A
 * form longer than HASHED_FORM_LENGTH is compared by a hash of the text's prefixes, so each
 * comparison takes constant time and a long run of one character (a form of 4096 zeros in a page
 * of zeros) stays linear. Two hashes modulo primes near 2^26 make a false match about one in
 * 2^52; one would only redact more than it should.
 */
function matcher(long: Set<string>, short: Set<string>): (text: string) => Range[] {
  const anchor = MIN_SUBSTRING_LENGTH;
  const byPrefix = new Map<string, { form: string; hash?: FormHash }[]>();
  const longFirst = new Set<number>();
  for (const form of long) {
    const key = form.slice(0, anchor);
    const entry = form.length > HASHED_FORM_LENGTH ? { form, hash: formHash(form) } : { form };
    const list = byPrefix.get(key);
    if (list) list.push(entry);
    else byPrefix.set(key, [entry]);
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
    let prefixes: PrefixHashes | undefined;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (longFirst.has(c)) {
        for (const { form, hash } of byPrefix.get(text.slice(i, i + anchor)) ?? []) {
          if (i + form.length > text.length) continue;
          const same = hash
            ? (prefixes ??= prefixHashes(text)).matches(i, hash)
            : text.startsWith(form, i);
          if (same) found.push([i, i + form.length]);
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

const P1 = 67_108_859;
const P2 = 67_108_837;
const B1 = 131;
const B2 = 137;

/** Two polynomial hashes of a form, and the base to the power of its length for each. */
interface FormHash {
  length: number;
  h1: number;
  h2: number;
  pow1: number;
  pow2: number;
}

function formHash(form: string): FormHash {
  let h1 = 0;
  let h2 = 0;
  let pow1 = 1;
  let pow2 = 1;
  for (let i = 0; i < form.length; i++) {
    const c = form.charCodeAt(i);
    h1 = (h1 * B1 + c) % P1;
    h2 = (h2 * B2 + c) % P2;
    pow1 = (pow1 * B1) % P1;
    pow2 = (pow2 * B2) % P2;
  }
  return { length: form.length, h1, h2, pow1, pow2 };
}

/** The same hashes of every prefix of a text, so any stretch's hash takes constant time. */
interface PrefixHashes {
  matches: (at: number, form: FormHash) => boolean;
}

function prefixHashes(text: string): PrefixHashes {
  // Values stay below 2^26, so a product stays below 2^53 and is exact.
  const h1 = new Int32Array(text.length + 1);
  const h2 = new Int32Array(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1[i + 1] = (h1[i]! * B1 + c) % P1;
    h2[i + 1] = (h2[i]! * B2 + c) % P2;
  }
  const stretch = (h: Int32Array, p: number, pow: number, at: number, end: number) =>
    (((h[end]! - ((h[at]! * pow) % p)) % p) + p) % p;
  return {
    matches: (at, form) => {
      const end = at + form.length;
      return (
        stretch(h1, P1, form.pow1, at, end) === form.h1 &&
        stretch(h2, P2, form.pow2, at, end) === form.h2
      );
    },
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
 * decoding (with `+` as a space or not, and twice), backslash unescaping (twice for the text as it
 * is), and both, percent first; and each of those with every run of whitespace as one space. Made
 * one at a time, so only a few are held at once.
 */
function* views(text: string): Generator<View> {
  // Unescaped twice only from the text as it is: JSON inside JSON.
  yield* withDerived({ text }, 2);
  if (PERCENT.test(text) || text.includes("+")) {
    const decoded = percentDecoded(text, false);
    yield* withDerived(decoded, 1);
    // Percent-decoded twice: a URL that holds the value, itself percent-encoded.
    if (PERCENT.test(decoded.text)) {
      yield* withDerived(through(percentDecoded(decoded.text, false), decoded), 0);
    }
    if (text.includes("+")) yield* withDerived(percentDecoded(text, true), 1);
  }
}

/**
 * A view, unescaped up to `unescapes` times, and each of those with its whitespace collapsed,
 * where they have any to change.
 */
function* withDerived(base: View, unescapes: number): Generator<View> {
  yield base;
  const all = [base];
  let last = base;
  for (let n = 0; n < unescapes && ESCAPED.test(last.text); n++) {
    last = through(unescaped(last.text), last);
    all.push(last);
    yield last;
  }
  for (const view of all) {
    if (LOOSE_WHITESPACE.test(view.text)) yield through(collapsedView(view.text), view);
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
