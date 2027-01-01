import { QUESTION_MAX_AGE_MS, unansweredQuestions, type ChannelMessage } from "./question.js";
import type { FollowUpStore } from "./store.js";

export const FOLLOWUPS_ANNOUNCEMENT =
  "An admin turned on follow-ups in this channel. From now on I look through new messages here for questions nobody has answered, and offer once to help. I keep none of the text and send none of it to an AI model unless you mention me. An admin can stop this with `/coworker followups off`.";
export const FOLLOWUP_OFFER =
  "Nobody has answered this yet, and I may be able to help. Reply here and mention me, and I'll try.";

/** The most channels one pass reads. */
const CHANNELS_PER_PASS = 5;
/** The time a channel may take: three Slack calls of at most ten seconds, and three queries of five. */
export const CHANNEL_BUDGET_MS = 45_000;
/** The time one question may take: two Slack calls of at most ten seconds, and two queries of five. */
export const QUESTION_BUDGET_MS = 30_000;

export interface FollowUpDeps {
  readonly store: Pick<FollowUpStore, "claim" | "announced" | "offer" | "turnOff">;
  /**
   * Whether the channel, as Slack shows it now, may be read: not shared with another workspace, in
   * its Grid org or not, and not one a question would pause because it was made public (NIC-1673).
   */
  mayRead(channelId: string): Promise<boolean>;
  /** Whether the month's spend leaves no room for a turn, so an answer to an offer is refused. */
  monthSpent(): Promise<boolean>;
  /** Whether the error says the bot can't post in the channel: not in it, or archived or deleted. */
  channelGone(error: unknown): boolean;
  /** The channel's latest messages since `since`. `cut`: there are older ones it left out. */
  history(
    channelId: string,
    since: Date,
  ): Promise<{ readonly messages: readonly ChannelMessage[]; readonly cut: boolean }>;
  /** Whether the coworker would take a question from this person, so an offer isn't then refused. */
  mayAsk(userId: string): Promise<boolean>;
  /** Posts in the channel, or in the thread of the message `threadId`. Resolves when it was posted. */
  post(channelId: string, text: string, threadId?: string): Promise<Date>;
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
 * Someone the coworker would refuse gets no offer (NIC-2253). An offer is fixed text and calls no model. An offer is recorded before it is posted, so a failed
 * post is never tried again. A channel that fails is logged, without any text, and read again at
 * its next turn. In one the bot can't post in, follow-ups are turned off (NIC-1996). Once the
 * month's spend leaves no room for a turn, a pass does nothing (NIC-2211).
 */
export async function sendFollowUps(deps: FollowUpDeps): Promise<FollowUpResult> {
  const result = { checked: 0, offered: 0, failed: 0 };
  if (await deps.monthSpent()) return result;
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
      if (deps.channelGone(error)) {
        await deps.store.turnOff(channel.channelId);
        console.warn("coworker: turned follow-ups off in a channel the bot can't post in", {
          channel: channel.channelId,
        });
        continue;
      }
      result.failed += 1;
      console.error("coworker: a channel's follow-ups failed", {
        channel: channel.channelId,
        error: error instanceof Error ? error.message : "unknown error",
      });
    }
  }
  return result;
}

/** Whether to offer to this person. One who can't be looked up gets none, and others still may. */
async function answerable(deps: FollowUpDeps, channelId: string, userId: string): Promise<boolean> {
  try {
    return await deps.mayAsk(userId);
  } catch (error) {
    console.error("coworker: couldn't look up who asked a question", {
      channel: channelId,
      error: error instanceof Error ? error.message : "unknown error",
    });
    return false;
  }
}

/** Announces follow-ups in a channel, or offers there. Resolves whether it offered. */
async function checkChannel(
  deps: FollowUpDeps,
  channelId: string,
  announcedAt: Date | undefined,
  now: Date,
): Promise<boolean> {
  // Where the coworker wouldn't answer, it reads nothing and offers nothing.
  if (!(await deps.mayRead(channelId))) return false;
  if (announcedAt === undefined) {
    // The message's own time, so nothing posted before it is ever read.
    await deps.store.announced(channelId, await deps.post(channelId, FOLLOWUPS_ANNOUNCEMENT));
    return false;
  }
  const since = new Date(Math.max(announcedAt.getTime(), now.getTime() - QUESTION_MAX_AGE_MS));
  const { messages, cut } = await deps.history(channelId, since);
  const readFrom = cut
    ? Math.min(...messages.map(({ ts }) => Number(ts) * 1000))
    : now.getTime() - QUESTION_MAX_AGE_MS;
  const questions = unansweredQuestions(messages, now, new Date(readFrom));
  for (const { messageId, userId } of questions) {
    if (deps.timeLeft() < QUESTION_BUDGET_MS) return false;
    // Not recorded, so it takes none of the day's offers (NIC-2253).
    if (!(await answerable(deps, channelId, userId))) continue;
    if (await deps.store.offer(channelId, messageId, now)) {
      await deps.post(channelId, FOLLOWUP_OFFER, messageId);
      return true;
    }
  }
  return false;
}
