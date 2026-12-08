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

/**
 * Escapes untrusted text for one line of Markdown, such as a table cell or a list item. Line
 * breaks become spaces, bidi controls are removed, every ASCII punctuation mark is
 * backslash-escaped (so `|`, `<`, `*`, `[` and the rest are literal), and `@`, `#`, `://` and
 * `www.` get a word joiner so GitHub doesn't turn them into mentions, issue links or links.
 */
export function inline(text: string): string {
  return (
    text
      .replace(/[\r\n\t\u2028\u2029]+/g, " ")
      // Bidi controls can make a path or title read as something else ("Trojan Source").
      .replace(BIDI_CONTROLS, "")
      .trim()
      .replace(PUNCTUATION, (char) =>
        char === "@" || char === "#" ? `\\${char}${JOINER}` : `\\${char}`,
      )
      // GitHub links bare URLs and www. addresses even when their punctuation is escaped.
      .replace(/\\:\\\//g, `\\:${JOINER}\\/`)
      .replace(/\b(www)\\\./gi, `$1\\.${JOINER}`)
  );
}

/** Zero-width characters: they hide text, or join it, without showing. */
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;

/**
 * Untrusted text for inside one code span, such as a key path from a user's file: line breaks
 * become spaces, and bidi controls, zero-width and other control characters and backticks (which
 * would end the span) are removed. Nothing is escaped: Markdown isn't read inside code.
 */
export function codeText(text: string): string {
  return text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(BIDI_CONTROLS, "")
    .replace(ZERO_WIDTH, "")
    .replace(/\p{Cc}/gu, "")
    .replace(/`/g, "")
    .trim();
}

/**
 * Escapes untrusted multi-line text as plain paragraphs. Each line is escaped like `inline`,
 * lines in a paragraph are kept apart with hard breaks, and blank lines separate paragraphs.
 */
export function paragraphs(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) =>
      paragraph
        .split("\n")
        .map((line) => inline(line))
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
