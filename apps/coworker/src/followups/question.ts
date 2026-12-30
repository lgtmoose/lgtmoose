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
/** A mention of a person or a group. */
const MENTION = /<@|<!subteam/;

/**
 * The unanswered questions in a channel's messages, oldest first (NIC-1982). Plain
 * rules and no model: a person's message that holds a question, has waited two hours to a day,
 * and that no one has replied to, reacted to or spoken after for half an hour. Questions that one
 * person asks within half an hour count as one (NIC-2679): the first is picked, and none when one of
 * them may have been answered. A question that mentions someone waits for them, so it isn't picked.
 * A bot's message never is, so two bots can't set each other off.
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
  type Said = (typeof people)[number];
  const soonAfter = (first: Said, later: Said) =>
    later.at > first.at && later.at - first.at <= ANSWER_WINDOW_MS;
  const toChannel = ({ message }: Said) =>
    message.subtype === undefined && !MENTION.test(String(message.text));
  const maybeAnswered = (question: Said) =>
    Boolean(question.message.reply_count) ||
    (Array.isArray(question.message.reactions) && question.message.reactions.length > 0) ||
    MENTION.test(String(question.message.text)) ||
    people.some((other) => other.user !== question.user && soonAfter(question, other));
  const asked = people.filter(
    ({ message }) => typeof message.text === "string" && asks(message.text),
  );
  return asked
    .filter((question) => {
      const age = now.getTime() - question.at;
      const own = asked.filter(({ user }) => user === question.user);
      return (
        age >= QUESTION_MIN_AGE_MS &&
        // While an earlier question of theirs can still be among the messages read.
        age <= QUESTION_MAX_AGE_MS - ANSWER_WINDOW_MS &&
        toChannel(question) &&
        !maybeAnswered(question) &&
        !own.some((other) => soonAfter(question, other) && maybeAnswered(other)) &&
        !own.some((other) => soonAfter(other, question) && toChannel(other))
      );
    })
    .sort((a, b) => a.at - b.at)
    .map(({ ts, user }) => ({ messageId: ts, userId: user }));
}

/** Whether a message asks something, outside code, quotes and links. */
function asks(text: string): boolean {
  const said = text
    .replace(/```[\s\S]*?```|`[^`]*`/g, " ")
    .replace(/^&gt;.*$/gm, " ")
    .replace(/<[^>]*>/g, " ")
    .trim();
  const length = said.length + (said.match(CJK)?.length ?? 0);
  return length >= QUESTION_MIN_CHARS && QUESTION_MARK.test(said);
}
