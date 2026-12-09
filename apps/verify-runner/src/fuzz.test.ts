// Redaction under random values, encodings, filler, caps and chunking, with fixed seeds so a
// failure reproduces. Each case writes one or more env values, each in an encoding the README
// says is covered, into filler, and checks that no stretch of 8 characters of a value shows in
// what the runner would write: `clean`, `cleanCut` at a random cap, and the app's output written
// in random chunks under a random cap. Values can contain each other, and short values (which
// are matched only as whole tokens) sit inside long ones, as `5432` does in a database URL. A
// short value of 3 characters or more written as a token of its own must not show as one.
// Values can be Cyrillic, CJK or emoji, and every split and encoding keeps surrogate pairs
// whole. Some cases are megabytes long, so the app's output drops bytes between its two ends,
// with values placed where each end's window stops and where the bytes were dropped.
import { describe, expect, it } from "vitest";
import { OutputBuffer, outputEndBytes } from "./process.js";
import { createRedactor } from "./redact.js";
import { sanitize } from "./text.js";

/** A small, fast PRNG (mulberry32): the same seed gives the same cases. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BACKSLASH = String.fromCharCode(92);
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(7);
const ZWSP = String.fromCodePoint(0x200b);
const SOFT_HYPHEN = String.fromCodePoint(0xad);
const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SPECIAL = "-_/:@.+=";
const CYRILLIC = "абвгдежзийклмнопрстуфхцчшщэюя";
const CJK = "中文字密码钥匙数据库服务器令牌";
const EMOJI = ["😀", "🔑", "🚀", "🧪", "🌍"];

/** A string's characters, surrogate pairs kept whole. */
const chars = (text: string) => Array.from(text);

// A surrogate pair is written as two `\uXXXX` escapes, as JSON writes it.
const escapeAll = (text: string) =>
  text
    .split("")
    .map((c) => `${BACKSLASH}u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");
const jsonEscaped = (text: string) => JSON.stringify(text).slice(1, -1);
const base64 = (text: string) => Buffer.from(text).toString("base64").replace(/=+$/, "");
/** Base64 wrapped at `width` columns, after `prefix` bytes so the value's part crosses a break. */
const wrapped = (text: string, prefix: number, width: number) =>
  Buffer.from(`${"p".repeat(prefix)}${text}`)
    .toString("base64")
    .match(new RegExp(`.{1,${width}}`, "g"))!
    .join("\n");

/** The encodings, each one the README says is covered. `long`: only for 6+ characters. */
const ENCODINGS: {
  name: string;
  long?: boolean;
  encode: (v: string, pick: () => number) => string;
}[] = [
  { name: "as it is", encode: (v) => v },
  { name: "encodeURIComponent", encode: (v) => encodeURIComponent(v) },
  { name: "encodeURI", encode: (v) => encodeURI(v) },
  { name: "form", encode: (v) => encodeURIComponent(v).replace(/%20/g, "+") },
  { name: "JSON-escaped", encode: (v) => jsonEscaped(v) },
  { name: "base64", long: true, encode: (v) => base64(v) },
  {
    name: "base64url",
    long: true,
    encode: (v) => base64(v).replace(/\+/g, "-").replace(/\//g, "_"),
  },
  { name: "every character escaped", long: true, encode: (v) => escapeAll(v) },
  {
    name: "percent-encoded twice",
    long: true,
    encode: (v) => encodeURIComponent(encodeURIComponent(v)),
  },
  {
    name: "escaped, then JSON-escaped",
    long: true,
    encode: (v) => jsonEscaped(escapeAll(v)),
  },
  {
    name: "escaped, then percent-encoded",
    long: true,
    encode: (v) => encodeURIComponent(escapeAll(v)),
  },
  {
    name: "partly percent-encoded",
    long: true,
    encode: (v, pick) => {
      const at = Math.floor(pick() * chars(v).length);
      const head = Array.from(Buffer.from(chars(v).slice(0, at).join("")))
        .map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`)
        .join("");
      return head + chars(v).slice(at).join("");
    },
  },
  { name: "split by a zero-width space", long: true, encode: (v, pick) => split(v, ZWSP, pick) },
  { name: "split by a soft hyphen", long: true, encode: (v, pick) => split(v, SOFT_HYPHEN, pick) },
  {
    name: "split by a colour escape",
    long: true,
    encode: (v, pick) => split(v, `${ESC}[3${Math.floor(pick() * 8)}m`, pick),
  },
  { name: "after an escape's introducer", encode: (v) => `${ESC}[${v}` },
  { name: "in colour", encode: (v) => `${ESC}[1;31m${v}${ESC}[0m` },
  {
    name: "split by an OSC 8 hyperlink",
    long: true,
    encode: (v, pick) => {
      const end = pick() < 0.5 ? BEL : `${ESC}\\`;
      return `${split(v, `${ESC}]8;;http://example.invalid/${Math.floor(pick() * 1e6)}${end}`, pick)}${ESC}]8;;${end}`;
    },
  },
  {
    name: "Basic credentials",
    long: true,
    encode: (v, pick) => base64(`${"user".slice(0, 1 + Math.floor(pick() * 4))}:${v}`),
  },
  {
    name: "base64 wrapped at 76 or 64 columns",
    long: true,
    // As the tools print it: on lines of its own, or after a label on the first line.
    encode: (v, pick) =>
      `${pick() < 0.5 ? "\n" : " token: "}${wrapped(v, 50 + Math.floor(pick() * 30), pick() < 0.5 ? 76 : 64)}\n`,
  },
  { name: "with CRLF around it", encode: (v) => `\r\n${v}\r\n` },
];

/** `value` with `by` put between two of its characters, never inside a surrogate pair. */
function split(value: string, by: string, pick: () => number): string {
  const list = chars(value);
  const at = 1 + Math.floor(pick() * (list.length - 1));
  return list.slice(0, at).join("") + by + list.slice(at).join("");
}

/** Filler that can't hold 8 characters of a value: vowels, spaces and punctuation. */
function filler(pick: () => number, length: number): string {
  const chars = "aeiou aeiou.,;~\n";
  let out = "";
  for (let i = 0; i < length; i++) out += chars[Math.floor(pick() * chars.length)]!;
  return out;
}

function makeValues(pick: () => number): string[] {
  // Most values are ASCII; some mix in Cyrillic, CJK or emoji.
  const script = pick();
  const scripts = [CYRILLIC, CJK, EMOJI.join("")];
  const extra = script < 0.7 ? [] : chars(scripts[Math.floor((script - 0.7) * 10)] ?? CJK);
  const word = (length: number, special: boolean) => {
    let out = "";
    for (let i = 0; i < length; i++) {
      const roll = pick();
      if (special && roll < 0.15) out += SPECIAL[Math.floor(pick() * SPECIAL.length)]!;
      else if (extra.length > 0 && roll < 0.6) out += extra[Math.floor(pick() * extra.length)]!;
      else out += ALPHANUMERIC[Math.floor(pick() * ALPHANUMERIC.length)]!;
    }
    return out;
  };
  const values = [word(8 + Math.floor(pick() * 32), true)];
  // A value inside another: a short token (a port, a flag) or a long prefix (a key id).
  const outer = chars(values[0]!);
  const roll = pick();
  if (roll < 0.35) {
    const length = 1 + Math.floor(pick() * 5);
    const at = Math.floor(pick() * (outer.length - length));
    values.push(outer.slice(at, at + length).join(""));
  } else if (roll < 0.6) {
    values.push(outer.slice(0, 6 + Math.floor(pick() * (outer.length - 6))).join(""));
  } else if (roll < 0.8) {
    values.push(word(8 + Math.floor(pick() * 20), false));
  }
  if (pick() < 0.4) values.push(word(3 + Math.floor(pick() * 3), false));
  if (pick() < 0.2) values.push(word(1 + Math.floor(pick() * 2), false));
  return values;
}

/**
 * Each run of base64 (either alphabet, its lines joined across LF and CRLF), decoded at each of
 * the four alignments it can start at, so a value's base64 anywhere inside it decodes whole.
 */
function base64Decoded(text: string): string[] {
  const out: string[] = [];
  for (const [found] of text.matchAll(/[A-Za-z0-9+/_-]+(?:\r?\n[A-Za-z0-9+/_-]+)*/g)) {
    const run = found.replace(/\r?\n/g, "").replace(/-/g, "+").replace(/_/g, "/");
    if (run.length < 8) continue;
    for (let k = 0; k < 4; k++) out.push(Buffer.from(run.slice(k), "base64").toString("utf8"));
  }
  return out;
}

/**
 * Decodes what a reader of the output could decode: percent encoding and escapes, twice, and
 * base64 (see `base64Decoded`), as it is or once percent-decoded.
 */
function decodedForms(text: string): string[] {
  const percent = (t: string) =>
    t.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  const unescape = (t: string) =>
    t.replace(/\\u([0-9A-Fa-f]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const once = [text, percent(text), unescape(text), unescape(percent(text))];
  return [
    ...once,
    ...once.map((t) => unescape(percent(unescape(percent(t))))),
    ...base64Decoded(text),
    ...base64Decoded(percent(text)),
  ].map((t) => sanitize(t));
}

const isTokenChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);

/**
 * What of a value shows in `out`: a stretch of 8 characters of a value of 6 code units or more,
 * or a short value of 3 or more as a token of its own. A short value right beside a marker
 * (`[REDACTED]abc`) isn't counted: it was beside a long value, not a token (README). Nor is one
 * at a cut, where the rest of its word was cut off.
 */
function leak(out: string, values: string[]): string | undefined {
  const forms = decodedForms(out);
  for (const value of values) {
    if (value.length < 6) continue;
    const list = chars(value);
    const width = Math.min(8, list.length);
    for (let i = 0; i + width <= list.length; i++) {
      const part = list.slice(i, i + width).join("");
      if (forms.some((form) => form.includes(part))) return part;
    }
  }
  for (const value of values) {
    if (value.length >= 6 || value.length < 3) continue;
    for (const form of forms) {
      for (let at = form.indexOf(value); at !== -1; at = form.indexOf(value, at + 1)) {
        const before = form[at - 1];
        const after = form[at + value.length];
        if (isTokenChar(before) || isTokenChar(after)) continue;
        if (before === "]" || after === "[") continue;
        // A cut (`…`, or the line that counts dropped bytes) can end a word on a short value.
        if (after === "…" || form.startsWith("\n[... ", at + value.length)) continue;
        if (form.slice(0, at).endsWith(" ...]\n")) continue;
        return value;
      }
    }
  }
  return undefined;
}

/**
 * One value, in a random encoding. A short value is sometimes written as a token of its own, so
 * `leak` can check that it doesn't show as one.
 */
function written(values: string[], pick: () => number): string {
  const value = values[Math.floor(pick() * values.length)]!;
  const usable = ENCODINGS.filter((e) => !e.long || value.length >= 6);
  const encoded = usable[Math.floor(pick() * usable.length)]!.encode(value, pick);
  return value.length < 6 && pick() < 0.5 ? ` ${encoded} ` : encoded;
}

/** Writes `text` to `buffer` in chunks of 1 to `most` bytes. */
function writeInChunks(buffer: OutputBuffer, text: string, most: number, pick: () => number) {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length;) {
    const size = 1 + Math.floor(pick() * most);
    buffer.write(bytes.subarray(at, at + size));
    at += size;
  }
}

describe("redaction fuzz", () => {
  it.each([1, 7, 11, 23])(
    "leaks no part of a value (seed %i)",
    async (seed) => {
      const pick = random(seed);
      const failures: string[] = [];
      for (let n = 0; n < 1200; n++) {
        const values = makeValues(pick);
        const redactor = createRedactor(values);
        let text = filler(pick, Math.floor(pick() * 200));
        for (let k = 0; k < 1 + Math.floor(pick() * 3); k++) {
          text += written(values, pick) + filler(pick, Math.floor(pick() * 200));
        }
        const report = (where: string, out: string) => {
          const part = leak(out, values);
          if (part) failures.push(`case ${n}, ${where}: ${JSON.stringify({ values, text, part })}`);
        };
        report("clean", redactor.clean(text));
        report("cleanCut", redactor.cleanCut(text, 1 + Math.floor(pick() * text.length)));
        const buffer = new OutputBuffer(64 + Math.floor(pick() * 512), redactor);
        writeInChunks(buffer, text, 64, pick);
        report("output", await buffer.text());
      }
      expect(failures.slice(0, 5)).toEqual([]);
    },
    120_000,
  );

  // Megabytes of output, so bytes are dropped between the two ends: values sit where each end's
  // first window stops (within its first tens of kilobytes), around where the head stops keeping
  // bytes, around where the tail starts, and at the very end.
  it.each([3, 5])(
    "leaks no part of a value when output is dropped (seed %i)",
    async (seed) => {
      const pick = random(seed);
      const failures: string[] = [];
      // Filler made once and cut to length, so a case of megabytes is quick to build.
      const pad = filler(pick, 3 * 1024 * 1024);
      for (let n = 0; n < 30; n++) {
        const values = makeValues(pick);
        const redactor = createRedactor(values);
        const cap = 64 + Math.floor(pick() * 512);
        const keep = outputEndBytes(cap, redactor);
        const length = 2 * keep + Math.floor(pick() * 256 * 1024);
        // Where values go, in bytes from the start: near each place a cut can fall.
        const near = (at: number, spread: number) =>
          Math.max(0, Math.min(length, Math.floor(at + (pick() * 2 - 1) * spread)));
        const spots = [
          near(0, 40_000),
          near(keep, 20_000),
          near(length - keep, 20_000),
          near(length, 40_000),
          near(length * pick(), 1),
        ].sort((a, b) => a - b);
        let text = "";
        let at = 0;
        for (const spot of spots) {
          if (spot > at) text += pad.slice(at % 1024, (at % 1024) + (spot - at));
          const part = written(values, pick);
          text += part;
          at = Math.max(spot, at) + Buffer.byteLength(part);
        }
        text += pad.slice(0, Math.max(0, length - at));
        const buffer = new OutputBuffer(cap, redactor);
        writeInChunks(buffer, text, 64 * 1024, pick);
        const out = await buffer.text();
        if (!out.includes("bytes dropped")) failures.push(`case ${n}: nothing was dropped`);
        const part = leak(out, values);
        if (part) failures.push(`case ${n}: ${JSON.stringify({ values, part, cap })}`);
      }
      expect(failures.slice(0, 5)).toEqual([]);
    },
    240_000,
  );
});
