/** Slack refuses a section block longer than this. */
export const MAX_REPLY_CHARS = 3000;

/**
 * Never split inside one of these: a Slack token in angle brackets (a link, whose label may have a
 * line break, a mention or a broadcast), a code fence, or an escaped character.
 */
const TOKEN = /<[^<>]*>|```|&(?:lt|gt|amp);/g;

const FENCE = "```";
/** What reopens a code block at the start of a part, and closes it at the end of one. */
const REOPEN = `${FENCE}\n`;
const CLOSE = `\n${FENCE}`;

/**
 * Splits a reply into parts of at most `max` characters, so each fits one Slack message
 * (NIC-1423). It breaks at the last paragraph break that fits, else the last line break, else the
 * last space, and never inside a `<...>` token, so a `<url|label>` link stays whole.
 *
 * A part ends where it breaks; the break itself is dropped. After a line break the next part keeps
 * its first line's indentation. Text with no break at all is cut at `max`, outside any token where
 * it can be; a single token longer than `max` is cut. A code block that spans a break is closed at
 * the end of the part and opened again in the next (NIC-2176); other formatting, such as bold, is
 * not carried over.
 */
export function splitReply(text: string, max: number = MAX_REPLY_CHARS): string[] {
  if (max < 1) {
    throw new RangeError("max must be at least 1");
  }
  const parts: string[] = [];
  let rest = text.trim();
  // A part of a text with code may need room to reopen a block and to close one.
  const spare = REOPEN.length + CLOSE.length;
  const carries = max > spare && rest.includes(FENCE);
  const room = carries ? max - spare : max;
  /** Whether `rest` starts inside a code block. */
  let inside = false;
  while (rest.length + (inside ? REOPEN.length : 0) > max) {
    const cut = cutPoint(rest, room);
    let part = rest.slice(0, cut).trimEnd();
    rest = afterBreak(rest.slice(cut));
    const opened = inside;
    if (carries && part.split(FENCE).length % 2 === 0) inside = !inside;
    let close = inside;
    if (inside && part.endsWith(FENCE)) {
      // The block opens at the very end: the next part opens it.
      part = part.slice(0, -FENCE.length).trimEnd();
      close = false;
    } else if (inside && rest.trimStart().startsWith(FENCE)) {
      // The block ends right after the break, so this part closes it.
      rest = afterBreak(rest.trimStart().slice(FENCE.length));
      inside = false;
    }
    if (part.length > 0) {
      parts.push(`${opened ? REOPEN : ""}${part}${close ? CLOSE : ""}`);
    }
  }
  if (rest.length > 0) {
    parts.push(`${inside ? REOPEN : ""}${rest}`);
  }
  return parts;
}

/** `text` without the break it starts with: its blank lines, or else its spaces. */
function afterBreak(text: string): string {
  const line = text.length - text.trimStart().length;
  const lastBreak = text.slice(0, line).lastIndexOf("\n");
  return text.slice(lastBreak === -1 ? line : lastBreak + 1);
}

/** Where to cut `text`, which is longer than `max`: an index in 1..max. */
function cutPoint(text: string, max: number): number {
  const tokens = tokenSpans(text);
  const inToken = (index: number): boolean =>
    tokens.some(([start, end]) => index > start && index < end);
  // A break inside the indentation would leave an empty part and lose the indentation.
  const start = text.length - text.trimStart().length;
  for (const separator of ["\n\n", "\n", " "]) {
    let index = text.lastIndexOf(separator, max - separator.length);
    while (index > 0 && index >= start) {
      if (!inToken(index)) {
        return index;
      }
      index = text.lastIndexOf(separator, index - 1);
    }
  }
  // No break fits: cut at max, or before the token that max falls in, if that leaves something.
  const covering = tokens.find(([start, end]) => max > start && max < end);
  const cut = covering !== undefined && covering[0] > 0 ? covering[0] : max;
  // An emoji is two units: never leave half of one on each side.
  return cut > 1 && /[\uD800-\uDBFF]/.test(text.charAt(cut - 1)) ? cut - 1 : cut;
}

/** The [start, end) of each token in `text`. */
function tokenSpans(text: string): Array<[number, number]> {
  return [...text.matchAll(TOKEN)].map((match) => [match.index, match.index + match[0].length]);
}

/**
 * A link still streaming: a `<`, then nothing, the start of a scheme, or an address and maybe a
 * label. Only an address with `//`, or a mail or phone one, may hold a space or have a label, so code
 * such as `while lo<hi:` isn't a link (NIC-2411). A label may hold a `<`, and ends at a blank line at
 * the latest.
 */
const OPEN_LINK =
  /<(?:(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|sms):)[^<>|\n]*(?:\|(?:(?!\n\s*\n)[^>])*)?|[a-z][a-z0-9+.-]*(?::[^<>|\s]*)?)?$/i;

/** The text up to a link that is still streaming. */
export function whole(text: string): string {
  const open = OPEN_LINK.exec(text);
  return open === null ? text : text.slice(0, open.index);
}
