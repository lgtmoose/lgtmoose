/** A question nobody answered: its message, and who asked. */
export interface OpenQuestion {
  readonly messageId: string;
  readonly userId: string;
}

/** A channel message, as Slack's `conversations.history` returns it. */
export interface ChannelMessage {
  readonly type?: unknown;
  readonly subtype?: unknown;
  readonly ts?: unknown;
  readonly user?: unknown;
  readonly bot_id?: unknown;
  readonly text?: unknown;
  /** The same text with its styles, emoji and links marked, as Slack keeps what a person typed. */
  readonly blocks?: unknown;
  readonly reply_count?: unknown;
  readonly reactions?: unknown;
}

const MINUTE_MS = 60_000;
/** How long a question waits for a person before the coworker offers. */
export const QUESTION_MIN_AGE_MS = 120 * MINUTE_MS;
/** How old a question can be and still get an offer. */
export const QUESTION_MAX_AGE_MS = 24 * 60 * MINUTE_MS;
/** Someone else's message in the channel this soon after a question may be its answer. */
export const ANSWER_WINDOW_MS = 30 * MINUTE_MS;
/** The subtypes of a message a person wrote. Any other is a notice, such as someone joining. */
const WRITTEN_SUBTYPES: readonly unknown[] = [
  undefined,
  "file_share",
  "me_message",
  "thread_broadcast",
];
/**
 * Shorter than this, such as "lunch?", isn't a question to help with. A Chinese, Japanese or Korean
 * character counts as two, as it says more (NIC-2519).
 */
const QUESTION_MIN_CHARS = 10;
const CJK = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/gu;
/**
 * A question mark that ends a sentence. Chinese and Japanese put no space after theirs, so the
 * full-width one counts whatever follows it (NIC-2519).
 */
const QUESTION_MARK = /？|[?؟](?=[\s?!)"'*_~]|$)/;

/**
 * The unanswered questions in a channel's messages, oldest first (NIC-1982). Plain
 * rules and no model: a person's message that holds a question, has waited two hours to a day,
 * and that no one has replied to, reacted to or spoken after for half an hour. A question that
 * mentions someone waits for them, so it isn't picked. A bot's message never is, so two bots can't
 * set each other off.
 */
export function unansweredQuestions(
  messages: readonly ChannelMessage[],
  now: Date,
): OpenQuestion[] {
  const people = messages.flatMap((message) => {
    const { ts, user } = message;
    if (typeof ts !== "string" || typeof user !== "string") return [];
    if (message.bot_id !== undefined || user === "USLACKBOT") return [];
    if (!WRITTEN_SUBTYPES.includes(message.subtype)) return [];
    return [{ message, ts, user, at: Number(ts) * 1000 }];
  });
  return people
    .filter(({ message, user, at }) => {
      const age = now.getTime() - at;
      return (
        age >= QUESTION_MIN_AGE_MS &&
        age <= QUESTION_MAX_AGE_MS &&
        message.subtype === undefined &&
        !message.reply_count &&
        !(Array.isArray(message.reactions) && message.reactions.length > 0) &&
        asks(message) &&
        !people.some(
          (other) => other.user !== user && other.at > at && other.at - at <= ANSWER_WINDOW_MS,
        )
      );
    })
    .sort((a, b) => a.at - b.at)
    .map(({ ts, user }) => ({ messageId: ts, userId: user }));
}

/** Whether a message asks the channel something, outside code, quotes, links and struck-out text. */
function asks({ text, blocks }: ChannelMessage): boolean {
  if (typeof text !== "string" || /<@|<!subteam/.test(text)) return false;
  const typed = Array.isArray(blocks)
    ? (blocks as { type?: unknown }[]).filter(({ type }) => type === "rich_text")
    : [];
  const said = (typed.length === 0 ? plainText(text) : typed.map(richText).join("")).trim();
  const length = said.length + (said.match(CJK)?.length ?? 0);
  return length >= QUESTION_MIN_CHARS && QUESTION_MARK.test(said);
}

/** What a part of a message's rich text says, with a space for an emoji or a link (NIC-2680). */
function richText(part: unknown): string {
  const { type, text, style, elements } = part as {
    type?: unknown;
    text?: unknown;
    style?: { strike?: unknown; code?: unknown };
    elements?: unknown;
  };
  if (type === "text" && typeof text === "string") return style?.strike || style?.code ? " " : text;
  const skipped = type === "rich_text_quote" || type === "rich_text_preformatted";
  if (skipped || !Array.isArray(elements)) return " ";
  return `${elements.map(richText).join("")}\n`;
}

/** The same for a message with no rich text, such as one an app posted for a person. */
function plainText(text: string): string {
  return text
    .replace(/```[\s\S]*?```|`[^`]*`/g, " ")
    .replace(/^&gt;.*$/gm, " ")
    .replace(/<[^>]*>/g, " ");
}
