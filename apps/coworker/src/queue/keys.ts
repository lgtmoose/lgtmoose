import type { TurnJob } from "../contracts/index.js";

/**
 * The keys the queue dedupes a job on (NIC-1419): a job is dropped when any of its keys was seen
 * before.
 * - The chat event: Slack retries an event it thinks we missed, with the same event id.
 * - The message: in a DM, one message that also mentions the app arrives as both a `message.im`
 *   and an `app_mention` event, with different event ids. For a stop job, this keeps one stop per
 *   turn, so a second click does nothing.
 */
export function dedupeKeys(job: TurnJob, eventId: string): readonly [string, string] {
  const workspace = `${job.platform}:${job.workspaceId}`;
  return [
    `event:${workspace}:${eventId}`,
    `${job.kind}:${workspace}:${job.channelId}:${job.messageId}`,
  ];
}

/** The thread a job belongs to. One turn runs per thread at a time. */
export function threadKey(job: TurnJob): string {
  return `${job.platform}:${job.workspaceId}:${job.channelId}:${job.threadId}`;
}
