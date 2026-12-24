import type { TurnJob } from "../../contracts/index.js";
import { stopTarget } from "./thread.js";
import type { SlackCall } from "./web.js";

/**
 * Finds the coworker's messages for a question that still have its stop button, by their Slack `ts`,
 * oldest first (NIC-2321): what the workers that crashed while they answered left in the thread. A
 * finished answer has no button, so it is never found. Reads the first 200 messages from the
 * question on.
 */
export function createLeftoverFinder(call: SlackCall, botUserId: string) {
  return async (job: TurnJob): Promise<string[]> => {
    const page = await call<{ messages?: unknown }>("conversations.replies", {
      channel: job.channelId,
      ts: job.threadId,
      oldest: job.messageId,
      limit: 200,
    });
    const messages = (Array.isArray(page.messages) ? page.messages : []) as ReadonlyArray<{
      ts?: unknown;
      user?: unknown;
      blocks?: unknown;
    }>;
    return messages
      .filter((message) => message.user === botUserId && stopTarget(message) === job.messageId)
      .map(({ ts }) => ts)
      .filter((ts) => typeof ts === "string");
  };
}
