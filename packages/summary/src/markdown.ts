/**
 * Escaping for text that goes into the summary comment and finding comments. PR text, findings,
 * file paths and lockfile notes are untrusted: none of it may add HTML, links, images, headings,
 * quotes, table cells, @-mentions or issue references to the comment. Model text keeps its
 * inline code spans as code and, in `paragraphs`, its lists.
 */

/**
 * Characters that can start Markdown or HTML anywhere on a line: escapes, code, emphasis and
 * strikethrough, links and images, HTML and autolinks, table cells, entities and GitHub's math.
 * Other punctuation (`. , ( ) : ' " / -` and the rest) is left alone, so the comment also reads
 * cleanly where Markdown isn't rendered, such as in emails and the API.
 */
const SYNTAX = /[\\`*_[\]<>|~&!$]/g;

/** `@` and `#`: escaped, and followed by a word joiner (`JOINER`). */
const MENTION_OR_REFERENCE = /[@#]/g;

/** Bidirectional formatting controls: embeddings, overrides and isolates. */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

/** Word joiner: invisible, and stops GitHub from linking `@user`, `#123`, URLs and `www.`. */
const JOINER = "\u2060";

/**
 * What can start a block at the start of a line, on top of `SYNTAX` and `#`:
 *
 * - a list marker (`-`, `+`, `1.`, `1)`), which needs a space or the end of the line after it, so
 *   `-1 vote` and `1.5 seconds` aren't lists;
 * - a line of only `-`, `:` and spaces: a thematic break (`---`, `-- -`), a setext heading
 *   underline (`--`) or a table's delimiter row (`-:`), none of which needs a space;
 * - `=`, a setext heading underline (`===`).
 *
 * An invisible character (`\p{C}`) counts as a space, in case it's dropped before the Markdown is
 * read.
 */
const LINE_START =
  /^(?:-(?=[\s\p{C}]|[-:\s\p{C}]*$)|\+(?=[\s\p{C}]|$)|=|\d{1,9}[.)](?=[\s\p{C}]|$))/u;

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

/**
 * Backslash-escapes the characters that can start Markdown (`SYNTAX`), breaks up mentions,
 * references and links, and, when the text starts a line, escapes a block marker there.
 */
function escapeText(text: string, lineStart: boolean): string {
  const escaped = text
    .replace(SYNTAX, (char) => `\\${char}`)
    .replace(MENTION_OR_REFERENCE, (char) => `\\${char}${JOINER}`)
    // GitHub links bare URLs and www. addresses: a joiner in each stops it.
    .replace(/:\/\//g, `\\:${JOINER}\\/\\/`)
    .replace(/(www)\./gi, `$1\\.${JOINER}`);
  if (!lineStart) return escaped;
  // Before the last character of the marker: `\-`, `\+`, `\=`, `1\.`.
  return escaped.replace(LINE_START, (marker) => `${marker.slice(0, -1)}\\${marker.slice(-1)}`);
}

/**
 * Escapes untrusted text for one line of Markdown, such as a table cell or a list item. Line
 * breaks become spaces, bidi controls are removed, and the characters that can start Markdown
 * or HTML are backslash-escaped (so `|`, `<`, `*`, `[` and the rest are literal), as is a list
 * marker, heading underline or thematic break at the start. `@`, `#`, `://` and `www.` get a
 * word joiner so GitHub doesn't turn them into mentions, issue links or links.
 */
export function inline(text: string): string {
  return escapeText(oneLine(text), true);
}

/**
 * Like `inline`, for text that never starts a line: a list marker, heading underline or thematic
 * break at its start is left alone, since it's only one there. Use it only when something fixed
 * always comes before the text on the same line, such as `Category: ` or a table cell's `| `. A
 * list item's own marker doesn't count: what follows it can start a block (`- - x`).
 */
export function midLine(text: string): string {
  return escapeText(oneLine(text), false);
}

/**
 * A code span in model text: a single backtick on each side, not next to another backtick, and
 * no backtick inside. The line has no line breaks by the time it's matched.
 */
const CODE_SPAN = /(?<!`)`([^`]+)`(?!`)/g;

/** A code span that can go in a table cell: also no `|`, which would split the cell. */
const TABLE_CODE_SPAN = /(?<!`)`([^`|]+)`(?!`)/g;

/** One line with the code spans `span` matches kept as code and the rest escaped. */
function withCode(text: string, span: RegExp): string {
  const line = oneLine(text);
  let out = "";
  let last = 0;
  for (const match of line.matchAll(span)) {
    const code = (match[1] ?? "").replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "");
    if (code.trim() === "") continue;
    out += `${escapeText(line.slice(last, match.index), last === 0)}\`${code}\``;
    last = match.index + match[0].length;
  }
  return out + escapeText(line.slice(last), last === 0);
}

/**
 * Like `inline`, but keeps the text's code spans as code, for model text such as a finding's
 * title in a table cell. GitHub reads no mentions, links, HTML or formatting inside a code span,
 * so its content isn't escaped; control and invisible format characters are removed from it,
 * and a span left blank is escaped like the rest. A span with a `|` in it is escaped too: in a
 * table, the `|` would split the cell even inside code. Everything outside the spans, unpaired
 * backticks included, is escaped like `inline`.
 */
export function inlineWithCode(text: string): string {
  return withCode(text, TABLE_CODE_SPAN);
}

/**
 * Like `inlineWithCode`, for a line of prose that isn't in a table, such as a finding's heading
 * in its comment: a code span with a `|` in it (`` `a || b` ``) stays code too.
 */
export function proseWithCode(text: string): string {
  return withCode(text, CODE_SPAN);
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
 * Untrusted text, such as a file path, as one code span (`codeText`), so it reads as written.
 * Text a span can't show as written is escaped like `inline` instead: text with a backtick,
 * text left blank, and, with `table`, text with a `|`, which would split the cell.
 */
export function codeSpan(text: string, options: { table?: boolean } = {}): string {
  const code = codeText(text);
  if (code === "" || text.includes("`") || (options.table === true && code.includes("|"))) {
    return inline(text);
  }
  return `\`${code}\``;
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

/**
 * Untrusted text, such as a file path, for one line of raw HTML, such as a `<summary>`
 * (NIC-1640). Backslash escapes don't apply inside an HTML block, so `&`, `<`, `>` and `"` are
 * HTML entities instead. Line breaks become spaces, so the text can't end the HTML block with a
 * blank line, and control characters, invisible format characters and lone surrogates are
 * removed. It doesn't stop mentions or references: put it in a `<code>` element, where GitHub
 * links neither.
 */
export function htmlText(text: string): string {
  return text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")
    .trim()
    .replace(/[&<>"]/g, (char) => HTML_ESCAPES[char] ?? char);
}

/** A line the model wrote as a list item: `- ` or `1. ` (any number), then its text. */
const LIST_ITEM = /^(-|\d{1,9}\.)\s+(\S.*)$/;

/** One line of a paragraph: a list item (marker kept, the rest escaped) or escaped prose. */
function paragraphLine(raw: string): { list: boolean; text: string } {
  const line = oneLine(raw);
  const item = LIST_ITEM.exec(line);
  if (item === null) return { list: false, text: proseWithCode(line) };
  return { list: true, text: `${item[1]} ${proseWithCode(item[2] ?? "")}` };
}

/**
 * Escapes untrusted multi-line text, such as a finding's body, as plain paragraphs. Each line is
 * escaped like `proseWithCode` (so code spans stay code), lines in a paragraph are kept apart
 * with hard breaks, and blank lines separate paragraphs. A line starting `- ` or `1. ` stays a
 * list item, with the rest of the line escaped; a run of them is one list, set apart from the
 * text around it by blank lines.
 */
export function paragraphs(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((paragraph) => {
      const groups: { list: boolean; lines: string[] }[] = [];
      for (const line of paragraph.split("\n").map(paragraphLine)) {
        if (line.text === "") continue;
        const group = groups.at(-1);
        if (group !== undefined && group.list === line.list) group.lines.push(line.text);
        else groups.push({ list: line.list, lines: [line.text] });
      }
      return groups.map((group) => group.lines.join(group.list ? "\n" : "\\\n")).join("\n\n");
    })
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
