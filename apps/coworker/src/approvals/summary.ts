import type { ActionSummary } from "../contracts/index.js";

/** The most characters a summary keeps of one string; a longer one is cut and marked. */
export const MAX_SUMMARY_CHARS = 500;

/** What ends a string the summary cut. */
export const CUT_MARKER = "… (cut)";

/** The one consequence every held write has in this version. */
export const RUNS_AS_BOT = "Once approved, it runs as the coworker's bot account.";

/**
 * The summary of a held write (NIC-1890), built from the stored call alone: "Run <tool>", no
 * rows, and as consequences the fixed line that it runs as the coworker's bot account, then one
 * line per top-level argument, "Sends <key>: <value>" (a string as it is, any other value as
 * JSON). Line breaks show as `⏎`, so no value can draw a line that looks like another argument's
 * (NIC-2177), and invisible characters as `[U+202E]` and the like (NIC-2180). The arguments aren't
 * rows: a row's `before` is the field's current value, which this version doesn't read, and a row
 * without one would show an overwrite as a new field. Every write counts as destructive, because no
 * contract carries the source's hint.
 *
 * The strings are the model's, so they are plain data: how a card shows them is NIC-1891's.
 */
export function summarizeCall(
  tool: string,
  args: Readonly<Record<string, unknown>>,
): ActionSummary {
  return {
    title: `Run ${cut(tool)}`,
    rows: [],
    consequences: [
      RUNS_AS_BOT,
      ...Object.entries(args).map(([key, value]) => `Sends ${cut(key)}: ${cut(asText(value))}`),
    ],
    destructive: true,
  };
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? String(value);
}

/** Every character or pair that starts a new line. */
const LINE_BREAK = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/g;

/** An emoji, a sequence joined with U+200D included: its invisible characters are part of it. */
const EMOJI = String.raw`\p{Extended_Pictographic}[\uFE0E\uFE0F]?\p{Emoji_Modifier}?`;

/** A keycap emoji, such as 1️⃣: a digit, # or *, then U+FE0F and the box drawn around it. */
const KEYCAP = String.raw`[0-9#*]\uFE0F\u20E3`;

/**
 * An emoji, kept as it is, or (in the group) a character that draws nothing or turns the text's
 * direction. A tab is left alone.
 */
const INVISIBLE = new RegExp(
  String.raw`${KEYCAP}|${EMOJI}(?:\u200D${EMOJI})*|([\p{Cf}\p{Default_Ignorable_Code_Point}]|[^\P{Cc}\t])`,
  "gu",
);

/** Shows invisible characters as `[U+202E]`, so a card can't draw other text than is sent. */
function visible(text: string): string {
  return text.replace(INVISIBLE, (match, hidden: string | undefined) =>
    hidden === undefined
      ? match
      : `[U+${hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`,
  );
}

/**
 * One line of text, with nothing hidden in it. Cut by code points, so a cut never splits a
 * surrogate pair.
 */
function cut(text: string): string {
  const line = visible(text.replace(LINE_BREAK, " ⏎ "));
  const chars = Array.from(line);
  return chars.length <= MAX_SUMMARY_CHARS
    ? line
    : chars.slice(0, MAX_SUMMARY_CHARS).join("") + CUT_MARKER;
}

/**
 * The arguments as JSON with every object's keys sorted, recursively, so two calls with equal
 * arguments in any key order give the same text. Arrays keep their order.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sorted(value)) ?? "null";
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, sorted(record[key])]),
  );
}
