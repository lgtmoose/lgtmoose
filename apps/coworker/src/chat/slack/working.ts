import type { TurnJob } from "../../contracts/index.js";
import { stopTarget } from "./thread.js";
import { SlackApiError, type SlackCall } from "./web.js";

/**
 * Tells a question's asker something that only they see (NIC-2355), so nobody else is notified and
 * nothing has to be taken out of the thread later. Slack shows one in a thread only once the thread
 * has a reply, so for a question that starts its thread it goes in the channel. A Stop button is on
 * a reply, so whoever pressed one is told in the thread (NIC-2640). Tried once.
 */
export async function tellAlone(call: SlackCall, job: TurnJob, text: string): Promise<void> {
  await call("chat.postEphemeral", {
    channel: job.channelId,
    user: job.userId,
    text,
    ...(job.threadId === job.messageId && job.kind !== "stop" ? {} : { thread_ts: job.threadId }),
  });
}

interface OwnMessage {
  readonly ts: string;
  readonly blocks: unknown;
}

/** The coworker's own messages among the first 200 in the thread from the question on. */
async function ownMessages(
  call: SlackCall,
  botUserId: string,
  job: TurnJob,
): Promise<OwnMessage[]> {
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
  return messages.flatMap(({ ts, user, blocks }) =>
    user === botUserId && typeof ts === "string" ? [{ ts, blocks }] : [],
  );
}

/** Those that still have the question's stop button. */
function unfinished(messages: readonly OwnMessage[], job: TurnJob): string[] {
  return messages
    .filter((message) => stopTarget(message) === job.messageId)
    .map((message) => message.ts);
}

/**
 * The block id of the notice that a question failed, or that its answer may miss a part
 * (`restLost`), so a look for it finds one that Slack posted though the request failed (NIC-2599).
 */
export function failedBlockId(job: TurnJob, restLost = false): string {
  return `${restLost ? "coworker_rest_lost" : "coworker_failed"}:${job.messageId}`;
}

/**
 * The block id of an answer sent by DM (NIC-2633): the turn it answers, so a question asked under it
 * is told what became of the changes that turn held.
 */
export function answerBlockId(turnId: string): string {
  return `coworker_answer:${turnId}`;
}

/** The turn that a message of the coworker's own answers by DM, if it does. */
export function answeredTurn(blocks: unknown): string | undefined {
  const id = Array.isArray(blocks) ? (blocks[0] as { block_id?: unknown } | null)?.block_id : "";
  return typeof id === "string" ? /^coworker_answer:([\da-f-]{36})$/.exec(id)?.[1] : undefined;
}

function saysFailed({ blocks }: OwnMessage, job: TurnJob, restLost = false): boolean {
  const id = failedBlockId(job, restLost);
  return (
    Array.isArray(blocks) && blocks.some((block: { block_id?: unknown }) => block.block_id === id)
  );
}

/**
 * What the thread shows of a question that failed: its unfinished messages, and whether it says so
 * after them, or with `restLost` that its answer may miss a part. A thread that is gone counts as told: a notice would have no question to go under (NIC-2623).
 */
export interface FailedLook {
  readonly left: readonly string[];
  readonly told: boolean;
}

export function createFailedLook(call: SlackCall, botUserId: string) {
  return async (job: TurnJob, restLost = false): Promise<FailedLook> => {
    const messages = await ownMessages(call, botUserId, job).catch((error: unknown) => {
      if (error instanceof SlackApiError && error.code === "thread_not_found") return undefined;
      throw error;
    });
    if (messages === undefined) return { left: [], told: true };
    const left = unfinished(messages, job);
    const notice = messages.findLastIndex((message) => saysFailed(message, job, restLost));
    // A later try went on after an earlier one's notice, so that one doesn't say how it ended.
    const told = notice >= 0 && !messages.slice(notice).some(({ ts }) => left.includes(ts));
    return { left, told };
  };
}

/**
 * Finds what earlier tries of a question left, for a new try to replace, oldest first: their
 * unfinished messages, and their notices that it failed (NIC-2599).
 */
export function createEarlierFinder(call: SlackCall, botUserId: string) {
  return async (job: TurnJob): Promise<string[]> =>
    (await ownMessages(call, botUserId, job))
      .filter((message) => stopTarget(message) === job.messageId || saysFailed(message, job))
      .map(({ ts }) => ts);
}

/**
 * Finds the coworker's messages for a question that still have its stop button, by their Slack `ts`,
 * oldest first (NIC-2321): what the workers that crashed while they answered left in the thread. A
 * finished answer has no button, so it is never found. Reads the first 200 messages from the
 * question on.
 */
export function createLeftoverFinder(call: SlackCall, botUserId: string) {
  return async (job: TurnJob): Promise<string[]> =>
    unfinished(await ownMessages(call, botUserId, job), job);
}
