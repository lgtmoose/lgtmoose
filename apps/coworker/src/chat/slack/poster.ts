import type { ChatAccount } from "../../contracts/index.js";
import type { SlackReply } from "../../links/index.js";
import type { WorkingMessage } from "../../reply/index.js";
import { MessageGoneError, type ChatPoster, type ThreadRef } from "../../turn/index.js";
import { SlackApiError, type SlackCall } from "./web.js";

/**
 * How long the poster spends in a minute on waits when Slack limits how often it may call, and on
 * updates that failed and are sent again. Every request shares it, so a delivery of several requests can't outlast the time the worker keeps back for it
 * (`FINISH_MS`).
 */
export const RATE_LIMIT_WAIT_MS = 15_000;
/** How long after a first wait the next one starts a new `RATE_LIMIT_WAIT_MS`. */
export const RATE_LIMIT_RESET_MS = 60_000;
/** The wait when Slack names none, and the shortest one. */
const DEFAULT_RETRY_SECONDS = 1;
/** The wait before an update that failed is sent again. */
export const UPDATE_RETRY_MS = 1000;
/** At most this many tries of one update that Slack fails. */
const UPDATE_TRIES = 3;

export interface SlackPosterOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/**
 * The turn runner's `ChatPoster` on Slack (NIC-1423).
 *
 * - `post` is `chat.postMessage` in the thread.
 * - `update` is `chat.update`. Updates to one message are sent one at a time, in the order they
 *   were called: each waits for the earlier ones to that message to settle, failed or not, and its
 *   time limit (the client's) starts when it is sent. So a slow preview lands before the finished
 *   reply. A request that timed out may still be applied by Slack later; the port's doc says what
 *   that can show. A message Slack no longer finds throws `MessageGoneError` (NIC-2182).
 * - `dm` opens the DM with `conversations.open` and posts each message in order.
 *
 * When Slack answers 429 it did nothing with the request, so it is sent again after the wait Slack
 * asks for, up to `RATE_LIMIT_WAIT_MS` across all requests in a minute (NIC-2061). A draft isn't: it is dropped, and so is
 * every draft until that wait is over, which leaves Slack's limit to the finished replies.
 *
 * An update, other than a draft, that times out, or that the network or Slack itself fails, is sent
 * again (NIC-2247): it sets the message to the same text, so sending it twice does no harm. The
 * time the failed try took counts toward `RATE_LIMIT_WAIT_MS` too. A new message isn't sent again:
 * Slack may have posted it, so it could show twice.
 *
 * Messages go as built: each already carries its blocks, and the reply turns link previews off.
 */
export function createSlackPoster(call: SlackCall, options: SlackPosterOptions = {}): ChatPoster {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const queues = new Map<string, Promise<unknown>>();
  /** Until when Slack asked for no more `chat.update`, so drafts aren't sent. */
  let noDraftsUntil = 0;
  /** The first wait of the current minute, the time waited since, and when the last wait ends. */
  let waits = { since: Number.NEGATIVE_INFINITY, spent: 0, until: 0 };

  /** Counts the time `from` to `to`, its overlap with another request's only once. False when it is too long. */
  const maySpend = (from: number, to: number): boolean => {
    const at = now();
    const { since, spent, until } =
      at - waits.since < RATE_LIMIT_RESET_MS ? waits : { since: at, spent: 0, until: 0 };
    const total = spent + Math.max(0, to - Math.max(from, until));
    if (total > RATE_LIMIT_WAIT_MS) return false;
    waits = { since, spent: total, until: Math.max(until, to) };
    return true;
  };
  const holdDrafts = (wait: number) => {
    noDraftsUntil = Math.max(noDraftsUntil, now() + wait);
  };
  const send: SlackCall = async (method, body) => {
    for (let failed = 0; ;) {
      const sentAt = now();
      try {
        return await call(method, body);
      } catch (error) {
        const limited = rateLimitWait(error);
        if (limited === undefined) {
          failed += 1;
          if (method !== "chat.update" || !isOutage(error) || failed >= UPDATE_TRIES) throw error;
        } else if (method === "chat.update") {
          holdDrafts(limited);
        }
        const at = now();
        const wait = limited ?? UPDATE_RETRY_MS;
        if (!maySpend(limited === undefined ? sentAt : at, at + wait)) throw error;
        await sleep(wait);
      }
    }
  };
  const sendDraft = async (body: Readonly<Record<string, unknown>>): Promise<void> => {
    if (now() < noDraftsUntil) return;
    try {
      await call("chat.update", body);
    } catch (error) {
      const wait = rateLimitWait(error);
      if (wait !== undefined) holdDrafts(wait);
      throw error;
    }
  };

  return {
    async post(thread: ThreadRef, message: SlackReply | WorkingMessage): Promise<string> {
      const result = await send<{ ts?: unknown }>("chat.postMessage", {
        channel: thread.channelId,
        thread_ts: thread.threadId,
        ...message,
      });
      if (typeof result.ts !== "string") throw new Error("Slack chat.postMessage returned no ts");
      return result.ts;
    },

    update(
      channelId: string,
      messageId: string,
      message: SlackReply | WorkingMessage,
      kind?: "draft",
    ) {
      const key = `${channelId}:${messageId}`;
      const body = { channel: channelId, ts: messageId, ...message };
      const previous = queues.get(key) ?? Promise.resolve();
      const sent = previous
        .catch(() => undefined)
        .then(async () => {
          try {
            await (kind === "draft" ? sendDraft(body) : send("chat.update", body));
          } catch (error) {
            const gone = error instanceof SlackApiError && error.code === "message_not_found";
            throw gone ? new MessageGoneError() : error;
          }
        });
      queues.set(key, sent);
      // Forget the message once its last update settles, so the map doesn't grow.
      void sent
        .catch(() => undefined)
        .then(() => {
          if (queues.get(key) === sent) queues.delete(key);
        });
      return sent;
    },

    async dm(
      account: ChatAccount,
      messages: readonly SlackReply[],
      onBegun?: () => void,
    ): Promise<void> {
      const opened = await send<{ channel?: { id?: unknown } }>("conversations.open", {
        users: account.userId,
      });
      const channel = opened.channel?.id;
      if (typeof channel !== "string")
        throw new Error("Slack conversations.open returned no channel");
      for (const [index, message] of messages.entries()) {
        await send("chat.postMessage", { channel, ...message });
        if (index === 0) onBegun?.();
      }
    },
  };
}

/** Slack's own error codes for a failure on its side. */
const SLACK_OUTAGES: ReadonlySet<string> = new Set([
  "fatal_error",
  "internal_error",
  "service_unavailable",
]);

/** Whether the request failed on the way or at Slack, rather than being refused. */
function isOutage(error: unknown): boolean {
  if (!(error instanceof SlackApiError)) return false;
  return (
    ["timeout", "network", "invalid_response"].includes(error.code) ||
    error.code.startsWith("http_5") ||
    SLACK_OUTAGES.has(error.code)
  );
}

/** How long a 429 asks to wait, in milliseconds, or undefined for any other failure. */
function rateLimitWait(error: unknown): number | undefined {
  if (!(error instanceof SlackApiError) || error.code !== "ratelimited") return undefined;
  return Math.max(error.retryAfter ?? 0, DEFAULT_RETRY_SECONDS) * 1000;
}
