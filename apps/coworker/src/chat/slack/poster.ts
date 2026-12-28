import type { ChatAccount } from "../../contracts/index.js";
import type { SlackReply } from "../../links/index.js";
import type { WorkingMessage } from "../../reply/index.js";
import {
  MessageGoneError,
  UpdateLimitedError,
  type ChatPoster,
  type ThreadRef,
} from "../../turn/index.js";
import { SlackApiError, type SlackCall } from "./web.js";

/**
 * How long the poster waits in a minute when Slack limits how often it may call. Every request
 * shares it, so a delivery of several requests can't outlast the time the worker keeps back for it
 * (`FINISH_MS`).
 */
export const RATE_LIMIT_WAIT_MS = 15_000;
/** How long after a first wait the next one starts a new `RATE_LIMIT_WAIT_MS`. */
export const RATE_LIMIT_RESET_MS = 60_000;
/** The wait when Slack names none, and the shortest one. */
const DEFAULT_RETRY_SECONDS = 1;
/** The waits before an update that failed is sent again, for each message. */
export const UPDATE_RETRY_MS = [1000, 2000, 4000];
/** Only the first of those tries may start later than this after the message's first failure: a later wait is cut to fit. */
const UPDATE_TRY_MS = 8000;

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
 * - `remove` is `chat.delete`. A message that is already gone counts as deleted.
 * - `dm` opens the DM with `conversations.open` and posts each message in order.
 *
 * When Slack answers 429 it did nothing with the request, so it is sent again after the wait Slack
 * asks for, up to `RATE_LIMIT_WAIT_MS` across all requests in a minute (NIC-2061). A draft isn't: it is dropped, and so is
 * every draft until that wait is over, which leaves Slack's limit to the finished replies. Any other
 * update that would wait longer throws `UpdateLimitedError` (NIC-2283).
 *
 * A deletion, or an update other than a draft, that times out, or that the network or Slack itself fails, is sent
 * again after each of `UPDATE_RETRY_MS`, counted over all requests for that message (NIC-2247, NIC-2598): it has
 * the same effect when sent twice. When each takes 8 seconds or more to fail, it is sent again only once (`UPDATE_TRY_MS`).
 * A new message isn't sent again: Slack may have posted it, so it could show twice.
 *
 * Messages go as built: each already carries its blocks, and the reply turns link previews off.
 */
export function createSlackPoster(call: SlackCall, options: SlackPosterOptions = {}): ChatPoster {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const queues = new Map<string, Promise<unknown>>();
  /** For each message whose update, or deletion, failed: when it first did, and how often it was sent again. */
  const failed = new Map<string, { readonly since: number; tries: number }>();
  /** Until when Slack asked for no more `chat.update`, so drafts aren't sent. */
  let noDraftsUntil = 0;
  /** The first wait of the current minute, the time waited since, and when the last wait ends. */
  let waits = { since: Number.NEGATIVE_INFINITY, spent: 0, until: 0 };

  /** Counts a wait, its overlap with another request's only once. False when it is too long. */
  const mayWait = (wait: number): boolean => {
    const at = now();
    const { since, spent, until } =
      at - waits.since < RATE_LIMIT_RESET_MS ? waits : { since: at, spent: 0, until: 0 };
    const total = spent + Math.max(0, at + wait - Math.max(at, until));
    if (total > RATE_LIMIT_WAIT_MS) return false;
    waits = { since, spent: total, until: Math.max(until, at + wait) };
    return true;
  };
  const holdDrafts = (wait: number) => {
    noDraftsUntil = Math.max(noDraftsUntil, now() + wait);
  };
  const send: SlackCall = async (method, body) => {
    for (;;) {
      try {
        return await call(method, body);
      } catch (error) {
        const wait = rateLimitWait(error);
        if (wait === undefined) {
          const message = `${method}:${String(body.channel)}:${String(body.ts)}`;
          const repeatable = method === "chat.update" || method === "chat.delete";
          if (!repeatable || !isOutage(error)) throw error;
          const failure = failed.get(message) ?? { since: now(), tries: 0 };
          failed.set(message, failure);
          const wait = UPDATE_RETRY_MS[failure.tries];
          const left = failure.since + UPDATE_TRY_MS - now();
          if (wait === undefined || (failure.tries > 0 && left <= 0)) throw error;
          failure.tries += 1;
          await sleep(failure.tries > 1 ? Math.min(wait, left) : wait);
          continue;
        }
        if (method === "chat.update") holdDrafts(wait);
        if (!mayWait(wait)) throw error;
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
            if (gone) throw new MessageGoneError();
            const limited = kind !== "draft" && rateLimitWait(error) !== undefined;
            throw limited ? new UpdateLimitedError() : error;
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

    async remove(channelId: string, messageId: string, tries?: "once"): Promise<void> {
      try {
        await (tries === "once" ? call : send)("chat.delete", {
          channel: channelId,
          ts: messageId,
        });
      } catch (error) {
        const gone = error instanceof SlackApiError && error.code === "message_not_found";
        if (!gone) throw error;
      }
    },

    async dm(
      account: ChatAccount,
      messages: readonly SlackReply[],
      onBegun?: (messageId?: string) => void,
      under?: string,
    ): Promise<void> {
      const opened = await send<{ channel?: { id?: unknown } }>("conversations.open", {
        users: account.userId,
      });
      const channel = opened.channel?.id;
      if (typeof channel !== "string")
        throw new Error("Slack conversations.open returned no channel");
      // Later messages go in the first one's thread, so a reply to any of them reads them all, and
      // are shown in the DM too (NIC-2424).
      const inThread = (ts: string) => ({ thread_ts: ts, reply_broadcast: true });
      let later = under === undefined ? {} : inThread(under);
      for (const [index, message] of messages.entries()) {
        const { ts } = await send<{ ts?: unknown }>("chat.postMessage", {
          channel,
          ...later,
          ...message,
        });
        if (index > 0) continue;
        const messageId = typeof ts === "string" ? ts : undefined;
        onBegun?.(messageId);
        if (under === undefined && messageId !== undefined) later = inThread(messageId);
      }
    },
  };
}

/** Slack's own error codes for a failure that passes: on its side, or of a request cut on the way. */
const SLACK_OUTAGES: ReadonlySet<string> = new Set([
  "fatal_error",
  "internal_error",
  // Too many messages, from the app or in the workspace. A 429 is `ratelimited`.
  "message_limit_exceeded",
  "rate_limited",
  // The workspace is being moved to an Enterprise organization.
  "org_login_required",
  "request_timeout",
  "service_unavailable",
  "team_added_to_org",
  "update_failed",
]);

/** Whether the request failed on the way or at Slack, rather than being refused. */
export function isOutage(error: unknown): boolean {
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
