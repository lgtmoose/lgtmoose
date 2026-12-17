import type { TurnJob } from "../contracts/index.js";

/**
 * The keys the queue dedupes a job on (NIC-1419): a job is dropped when any of its keys was seen
 * before.
 * - The chat event: Slack retries an event it thinks we missed, with the same event id.
 * - The message: in a DM, one message that also mentions the app arrives as both a `message.im`
 *   and an `app_mention` event, with different event ids. For a stop job, it also names who
 *   pressed: one stop per person per turn, so a second click does nothing, and a click from
 *   someone who may not stop the turn (`plan` drops it) can't use up the asker's.
 * - The approved action: a turn that continues after an approval (`actionId`) is keyed on the
 *   action, not on the message the first turn answered, so it isn't dropped as that message's
 *   repeat, and an action gets at most one continuation.
 */
export function dedupeKeys(job: TurnJob, eventId: string): readonly [string, string] {
  const workspace = `${job.platform}:${job.workspaceId}`;
  return [`event:${workspace}:${eventId}`, jobKey(job, workspace)];
}

function jobKey(job: TurnJob, workspace: string): string {
  if (job.kind === "stop") {
    return `stop:${workspace}:${job.channelId}:${job.messageId}:${job.userId}`;
  }
  if (job.actionId !== undefined) return `approved:${workspace}:${job.actionId}`;
  return `turn:${workspace}:${job.channelId}:${job.messageId}`;
}

/** The thread a job belongs to. One turn runs per thread at a time. */
export function threadKey(job: TurnJob): string {
  return `${job.platform}:${job.workspaceId}:${job.channelId}:${job.threadId}`;
}
