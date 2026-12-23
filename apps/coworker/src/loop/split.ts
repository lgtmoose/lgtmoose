/** Slack refuses a section block longer than this. */
export const MAX_REPLY_CHARS = 3000;

/** A Slack token in angle brackets: a link, a mention or a broadcast. Never split inside one. */
const SLACK_TOKEN = /<[^<>\n]*>/g;

/**
 * Splits a reply into parts of at most `max` characters, so each fits one Slack message
 * (NIC-1423). It breaks at the last paragraph break that fits, else the last line break, else the
 * last space, and never inside a `<...>` token, so a `<url|label>` link stays whole.
 *
 * A part ends where it breaks; the break itself is dropped and the next part starts at the next
 * non-space character. Text with no break at all is cut at `max`, outside any token where it can
 * be; a single token longer than `max` is cut. Formatting that spans a break (bold, a code block)
 * is not carried over to the next part.
 */
export function splitReply(text: string, max: number = MAX_REPLY_CHARS): string[] {
  if (max < 1) {
    throw new RangeError("max must be at least 1");
  }
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const cut = cutPoint(rest, max);
    const part = rest.slice(0, cut).trimEnd();
    if (part.length > 0) {
      parts.push(part);
    }
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) {
    parts.push(rest);
  }
  return parts;
}

/** Where to cut `text`, which is longer than `max`: an index in 1..max. */
function cutPoint(text: string, max: number): number {
  const tokens = tokenSpans(text);
  const inToken = (index: number): boolean =>
    tokens.some(([start, end]) => index > start && index < end);
  for (const separator of ["\n\n", "\n", " "]) {
    let index = text.lastIndexOf(separator, max - separator.length);
    while (index > 0) {
      if (!inToken(index)) {
        return index;
      }
      index = text.lastIndexOf(separator, index - 1);
    }
  }
  // No break fits: cut at max, or before the token that max falls in, if that leaves something.
  const covering = tokens.find(([start, end]) => max > start && max < end);
  return covering !== undefined && covering[0] > 0 ? covering[0] : max;
}

/** The [start, end) of each `<...>` token in `text`. */
function tokenSpans(text: string): Array<[number, number]> {
  return [...text.matchAll(SLACK_TOKEN)].map((match) => [
    match.index,
    match.index + match[0].length,
  ]);
}

/** A `<` then nothing, or a scheme or the start of one: a link still streaming. */
const OPEN_LINK = /<([a-z][a-z0-9+.-]*(:[^<>]*)?)?$/i;

/** The text up to a link that is still streaming. */
export function whole(text: string): string {
  const open = OPEN_LINK.exec(text);
  return open === null ? text : text.slice(0, open.index);
}
