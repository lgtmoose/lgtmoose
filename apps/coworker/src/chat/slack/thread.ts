import type Anthropic from "@anthropic-ai/sdk";

import type { TurnJob } from "../../contracts/index.js";
import { QuestionGoneError, type ThreadReader } from "../../turn/index.js";
import { STOP_ACTION_ID } from "./interactions.js";
import { SlackApiError, type SlackCall } from "./web.js";
import { answeredTurn } from "./working.js";

export interface SlackThreadOptions {
  /** The coworker's own bot user id: its messages are the assistant's. */
  readonly botUserId: string;
  /** At most this many of the thread's latest messages, the asker's included. */
  readonly maxMessages: number;
  /** A message longer than this loses its middle, with a note. */
  readonly maxMessageChars: number;
  /** The same for the asker's own message, which holds the question (NIC-2284). */
  readonly maxQuestionChars: number;
  /**
   * The turn started before and is tried again, so it reads nothing after the asker's message: that
   * may be its own earlier try, or the answer to a later question, which goes before a retry.
   */
  readonly retry?: boolean;
  /**
   * When the question was asked, and a valid time zone for the days in the thread (NIC-2540). Without
   * it, when the asker's message was sent, in UTC.
   */
  readonly askedOn?: (
    job: Extract<TurnJob, { kind: "turn" }>,
  ) => Promise<{ readonly at: Date; readonly timeZone: string }>;
  /**
   * The user message that stands for a thread the coworker started, given its first message, or
   * undefined for none (NIC-1960): a routine's header stands for the routine's prompt, said by its
   * creator, so a reply in a routine's thread is read with its prompt and answer before it.
   */
  readonly threadStart?: (
    rootText: string,
    job: Extract<TurnJob, { kind: "turn" }>,
  ) => Promise<string | undefined>;
  /** Told the turn whose answer by DM started the thread, if one did (NIC-2633). */
  readonly underAnswer?: (job: TurnJob, turnId: string) => void;
}

interface SlackMessage {
  readonly ts?: unknown;
  readonly user?: unknown;
  readonly bot_id?: unknown;
  readonly text?: unknown;
  readonly subtype?: unknown;
  readonly files?: unknown;
  readonly attachments?: unknown;
  readonly blocks?: unknown;
}

/**
 * The turn runner's `ThreadReader` on Slack (NIC-1423): `conversations.replies` up to and
 * including the asker's message, as the model's messages.
 *
 * - What the coworker itself posted after the asker's message goes just before it (NIC-2258): the
 *   turn may have waited for a colleague's, whose answer that is. It stops at the next question someone else asked it. Not for a `retry`. A reply still being written is
 *   left out, and so is everything other people wrote after the asker.
 * - A line after a message of the coworker's before the question that is still being written says so
 *   (NIC-2539): a turn that a new question interrupts may not have stopped yet, and half an answer
 *   would read as a whole one.
 * - The coworker's own messages are the assistant's; everyone else's are the user's, each line
 *   starting with who wrote it (`<@U123>:`), so the model can tell people apart. A line inside a
 *   message that starts the same way is marked (`markMentions`, NIC-2538). Other apps'
 *   messages are left out, and so are joins, leaves and other system messages.
 * - Messages in a row from the same side are joined, so the roles alternate, and the conversation
 *   starts and ends with a user message. A thread that doesn't end with the asker's message
 *   throws: the message is gone or was edited away.
 * - Where an earlier message was sent on another day than the question, and where the day changes after
 *   that, a line says which day (NIC-2540), so an old "today" isn't read as the asker's.
 * - What people typed is read as typed, not as Slack escapes it (`asTyped`, NIC-2286).
 * - Only the latest `maxMessages` are kept, each with at most `maxMessageChars`, and the asker's own
 *   with at most `maxQuestionChars`: a longer one loses its middle, since a question often comes
 *   after a paste (NIC-2284). A first line says
 *   how many earlier messages, and how many from other apps, were left out (NIC-2215).
 * - A person's message with a file says so: the file itself isn't read (NIC-2214). So does one that
 *   forwards another message (NIC-2232).
 * - A table a person pasted follows their text, a line for each row (NIC-2382), in what their text
 *   leaves of the message's length.
 * - A thread the coworker started, such as a routine's header, starts with the message
 *   `threadStart` gives for it, in place of its first message, so the coworker's answer to it is
 *   kept (NIC-1960). Without one, a line says that the coworker wrote first, so a reply under an
 *   answer it sent by DM is read with that answer (NIC-2213). When the first message is someone
 *   else's and can't be shown, such as a deleted one, the line says that instead.
 *
 * In a DM or a channel message with no thread, the thread is the message itself.
 */
export function createSlackThreadReader(
  call: SlackCall,
  options: SlackThreadOptions,
): ThreadReader {
  return {
    async read(job) {
      // A routine's prompt is in its store, not in Slack (`createRoutineThreadReader`).
      if (job.kind === "routine") throw new Error("A routine's run isn't read from Slack");
      const messages: SlackMessage[] = [];
      let cursor: string | undefined;
      do {
        const page = await call<{
          messages?: unknown;
          response_metadata?: { next_cursor?: unknown };
        }>("conversations.replies", {
          channel: job.channelId,
          ts: job.threadId,
          ...(options.retry === true ? { latest: job.messageId, inclusive: true } : {}),
          limit: 200,
          ...(cursor === undefined ? {} : { cursor }),
        }).catch((error: unknown) => {
          // Slack finds no thread once its first message and every reply are deleted (NIC-2323).
          const gone = error instanceof SlackApiError && error.code === "thread_not_found";
          throw gone ? new QuestionGoneError() : error;
        });
        // A page may start with the thread's first message again.
        for (const message of Array.isArray(page.messages) ? page.messages : []) {
          const { ts } = message as SlackMessage;
          if (!messages.some((read) => read.ts === ts)) messages.push(message as SlackMessage);
        }
        const next = page.response_metadata?.next_cursor;
        cursor = typeof next === "string" && next !== "" ? next : undefined;
      } while (cursor !== undefined);

      const upTo = messages.filter(
        (message) => typeof message.ts === "string" && compareTs(message.ts, job.messageId) <= 0,
      );
      const last = upTo.at(-1);
      if (last?.ts !== job.messageId || last.user !== job.userId) {
        // A thread Slack does find holds a message, so an empty one is a bad read. A retry reads only
        // up to the question, so it may find none.
        if (messages.length === 0 && options.retry !== true)
          throw new Error("Slack returned a thread with no messages");
        throw new QuestionGoneError();
      }

      const root = upTo[0];
      const answered =
        root?.ts === job.threadId && root.user === options.botUserId
          ? answeredTurn(root.blocks)
          : undefined;
      if (answered !== undefined) options.underAnswer?.(job, answered);
      // Under the asker's own first message, a later answer is to someone who asked after them.
      const meanwhile =
        root === last || options.retry === true
          ? []
          : postedSince(messages, last, options.botUserId);
      const start =
        root !== undefined &&
        root !== last &&
        root.ts === job.threadId &&
        root.user === options.botUserId &&
        typeof root.text === "string" &&
        options.threadStart !== undefined
          ? await options.threadStart(root.text, job)
          : undefined;

      // The asker's message is always a user turn, whatever its subtype (a file, a `/me`).
      const spoken = [...upTo.slice(0, -1), ...meanwhile, last].flatMap((message) => {
        if (start !== undefined && message === root) return [];
        const side = message === last ? ("user" as const) : sideOf(message, options.botUserId);
        return side === undefined ? [] : [{ message, side }];
      });
      const kept = spoken.slice(-Math.max(options.maxMessages, 1));
      const otherApps = upTo.filter(
        (message) => message !== last && isOtherApp(message, options.botUserId),
      ).length;
      const opening = [
        ...(start === undefined ? [] : [markMentions(cut(start, options.maxMessageChars))]),
        ...leftOutNote(spoken.length - kept.length, otherApps),
      ];
      // The model's conversation has to start with a user message.
      if (opening.length === 0 && kept[0]?.side === "assistant") {
        opening.push(
          root?.user === options.botUserId
            ? "[You wrote the first message in this thread.]"
            : "[The first message in this thread was deleted or can't be shown.]",
        );
      }
      const turns: Anthropic.MessageParam[] =
        opening.length === 0 ? [] : [{ role: "user", content: opening.join("\n\n") }];
      const say = (role: "user" | "assistant", text: string) => {
        const previous = turns.at(-1);
        if (previous?.role === role && typeof previous.content === "string") {
          turns[turns.length - 1] = { role, content: `${previous.content}\n\n${text}` };
        } else {
          turns.push({ role, content: text });
        }
      };
      const { at, timeZone } = (await options.askedOn?.(job)) ?? {
        at: sentAt(job.messageId),
        timeZone: "UTC",
      };
      let day = dayOf(at, timeZone);
      for (const { message, side } of kept) {
        // What was posted while the turn waited goes before the question, so it goes by its day.
        const posted = sentAt(String(message.ts));
        const sent = dayOf(posted > at ? at : posted, timeZone);
        if (sent !== day) say("user", `[From here on, sent on ${sent}.]`);
        day = sent;
        const max = message === last ? options.maxQuestionChars : options.maxMessageChars;
        const typed = cut(textOf(message, side), max);
        const text = side === "user" ? typed + tableText(message, max - typed.length) : typed;
        say(
          side,
          side === "user"
            ? `<@${String(message.user)}>: ${markMentions(text)}${fileNote(message)}${forwardNote(message)}`
            : text,
        );
        if (side === "assistant" && isBeingWritten(message)) say("user", UNFINISHED);
        if (side === "assistant" && hasFile(message)) say("user", OWN_FILE);
      }
      if (turns.at(-1)?.role !== "user") {
        throw new Error("The thread doesn't end with the asker's message");
      }
      return turns;
    },
  };
}

function sentAt(ts: string): Date {
  return new Date(Number(ts) * 1000);
}

/** The day of an instant, as people in `timeZone` read it, such as `Mon, 4 Jan 2027`. */
function dayOf(at: Date, timeZone: string): string {
  return at.toLocaleDateString("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

const UNFINISHED =
  "[Your message above isn't finished: it holds only what you had written so far.]";

/** Such as an export or a spend report, which an admin may ask about (NIC-2678). */
const OWN_FILE = "[Your message above has a file, which you can't read here.]";

const PERSON_SUBTYPES: ReadonlySet<unknown> = new Set([
  "thread_broadcast",
  "file_share",
  "me_message",
]);

function sideOf(message: SlackMessage, botUserId: string): "user" | "assistant" | undefined {
  if (message.user === botUserId) return "assistant";
  // Joins, leaves, topic changes and other apps' posts carry a subtype or a bot id. A person's
  // own posts may carry one too: a reply also sent to the channel, a file, a `/me`.
  if (message.subtype !== undefined && !PERSON_SUBTYPES.has(message.subtype)) return undefined;
  if (message.bot_id !== undefined) return undefined;
  return typeof message.user === "string" ? "user" : undefined;
}

/**
 * What the coworker posted after the asker's message, up to the next question someone else asked
 * it: a later answer may be to that question, which isn't read.
 */
function postedSince(
  messages: readonly SlackMessage[],
  asked: SlackMessage,
  botUserId: string,
): SlackMessage[] {
  const posted: SlackMessage[] = [];
  for (const message of messages) {
    if (typeof message.ts !== "string" || compareTs(message.ts, String(asked.ts)) <= 0) continue;
    if (message.user === botUserId) {
      if (!isBeingWritten(message)) posted.push(message);
    } else if (
      message.user !== asked.user &&
      typeof message.text === "string" &&
      message.text.includes(`<@${botUserId}>`)
    ) {
      break;
    }
  }
  return posted;
}

/** Whether it has the stop button, which the coworker's message has until its answer is whole. */
function isBeingWritten(message: SlackMessage): boolean {
  return stopTarget(message) !== undefined;
}

/** The `messageId` of the question a message's stop button stops, or undefined without one. */
export function stopTarget(message: { readonly blocks?: unknown }): unknown {
  const blocks: unknown[] = Array.isArray(message.blocks) ? message.blocks : [];
  for (const block of blocks) {
    const elements = (block as { elements?: unknown } | null)?.elements;
    for (const element of Array.isArray(elements) ? (elements as unknown[]) : []) {
      const { action_id: id, value } = (element ?? {}) as { action_id?: unknown; value?: unknown };
      if (id === STOP_ACTION_ID) return value ?? null;
    }
  }
  return undefined;
}

function isOtherApp(message: SlackMessage, botUserId: string): boolean {
  return message.bot_id !== undefined && message.user !== botUserId;
}

/** What the thread has that the model doesn't get, or nothing when it gets it all. */
function leftOutNote(earlier: number, otherApps: number): string[] {
  const parts = [
    ...(earlier > 0 ? [`earlier messages: ${String(earlier)}`] : []),
    ...(otherApps > 0 ? [`messages from other apps: ${String(otherApps)}`] : []),
  ];
  return parts.length === 0 ? [] : [`[Left out of this thread, ${parts.join(", ")}.]`];
}

function hasFile(message: SlackMessage): boolean {
  return Array.isArray(message.files) && message.files.length > 0;
}

function fileNote(message: SlackMessage): string {
  return hasFile(message) ? "\n[This message has a file, which you can't read.]" : "";
}

/** Slack puts a forwarded message in `attachments`, marked `is_share`. A link's preview isn't. */
function forwardNote(message: SlackMessage): string {
  const attachments: unknown[] = Array.isArray(message.attachments) ? message.attachments : [];
  return attachments.some((one) => (one as { is_share?: unknown } | null)?.is_share === true)
    ? "\n[This message forwards another message, which you can't read.]"
    : "";
}

/** A message's text: what people typed as typed, and the coworker's own as it wrote it. */
function textOf(message: SlackMessage, side: "user" | "assistant"): string {
  if (typeof message.text !== "string") return "";
  return side === "user" ? asTyped(message.text) : message.text;
}

/** The tables in a person's message, within `max` characters, or nothing without one. */
function tableText(message: SlackMessage, max: number): string {
  const tables = tablesOf(message).map(asTyped).join("\n[Table:]\n");
  return tables === "" ? "" : `\n[Table:]\n${cut(tables, Math.max(max, 0))}`;
}

/** The fields that mark an attachment as a forwarded message, a link's preview or an app's. */
const NOT_PASTED = ["is_share", "from_url", "is_app_unfurl", "app_unfurl_url", "bot_id"];

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);

/**
 * The tables in a person's message, escaped as Slack escapes text: a line for each row, with tabs
 * between its cells. Slack puts a pasted one in `attachments`, without the marks of a link's preview
 * or a forwarded message.
 */
function tablesOf(message: SlackMessage): string[] {
  const pasted = listOf(message.attachments).filter((one) => {
    const marks = (one ?? {}) as Record<string, unknown>;
    return !NOT_PASTED.some((mark) => Boolean(marks[mark]));
  });
  return [message, ...pasted]
    .flatMap((holder) => listOf((holder as { blocks?: unknown } | null)?.blocks))
    .filter((block) => (block as { type?: unknown } | null)?.type === "table")
    .map((table) =>
      listOf((table as { rows?: unknown }).rows)
        .map((row) =>
          listOf(row)
            .map((cell) => cellText(cell).replace(/\s+/g, " ").trim())
            .join("\t"),
        )
        .join("\n"),
    );
}

/** What a table's cell shows, from its raw or its rich text, as Slack writes it in a text. */
function cellText(node: unknown): string {
  if (typeof node !== "object" || node === null) return "";
  const part = node as Record<string, unknown>;
  const said = elementText(part);
  if (said !== "") {
    const style = part.style as { strike?: unknown } | null | undefined;
    return style?.strike === true ? `~${said}~` : said;
  }
  // Rich text holds sections and lists, one a line.
  const between = part.type === "rich_text" || part.type === "rich_text_list" ? " " : "";
  return listOf(part.elements).map(cellText).join(between);
}

/** One element that holds no others, or nothing for one that does. */
function elementText(part: Record<string, unknown>): string {
  const of = (key: string) => (typeof part[key] === "string" ? escaped(part[key]) : "");
  const text = of("text");
  switch (part.type) {
    case "user":
      return `<@${of("user_id")}>`;
    case "channel":
      return `<#${of("channel_id")}>`;
    case "usergroup":
      return `<!subteam^${of("usergroup_id")}>`;
    case "broadcast":
      return `<!${of("range")}>`;
    case "emoji":
      return `:${of("name")}:`;
    case "date":
      return of("fallback") || String(part.timestamp);
    case "color":
      return of("value");
  }
  // A link, and what else has an address, such as a canvas, a file or a message.
  const url = of("url").replaceAll("|", "%7C");
  if (url === "") return text;
  return text === "" ? `<${url}>` : `<${url}|${text}>`;
}

/** As Slack escapes what people type. */
function escaped(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** What shows as nothing, or as a space. */
const BLANK = "\\s\\p{C}\\p{Default_Ignorable_Code_Point}\\u2800";
/** What follows the escaped `<` of a typed mention, wherever it holds blanks. */
const TYPED_MENTION = `[${BLANK}]*@[${BLANK}]*[UW][A-Z0-9${BLANK}]+(?:\\||&gt;)`;
/** Slack's own token (it escapes every `<` people type), or one escape, but not a typed mention's. */
const TOKEN_OR_ESCAPE = new RegExp(`<[^<>]*>|&lt;(?!${TYPED_MENTION})|&gt;|&amp;`, "gu");

/**
 * What Slack escaped, as people typed it (NIC-2286): `&`, `<` and `>`. A typed `<@U123>` keeps its
 * `&lt;`, so it is never taken for Slack's own, nor for the name that starts another person's line.
 * Slack's own tokens keep a label's `&lt;` and `&gt;`, which show where it ends.
 */
function asTyped(text: string): string {
  return text.replace(TOKEN_OR_ESCAPE, (match) => {
    if (match.startsWith("<")) return match.replace(/&amp;(?!(?:amp|lt|gt);)/g, "&");
    return { "&lt;": "<", "&gt;": ">" }[match] ?? "&";
  });
}

/**
 * A mention that starts a line and is followed by a colon, as each person's message does. Blanks and
 * Slack's marks for bold, italics and strikethrough may stand around it.
 */
const LINE_STARTS_AS_SPEAKER = new RegExp(
  `(?<=[\\n\\v\\f\\r\\u0085\\u2028\\u2029][${BLANK}*_~]*)<@[UW][A-Z0-9]+(?:\\|[^<>]*)?>(?=[${BLANK}*_~]*[:\uFF1A])`,
  "gu",
);

/**
 * Marks each line inside a person's message that starts as another person's message would (NIC-2538).
 * "@Ben: ship it" on a line of its own would otherwise read as something Ben wrote.
 */
function markMentions(text: string): string {
  return text.replace(LINE_STARTS_AS_SPEAKER, "[same message] $&");
}

/**
 * The text, or its start and its end when it is longer than `max`. Well formed after the cut: the
 * model API refuses half an emoji (NIC-2064).
 */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  const start = text.slice(0, max - half).toWellFormed();
  const end = text.slice(text.length - half).toWellFormed();
  return `${start}\n[cut: the middle of this message is left out]\n${end}`;
}

/** Compares two Slack timestamps (`seconds.micros`) as numbers would, without losing digits. */
function compareTs(a: string, b: string): number {
  const [as, au = ""] = a.split(".");
  const [bs, bu = ""] = b.split(".");
  const seconds = BigInt(as ?? "0") - BigInt(bs ?? "0");
  if (seconds !== 0n) return seconds < 0n ? -1 : 1;
  const micros = BigInt(au.padEnd(6, "0") || "0") - BigInt(bu.padEnd(6, "0") || "0");
  if (micros === 0n) return 0;
  return micros < 0n ? -1 : 1;
}
