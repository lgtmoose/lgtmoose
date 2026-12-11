/**
 * Escaping for text that goes into the summary comment. PR text, findings, file paths and
 * lockfile notes are untrusted: none of it may add formatting, HTML, links, images, table cells,
 * @-mentions or issue references to the comment.
 */

/** Every ASCII punctuation character: CommonMark lets any of them be backslash-escaped. */
const PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g;

/** Bidirectional formatting controls: embeddings, overrides and isolates. */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

/** Word joiner: invisible, and stops GitHub from linking `@user` and `#123`. */
const JOINER = "\u2060";

/** Text on one line: line breaks become spaces, bidi controls go, and the ends are trimmed. */
function oneLine(text: string): string {
  return (
    text
      .replace(/[\r\n\t\u2028\u2029]+/g, " ")
      // Bidi controls can make a path or title read as something else ("Trojan Source").
      .replace(BIDI_CONTROLS, "")
      .trim()
  );
}

/** Backslash-escapes every ASCII punctuation mark and breaks up mentions, references and links. */
function escapeText(text: string): string {
  return (
    text
      .replace(PUNCTUATION, (char) =>
        char === "@" || char === "#" ? `\\${char}${JOINER}` : `\\${char}`,
      )
      // GitHub links bare URLs and www. addresses even when their punctuation is escaped.
      .replace(/\\:\\\//g, `\\:${JOINER}\\/`)
      .replace(/\b(www)\\\./gi, `$1\\.${JOINER}`)
  );
}

/**
 * Escapes untrusted text for one line of Markdown, such as a table cell or a list item. Line
 * breaks become spaces, bidi controls are removed, every ASCII punctuation mark is
 * backslash-escaped (so `|`, `<`, `*`, `[` and the rest are literal), and `@`, `#`, `://` and
 * `www.` get a word joiner so GitHub doesn't turn them into mentions, issue links or links.
 */
export function inline(text: string): string {
  return escapeText(oneLine(text));
}

/**
 * A code span in model text: a single backtick on each side, not next to another backtick, and
 * no backtick or `|` inside (a `|` would split a table cell even inside code). The line has no
 * line breaks by the time it's matched.
 */
const CODE_SPAN = /(?<!`)`([^`|]+)`(?!`)/g;

/**
 * Like `inline`, but keeps the text's code spans (`CODE_SPAN`) as code, for model text such as a
 * finding's title. GitHub reads no mentions, links, HTML or formatting inside a code span, so
 * its content isn't escaped; control and invisible format characters are removed from it, and a
 * span left blank is escaped like the rest. Everything outside the spans, unpaired backticks
 * included, is escaped like `inline`.
 */
export function inlineWithCode(text: string): string {
  const line = oneLine(text);
  let out = "";
  let last = 0;
  for (const match of line.matchAll(CODE_SPAN)) {
    const code = (match[1] ?? "").replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "");
    if (code.trim() === "") continue;
    out += `${escapeText(line.slice(last, match.index))}\`${code}\``;
    last = match.index + match[0].length;
  }
  return out + escapeText(line.slice(last));
}

/**
 * Untrusted text for inside one code span, such as a key path from a user's file: line breaks
 * become spaces, and control characters, invisible format characters (`\p{Cf}`: bidi controls,
 * zero-width characters, soft hyphens, tag characters and the rest), lone surrogates and
 * backticks (which would end the span) are removed. Nothing is escaped: Markdown isn't read
 * inside code. With `max`, it's cut to that many characters (graphemes), never through one.
 */
export function codeText(text: string, max?: number): string {
  const clean = text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")
    .replace(/`/g, "")
    .trim();
  if (max === undefined) return clean;
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(clean);
  return Array.from(graphemes, ({ segment }) => segment)
    .slice(0, max)
    .join("");
}

/**
 * Escapes untrusted multi-line text, such as a finding's body, as plain paragraphs. Each line is
 * escaped like `inlineWithCode` (so code spans stay code), lines in a paragraph are kept apart
 * with hard breaks, and blank lines separate paragraphs.
 */
export function paragraphs(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) =>
      paragraph
        .split("\n")
        .map((line) => inlineWithCode(line))
        .filter((line) => line !== "")
        .join("\\\n"),
    )
    .filter((paragraph) => paragraph !== "")
    .join("\n\n");
}

/** Cuts text to at most `max` characters, at a word boundary when one is near, with an ellipsis. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, Math.max(0, max - 1));
  const space = cut.lastIndexOf(" ");
  return `${space > max / 2 ? cut.slice(0, space) : cut}…`;
}

const URL_ESCAPES: Record<string, string> = {
  "(": "%28",
  ")": "%29",
  "<": "%3C",
  ">": "%3E",
  " ": "%20",
};

/** A link for an http(s) URL; anything else is shown as escaped text without a link. */
export function link(label: string, url: string | undefined): string {
  const text = inline(label);
  if (url === undefined) return text;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return text;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return text;
  // encodeURIComponent leaves ( and ) alone, and either would end the link destination.
  const href = parsed.href.replace(/[()<> ]/g, (char) => URL_ESCAPES[char] ?? char);
  return `[${text}](${href})`;
}
