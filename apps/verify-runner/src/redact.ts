import {
  OutOfTime,
  STEP as STEP_CHARS,
  runSteps,
  runStepsAsync,
  type Check,
  type Steps,
} from "./steps.js";
import { sanitize, sanitizeSteps, type SanitizeOptions } from "./text.js";

// A module-local copy: hot loops read it on every character, and a test runner can turn an
// imported binding into a property read.
const STEP = STEP_CHARS;

export { OutOfTime };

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
 * The most characters `cleanCut` reads past the margin (`maxMatchLength`) while making the text
 * plain leaves less than the cap. Past it, what's shown can be shorter than the cap.
 */
export const MAX_CLEAN_WINDOW = 4 * 1024 * 1024;

/** Long forms longer than this are compared by hash, so a long run of one character is linear. */
const HASHED_FORM_LENGTH = 32;

/** A half-open range of character positions, [start, end). */
export type Range = [number, number];

/**
 * How a part of a text is rendered. With `most`, rendering stops once that many characters are
 * written, from the start (or from the end, with `fromEnd`): enough to cut. The search itself
 * always covers the whole text.
 */
export interface RenderOptions {
  most?: number;
  fromEnd?: boolean;
}

/** Untrusted text that `Redactor.prepare` made plain and searched. */
export interface PreparedText {
  /** The length of the plain text. */
  length: number;
  /**
   * The part `[from, to)` of the plain text, each value found replaced by `[REDACTED]`. A value
   * that runs across `from` or `to` is left out whole.
   */
  render: (from: number, to: number, options?: RenderOptions) => Promise<string>;
}

/** Replaces environment values in text. */
export interface Redactor {
  /**
   * The text with every value, in every form below, replaced by `[REDACTED]`. For the runner's
   * own text and the scenario's, which hold no controls; untrusted text goes through `clean`.
   */
  text: (value: string) => string;
  /**
   * For untrusted text: the text made plain first (escapes, control strings, controls and
   * invisible characters taken out, see `sanitizeSteps`), then every value found in the plain
   * text (see `rangeSteps`) replaced by `[REDACTED]`.
   */
  clean: (value: string) => string;
  /**
   * `clean` for a long text read in steps: makes it plain and searches it once, and returns the
   * plain text's length and a function that renders any part of it. The parts of the plain text
   * within `maxMatchLength` of where the text was cut can hold part of a value that ran past the
   * cut, so callers keep clear of them. The work is done in small steps, and `check` is called
   * after each one (see `paced`): it can let other events in (a signal), and throw to stop the
   * work.
   */
  prepare: (text: string, check: Check, options?: SanitizeOptions) => Promise<PreparedText>;
  /**
   * `clean`, cut to at most `max` characters (plus the `…` that marks a cut), never through a
   * `[REDACTED]` marker. Only the first `max + maxMatchLength` characters are read, more while
   * the plain text is shorter than `max`, up to `MAX_CLEAN_WINDOW + maxMatchLength`; what's shown
   * stops `maxMatchLength` short of the end of the plain text read. So a huge page text costs no
   * more than a short one, and a value running across the cut is never shown in part. With
   * `complete: false`, `value` is only the start of the text. Past `until` (epoch ms) it throws
   * `OutOfTime`, and nothing of the text may be shown. `onStep`, for tests, sees the work of each
   * step (see `Steps`).
   */
  cleanCut: (
    value: string,
    max: number,
    options?: { complete?: boolean; until?: number; onStep?: (work: number) => void },
  ) => string;
  /**
   * The longest stretch of plain text one value can take up in any form it's matched in, through
   * every view (see `rangeSteps`). The one margin every cut keeps from where reading stopped.
   */
  readonly maxMatchLength: number;
  /** A template tag that redacts each interpolated string (numbers are left as they are). */
  tag: (strings: TemplateStringsArray, ...values: unknown[]) => string;
}

/**
 * Builds a redactor for these values. Untrusted text is made plain before it's searched, so a
 * value split by an escape or an invisible character (`db-pa`, `ESC [0m`, `ssword`) is joined
 * again first. Each value is matched in the plain text:
 *
 * - as it is, made plain itself, and JSON-escaped (decoded in a view of the text, see below);
 * - percent-encoded, with `+` for a space or not, fully or partly (the text is decoded and
 *   matched, then the matching stretch of the plain text is replaced);
 * - with backslash escapes for any of its characters: `\uXXXX`, `\xXX`, and the single-character
 *   escapes of JSON and JavaScript (`\/`, `\"`, `\'`, `\\`, `\n` ...), decoded the same way, and
 *   also after percent decoding, so a value with both kinds mixed is caught; escaped twice (JSON
 *   inside JSON, `\\u00e9` as Python's `ensure_ascii` writes it twice);
 * - percent-encoded twice (`encodeURIComponent` of a URL that holds it, as `next=` and
 *   `return_to=` parameters do);
 * - base64-encoded, standard or URL-safe, at any alignment inside longer base64 text, and
 *   wrapped at 64 or 76 columns;
 * - for a multi-line value (a PEM key, lines ended by LF, CRLF or CR alone), each line of 6
 *   characters or more, trimmed, in every form of text the whole value is matched in (see
 *   `textForms`: as it is, and plain with its whitespace collapsed), and decoded the same ways
 *   from the text. A line's base64 isn't matched on its own;
 * - trimmed, and with each run of whitespace inside it as any run of whitespace, so a value that
 *   an app trims, or that a page's text collapses (a tab shown as a space), is still matched. The
 *   trimmed value's base64 is matched too;
 * - without the first characters an escape right before it took (an escape such as `ESC [`, or
 *   ESC alone, written right before a form reads its first characters as its own; see
 *   `escapeRemainders`): the value as it is, trimmed, and plain and collapsed; each line as it
 *   is; and its base64. Not its percent-encoded or backslash-escaped forms, which are
 *   matched by decoding the text, not as forms.
 *
 * Values shorter than 6 characters are matched only as a whole token, and only as they are or
 * once decoded. What isn't covered: other encodings (hex, HTML entities, compression), text that
 * was percent-encoded and then backslash-escaped (the `%` itself escaped), escapes and percent
 * encoding nested deeper than above, a value an app deliberately transforms, a short value right
 * against a long one, a value split by an escape that takes one of its characters as its own
 * (`ESC` right before a letter inside it), the first characters an escape takes from a value's
 * percent-encoded or backslash-escaped form, an escape or invisible character itself encoded
 * inside a value, and text inside images (screenshots). Text escaped and then percent-encoded is
 * caught: percent decoding comes first.
 *
 * Matching is a plain multi-string search, not a regular expression, so no value, however long,
 * can make building the redactor fail, and no error can quote a value. Nothing is passed as one
 * argument per form, so hundreds of thousands of forms (a PEM key's lines) can't overflow the
 * stack.
 */
export function createRedactor(values: Iterable<string>): Redactor {
  return runSteps(redactorSteps(values));
}

/**
 * `createRedactor` in steps, `check` called after each (see `paced`): a worst-case env (4 MiB of
 * short lines, each in several forms) takes a few seconds to index, and other events, a signal
 * among them, mustn't wait for it.
 */
export function createRedactorAsync(values: Iterable<string>, check: Check): Promise<Redactor> {
  return runStepsAsync(redactorSteps(values), check);
}

/** Builds a redactor (see `createRedactor`), in steps of about STEP characters of work. */
function* redactorSteps(values: Iterable<string>): Steps<Redactor> {
  let work = 0;
  const long = new Set<string>();
  const short = new Set<string>();
  // What's left of a form after an escape written right before it took its first characters.
  const rests = new Set<string>();
  /**
   * The forms of `source` (a whole value, or a trimmed line of one; see `textForms`). Long or
   * short by the source's own length, not each form's: a short source is matched only as a
   * whole token in every form, so `"id"` doesn't make `\"id\"` match anywhere. A line that's
   * short isn't matched on its own at all, so a line such as `}` doesn't blank out every `}`.
   */
  const addSource = (source: string, isLine: boolean) => {
    const isLong = source.trim().length >= MIN_SUBSTRING_LENGTH;
    if (!isLong && isLine) return;
    const forms = textForms(source);
    for (const form of forms) {
      if (form.trim() === "") continue;
      (isLong && form.length >= MIN_SUBSTRING_LENGTH ? long : short).add(form);
    }
    if (!isLong) return;
    // A line's own remainders; a whole value's for each form, its collapsed one included.
    for (const form of isLine ? [source] : forms) {
      for (const rest of escapeRemainders(form)) {
        const plain = sanitize(rest).trim();
        if (plain.length >= MIN_SUBSTRING_LENGTH) rests.add(plain);
      }
    }
  };
  for (const value of values) {
    if (value.trim() === "") continue;
    addSource(value, false);
    work += value.length;
    // Each line of a multi-line value gets the same forms as the whole value, so a line is still
    // matched once its whitespace is collapsed, or when lines end with `\r` alone. Each line is
    // trimmed first: an indented value's lines would otherwise all start with the same spaces,
    // and a line written with its indent holds its trimmed form.
    if (LINE_BREAK.test(value)) {
      for (const line of value.split(LINE_BREAK)) {
        addSource(line.trim(), true);
        work += line.length + 1;
        if (work >= STEP) {
          yield work;
          work = 0;
        }
      }
    }
    // Base64 of the value as it is, and trimmed, as an app that trims it would encode it. Base64
    // is plain text already, so what an escape leaves of it is matched as it is.
    for (const encoded of new Set([value, value.trim()])) {
      if (encoded.length < MIN_SUBSTRING_LENGTH) continue;
      for (const core of base64Cores(encoded)) {
        long.add(core);
        for (const rest of escapeRemainders(core)) rests.add(rest);
        work += core.length;
      }
    }
  }
  // The margin, before the remainders: each is the end of a form, so it takes up no more than
  // its form. A plain loop: there can be hundreds of thousands of forms (a PEM key's lines), too
  // many to pass as arguments.
  let maxMatchLength = 0;
  for (const set of [long, short]) {
    for (const form of set) {
      maxMatchLength = Math.max(maxMatchLength, matchSpan(form));
      work += form.length;
      if (work >= STEP) {
        yield work;
        work = 0;
      }
    }
  }
  for (const rest of rests) long.add(rest);
  rests.clear();
  yield work;
  work = 0;
  const find = yield* matcherSteps(long, short);
  // Forms with a space: only these can match where whitespace was collapsed, or `+` decoded.
  // And only those with single spaces and no other whitespace: nothing else is left there.
  const collapsedOnly = (form: string) => form.includes(" ") && !LOOSE_WHITESPACE.test(form);
  const spacedLong = new Set<string>();
  const spacedShort = new Set<string>();
  for (const set of [long, short]) {
    for (const form of set) {
      if (collapsedOnly(form)) (set === long ? spacedLong : spacedShort).add(form);
      work += form.length;
      if (work >= STEP) {
        yield work;
        work = 0;
      }
    }
  }
  yield work;
  const findSpaced =
    spacedLong.size + spacedShort.size === 0
      ? undefined
      : yield* matcherSteps(spacedLong, spacedShort);
  const none = long.size === 0 && short.size === 0;

  // Every match, in every view, marked on the text as it's found (see `Hits`), so the memory is
  // a fixed 4 bytes a character however many matches there are. The text is searched as it is
  // and decoded (see `decodedViews`), and with line-wrapped base64 joined (see
  // `wrappedBase64View`). Each view maps back to the text, so no match is applied before all are
  // found. For untrusted text, the text is the plain text: nothing here reads escapes. The work
  // is done in steps (see `Steps`).
  function* rangeSteps(text: string): Steps<Int32Array> {
    if (text === "" || none) return NO_RANGES;
    const hits = new Hits(text.length);
    function* searchIn(view: View, finder: Finder): Steps<void> {
      yield* finder(view.text, (start, end) => {
        hits.add(
          view.map ? view.map.starts[start]! : start,
          view.map ? view.map.ends[end - 1]! : end,
        );
      });
    }
    function* search(views: Iterable<DecodedView | number>): Steps<void> {
      for (const item of views) {
        // Work making a view: a step of its own.
        if (typeof item === "number") {
          yield item;
          continue;
        }
        const { view, spacedOnly } = item;
        if (!spacedOnly) yield* searchIn(view, find);
        // Whitespace collapsed: only a form with a space can match differently there.
        if (findSpaced && (spacedOnly || LOOSE_WHITESPACE.test(view.text))) {
          const collapsed = yield* collapsedView(view.text);
          yield* searchIn(yield* through(collapsed, view), findSpaced);
        }
      }
    }
    yield* search(decodedViews(text));
    const joined = yield* wrappedBase64View(text);
    if (joined) yield* search([{ view: joined }]);
    return yield* hits.ranges();
  }

  /** Untrusted text made plain and searched, in one run of steps. */
  function* prepareSteps(value: string, options?: SanitizeOptions) {
    const plain = yield* sanitizeSteps(value, options);
    const ranges = yield* rangeSteps(plain);
    return { plain, ranges };
  }

  /** `cleanCut`, in steps. */
  function* cutSteps(value: string, max: number, complete: boolean): Steps<string> {
    // Read the cap plus the margin; more while the plain text is shorter than the cap, up to a
    // fixed bound. What's shown stops the margin short of the end of the plain text, unless the
    // whole text was read.
    const limit = MAX_CLEAN_WINDOW + maxMatchLength;
    // At least one character, so a cap of 0 still moves on.
    let size = Math.min(value.length, Math.max(1, max + maxMatchLength), limit);
    for (;;) {
      const whole = size >= value.length && complete;
      const { plain, ranges } = yield* prepareSteps(value.slice(0, size));
      const to = whole ? plain.length : Math.max(0, plain.length - maxMatchLength);
      // Rendered only as far as the cut needs: one character past the cap.
      const out = yield* renderSteps(plain, ranges, 0, to, { most: max + 1 });
      if (whole && out.length <= max) return out;
      if (out.length > max || size >= value.length || size >= limit) {
        const at = Math.min(max, out.length);
        return `${out.slice(0, cutBefore(markerRanges(out), out, at))}…`;
      }
      size = Math.min(value.length, limit, Math.max(1, size * 2));
    }
  }

  const text = (value: string) => applyRanges(value, runSteps(rangeSteps(value)));
  return {
    text,
    clean: (value) => {
      const { plain, ranges } = runSteps(prepareSteps(value));
      return applyRanges(plain, ranges);
    },
    prepare: async (value, check, options) => {
      const { plain, ranges } = await runStepsAsync(prepareSteps(value, options), check);
      return {
        length: plain.length,
        render: (from, to, renderOptions) =>
          runStepsAsync(renderSteps(plain, ranges, from, to, renderOptions), check),
      };
    },
    cleanCut: (value, max, options = {}) =>
      runSteps(cutSteps(value, max, options.complete !== false), options.until, options.onStep),
    maxMatchLength,
    tag: (strings, ...values) =>
      strings.reduce((out, part, i) => {
        if (i >= values.length) return out + part;
        const value = values[i];
        return out + part + (typeof value === "string" ? text(value) : String(value));
      }, ""),
  };
}

/** A line break: CRLF, LF, or CR alone (which the plain text shows as a newline). */
const LINE_BREAK = /\r\n|\r|\n/;

/**
 * The forms of a string matched as text, for a whole value and for each of its lines alike:
 *
 * - as it is, and trimmed;
 * - as untrusted text shows it once plain, trimmed, with each run of whitespace as one space.
 *   Plain text has a newline for a carriage return and leaves out invisible characters; a page's
 *   text collapses whitespace. The text is searched with its whitespace collapsed too (see
 *   `collapsedView`), so this one form matches the plain text whatever its whitespace.
 *
 * Nothing else: a JSON-escaped or percent-encoded value is decoded in a view of the text and
 * matched there by the forms above, so it needs no form of its own. A value that holds a
 * character the plain text leaves out (a zero-width space) is collapsed only once plain, so it
 * isn't matched where it's escaped in the text and its whitespace changed as well.
 */
function textForms(text: string): string[] {
  return [...new Set([text, text.trim(), collapse(sanitize(text))])];
}

/**
 * What a CSI sequence takes after `ESC [`, as `sanitizeSteps` reads it: parameters and
 * intermediates, then a final character if one comes next.
 */
const CSI_REST = /^[ -?]*[@-~]?/;
/** What another escape takes after ESC: intermediates, then a final character if one comes. */
const ESCAPE_REST = /^[ -/]*[0-~]?/;
/** What ESC alone takes from a form that starts with `[`: the two begin a CSI sequence. */
const BRACKET_CSI_REST = /^\[[ -?]*[@-~]?/;

/**
 * What's left of a form whose first characters an escape written right before it took as its
 * own: after `ESC [` (or U+009B), after ESC alone, and after ESC alone when the form starts with
 * `[`. A form that starts with `]`, `P`, `X`, `^` or `_` after ESC alone begins a control string,
 * which takes all of it until its end, so none of it is left to show. Only what's left with at
 * least MIN_SUBSTRING_LENGTH characters.
 */
function escapeRemainders(value: string): string[] {
  const rest: string[] = [];
  for (const shape of [CSI_REST, ESCAPE_REST, BRACKET_CSI_REST]) {
    const taken = shape.exec(value)?.[0].length ?? 0;
    if (taken > 0 && value.length - taken >= MIN_SUBSTRING_LENGTH) rest.push(value.slice(taken));
  }
  return rest;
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

/**
 * `text[from, to)` with each range replaced by `[REDACTED]`. A range that runs across `from` or
 * `to` is left out whole. With `most`, it stops once that many characters are written: from the
 * start, or keeping the end with `fromEnd`. The ranges must be merged and sorted. It reads only
 * the ranges it writes past (found by binary search), and yields every STEP of them.
 */
function* renderSteps(
  text: string,
  ranges: Int32Array,
  from: number,
  to: number,
  options: RenderOptions = {},
): Steps<string> {
  const fromEnd = options.fromEnd === true;
  const most = options.most ?? Infinity;
  const start = (k: number) => ranges[2 * k]!;
  const end = (k: number) => ranges[2 * k + 1]!;
  // The ranges that touch [from, to): `first` is the first to end after `from`, `last` the last
  // to start before `to`. One that runs across either end is left out whole.
  let first = firstIndex(ranges.length / 2, (k) => end(k) > from);
  let last = firstIndex(ranges.length / 2, (k) => start(k) >= to) - 1;
  if (first <= last && start(first) < from) from = end(first++);
  if (first <= last && end(last) > to) to = start(last--);
  if (from >= to) return "";
  const out: string[] = [];
  let length = 0;
  let work = 0;
  const add = (a: number, b: number) => {
    const room = most - length;
    const part = fromEnd
      ? text.slice(Math.max(a, b - room), b)
      : text.slice(a, Math.min(b, a + room));
    out.push(part);
    length += part.length;
  };
  const marker = () => {
    out.push(REDACTED);
    length += REDACTED.length;
  };
  if (!fromEnd) {
    let at = from;
    for (let k = first; k <= last && length < most; k++) {
      if (++work >= STEP) {
        yield work;
        work = 0;
      }
      add(at, start(k));
      if (length < most) marker();
      at = end(k);
    }
    if (length < most && at < to) add(at, to);
    yield work;
    return out.join("");
  }
  // From the end: parts are made back to front, then put in order.
  let at = to;
  for (let k = last; k >= first && length < most; k--) {
    if (++work >= STEP) {
      yield work;
      work = 0;
    }
    add(end(k), at);
    if (length < most) marker();
    at = start(k);
  }
  if (length < most && from < at) add(from, at);
  yield work;
  return out.reverse().join("");
}

/** The first of `count` indexes for which `test` holds, `test` being false then true; or `count`. */
function firstIndex(count: number, test: (k: number) => boolean): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (test(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

const NO_RANGES = new Int32Array(0);

/**
 * Matches marked over the text: for each start, the furthest end found. Memory is fixed (4 bytes
 * a character, allocated on the first match), and a match found twice costs nothing.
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
    // Two passes, counting and then filling, so no array of pairs is built on the way. Each
    // reports the work since its last step (`mark`), so a loop that stopped stepping would show
    // as one long step.
    let mark = 0;
    let count = 0;
    let end = -1;
    for (let i = 0; i < reach.length; i++) {
      if (i - mark >= STEP) {
        yield i - mark;
        mark = i;
      }
      const to = reach[i]!;
      if (to <= i) continue;
      if (end >= 0 && i <= end) {
        if (to > end) end = to;
      } else {
        count++;
        end = to;
      }
    }
    yield reach.length - mark;
    const merged = new Int32Array(count * 2);
    mark = 0;
    let k = -1;
    end = -1;
    for (let i = 0; i < reach.length; i++) {
      if (i - mark >= STEP) {
        yield i - mark;
        mark = i;
      }
      const to = reach[i]!;
      if (to <= i) continue;
      if (end >= 0 && i <= end) {
        if (to > end) merged[k] = end = to;
      } else {
        merged[++k] = i;
        merged[++k] = end = to;
      }
    }
    yield reach.length - mark;
    return merged;
  }
}

/** The widths `base64` (76, MIME) and `openssl base64` (64) wrap lines at. */
const isWrapWidth = (run: number) => run === 64 || run === 76;

/**
 * The text with line-wrapped base64 joined, or undefined when it holds none. A line break is
 * taken out only inside a block: right after exactly 64 or 76 base64 characters at the end of a
 * line (alone on it or after other text, `token: `), and right before another base64 character.
 * Every other line break stays, so a value split across ordinary lines isn't joined. One pass,
 * in steps.
 */
function* wrappedBase64View(text: string): Steps<View | undefined> {
  let out: ViewBuilder | undefined;
  let copied = 0;
  let run = 0;
  let mark = 0;
  for (let i = 0; i < text.length; i++) {
    if (i - mark >= STEP) {
      yield i - mark;
      mark = i;
    }
    const code = text.charCodeAt(i);
    if (isBase64(code)) {
      run++;
      continue;
    }
    if (code === 10 && isWrapWidth(run) && isBase64(text.charCodeAt(i + 1))) {
      out ??= new ViewBuilder(text.length);
      yield* copySteps(out, text, copied, i);
      copied = i + 1;
      // The next line's run starts after the break.
    }
    run = 0;
  }
  yield text.length - mark;
  if (!out) return undefined;
  yield* copySteps(out, text, copied, text.length);
  return out.view();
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

/**
 * The most characters of text a match of `form` can stand for, in any view (see `rangeSteps`). A
 * character of a view stands for at most 36 of the text: a `\uXXXX` escape whose characters are
 * escaped again (6 times 6), or 4 UTF-8 bytes percent-encoded twice with every character of the
 * inner encoding encoded (4 times 9). A space of a collapsed view stands for a run of up to 8
 * whitespace characters, each up to 36. The text is plain by then, so nothing it no longer holds
 * (an escape, an invisible character) counts.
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
 * short forms only as a whole token.
 *
 * Long forms are indexed by their first 6 characters: for each, the distinct lengths of the forms
 * that start with them. At each place in the text, those of the 6 characters there are looked up,
 * then each length once: a form of up to HASHED_FORM_LENGTH characters by the text of that length
 * there, in one set of all of them; a longer one by the hash of that stretch of the text (from
 * the text's prefix hashes, in constant time), in a set of hashes for that length. So a place
 * costs one lookup per distinct length that shares its start, however many forms share it (a
 * thousand lines of a YAML value, all starting with the same indent), and a long run of one
 * character (a form of 4096 zeros in a page of zeros) stays linear. A hash match isn't compared
 * again character by character, which would make that run quadratic: two hashes modulo primes
 * near 2^26 make a false match about one in 2^52, and one would only redact more than it should.
 *
 * The index is small: one map entry for each start, holding a single length (most starts have
 * one) or a short list, and the forms themselves in one set.
 */
type Finder = (text: string, onHit: (start: number, end: number) => void) => Steps<void>;

function* matcherSteps(long: Set<string>, short: Set<string>): Steps<Finder> {
  let work = 0;
  const anchor = MIN_SUBSTRING_LENGTH;
  /**
   * For each start (as `startKey`), the distinct lengths of the long forms that have it. Two
   * starts with the same key only share their lengths: each lookup still compares a whole form.
   */
  const lengthsByStart = new Map<number, number | number[]>();
  /** Long forms of up to HASHED_FORM_LENGTH characters. */
  const compared = new Set<string>();
  // Longer forms are hashed the first time the text holds their start, once for the redactor's
  // life: most (a PEM key's base64 at each alignment) never come up, and hashing them all up
  // front was most of the time building a redactor took. Until then they wait here, by start.
  const unhashed = new Map<number, string | string[]>();
  /** For each length, the hashes (see `hashKey`) of the hashed forms of that length. */
  const hashes = new Map<number, Set<number>>();
  /** For each length, the base to that power for each hash. */
  const powers = new Map<number, [number, number]>();
  const longFirst = new Set<number>();
  for (const form of long) {
    const start = startKey(form, 0);
    const lengths = lengthsByStart.get(start);
    if (lengths === undefined) lengthsByStart.set(start, form.length);
    else if (typeof lengths === "number") {
      if (lengths !== form.length) lengthsByStart.set(start, [lengths, form.length]);
    } else if (!lengths.includes(form.length)) lengths.push(form.length);
    if (form.length > HASHED_FORM_LENGTH) {
      const waiting = unhashed.get(start);
      if (waiting === undefined) unhashed.set(start, form);
      else if (typeof waiting === "string") unhashed.set(start, [waiting, form]);
      else waiting.push(form);
    } else compared.add(form);
    longFirst.add(form.charCodeAt(0));
    work += form.length;
    if (work >= STEP) {
      yield work;
      work = 0;
    }
  }
  yield work;
  const byLength = new Map<number, Set<string>>();
  const shortFirst = new Set<number>();
  for (const form of short) {
    const set = byLength.get(form.length) ?? new Set<string>();
    set.add(form);
    byLength.set(form.length, set);
    shortFirst.add(form.charCodeAt(0));
  }
  /**
   * Hashes the forms that wait under `start`, in steps. They stop waiting only once all are
   * hashed, so a read stopped in the middle leaves none out: the next read hashes them again.
   */
  function* hashStart(start: number): Steps<void> {
    const waiting = unhashed.get(start)!;
    for (const form of typeof waiting === "string" ? [waiting] : waiting) {
      const hash = yield* formHash(form);
      let keys = hashes.get(form.length);
      if (!keys) {
        keys = new Set();
        hashes.set(form.length, keys);
        powers.set(form.length, [hash.pow1, hash.pow2]);
      }
      keys.add(hashKey(hash.h1, hash.h2));
    }
    unhashed.delete(start);
  }
  return function* (text, onHit) {
    let prefixes: PrefixHashes | undefined;
    // The work since the last step: characters passed since `mark`, and `extra` for the lookups,
    // a short form's length for the text it reads, 1 for a hash. A loop that stopped stepping,
    // or stopped counting, would show as one long step.
    let mark = 0;
    let extra = 0;
    for (let i = 0; i < text.length; i++) {
      if (i - mark + extra >= STEP) {
        yield i - mark + extra;
        mark = i;
        extra = 0;
      }
      const c = text.charCodeAt(i);
      const start = longFirst.has(c) && i + anchor <= text.length ? startKey(text, i) : -1;
      const lengths = start === -1 ? undefined : lengthsByStart.get(start);
      if (lengths !== undefined) {
        for (const length of typeof lengths === "number" ? [lengths] : lengths) {
          if (i + length > text.length) continue;
          if (length <= HASHED_FORM_LENGTH) {
            if (compared.has(text.slice(i, i + length))) onHit(i, i + length);
            extra += length;
          } else {
            if (!prefixes || unhashed.has(start)) {
              // Hashing reports its own steps: the work so far is a step first.
              yield i - mark + extra;
              mark = i;
              extra = 0;
              prefixes ??= yield* prefixHashes(text);
              if (unhashed.has(start)) yield* hashStart(start);
            }
            const [pow1, pow2] = powers.get(length)!;
            if (hashes.get(length)!.has(prefixes.key(i, length, pow1, pow2))) onHit(i, i + length);
            extra += 1;
          }
          if (i - mark + extra >= STEP) {
            yield i - mark + extra;
            mark = i;
            extra = 0;
          }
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
    yield text.length - mark + extra;
  };
}

/**
 * The first MIN_SUBSTRING_LENGTH characters of `text` at `at` as a number from 0 to 2^31 - 1, so
 * the index is keyed without making a string at every place of the text.
 */
function startKey(text: string, at: number): number {
  let key = 0;
  for (let k = at; k < at + MIN_SUBSTRING_LENGTH; k++) {
    key = (Math.imul(key, 0x01000193) ^ text.charCodeAt(k)) | 0;
  }
  return key & 0x7fffffff;
}

const P1 = 67_108_859;
const P2 = 67_108_837;
const B1 = 131;
const B2 = 137;

/** Both hashes as one number: below 2^52, so exact. */
export const hashKey = (h1: number, h2: number) => h1 * P2 + h2;

/** Two polynomial hashes of a form, and the base to the power of its length for each. */
export interface FormHash {
  length: number;
  h1: number;
  h2: number;
  pow1: number;
  pow2: number;
}

export function* formHash(form: string): Steps<FormHash> {
  let h1 = 0;
  let h2 = 0;
  let pow1 = 1;
  let pow2 = 1;
  let mark = 0;
  for (let i = 0; i < form.length; i++) {
    if (i - mark >= STEP) {
      yield i - mark;
      mark = i;
    }
    const c = form.charCodeAt(i);
    h1 = (h1 * B1 + c) % P1;
    h2 = (h2 * B2 + c) % P2;
    pow1 = (pow1 * B1) % P1;
    pow2 = (pow2 * B2) % P2;
  }
  yield form.length - mark;
  return { length: form.length, h1, h2, pow1, pow2 };
}

/** The same hashes of every prefix of a text, so any stretch's hash takes constant time. */
interface PrefixHashes {
  /** The hash key (see `hashKey`) of `text[at, at + length)`, given the powers for that length. */
  key: (at: number, length: number, pow1: number, pow2: number) => number;
}

function* prefixHashes(text: string): Steps<PrefixHashes> {
  // Values stay below 2^26, so a product stays below 2^53 and is exact.
  const h1 = new Int32Array(text.length + 1);
  const h2 = new Int32Array(text.length + 1);
  let mark = 0;
  for (let i = 0; i < text.length; i++) {
    if (i - mark >= STEP) {
      yield i - mark;
      mark = i;
    }
    const c = text.charCodeAt(i);
    h1[i + 1] = (h1[i]! * B1 + c) % P1;
    h2[i + 1] = (h2[i]! * B2 + c) % P2;
  }
  yield text.length - mark;
  const stretch = (h: Int32Array, p: number, pow: number, at: number, end: number) =>
    (((h[end]! - ((h[at]! * pow) % p)) % p) + p) % p;
  return {
    key: (at, length, pow1, pow2) =>
      hashKey(stretch(h1, P1, pow1, at, at + length), stretch(h2, P2, pow2, at, at + length)),
  };
}

/** Where each character of a view comes from in the searched text: [starts[i], ends[i]). */
interface ViewMap {
  starts: Int32Array;
  ends: Int32Array;
}

/**
 * A decoded view of text, with each decoded character's range in the text. The ranges are
 * typed arrays, 8 bytes a character, so a view of megabytes of text stays a few times its size.
 */
interface View {
  text: string;
  map?: ViewMap;
}

/** `out.copy(text, from, to)` a step at a time: a step for each STEP characters. */
function* copySteps(out: ViewBuilder, text: string, from: number, to: number): Steps<void> {
  for (let at = from; at < to; at += STEP) {
    const end = Math.min(to, at + STEP);
    out.copy(text, at, end);
    if (end - at === STEP) yield STEP;
  }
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
function* decodedViews(text: string): Generator<DecodedView | number, void, undefined> {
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

/** A view of `outer`'s text, mapped through `outer` into the searched text. */
function* through(inner: View, outer: View): Steps<View> {
  if (!outer.map) return inner;
  const { starts, ends } = inner.map!;
  const mapped = { starts: new Int32Array(starts.length), ends: new Int32Array(ends.length) };
  let mark = 0;
  for (let i = 0; i < starts.length; i++) {
    if (i - mark >= STEP) {
      yield i - mark;
      mark = i;
    }
    mapped.starts[i] = outer.map.starts[starts[i]!]!;
    mapped.ends[i] = outer.map.ends[ends[i]! - 1]!;
  }
  yield starts.length - mark;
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
  let work = 0;
  for (let match = run.exec(text); match; match = run.exec(text)) {
    yield* copySteps(out, text, i, match.index);
    out.push(" ", match.index, match.index + match[0].length);
    // A gap of STEP or more was counted by `copySteps`, all but its last part.
    const gap = match.index - i;
    work += (gap >= STEP ? gap % STEP : gap) + match[0].length;
    i = match.index + match[0].length;
    if (work >= STEP) {
      yield work;
      work = 0;
    }
  }
  yield* copySteps(out, text, i, text.length);
  yield work;
  return out.view();
}

const HEX2 = /^[0-9A-Fa-f]{2}$/;

/** Decodes %XX runs as UTF-8 (and `+` as a space when asked), one character at a time. */
function* percentDecoded(text: string, plusIsSpace: boolean): Steps<View> {
  const out = new ViewBuilder(text.length);
  const special = plusIsSpace ? /[%+]/g : /%/g;
  let i = 0;
  let mark = 0;
  let found = -1;
  while (i < text.length) {
    if (i - mark >= STEP) {
      yield i - mark;
      mark = i;
    }
    // Characters up to the next `%` (or `+`) stand for themselves, copied a step at a time.
    if (found < i) {
      special.lastIndex = i;
      found = special.exec(text)?.index ?? text.length;
    }
    if (found > i) {
      const stop = Math.min(found, i + STEP);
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
  yield i - mark;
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
  let mark = 0;
  let found = -1;
  while (i < text.length) {
    if (i - mark >= STEP) {
      yield i - mark;
      mark = i;
    }
    // Characters up to the next backslash stand for themselves, copied a step at a time.
    if (found < i) {
      const next = text.indexOf("\\", i);
      found = next === -1 ? text.length : next;
    }
    if (found > i) {
      const stop = Math.min(found, i + STEP);
      out.copy(text, i, stop);
      i = stop;
      continue;
    }
    escape.lastIndex = i;
    const match = escape.exec(text);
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
  yield i - mark;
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
