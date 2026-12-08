import { INTRODUCERS, STRIPPED, danglingEscapeStart, strippedTo } from "./text.js";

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
 * The most characters `cleanCut` reads past the margin (`maxMatchLength`) while stripping leaves
 * less than the cap. Past it, what's shown can be shorter than the cap.
 */
export const MAX_CLEAN_WINDOW = 4 * 1024 * 1024;

/** Long forms longer than this are compared by hash, so a long run of one character is linear. */
const HASHED_FORM_LENGTH = 32;

/** A half-open range of character positions, [start, end). */
export type Range = [number, number];

/**
 * How a part of a text is rendered. With `most`, rendering stops once about that many characters
 * are written, from the start (or from the end, with `fromEnd`): enough to cut. The search
 * itself always covers the whole text.
 */
export interface RenderOptions {
  most?: number;
  fromEnd?: boolean;
}

/** For `cleanPart`: past `until` (epoch ms) it throws `OutOfTime`. */
export interface PartOptions extends RenderOptions {
  until?: number;
}

/** Renders a part `[from, to)` of a text that `Redactor.prepare` searched. */
export type PreparedText = (from: number, to: number, options?: RenderOptions) => Promise<string>;

/** Replaces environment values in text. */
export interface Redactor {
  /**
   * The text with every value, in every form below, replaced by `[REDACTED]`. For the runner's
   * own text and the scenario's, which hold no controls; untrusted text goes through `clean`.
   */
  text: (value: string) => string;
  /**
   * For untrusted text: every value found (see `rangeSteps`) replaced by `[REDACTED]`, and the
   * rest stripped of escapes, controls and invisible characters (see `sanitize`).
   */
  clean: (value: string) => string;
  /**
   * `clean` for the part `[from, to)` of `text`, with `text` searched whole. A value that runs
   * across `from` or `to` is left out whole. The parts of `text` within `maxMatchLength` of where
   * reading stopped can hold part of a value that ran past it, so callers keep clear of them.
   */
  cleanPart: (text: string, from: number, to: number, options?: PartOptions) => string;
  /**
   * `cleanPart` for a long text read in steps: searches `text` once, and returns a function that
   * renders any part of it. The work is done in small steps, and `check` is called about every
   * 20 ms of it: it can let other events in (a signal), and throw to stop the work.
   */
  prepare: (text: string, check: () => Promise<void>) => Promise<PreparedText>;
  /**
   * `clean`, cut to at most `max` characters (plus the `…` that marks a cut), never through a
   * `[REDACTED]` marker. Only the first `max + maxMatchLength` characters are read, more while
   * stripping leaves less than `max`, up to `MAX_CLEAN_WINDOW + maxMatchLength`; what's shown
   * stops `maxMatchLength` short of where reading stopped. So a huge page text costs no more
   * than a short one, and a value running across the cut is never shown in part. With
   * `complete: false`, `value` is only the start of the text. Past `until` (epoch ms) it throws
   * `OutOfTime`, and nothing of the text may be shown.
   */
  cleanCut: (
    value: string,
    max: number,
    options?: { complete?: boolean; until?: number },
  ) => string;
  /**
   * The longest stretch of text one value can take up in any form it's matched in, through every
   * view (see `rangeSteps`). The one margin every cut keeps from where reading stopped.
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
 *   also after percent decoding, so a value with both kinds mixed is caught; escaped twice (JSON
 *   inside JSON, `\\u00e9` as Python's `ensure_ascii` writes it twice);
 * - percent-encoded twice (`encodeURIComponent` of a URL that holds it, as `next=` and
 *   `return_to=` parameters do);
 * - base64-encoded, standard or URL-safe, at any alignment inside longer base64 text, and
 *   wrapped at 64 or 76 columns;
 * - for a multi-line value (a PEM key), line by line;
 * - trimmed, and with each run of whitespace inside it as any run of whitespace, so a value that
 *   an app trims, or that a page's text collapses (a tab shown as a space), is still matched. The
 *   trimmed value's base64 is matched too.
 *
 * Values shorter than 6 characters are matched only as a whole token, and only as they are or
 * once decoded. What isn't covered: other encodings (hex, HTML entities, compression), text that
 * was percent-encoded and then backslash-escaped (the `%` itself escaped), escapes and percent
 * encoding nested deeper than above, a value an app deliberately transforms, a short value right
 * against a long one, a value with a run of more than MAX_STRIPPED_RUN stripped characters
 * inside it, a value both encoded and split by an escape or invisible character, an escape or
 * invisible character itself encoded inside a value, and text inside images (screenshots).
 * Text escaped and then percent-encoded is caught: percent decoding comes first.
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
  // Forms with a space: only these can match where whitespace was collapsed, or `+` decoded.
  const spaced = [...long, ...short].filter((form) => form.includes(" "));
  const findSpaced =
    spaced.length === 0
      ? undefined
      : matcher(
          new Set(spaced.filter((f) => f.length >= MIN_SUBSTRING_LENGTH)),
          new Set(spaced.filter((f) => f.length < MIN_SUBSTRING_LENGTH)),
        );
  const none = long.size === 0 && short.size === 0;

  // Every match, in every view, marked on the original text as it's found (see `Hits`), so the
  // memory is a fixed 4 bytes a character however many matches there are. The text is searched
  // as it is and decoded (see `decodedViews`); and, as it is only, with escapes, controls and
  // invisible characters taken out, and with only each escape's introducer taken out (an
  // escape's final character can be a value's first); and with line-wrapped base64 joined. Each
  // view maps back to the original, so no match is applied before all are found. A match inside
  // a control string (an OSC 8 link's target) is widened to the whole string. The work is done
  // in steps (see `Steps`), one after each view and more inside long ones.
  function* rangeSteps(text: string): Steps<Int32Array> {
    if (text === "" || none) return NO_RANGES;
    const hits = new Hits(text.length);
    function* searchIn(view: View, base: View, finder: Finder): Steps<void> {
      yield* finder(view.text, (start, end) => {
        let from = view.map ? view.map.starts[start]! : start;
        let to = view.map ? view.map.ends[end - 1]! : end;
        if (base.map) [from, to] = [base.map.starts[from]!, base.map.ends[to - 1]!];
        hits.add(from, to);
      });
      yield;
    }
    function* search(base: View, views: Iterable<DecodedView | undefined>): Steps<void> {
      for (const item of views) {
        if (item === undefined) {
          yield;
          continue;
        }
        const { view, spacedOnly } = item;
        if (!spacedOnly) yield* searchIn(view, base, find);
        // Whitespace collapsed: only a form with a space can match differently there.
        if (findSpaced && (spacedOnly || LOOSE_WHITESPACE.test(view.text))) {
          const collapsed = yield* collapsedView(view.text);
          yield* searchIn(yield* through(collapsed, view), base, findSpaced);
        }
      }
    }
    const raw: View = { text };
    yield* search(raw, decodedViews(text));
    if (hasStripped(text)) {
      const stripped = yield* strippedView(text, STRIPPED);
      yield* search(stripped, [{ view: { text: stripped.text } }]);
      if (HAS_INTRODUCER.test(text)) {
        const bare = yield* strippedView(text, INTRODUCERS);
        yield* search(bare, [{ view: { text: bare.text } }]);
      }
    }
    if (yield* hasWrappedBase64(text)) {
      const joined = yield* strippedView(text, BASE64_LINE_BREAK, false);
      yield* search(joined, [{ view: { text: joined.text } }]);
    }
    const ranges = yield* hits.ranges();
    return HAS_CONTROL_STRING.test(text) ? widenOverControlStrings(text, ranges) : ranges;
  }
  const text = (value: string) => applyRanges(value, runSteps(rangeSteps(value)));
  const cleanPart = (value: string, from: number, to: number, options: PartOptions = {}) => {
    const until = options.until ?? Infinity;
    return runSteps(
      renderSteps(value, runSteps(rangeSteps(value), until), from, to, options),
      until,
    );
  };
  const clean = (value: string) => cleanPart(value, 0, value.length);
  const prepare = async (value: string, check: () => Promise<void>): Promise<PreparedText> => {
    const ranges = await runStepsAsync(rangeSteps(value), check);
    return (from, to, options) =>
      runStepsAsync(renderSteps(value, ranges, from, to, options), check);
  };
  const forms = [...long, ...short];
  const maxMatchLength = forms.length === 0 ? 0 : Math.max(...forms.map(matchSpan));
  return {
    text,
    clean,
    cleanPart,
    prepare,
    cleanCut: (value, max, options = {}) => {
      // Read the cap plus the margin; more while stripping leaves less than the cap, up to a
      // fixed bound. What's shown stops the margin short of where reading stopped, unless the
      // whole text was read.
      const limit = MAX_CLEAN_WINDOW + maxMatchLength;
      // At least one character, so a cap of 0 still moves on.
      let size = Math.min(value.length, Math.max(1, max + maxMatchLength), limit);
      for (;;) {
        const read = value.slice(0, size);
        const whole = size >= value.length && options.complete !== false;
        const to = whole ? size : Math.max(0, size - maxMatchLength);
        // Rendered only as far as the cut needs: one character past the cap.
        const out = cleanPart(read, 0, to, {
          ...(options.until === undefined ? {} : { until: options.until }),
          most: max + 1,
        });
        if (whole && out.length <= max) return out;
        if (out.length > max || size >= value.length || size >= limit) {
          const at = Math.min(max, out.length);
          return `${out.slice(0, cutBefore(markerRanges(out), out, at))}…`;
        }
        size = Math.min(value.length, limit, Math.max(1, size * 2));
      }
    },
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
 * Where to cut text at or after `at` so no range runs across the cut: `at`, or the end of the
 * range that holds it. The ranges must be merged and sorted.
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

/**
 * `text[from, to)` with each range replaced by `[REDACTED]` and the rest sanitized, a stretch at
 * a time, so an escape before a marker can't eat into it. A range that runs across `from` or `to`
 * is left out whole. An escape cut short at the end of a stretch, before a marker or at the cut,
 * goes too (see `danglingEscapeStart`), so its introducer doesn't stay behind as a stray `[`.
 * With `most`, it stops once about that many characters are written: stretches past them aren't
 * read, and a long stretch is sanitized only that far (from its start, or keeping its end). The
 * ranges must be merged and sorted.
 */
function* renderSteps(
  text: string,
  ranges: Int32Array,
  from: number,
  to: number,
  options: RenderOptions = {},
): Steps<string> {
  // Most text has nothing to strip: then each stretch is copied as it is.
  const strip = hasStripped(text);
  const fromEnd = options.fromEnd === true;
  const most = options.most ?? Infinity;
  // The ranges inside [from, to): one that runs across either end is left out whole.
  const inside: number[] = [];
  for (let k = 0; k < ranges.length; k += 2) {
    const start = ranges[k]!;
    const end = ranges[k + 1]!;
    if (end <= from) continue;
    if (start >= to) break;
    if (start < from) from = end;
    else if (end > to) to = start;
    else inside.push(start, end);
    if ((k & (STEP - 1)) === 0) yield;
  }
  if (from >= to) return "";
  const out: string[] = [];
  let length = 0;
  function* add(start: number, end: number): Steps<void> {
    let part = text.slice(start, end);
    if (strip) {
      part = part.slice(0, danglingEscapeStart(part));
      part = yield* sanitizeSteps(part, most - length, fromEnd);
    }
    out.push(part);
    length += part.length;
  }
  if (!fromEnd) {
    let at = from;
    for (let k = 0; k < inside.length && length < most; k += 2) {
      yield* add(at, inside[k]!);
      out.push(REDACTED);
      length += REDACTED.length;
      at = inside[k + 1]!;
    }
    if (length < most && at < to) yield* add(at, to);
    return out.join("");
  }
  // From the end: stretches are made back to front, then put in order.
  let at = to;
  for (let k = inside.length - 2; k >= 0 && length < most; k -= 2) {
    yield* add(inside[k + 1]!, at);
    out.push(REDACTED);
    length += REDACTED.length;
    at = inside[k]!;
  }
  if (length < most && from < at) yield* add(from, at);
  return out.reverse().join("");
}

/**
 * `sanitize(text)`, in steps. With `fromEnd` false it stops once it has written `most`
 * characters (what it returns is the start of the whole); with `fromEnd`, it reads to the end and
 * keeps at least the last `most` characters.
 */
function* sanitizeSteps(text: string, most: number, fromEnd: boolean): Steps<string> {
  const find = new RegExp(STRIPPED.source, STRIPPED.flags);
  let out: string[] = [];
  let length = 0;
  let at = 0;
  let count = 0;
  const keep = (part: string) => {
    if (part === "") return;
    out.push(part);
    length += part.length;
  };
  for (let match = find.exec(text); match; match = find.exec(text)) {
    keep(text.slice(at, match.index));
    keep(strippedTo(match[0]));
    at = match.index + match[0].length;
    if (!fromEnd && length >= most) return out.join("");
    if (fromEnd && length > 2 * most + 4096) {
      const tail = out.join("").slice(-(most + 4096));
      out = [tail];
      length = tail.length;
    }
    if (++count === STEP) {
      count = 0;
      yield;
    }
  }
  keep(text.slice(at));
  return out.join("");
}

const NO_RANGES = new Int32Array(0);

/** Thrown when a search runs past its time; what was being cleaned mustn't be shown. */
export class OutOfTime extends Error {
  override name = "OutOfTime";
}

/** About how many characters of work go between two steps (see `Steps`). */
const STEP = 1 << 15;

/** How often, in ms of work, `runStepsAsync` calls its `check`. */
const SLICE_MS = 20;

/**
 * Work done in steps: a generator that yields after each view it searches, and every STEP
 * characters or so inside a long one, so a caller can check the time, or let other events in,
 * without the work holding the thread for long.
 */
type Steps<T> = Generator<undefined, T, undefined>;

/** Runs `steps` to the end. Past `until` (epoch ms) it throws `OutOfTime`, at the next step. */
function runSteps<T>(steps: Steps<T>, until = Infinity): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (Date.now() > until) throw new OutOfTime();
  }
}

/** Runs `steps` to the end, calling `check` (which can yield, and throw) about every SLICE_MS. */
async function runStepsAsync<T>(steps: Steps<T>, check: () => Promise<void>): Promise<T> {
  let last = Date.now();
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
    if (Date.now() - last >= SLICE_MS) {
      await check();
      last = Date.now();
    }
  }
}

/** Whether text can hold a control string: an OSC, DCS, SOS, PM or APC introducer. */
// oxlint-disable-next-line no-control-regex -- ESC and the C1 introducers.
const HAS_CONTROL_STRING = /[\x1B\x90\x98\x9D\x9E\x9F]/;

/** The characters that end a control string's payload: BEL, ESC and C1 controls. */
const endsPayload = (code: number) => code === 7 || code === 0x1b || (code >= 0x80 && code <= 0x9f);

/** The most characters looked at on each side of a match for a control string around it. */
const CONTROL_STRING_REACH = 2002;

/**
 * The ranges, each one inside a control string (a value in an OSC 8 link's target, or in a
 * window title) widened to the whole string, introducer to terminator, so none of what the
 * string carries shows beside the marker. Then merged again.
 */
function widenOverControlStrings(text: string, ranges: Int32Array): Int32Array {
  const widened: number[] = [];
  for (let k = 0; k < ranges.length; k += 2) {
    const around = controlStringAround(text, ranges[k]!, ranges[k + 1]!);
    const start = around ? Math.min(around[0], ranges[k]!) : ranges[k]!;
    const end = around ? Math.max(around[1], ranges[k + 1]!) : ranges[k + 1]!;
    const last = widened.length - 1;
    if (last >= 0 && start <= widened[last]!) widened[last] = Math.max(widened[last]!, end);
    else widened.push(start, end);
  }
  return Int32Array.from(widened);
}

/** The control string `[start, end)` lies in, if it lies in one: [introducer, after terminator). */
function controlStringAround(text: string, start: number, end: number): Range | undefined {
  const low = Math.max(0, start - CONTROL_STRING_REACH);
  let i = start - 1;
  while (i >= low && !endsPayload(text.charCodeAt(i))) i--;
  if (i < low) return undefined;
  const code = text.charCodeAt(i);
  let osc: boolean;
  if (code === 0x1b && "]PX^_".includes(text[i + 1] ?? "")) osc = text[i + 1] === "]";
  else if (code === 0x9d || code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
    osc = code === 0x9d;
  } else return undefined;
  const high = Math.min(text.length, end + CONTROL_STRING_REACH);
  let j = end;
  while (j < high && !endsPayload(text.charCodeAt(j))) j++;
  if (j >= high) return undefined;
  const next = text.charCodeAt(j);
  if ((next === 7 && osc) || next === 0x9c) return [i, j + 1];
  if (next === 0x1b && text[j + 1] === "\\") return [i, j + 2];
  return undefined;
}

/**
 * Matches marked over the original text: for each start, the furthest end found. Memory is fixed
 * (4 bytes a character, allocated on the first match), and a match found twice costs nothing.
 */
class Hits {
  private reach: Int32Array | undefined;

  constructor(private readonly length: number) {}

  add(start: number, end: number): void {
    this.reach ??= new Int32Array(this.length);
    if (end > this.reach[start]!) this.reach[start] = end;
  }

  /** The merged ranges, sorted, as [start, end] pairs; ranges that touch are merged too. */
  *ranges(): Steps<Int32Array> {
    const reach = this.reach;
    if (!reach) return NO_RANGES;
    // Two passes, counting and then filling, so no array of pairs is built on the way.
    let count = 0;
    let end = -1;
    for (let i = 0; i < reach.length; i++) {
      if ((i & (STEP - 1)) === STEP - 1) yield;
      const to = reach[i]!;
      if (to <= i) continue;
      if (end >= 0 && i <= end) {
        if (to > end) end = to;
      } else {
        count++;
        end = to;
      }
    }
    const merged = new Int32Array(count * 2);
    let k = -1;
    end = -1;
    for (let i = 0; i < reach.length; i++) {
      if ((i & (STEP - 1)) === STEP - 1) yield;
      const to = reach[i]!;
      if (to <= i) continue;
      if (end >= 0 && i <= end) {
        if (to > end) merged[k] = end = to;
      } else {
        merged[++k] = i;
        merged[++k] = end = to;
      }
    }
    return merged;
  }
}

/**
 * The most characters a run of stripped characters can take up and still be read as part of the
 * text around it. A longer run (a flood of invisible characters) stands as a break that no value
 * matches across, so the margin (`matchSpan`) stays bounded: a value with more than this many
 * stripped characters inside it isn't covered.
 */
export const MAX_STRIPPED_RUN = 2048;

/** A character no form holds (an env value with NUL is refused): a break in a view. */
const BREAK = String.fromCharCode(0);

/**
 * The text with what `pattern` matches taken out (a carriage return kept as a newline, unless
 * `keepCarriageReturns` is false). A run of more than MAX_STRIPPED_RUN characters taken out
 * leaves a break.
 */
function* strippedView(text: string, pattern: RegExp, keepCarriageReturns = true): Steps<View> {
  const out = new ViewBuilder(text.length);
  const find = new RegExp(pattern.source, pattern.flags);
  let at = 0;
  let runStart = 0;
  let run = 0;
  const endRun = () => {
    if (run > MAX_STRIPPED_RUN) out.push(BREAK, runStart, runStart + run);
    run = 0;
  };
  let count = 0;
  for (let match = find.exec(text); match; match = find.exec(text)) {
    if (++count === STEP) {
      count = 0;
      yield;
    }
    if (match.index > at) {
      endRun();
      out.copy(text, at, match.index);
    }
    const kept = keepCarriageReturns ? strippedTo(match[0]) : "";
    if (kept) {
      endRun();
      out.push(kept, match.index, match.index + match[0].length);
    } else {
      if (run === 0) runStart = match.index;
      run += match[0].length;
    }
    at = match.index + match[0].length;
    if (match[0].length === 0) find.lastIndex++;
  }
  endRun();
  out.copy(text, at, text.length);
  return out.view();
}

/**
 * Whether text holds a line of base64 wrapped at 64 (`openssl base64`) or 76 (`base64`, MIME)
 * columns: exactly that many base64 characters at the end of a line, alone on it or after other
 * text (`token: `). One pass, in steps.
 */
function* hasWrappedBase64(text: string): Steps<boolean> {
  let run = 0;
  for (let i = 0; i <= text.length; i++) {
    if ((i & (STEP - 1)) === STEP - 1) yield;
    const code = i < text.length ? text.charCodeAt(i) : 10;
    if (isBase64(code)) {
      run++;
      continue;
    }
    const lineEnd = code === 10 || (code === 13 && text.charCodeAt(i + 1) === 10);
    if (lineEnd && (run === 64 || run === 76)) return true;
    run = 0;
  }
  return false;
}

/** Whether a UTF-16 code unit is a standard base64 character (A-Z a-z 0-9 + /). */
function isBase64(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 47
  );
}
/** A line break between two base64 characters. */
const BASE64_LINE_BREAK = /(?<=[A-Za-z0-9+/])\r?\n(?=[A-Za-z0-9+/])/g;

/**
 * The most characters of text a match of `form` can stand for, in any view (see `rangeSteps`). A
 * character of a view stands for at most 36 of the text: a `\uXXXX` escape whose characters are
 * escaped again (6 times 6), or 4 UTF-8 bytes percent-encoded twice with every character of the
 * inner encoding encoded (4 times 9). A space of a collapsed view stands for a run of up to 8
 * whitespace characters, each up to 36. A value can also hold a run of up to MAX_STRIPPED_RUN
 * stripped characters.
 */
function matchSpan(form: string): number {
  let spaces = 0;
  for (let i = 0; i < form.length; i++) if (form.charCodeAt(i) === 32) spaces++;
  return 36 * form.length + (288 - 36) * spaces + MAX_STRIPPED_RUN;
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
function applyRanges(text: string, ranges: Int32Array): string {
  if (ranges.length === 0) return text;
  const out: string[] = [];
  let at = 0;
  for (let k = 0; k < ranges.length; k += 2) {
    out.push(text.slice(at, ranges[k]), REDACTED);
    at = ranges[k + 1]!;
  }
  out.push(text.slice(at));
  return out.join("");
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
type Finder = (text: string, onHit: (start: number, end: number) => void) => Steps<void>;

function matcher(long: Set<string>, short: Set<string>): Finder {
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
  return function* (text, onHit) {
    let prefixes: PrefixHashes | undefined;
    for (let i = 0; i < text.length; i++) {
      if ((i & (STEP - 1)) === STEP - 1) yield;
      const c = text.charCodeAt(i);
      if (longFirst.has(c)) {
        for (const { form, hash } of byPrefix.get(text.slice(i, i + anchor)) ?? []) {
          if (i + form.length > text.length) continue;
          if (hash && !prefixes) prefixes = yield* prefixHashes(text);
          const same = hash ? prefixes!.matches(i, hash) : text.startsWith(form, i);
          if (same) onHit(i, i + form.length);
        }
      }
      if (shortFirst.has(c) && !isToken(text, i - 1)) {
        for (const [length, forms] of byLength) {
          if (forms.has(text.slice(i, i + length)) && !isToken(text, i + length)) {
            onHit(i, i + length);
          }
        }
      }
    }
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

function* prefixHashes(text: string): Steps<PrefixHashes> {
  // Values stay below 2^26, so a product stays below 2^53 and is exact.
  const h1 = new Int32Array(text.length + 1);
  const h2 = new Int32Array(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    if ((i & (STEP - 1)) === STEP - 1) yield;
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
  // Parts are joined into chunks as they come, so the view's text is never one join of millions
  // of short parts (a step's worth of work at a time).
  private parts: string[] = [];
  private chunks: string[] = [];
  private starts: Int32Array;
  private ends: Int32Array;
  private length = 0;

  constructor(capacity: number) {
    this.starts = new Int32Array(Math.max(16, capacity));
    this.ends = new Int32Array(Math.max(16, capacity));
  }

  push(chars: string, start: number, end: number): void {
    this.add(chars);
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
    this.add(text.slice(from, to));
    while (this.length + (to - from) > this.starts.length) this.grow();
    for (let at = from; at < to; at++) {
      this.starts[this.length] = at;
      this.ends[this.length] = at + 1;
      this.length++;
    }
  }

  private add(part: string): void {
    this.parts.push(part);
    if (this.parts.length === 4096) {
      this.chunks.push(this.parts.join(""));
      this.parts = [];
    }
  }

  view(): View {
    this.chunks.push(this.parts.join(""));
    this.parts = [];
    return {
      text: this.chunks.join(""),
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
 * The text as it is, and decoded in each way a value might be encoded inside it: backslash
 * unescaping (twice: JSON inside JSON), percent decoding (twice: a URL that holds the value,
 * itself encoded), percent decoding then unescaping, and `+` as a space. A view is made only where
 * the text has something it would change, and one at a time, so only a few are held at once.
 * `spacedOnly`: only a form with a space can match there differently (`+` decoded as a space).
 */
function* decodedViews(text: string): Generator<DecodedView | undefined, void, undefined> {
  let last: View = { text };
  yield { view: last };
  for (let n = 0; n < 2 && ESCAPED.test(last.text); n++) {
    last = yield* through(yield* unescaped(last.text), last);
    yield { view: last };
  }
  if (PERCENT.test(text)) {
    const decoded = yield* percentDecoded(text, false);
    yield { view: decoded };
    if (ESCAPED.test(decoded.text)) {
      yield { view: yield* through(yield* unescaped(decoded.text), decoded) };
    }
    if (PERCENT.test(decoded.text)) {
      yield { view: yield* through(yield* percentDecoded(decoded.text, false), decoded) };
    }
  }
  if (text.includes("+")) yield { view: yield* percentDecoded(text, true), spacedOnly: true };
}

/** A view to search; `spacedOnly`: only a form with a space can match there differently. */
interface DecodedView {
  view: View;
  spacedOnly?: boolean;
}

/** A view of `outer`'s text, mapped through `outer` into the original. */
function* through(inner: View, outer: View): Steps<View> {
  if (!outer.map) return inner;
  const { starts, ends } = inner.map!;
  const mapped = { starts: new Int32Array(starts.length), ends: new Int32Array(ends.length) };
  for (let i = 0; i < starts.length; i++) {
    if ((i & (STEP - 1)) === STEP - 1) yield;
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
function* collapsedView(text: string): Steps<View> {
  const out = new ViewBuilder(text.length);
  const run = /\s{1,8}/g;
  let i = 0;
  let count = 0;
  for (let match = run.exec(text); match; match = run.exec(text)) {
    if (++count === STEP) {
      count = 0;
      yield;
    }
    out.copy(text, i, match.index);
    out.push(" ", match.index, match.index + match[0].length);
    i = match.index + match[0].length;
  }
  out.copy(text, i, text.length);
  return out.view();
}

const HEX2 = /^[0-9A-Fa-f]{2}$/;

/** Decodes %XX runs as UTF-8 (and `+` as a space when asked), one character at a time. */
function* percentDecoded(text: string, plusIsSpace: boolean): Steps<View> {
  const out = new ViewBuilder(text.length);
  const special = plusIsSpace ? /[%+]/g : /%/g;
  let i = 0;
  let next = STEP;
  while (i < text.length) {
    if (i >= next) {
      next = i + STEP;
      yield;
    }
    // Characters up to the next `%` (or `+`) stand for themselves.
    special.lastIndex = i;
    const stop = special.exec(text)?.index ?? text.length;
    if (stop > i) {
      out.copy(text, i, stop);
      i = stop;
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
function* unescaped(text: string): Steps<View> {
  const out = new ViewBuilder(text.length);
  const escape = /\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|([\\/"'bfnrt]))/y;
  let i = 0;
  let nextStep = STEP;
  while (i < text.length) {
    if (i >= nextStep) {
      nextStep = i + STEP;
      yield;
    }
    // Characters up to the next backslash stand for themselves.
    const next = text.indexOf("\\", i);
    const stop = next === -1 ? text.length : next;
    if (stop > i) {
      out.copy(text, i, stop);
      i = stop;
      continue;
    }
    escape.lastIndex = i;
    // After ESC, a backslash ends a control string (ST): it never starts an escape.
    const terminator = i > 0 && text.charCodeAt(i - 1) === 0x1b;
    const match = text[i] === "\\" && !terminator ? escape.exec(text) : null;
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
