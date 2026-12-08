// Redaction under random values, encodings, filler, caps and chunking, with fixed seeds so a
// failure reproduces. Each case writes one or more env values, each in an encoding the README
// says is covered, into filler, and checks that no stretch of 8 characters of a value shows in
// what the runner would write: `clean`, `cleanCut` at a random cap, and the app's output written
// in random chunks under a random cap. Values can contain each other, and short values (which
// are matched only as whole tokens) sit inside long ones, as `5432` does in a database URL.
import { describe, expect, it } from "vitest";
import { OutputBuffer } from "./process.js";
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
const ZWSP = String.fromCodePoint(0x200b);
const SOFT_HYPHEN = String.fromCodePoint(0xad);
const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SPECIAL = "-_/:@.+=";

const escapeAll = (text: string) =>
  text
    .split("")
    .map((c) => `${BACKSLASH}u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");
const jsonEscaped = (text: string) => JSON.stringify(text).slice(1, -1);
const base64 = (text: string) => Buffer.from(text).toString("base64").replace(/=+$/, "");

/** The 16 encodings, each one the README says is covered. `long`: only for 6+ characters. */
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
      const at = Math.floor(pick() * v.length);
      const head = Array.from(Buffer.from(v.slice(0, at)))
        .map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`)
        .join("");
      return head + v.slice(at);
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
];

function split(value: string, by: string, pick: () => number): string {
  const at = 1 + Math.floor(pick() * (value.length - 1));
  return value.slice(0, at) + by + value.slice(at);
}

/** Filler that can't hold 8 characters of a value: vowels, spaces and punctuation. */
function filler(pick: () => number, length: number): string {
  const chars = "aeiou aeiou.,;~\n";
  let out = "";
  for (let i = 0; i < length; i++) out += chars[Math.floor(pick() * chars.length)]!;
  return out;
}

function makeValues(pick: () => number): string[] {
  const word = (length: number, special: boolean) => {
    let out = "";
    for (let i = 0; i < length; i++) {
      const pool = special && pick() < 0.15 ? SPECIAL : ALPHANUMERIC;
      out += pool[Math.floor(pick() * pool.length)]!;
    }
    return out;
  };
  const values = [word(8 + Math.floor(pick() * 32), true)];
  // A value inside another: a short token (a port, a flag) or a long prefix (a key id).
  const outer = values[0]!;
  const roll = pick();
  if (roll < 0.35) {
    const length = 1 + Math.floor(pick() * 5);
    const at = Math.floor(pick() * (outer.length - length));
    values.push(outer.slice(at, at + length));
  } else if (roll < 0.6) {
    values.push(outer.slice(0, 6 + Math.floor(pick() * (outer.length - 6))));
  } else if (roll < 0.8) {
    values.push(word(8 + Math.floor(pick() * 20), false));
  }
  if (pick() < 0.3) values.push(word(1 + Math.floor(pick() * 3), false));
  return values;
}

/** Decodes what a reader of the output could decode: percent encoding and escapes, twice. */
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
  return [...once, ...once.map((t) => unescape(percent(unescape(percent(t)))))].map(sanitize);
}

/** The first stretch of 8 characters of a value (6+ characters) that shows in `out`. */
function leak(out: string, values: string[]): string | undefined {
  const forms = decodedForms(out);
  for (const value of values) {
    if (value.length < 6) continue;
    const width = Math.min(8, value.length);
    for (let i = 0; i + width <= value.length; i++) {
      const part = value.slice(i, i + width);
      if (forms.some((form) => form.includes(part))) return part;
    }
  }
  return undefined;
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
          const value = values[Math.floor(pick() * values.length)]!;
          const usable = ENCODINGS.filter((e) => !e.long || value.length >= 6);
          const encoding = usable[Math.floor(pick() * usable.length)]!;
          text += encoding.encode(value, pick) + filler(pick, Math.floor(pick() * 200));
        }
        const report = (where: string, out: string) => {
          const part = leak(out, values);
          if (part) failures.push(`case ${n}, ${where}: ${JSON.stringify({ values, text, part })}`);
        };
        report("clean", redactor.clean(text));
        report("cleanCut", redactor.cleanCut(text, 1 + Math.floor(pick() * text.length)));
        const buffer = new OutputBuffer(64 + Math.floor(pick() * 512), redactor);
        const bytes = Buffer.from(text);
        for (let at = 0; at < bytes.length;) {
          const size = 1 + Math.floor(pick() * 64);
          buffer.write(bytes.subarray(at, at + size));
          at += size;
        }
        report("output", await buffer.text());
      }
      expect(failures.slice(0, 5)).toEqual([]);
    },
    120_000,
  );
});
