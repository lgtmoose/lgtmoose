import { sanitize } from "./text.js";

/** What a redacted value is replaced with. */
export const REDACTED = "[REDACTED]";

/**
 * Values this long or longer are redacted wherever they appear, even inside other text. Shorter
 * ones are redacted only as a whole token, so a value such as `on` doesn't blank out "button".
 */
export const MIN_SUBSTRING_LENGTH = 6;

/** Base64 of a value is only matched when at least this many characters of it are fixed. */
const MIN_BASE64_CORE = 8;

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
  /** The merged ranges of `text` that hold a value. */
  ranges: (value: string) => Range[];
  /**
   * The longest stretch of text one value can take up in any form it's matched in (percent
   * encoding can make a value up to 9 times longer). A buffer that keeps this much text past a cut
   * can always tell whether a value runs across the cut.
   */
  readonly maxMatchLength: number;
  /** A template tag that redacts each interpolated string (numbers are left as they are). */
  tag: (strings: TemplateStringsArray, ...values: unknown[]) => string;
}

// A token character. A short value is redacted only where it isn't next to one of these.
const TOKEN = "A-Za-z0-9_";

/**
 * Builds a redactor for these values. Each value is matched:
 *
 * - as it is, and JSON-escaped;
 * - percent-encoded, with `+` for a space or not, fully or partly (the text is decoded and
 *   matched, then the matching stretch of the original is replaced);
 * - with `\uXXXX` or `\xXX` escapes for any of its characters (decoded the same way);
 * - base64-encoded, standard or URL-safe, at any alignment inside longer base64 text;
 * - for a multi-line value (a PEM key), line by line.
 *
 * Values shorter than 6 characters are matched only as a whole token, and only as they are or
 * once decoded. What isn't covered: other encodings (hex, HTML entities, compression), a value
 * an app deliberately transforms, and text inside images (screenshots).
 */
export function createRedactor(values: Iterable<string>): Redactor {
  const long = new Set<string>();
  const short = new Set<string>();
  let longest = 0;
  for (const value of values) {
    if (value.trim() === "") continue;
    longest = Math.max(longest, value.length);
    const forms = [value, JSON.stringify(value).slice(1, -1)];
    if (value.includes("\n")) {
      forms.push(
        ...value.split(/\r?\n/).filter((line) => line.trim().length >= MIN_SUBSTRING_LENGTH),
      );
    }
    for (const form of forms) {
      if (form.trim() === "") continue;
      (form.length >= MIN_SUBSTRING_LENGTH ? long : short).add(form);
    }
    if (value.length >= MIN_SUBSTRING_LENGTH) for (const core of base64Cores(value)) long.add(core);
  }
  // Longest first, so a value that contains another is matched whole.
  const byLength = (a: string, b: string) => b.length - a.length;
  const parts = [
    ...[...long].sort(byLength).map(escapeRegExp),
    ...[...short].sort(byLength).map((v) => `(?<![${TOKEN}])${escapeRegExp(v)}(?![${TOKEN}])`),
  ];
  const pattern = parts.length > 0 ? new RegExp(parts.join("|"), "g") : undefined;

  const ranges = (text: string): Range[] => {
    if (!pattern || text === "") return [];
    const found: Range[] = [];
    for (const view of views(text)) {
      for (const [start, end] of matches(pattern, view.text)) {
        found.push(view.map ? [view.map[start]![0], view.map[end - 1]![1]] : [start, end]);
      }
    }
    return merge(found);
  };
  const text = (value: string) => applyRanges(value, ranges(value));
  return {
    text,
    clean: (value) => text(sanitize(text(value))),
    ranges,
    maxMatchLength: longest * 9 + 16,
    tag: (strings, ...values) =>
      strings.reduce((out, part, i) => {
        if (i >= values.length) return out + part;
        const value = values[i];
        return out + part + (typeof value === "string" ? text(value) : String(value));
      }, ""),
  };
}

/** Replaces each range of `text` with `[REDACTED]`. The ranges must be merged and sorted. */
export function applyRanges(text: string, ranges: readonly Range[]): string {
  if (ranges.length === 0) return text;
  let out = "";
  let at = 0;
  for (const [start, end] of ranges) {
    out += text.slice(at, start) + REDACTED;
    at = end;
  }
  return out + text.slice(at);
}

/** Every match, overlapping ones included: after a match, the search resumes one character on. */
function matches(pattern: RegExp, text: string): Range[] {
  const found: Range[] = [];
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    found.push([match.index, match.index + match[0].length]);
    pattern.lastIndex = match.index + 1;
  }
  return found;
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

/** The text as it is, and decoded in each way a value might be encoded inside it. */
function views(text: string): View[] {
  const out: View[] = [{ text }];
  if (/%[0-9A-Fa-f]{2}/.test(text) || text.includes("+")) {
    out.push(percentDecoded(text, false), percentDecoded(text, true));
  }
  if (/\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2})/.test(text)) out.push(unescaped(text));
  return out;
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

/** Decodes `\uXXXX` and `\xXX` escapes. */
function unescaped(text: string): View {
  let decoded = "";
  const map: Range[] = [];
  const escape = /\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2}))/y;
  let i = 0;
  while (i < text.length) {
    escape.lastIndex = i;
    const match = text[i] === "\\" ? escape.exec(text) : null;
    if (match) {
      decoded += String.fromCharCode(parseInt(match[1] ?? match[2]!, 16));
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
 * of the three alignments it can have inside longer base64 text, in both alphabets.
 */
function base64Cores(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  // The whole value's own base64, padding and all, so nothing of it is left beside a match.
  const whole = bytes.toString("base64");
  const cores: string[] = [whole, whole.replace(/\+/g, "-").replace(/\//g, "_")];
  for (const offset of [0, 1, 2]) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes])
      .toString("base64")
      .replace(/=+$/, "");
    // Characters that mix in the padding bytes before, or whatever follows after.
    const skip = [0, 2, 3][offset]!;
    const drop = (offset + bytes.length) % 3 === 0 ? 0 : 1;
    const core = encoded.slice(skip, encoded.length - drop);
    if (core.length < MIN_BASE64_CORE) continue;
    cores.push(core, core.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return cores;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
