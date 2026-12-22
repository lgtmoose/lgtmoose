import { QUESTION_MAX_AGE_MS, unansweredQuestions, type ChannelMessage } from "./question.js";
import type { FollowUpStore } from "./store.js";

export const FOLLOWUPS_ANNOUNCEMENT =
  "An admin turned on follow-ups in this channel. From now on I look through new messages here for questions nobody has answered, and offer once to help. I keep none of the text and send none of it to an AI model unless you mention me. An admin can stop this with `/coworker followups off`.";
export const FOLLOWUP_OFFER =
  "Nobody has answered this yet, and I may be able to help. Reply here and mention me, and I'll try.";

/** The most channels one pass reads. */
const CHANNELS_PER_PASS = 5;
/** The time a channel may take: three Slack calls of at most ten seconds, and the database. */
export const CHANNEL_BUDGET_MS = 35_000;

export interface FollowUpDeps {
  readonly store: Pick<FollowUpStore, "claim" | "announced" | "offer">;
  /** Whether the kill switch is on. */
  paused(): Promise<boolean>;
  /** Whether the channel is shared with another workspace, or invited to be. */
  shared(channelId: string): Promise<boolean>;
  /** The channel's latest messages since `since`. */
  history(channelId: string, since: Date): Promise<readonly ChannelMessage[]>;
  /** Posts in the channel, or in the thread of the message `threadId`. */
  post(channelId: string, text: string, threadId?: string): Promise<void>;
  now(): Date;
  timeLeft(): number;
}

export interface FollowUpResult {
  readonly checked: number;
  readonly offered: number;
  readonly failed: number;
}

/**
 * One pass of ambient follow-ups (NIC-1982), after the scheduler's routines. In each channel an
 * admin turned them on in, it first tells the channel so and reads nothing. From then on, every half
 * hour, it reads the messages since, and offers on at most one unanswered question, in its thread.
 * An offer is fixed text and calls no model. An offer is recorded before it is posted, so a failed
 * post is never tried again. A channel that fails is logged, without any text, and read again at
 * its next turn.
 */
export async function sendFollowUps(deps: FollowUpDeps): Promise<FollowUpResult> {
  const result = { checked: 0, offered: 0, failed: 0 };
  if (deps.timeLeft() < CHANNEL_BUDGET_MS || (await deps.paused())) return result;
  while (result.checked < CHANNELS_PER_PASS && deps.timeLeft() >= CHANNEL_BUDGET_MS) {
    const now = deps.now();
    const channel = await deps.store.claim(now);
    if (channel === undefined) break;
    result.checked += 1;
    try {
      if (await checkChannel(deps, channel.channelId, channel.announcedAt, now)) {
        result.offered += 1;
      }
    } catch (error) {
      result.failed += 1;
      console.error("coworker: a channel's follow-ups failed", {
        channel: channel.channelId,
        error: error instanceof Error ? error.message : "unknown error",
      });
    }
  }
  return result;
}

/** Announces follow-ups in a channel, or offers there. Resolves whether it offered. */
async function checkChannel(
  deps: FollowUpDeps,
  channelId: string,
  announcedAt: Date | undefined,
  now: Date,
): Promise<boolean> {
  // The coworker never answers in a channel shared with another workspace, so it reads none.
  if (await deps.shared(channelId)) return false;
  if (announcedAt === undefined) {
    await deps.post(channelId, FOLLOWUPS_ANNOUNCEMENT);
    await deps.store.announced(channelId, now);
    return false;
  }
  const since = new Date(Math.max(announcedAt.getTime(), now.getTime() - QUESTION_MAX_AGE_MS));
  for (const messageId of unansweredQuestions(await deps.history(channelId, since), now)) {
    if (await deps.store.offer(channelId, messageId, now)) {
      await deps.post(channelId, FOLLOWUP_OFFER, messageId);
      return true;
    }
  }
  return false;
}
