import type { ChatAccount } from "../../contracts/index.js";
import type { SlackReply } from "../../links/index.js";
import type { WorkingMessage } from "../../reply/index.js";
import type { ChatPoster, ThreadRef } from "../../turn/index.js";
import type { SlackCall } from "./web.js";

/**
 * The turn runner's `ChatPoster` on Slack (NIC-1423).
 *
 * - `post` is `chat.postMessage` in the thread.
 * - `update` is `chat.update`. Updates to one message are sent one at a time, in the order they
 *   were called: each waits for the earlier ones to that message to settle, failed or not, and its
 *   time limit (the client's) starts when it is sent. So a slow preview lands before the finished
 *   reply. A request that timed out may still be applied by Slack later; the port's doc says what
 *   that can show.
 * - `dm` opens the DM with `conversations.open` and posts each message in order.
 *
 * Messages go as built: the reply and working messages already carry their blocks and turn
 * previews off.
 */
export function createSlackPoster(call: SlackCall): ChatPoster {
  const queues = new Map<string, Promise<unknown>>();

  return {
    async post(thread: ThreadRef, message: SlackReply | WorkingMessage): Promise<string> {
      const result = await call<{ ts?: unknown }>("chat.postMessage", {
        channel: thread.channelId,
        thread_ts: thread.threadId,
        ...message,
      });
      if (typeof result.ts !== "string") throw new Error("Slack chat.postMessage returned no ts");
      return result.ts;
    },

    update(channelId: string, messageId: string, message: SlackReply | WorkingMessage) {
      const key = `${channelId}:${messageId}`;
      const previous = queues.get(key) ?? Promise.resolve();
      const sent = previous
        .catch(() => undefined)
        .then(() => call("chat.update", { channel: channelId, ts: messageId, ...message }))
        .then(() => undefined);
      queues.set(key, sent);
      // Forget the message once its last update settles, so the map doesn't grow.
      void sent
        .catch(() => undefined)
        .then(() => {
          if (queues.get(key) === sent) queues.delete(key);
        });
      return sent;
    },

    async dm(account: ChatAccount, messages: readonly SlackReply[]): Promise<void> {
      const opened = await call<{ channel?: { id?: unknown } }>("conversations.open", {
        users: account.userId,
      });
      const channel = opened.channel?.id;
      if (typeof channel !== "string")
        throw new Error("Slack conversations.open returned no channel");
      for (const message of messages) {
        await call("chat.postMessage", { channel, ...message });
      }
    },
  };
}
