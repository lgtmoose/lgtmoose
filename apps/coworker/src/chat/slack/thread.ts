import type Anthropic from "@anthropic-ai/sdk";

import type { TurnJob } from "../../contracts/index.js";
import type { ThreadReader } from "../../turn/index.js";
import type { SlackCall } from "./web.js";

export interface SlackThreadOptions {
  /** The coworker's own bot user id: its messages are the assistant's. */
  readonly botUserId: string;
  /** At most this many of the thread's latest messages, the asker's included. */
  readonly maxMessages: number;
  /** A message longer than this is cut, with a note. */
  readonly maxMessageChars: number;
  /**
   * The user message that stands for a thread the coworker started, given its first message, or
   * undefined for none (NIC-1960): a routine's header stands for the routine's prompt, said by its
   * creator, so a reply in a routine's thread is read with its prompt and answer before it.
   */
  readonly threadStart?: (
    rootText: string,
    job: Extract<TurnJob, { kind: "turn" }>,
  ) => Promise<string | undefined>;
}

interface SlackMessage {
  readonly ts?: unknown;
  readonly user?: unknown;
  readonly bot_id?: unknown;
  readonly text?: unknown;
  readonly subtype?: unknown;
}

/**
 * The turn runner's `ThreadReader` on Slack (NIC-1423): `conversations.replies` up to and
 * including the asker's message, as the model's messages.
 *
 * - The coworker's own messages are the assistant's; everyone else's are the user's, each line
 *   starting with who wrote it (`<@U123>:`), so the model can tell people apart. Other apps'
 *   messages are left out, and so are joins, leaves and other system messages.
 * - Messages in a row from the same side are joined, so the roles alternate, and the conversation
 *   starts and ends with a user message. A thread that doesn't end with the asker's message
 *   throws: the message is gone or was edited away.
 * - Only the latest `maxMessages` are kept, and each is cut at `maxMessageChars`.
 * - A thread the coworker started, such as a routine's header, starts with the message
 *   `threadStart` gives for it, in place of its first message, so the coworker's answer to it is
 *   kept (NIC-1960). Without one, the coworker's messages before anyone spoke are dropped.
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
          latest: job.messageId,
          inclusive: true,
          limit: 200,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (Array.isArray(page.messages)) messages.push(...(page.messages as SlackMessage[]));
        const next = page.response_metadata?.next_cursor;
        cursor = typeof next === "string" && next !== "" ? next : undefined;
      } while (cursor !== undefined);

      const upTo = messages.filter(
        (message) => typeof message.ts === "string" && compareTs(message.ts, job.messageId) <= 0,
      );
      const last = upTo.at(-1);
      if (last?.ts !== job.messageId || last.user !== job.userId) {
        throw new Error("The asker's message is not the last in the thread");
      }

      const root = upTo[0];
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
      const spoken = upTo.flatMap((message) => {
        if (start !== undefined && message === root) return [];
        const side = message === last ? ("user" as const) : sideOf(message, options.botUserId);
        return side === undefined ? [] : [{ message, side }];
      });
      const turns: Anthropic.MessageParam[] =
        start === undefined ? [] : [{ role: "user", content: cut(start, options.maxMessageChars) }];
      for (const { message, side } of spoken.slice(-Math.max(options.maxMessages, 1))) {
        const text = cut(
          typeof message.text === "string" ? message.text : "",
          options.maxMessageChars,
        );
        const line = side === "user" ? `<@${String(message.user)}>: ${text}` : text;
        const previous = turns.at(-1);
        if (previous?.role === side && typeof previous.content === "string") {
          turns[turns.length - 1] = { role: side, content: `${previous.content}\n\n${line}` };
        } else {
          turns.push({ role: side, content: line });
        }
      }
      while (turns[0]?.role === "assistant") turns.shift();
      if (turns.at(-1)?.role !== "user") {
        throw new Error("The thread doesn't end with the asker's message");
      }
      return turns;
    },
  };
}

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

/** Well formed after the cut: the model API refuses half an emoji (NIC-2064). */
function cut(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max).toWellFormed()}\n[cut: the message was longer]`;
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
