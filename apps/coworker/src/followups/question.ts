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
/** How many of a channel's messages are read, the latest first. */
export const MESSAGES_READ = 200;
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
    const text = typeof message.text === "string" ? message.text : "";
    return [{ message, ts, user, text, at: Number(ts) * 1000 }];
  });
  type Said = (typeof people)[number];
  const soonAfter = (first: Said, later: Said) =>
    later.at > first.at && later.at - first.at <= ANSWER_WINDOW_MS;
  const maybeAnswered = (question: Said) =>
    Boolean(question.message.reply_count) ||
    (Array.isArray(question.message.reactions) && question.message.reactions.length > 0) ||
    people.some((other) => other.user !== question.user && soonAfter(question, other));
  const mentions = ({ text }: Said) => /<@|<!subteam/.test(text);
  const pickable = (said: Said) =>
    said.message.subtype === undefined && !mentions(said) && asks(said.text);
  // A question asked before the first message read wouldn't be seen.
  const readFrom =
    messages.length < MESSAGES_READ
      ? now.getTime() - QUESTION_MAX_AGE_MS
      : Math.min(...messages.map(({ ts }) => Number(ts) * 1000));
  return people
    .filter((question) => {
      const own = people.filter(({ user }) => user === question.user);
      return (
        now.getTime() - question.at >= QUESTION_MIN_AGE_MS &&
        question.at - ANSWER_WINDOW_MS >= readFrom &&
        pickable(question) &&
        !maybeAnswered(question) &&
        !own.some(
          (other) =>
            soonAfter(question, other) &&
            asks(other.text, 1) &&
            (mentions(other) || maybeAnswered(other)),
        ) &&
        !own.some(
          (other) =>
            soonAfter(other, question) &&
            asks(other.text) &&
            (pickable(other) || maybeAnswered(other)),
        )
      );
    })
    .sort((a, b) => a.at - b.at)
    .map(({ ts, user }) => ({ messageId: ts, userId: user }));
}

/** Whether a message asks something, outside code, quotes and links. */
function asks(text: string, minChars = QUESTION_MIN_CHARS): boolean {
  const said = text
    .replace(/```[\s\S]*?```|`[^`]*`/g, " ")
    .replace(/^&gt;.*$/gm, " ")
    .replace(/<[^>]*>/g, " ")
    .trim();
  const length = said.length + (said.match(CJK)?.length ?? 0);
  return length >= minChars && QUESTION_MARK.test(said);
}
