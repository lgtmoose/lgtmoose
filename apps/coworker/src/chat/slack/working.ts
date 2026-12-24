import type { TurnJob } from "../../contracts/index.js";
import { stopTarget } from "./thread.js";
import type { SlackCall } from "./web.js";

/**
 * Finds the coworker's message for a question that still has its stop button, by its Slack `ts`
 * (NIC-2321): what a worker that crashed while it answered left in the thread. A finished answer has
 * no button, so it is never found. Reads the first 200 messages from the question on.
 */
export function createLeftoverFinder(call: SlackCall, botUserId: string) {
  return async (job: TurnJob): Promise<string | undefined> => {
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
    const left = messages.find(
      (message) => message.user === botUserId && stopTarget(message) === job.messageId,
    );
    return typeof left?.ts === "string" ? left.ts : undefined;
  };
}

/** Whether a message is in its thread without a stop button, as once its answer is whole (NIC-2321). */
export function createEndedCheck(call: SlackCall) {
  return async (job: TurnJob, messageId: string): Promise<boolean> => {
    const page = await call<{ messages?: unknown }>("conversations.replies", {
      channel: job.channelId,
      ts: job.threadId,
      oldest: messageId,
      latest: messageId,
      inclusive: true,
      // The thread's first message comes with any page.
      limit: 10,
    });
    const messages = (Array.isArray(page.messages) ? page.messages : []) as ReadonlyArray<{
      ts?: unknown;
      blocks?: unknown;
    }>;
    const message = messages.find(({ ts }) => ts === messageId);
    return message !== undefined && stopTarget(message) === undefined;
  };
}
