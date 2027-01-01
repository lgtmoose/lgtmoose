import type Anthropic from "@anthropic-ai/sdk";

import type {
  AudienceMember,
  ChatAccount,
  Decide,
  Label,
  LabelledField,
  Principal,
  RunPlace,
  RunToken,
  ToolDescriptor,
  ToolGateway,
} from "../contracts/index.js";
import type { SlackReply } from "../links/index.js";
import type { Reservation, SpendPlace } from "../model/index.js";
import type { RunJob } from "../queue/index.js";
import { resolveAudience, type AudienceSource } from "../audience/index.js";
import type { Admission, RefusalReason } from "../chat/index.js";
import { isOutage } from "../chat/slack/index.js";
import { turnIdFor } from "../gateway/index.js";
import { resolvePrincipal, type IdentitySource } from "../identity/index.js";
import {
  HELD_NOTICE,
  STOPPED_NOTICE,
  MAX_REPLY_CHARS,
  runTurn,
  statusNotice,
  type ModelPort,
  type Pricing,
  type TurnCaps,
  type TurnOutcome,
  type TurnStatus,
} from "../loop/index.js";
import { channelRefused, failureDetail } from "./failure.js";
import {
  dmNotice,
  failedReply,
  markAnswer,
  noticeReply,
  planReply,
  restLostReply,
  ReplyStream,
  workingMessage,
  type ReplyPlan,
  type WorkingMessage,
  wrap,
} from "../reply/index.js";

/** A turn, or a scheduled routine's run, which runs the same way (NIC-1959). */
type TurnRequest = RunJob;

/** Where a message goes in chat: a thread, by its channel and the thread's first message. */
export interface ThreadRef {
  readonly channelId: string;
  readonly threadId: string;
}

/** What a turn posts, behind the chat adapter (Slack's `chat.postMessage` and `chat.update`). */
/** Thrown by `ChatPoster.update` when the message no longer exists, as when someone deleted it. */
export class MessageGoneError extends Error {
  constructor() {
    super("The message no longer exists.");
    this.name = "MessageGoneError";
  }
}

/** Thrown by `ThreadReader.read` when the asker's message is no longer in the thread (NIC-2323). */
export class QuestionGoneError extends Error {
  constructor() {
    super("The asker's message is no longer in the thread.");
    this.name = "QuestionGoneError";
  }
}

/** Thrown by `ThreadReader.read` when a run's routine was deleted or paused since (NIC-2592). */
export class RoutineGoneError extends Error {
  constructor() {
    super("The routine was deleted or paused before its run read it.");
    this.name = "RoutineGoneError";
  }
}

/**
 * Thrown by `ChatPoster.update` when the chat platform's rate limit refused the update for longer
 * than the adapter waits (NIC-2283). The message is as it was, unless an earlier try of the same
 * update timed out and still landed: an answer posted anew then shows twice, not never.
 */
export class UpdateLimitedError extends Error {
  constructor() {
    super("The update was ratelimited.");
    this.name = "UpdateLimitedError";
  }
}

export interface ChatPoster {
  /**
   * Deletes a message the coworker posted. `once`: with one request, which waits for no rate limit,
   * so it takes nothing from the time other posts may wait.
   */
  remove(channelId: string, messageId: string, tries?: "once"): Promise<void>;
  /** Posts in the thread and resolves with the new message's id. */
  post(thread: ThreadRef, message: SlackReply | WorkingMessage): Promise<string>;
  /**
   * Replaces a message the coworker posted. The adapter sends updates to one message one at a
   * time, in the order they were called: a call is sent only once every earlier call to that
   * message has settled. Each call's time limit starts when its own request is sent, not while it
   * waits. So a slow preview lands before the finished reply, not on top of it.
   *
   * Not covered: a request the adapter gave up on that Slack still applies later, after the next
   * update. That preview holds only what the thread could read when the turn started.
   *
   * A `draft` is a preview a later update replaces, so the adapter may drop it when the chat limits
   * how often it may call; any other update waits for the limit to pass, within the adapter's bound.
   *
   * Throws `MessageGoneError` when the message no longer exists.
   */
  update(
    channelId: string,
    messageId: string,
    message: SlackReply | WorkingMessage,
    kind?: "draft",
  ): Promise<void>;
  /**
   * Sends messages to the account by DM, in order, in the thread of the first, or of `under`. Calls
   * `onBegun` with the first one's id once it has landed.
   */
  dm(
    account: ChatAccount,
    messages: readonly SlackReply[],
    onBegun?: (messageId?: string) => void,
    under?: string,
  ): Promise<void>;
}

/**
 * The thread as the model sees it (the chat adapter reads it by id, so the queue holds no text).
 * Ends with the asker's message `job.messageId`. Throws `QuestionGoneError` when that is gone.
 */
export interface ThreadReader {
  read(job: TurnRequest): Promise<readonly Anthropic.MessageParam[]>;
}

/** Issues the run token for a turn and writes the gateway's record of it (NIC-1425). */
export interface RunIssuer {
  /**
   * `place` is the thread the turn was asked in, kept with the run for its held writes. `turnId` is
   * the same each time this turn runs, so a write held before a crash isn't held twice (NIC-2070).
   */
  issue(
    principal: RunToken["principal"],
    expiresAt: Date,
    place: RunPlace,
    turnId: string,
  ): Promise<RunToken>;
}

/** The organisation's monthly spend cap (`createSpendBudget`, NIC-1491). */
export interface SpendGate {
  reserve(place: SpendPlace, reserveUsd: number): Promise<Reservation>;
  settle(id: number, costUsd: number): Promise<{ readonly alerts: readonly number[] }>;
}

export interface TurnDeps {
  /** Whether the kill switch is on (`PauseSwitch.state`, NIC-1661). */
  readonly paused: () => Promise<boolean>;
  /**
   * How long the chat app asked to wait, in milliseconds, or undefined when `error` isn't its rate
   * limit. The admission check, the asker check and the thread read wait it out (NIC-2438). Without it, neither does.
   */
  readonly rateLimitMs?: (error: unknown) => number | undefined;
  /**
   * Whether the coworker takes this question at all (`admit`, NIC-1477): not from another
   * workspace, a guest, or in a shared channel. Read before anything else about the question.
   */
  readonly admission: (job: TurnRequest) => Promise<Admission>;
  readonly identity: IdentitySource;
  readonly audience: AudienceSource;
  readonly thread: ThreadReader;
  /**
   * Text from outside the chat that the turn reads with the thread, such as the webhook request that
   * started a routine's run (NIC-1980). Its label counts for the reply as a tool result's does.
   */
  readonly attached?: (job: TurnRequest) => Promise<LabelledField | undefined>;
  readonly poster: ChatPoster;
  /**
   * The coworker's messages in the thread that still have this question's stop button, as a crashed
   * try, or a post that failed after the chat app took it, leaves them. They are deleted once the
   * turn's own first message is there (NIC-2321). When it throws, that message isn't posted, and the
   * queue runs the turn again (NIC-2598).
   */
  readonly leftover?: (job: TurnRequest) => Promise<readonly string[]>;
  /** Whether the turn started before, so a crashed try may have left messages. */
  readonly retry?: boolean;
  /** For tests: the wait before the working message is posted, or the cost recorded, again. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly runs: RunIssuer;
  readonly gateway: ToolGateway;
  readonly model: ModelPort;
  readonly decide: Decide;
  readonly spend: SpendGate;
  /**
   * Called with the alert percents the month's spend reached for the first time this month. The turn
   * waits for it; an error from it is dropped, and that alert isn't offered again.
   */
  readonly spendAlert?: (percents: readonly number[]) => void | Promise<void>;
  readonly system: string;
  /**
   * The custom sources the asker can't read now, because they haven't connected them, their
   * sign-in can't be refreshed (NIC-1871), or the source answered it with 401 (NIC-1881). It
   * is read after the turn's tools are listed. The turn tells the model their names and how to
   * connect, so it can say so when the question needs one. Without it, the model isn't told.
   */
  readonly unconnected?: (principal: Principal) => Promise<readonly string[]>;
  /**
   * The sources that failed to list their tools for this run (NIC-2243), read after the turn's
   * tools are listed. The turn tells the model the names of those that aren't in `unconnected`.
   * Without it, the model isn't told.
   */
  readonly unanswered?: (token: RunToken) => readonly Unanswered[];
  readonly caps: TurnCaps;
  readonly pricing: Pricing;
  /** The longest reply one model request may write, in tokens, thinking included. */
  readonly maxReplyTokens: number;
  readonly maxToolResultChars: number;
  /** The least time between two streamed previews, in milliseconds. */
  readonly previewIntervalMs: number;
  /** How long the finished reply waits for a preview still being posted, in milliseconds. */
  readonly previewSettleMs: number;
  readonly now?: () => number;
}

export type TurnResult =
  /** The kill switch is on, so the turn didn't start: the thread says so. */
  | { readonly kind: "paused" }
  | { readonly kind: "refused-admission"; readonly reason: RefusalReason }
  | { readonly kind: "refused-asker"; readonly reason: string }
  /** The month's spend cap would be passed, so the turn didn't start: the thread says so. */
  | { readonly kind: "over-budget" }
  /**
   * The outcome is posted. A reply may be only its first parts, if Slack refused the rest. With
   * `restUntold` nothing says so, since Slack refused that too: the queue does, later (NIC-2626).
   */
  | {
      readonly kind: "answered";
      readonly status: TurnStatus;
      readonly delivery: ReplyPlan["kind"];
      readonly restUntold?: true;
    }
  /**
   * The worker gave up the turn's lease by the time the loop had ended (the loop may have stopped
   * before asking the model anything), so the turn may be running again elsewhere: the working
   * message says it stopped, and nothing else is posted. `told` is whether that was written.
   */
  | { readonly kind: "gave-up"; readonly told: boolean }
  /** The asker deleted the question before the turn read it: the working message is deleted too. */
  | { readonly kind: "question-gone" }
  /** Its routine was deleted or paused before the run read it, and the thread says so. */
  | { readonly kind: "routine-gone" }
  /**
   * Something failed outside the model loop: the working message says so. With `untold` it doesn't,
   * since Slack failed that too, so the queue runs the turn again (`driveTurn`, NIC-2598). Not one
   * that called a write (`acted`), which may be held: the model could word it otherwise, and hold it
   * twice. The queue tells its asker instead, once Slack is back (NIC-2599).
   */
  | {
      readonly kind: "failed";
      readonly stage: Stage;
      readonly untold?: true;
      readonly acted?: true;
    };

/**
 * Where a turn failed: checking the kill switch, checking admission, checking the spend cap,
 * reading the thread, starting the run, the loop, or posting the reply.
 */
type Stage = "pause" | "admission" | "budget" | "thread" | "start" | "run" | "deliver";

/** Not that nothing ran: an earlier try of the run may have. */
const ROUTINE_GONE_NOTICE = "_This routine was deleted or paused, so I stopped._";
const FAILED_NOTICE = "_Something went wrong, so I stopped. Try again in a moment._";
/**
 * Sent by DM when the channel refuses `FAILED_NOTICE` (`channelRefused`, NIC-2567). A turn that
 * held a write doesn't ask for the question again: that would hold the same change twice.
 */
export const unpostedNotice = (channelId: string, held = false): string => {
  const lost = `I couldn't finish my answer in <#${channelId}>: I can't post there any more.`;
  return held ? `_${lost}_\n\n${HELD_NOTICE}` : `_${lost} Ask me again here._`;
};
/**
 * Sent by DM when no try of a turn finished and its channel takes no notice (NIC-2703). Like
 * `CRASHED_NOTICE`, it may follow an answer, and where writes are on, a try may have held a change.
 */
export const unansweredNotice = (job: RunJob, mayHaveWritten: boolean): string => {
  if (job.kind === "routine") {
    return `_A routine's run in <#${job.channelId}> failed, and I can't reply there to say so._`;
  }
  const lost = `Something went wrong with your question in <#${job.channelId}>, and I can't reply there.`;
  const look = mayHaveWritten
    ? " Look at my other messages here first: something may already be done, or be waiting for your yes or no."
    : "";
  return `_${lost}${look} If you have no complete answer from me, ask me here._`;
};
/** Whether a routine's run that ended so pauses its routine for good (`pauseRefusedRoutine`). */
export function stopsRoutine(result: TurnResult): boolean {
  if (result.kind === "refused-asker") return true;
  return (
    result.kind === "refused-admission" &&
    ["guest", "other-workspace", "shared-channel"].includes(result.reason)
  );
}
/** Ends a refusal that stops a routine: getting past it doesn't start the routine again (NIC-2710). */
const ROUTINE_STOPPED_TEXT =
  "*This routine has stopped, and won't start again by itself.* To have it again once this is fixed, an admin runs `/coworker routine add` in the channel it should post in, sets up its webhook again if it had one, and deletes the old one. `/coworker routine list` shows what it asks.";

/** Posted after a reply when a later part failed (NIC-2146). Slack may still have taken that part. */
export const REST_LOST_NOTICE = "_Part of this answer may be missing: I couldn't post all of it._";
/** Posted once Slack is back, when `REST_LOST_NOTICE` couldn't be: maybe under later messages (NIC-2626). */
export const REST_LOST_LATER_NOTICE =
  "_Part of an earlier answer of mine, here or in our DM, may be missing: I couldn't post all of it. If I stopped before I was done, the missing part said so._";
export const GAVE_UP_NOTICE =
  "_I lost my hold on this question, so I stopped. If no answer follows, ask again._";

/** Posted when a turn's worker crashed on its last attempt, maybe after it had answered (NIC-2186). */
export const CRASHED_NOTICE =
  "_Something went wrong while I worked on this question, so I stopped. If there's no complete answer above, ask again._";

/**
 * Follows a stopped question's notice, and `REST_LOST_LATER_NOTICE`, where writes are on (NIC-2621).
 * Doesn't say that it is a change: guests may read the thread (NIC-2642).
 */
export const CHECK_DM_NOTICE =
  "_Check our DM first: something may already be done, or be waiting there for your yes or no._";

/**
 * Follows `CRASHED_NOTICE` where writes are on, and `FAILED_NOTICE` after a write: asking again
 * would hold the same change twice (NIC-2599), unless its card was lost too (NIC-2622). The asker may
 * have asked again already: the worker hears of that only at its next heartbeat.
 */
export const CHECK_DM_OR_ASK_NOTICE =
  "_Check our DM first: something may already be done, or be waiting there for your yes or no. If our DM shows neither, ask again, unless you already have: my message there may not have reached you._";

/**
 * The reason `interrupt` aborts with when the worker gave up the turn's lease (`driveTurn`). The
 * queue may already have started the turn again, so the run posts no reply of its own.
 */
export class LeaseGivenUp extends Error {
  override readonly name = "LeaseGivenUp";
}
export const PAUSED_NOTICE =
  "_I'm paused right now, so I can't answer. An admin can turn me back on with `/coworker resume`._";
export const OVER_BUDGET_NOTICE =
  "_I've reached this month's spending limit (the month is in UTC), so I can't answer now. An admin can raise the limit._";

/**
 * Runs one chat turn from its job to its reply (NIC-1423):
 *
 * 0. Checks the kill switch (NIC-1661). While it is on, or when it can't be read, the thread gets a
 *    notice and nothing else happens: no one is looked up and nothing is read or spent.
 * 1. Checks admission (`admit`, NIC-1477): an asker from another workspace, a guest, or a question
 *    in a channel shared with another workspace, a channel no admin has turned on, or a paused
 *    channel gets the refusal in the thread and nothing more.
 *    When the asker or the channel can't be read, it says the turn failed. A rate limit is waited
 *    out first, here, in step 2 and when the thread is read, while half of `caps.maxMs` lasts (NIC-2438).
 * 2. Finds who asked (`resolvePrincipal`). Anyone it refuses gets its reply in the thread, and
 *    nothing is read.
 * 3. Reserves the turn's cost cap (`caps.maxCostUsd`) from the month's spend cap. When that would
 *    pass the cap, or the cap can't be read, the thread gets a notice and nothing is read. Once
 *    the turn has ended, after its reply, its cost is recorded: what the loop spent, with the
 *    most a request it cut short can have cost (`costOf`), all of the reservation when the loop
 *    threw, or nothing when the turn stopped before the loop.
 * 4. Posts the working message with its stop button, twice at most (NIC-2183). A turn tried again also deletes the
 *    working message its crashed try left, once this or a notice from the steps above is there
 *    (`leftover`, NIC-2321).
 * 5. Reads the thread, and when the question was deleted, deletes the working message and ends
 *    (NIC-2323). Issues the run token and runs the loop, streaming the reply into the
 *    working message while `ReplyStream` allows it.
 * 6. Reads who can see the thread again, now, and posts the finished reply where `planReply`
 *    says: the thread, a DM with a notice in the thread, or only a refusal. A turn that stopped
 *    early says why after its text. If the audience can't be read, the thread isn't used.
 *
 * `interrupt` aborts when a newer message or the stop button stops the turn, or when the worker
 * gives up the turn's lease (`LeaseGivenUp`). In that last case the queue may start the turn again
 * at once. So when the lease was given up by the time the loop has ended, the run only replaces
 * its own working message with `GAVE_UP_NOTICE`: it posts no reply, no further thread messages and
 * no DM.
 *
 * Not covered:
 * - The steps before the loop. A notice or refusal they post, and the working message, are still
 *   posted when the lease was given up meanwhile.
 * - A lease given up after the check that follows the loop, while the audience is read again or
 *   the reply is delivered. That run still posts its reply.
 *
 * The worker gives up a lease only once its heartbeats have failed to extend it for most of a
 * lease, which the steps around the loop rarely take.
 */
export async function runChatTurn(
  job: TurnRequest,
  deps: TurnDeps,
  interrupt: AbortSignal,
): Promise<TurnResult> {
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();
  const account: ChatAccount = {
    platform: job.platform,
    workspaceId: job.workspaceId,
    userId: job.userId,
  };
  const where: ThreadRef = { channelId: job.channelId, threadId: job.threadId };
  /** How long the turn has waited for rate limits (`patiently`). */
  let waitedMs = 0;
  /** How much of that was to look for what earlier tries left (`lookForLeft`). */
  let lookedMs = 0;
  /** Those looks failed, so the queue runs the turn again. */
  let unlooked = false;

  /**
   * What earlier tries left (`leftover`, NIC-2598), looked for once more after `FIRST_RETRY_MS`. It waits
   * for rate limits at most a quarter of the turn's time, over all looks, which isn't taken from the thread read's.
   */
  const lookForLeft = async (): Promise<readonly string[]> => {
    const before = waitedMs;
    const fits = (waitMs: number) => lookedMs + waitedMs - before + waitMs <= deps.caps.maxMs / 4;
    const look = () => patiently(async () => deps.leftover?.(job), fits);
    try {
      const found = await look().catch(async (error: unknown) => {
        await sleep(FIRST_RETRY_MS);
        if (interrupt.aborted) throw error;
        return look();
      });
      return found ?? [];
    } catch (error) {
      unlooked = true;
      throw error;
    } finally {
      lookedMs += waitedMs - before;
    }
  };
  /** Posts the turn's first message, and deletes those that crashed tries left. */
  const first = async (
    message: SlackReply | WorkingMessage,
    look = deps.retry === true,
  ): Promise<string> => {
    const leftovers = look ? await lookForLeft() : [];
    const id = await deps.poster.post(where, message);
    for (const left of leftovers) {
      await deps.poster
        .remove(job.channelId, left)
        .catch(() => deps.poster.update(job.channelId, left, noticeReply(MOVED_NOTICE)))
        .catch((error: unknown) => {
          console.warn("coworker: couldn't end a crashed try's message", failureDetail(error));
        });
    }
    return id;
  };
  /**
   * Posts the working message, once more after `FIRST_RETRY_MS` when that fails (NIC-2183): on AWS
   * the queue's own retry comes minutes later. The chat app may have posted the failed one, which
   * its stop button then finds, so it is deleted.
   */
  const firstWorking = async (message: WorkingMessage): Promise<string> => {
    try {
      return await first(message);
    } catch (error) {
      if (unlooked) throw error;
      console.warn(
        "coworker: couldn't post a working message, so trying once more",
        failureDetail(error),
      );
      await sleep(FIRST_RETRY_MS);
      // Stopped, or another worker may have the turn now.
      if (interrupt.aborted) throw error;
      // A slow failure used too much of the turn's time: the queue's retry has all of it again.
      if (now() - startedAt - waitedMs > deps.caps.maxMs / 4) throw error;
      return first(message, true);
    }
  };

  /**
   * Runs `read`, again after each rate limit while the wait `fits`: unless given, while it ends within
   * half of the turn's time, and what `lookForLeft` waited.
   * An interrupt ends the wait, and then the rate limit is thrown.
   */
  const patiently = async <T>(
    read: () => Promise<T>,
    fits = (waitMs: number) => now() - startedAt + waitMs <= deps.caps.maxMs / 2 + lookedMs,
  ): Promise<T> => {
    for (;;) {
      try {
        return await read();
      } catch (error) {
        const waitMs = deps.rateLimitMs?.(error);
        if (waitMs === undefined || interrupt.aborted) throw error;
        if (!fits(waitMs)) throw error;
        console.warn("coworker: a turn waits for a rate limit", {
          waitMs,
          ...failureDetail(error),
        });
        await unlessAborted(sleep(waitMs), interrupt);
        waitedMs += waitMs;
        if (interrupt.aborted) throw error;
      }
    }
  };

  let paused: boolean;
  try {
    paused = await deps.paused();
  } catch (error) {
    logFailure("pause", error);
    await first(failedReply(job, FAILED_NOTICE));
    return { kind: "failed", stage: "pause" };
  }
  if (paused) {
    await first(noticeReply(PAUSED_NOTICE));
    return { kind: "paused" };
  }

  const refuse = async (result: TurnResult, reply: string): Promise<TurnResult> => {
    const stops = job.kind === "routine" && stopsRoutine(result);
    await first(noticeReply(stops ? `${reply}\n${ROUTINE_STOPPED_TEXT}` : reply));
    return result;
  };
  let admission: Admission;
  try {
    admission = await patiently(() => deps.admission(job));
  } catch (error) {
    // Stopped, or its lease given up, during a wait: nothing is posted, so the queue can decide.
    if (interrupt.aborted) throw error;
    logFailure("admission", error);
    await first(failedReply(job, FAILED_NOTICE));
    return { kind: "failed", stage: "admission" };
  }
  if (!admission.admit) {
    return refuse({ kind: "refused-admission", reason: admission.reason }, admission.reply);
  }

  // What admission read of the asker may have expired since, so this can meet the limit too.
  const asker = await patiently(() => resolvePrincipal(deps.identity, account));
  if (!asker.ok) {
    return refuse({ kind: "refused-asker", reason: asker.reason }, asker.reply);
  }
  const principal = asker.principal;
  // An admin may have paused the coworker during a wait. When this can't be read, the queue retries.
  if (waitedMs > 0 && (await deps.paused())) {
    await first(noticeReply(PAUSED_NOTICE));
    return { kind: "paused" };
  }

  let reservation: Reservation;
  try {
    reservation = await deps.spend.reserve(
      {
        workspaceId: job.workspaceId,
        channelId: job.channelId,
        userId: job.userId,
        // Counted against the routine's own cap, which the scheduler checks (NIC-1978).
        ...(job.kind === "routine" ? { routineId: Number(job.routineId) } : {}),
      },
      deps.caps.maxCostUsd,
    );
  } catch (error) {
    logFailure("budget", error);
    await first(failedReply(job, FAILED_NOTICE));
    return { kind: "failed", stage: "budget" };
  }
  if (!reservation.ok) {
    try {
      await first(noticeReply(OVER_BUDGET_NOTICE));
    } finally {
      // Even when the notice fails and the turn is tried again: these are offered only once.
      await sendAlerts(deps, reservation.alerts);
    }
    return { kind: "over-budget" };
  }
  // What the turn spent, recorded once it has answered, so a slow database can't hold the reply.
  const spent = { usd: 0 };
  // Deleted last, so a slow deletion can't hold the answer (NIC-2383).
  const replaced: string[] = [];
  const unread: Promise<unknown>[] = [];
  try {
    return await answer(job, deps, interrupt, {
      principal,
      account,
      where,
      now,
      startedAt,
      spent,
      replaced,
      unread,
      firstWorking,
      patiently,
      waited: () => waitedMs,
    });
  } finally {
    await settle(deps, reservation.id, spent.usd, sleep);
    for (const old of replaced) {
      const remove = () => deps.poster.remove(job.channelId, old, "once");
      try {
        // Nothing deletes it later, and its Stop button does nothing by now (NIC-2681). One that
        // failed slowly isn't tried again: the turn must still be recorded in the time left.
        const started = now();
        await remove().catch(async (error: unknown) => {
          if (now() - started > REMOVE_RETRY_MS) throw error;
          await sleep(REMOVE_RETRY_MS);
          await remove();
        });
      } catch (error) {
        console.warn(
          "coworker: couldn't delete a message that its answer replaced",
          failureDetail(error),
        );
      }
    }
    await Promise.allSettled(unread);
  }
}

/**
 * Records a turn's cost, with a second try when the first fails (NIC-2399), and passes on the alerts
 * it reached. Never throws.
 */
async function settle(
  deps: TurnDeps,
  id: number,
  costUsd: number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  let alerts: readonly number[];
  try {
    ({ alerts } = await deps.spend.settle(id, costUsd).catch(async () => {
      await sleep(SETTLE_RETRY_MS);
      return deps.spend.settle(id, costUsd);
    }));
  } catch (error) {
    // The reservation keeps counting in full, so the cap errs toward spending less.
    console.error(
      "coworker: couldn't record what a turn cost, so its whole reservation counts this month",
      failureDetail(error),
    );
    return;
  }
  await sendAlerts(deps, alerts);
}

/** Passes on the alert percents the month's spend reached, if any. Never throws. */
async function sendAlerts(deps: TurnDeps, alerts: readonly number[]): Promise<void> {
  if (alerts.length === 0 || deps.spendAlert === undefined) return;
  try {
    await deps.spendAlert(alerts);
  } catch {
    // Sending alerts is the caller's job; a failure here must not fail the turn.
  }
}

/** Resolves with `wait`, or as soon as `signal` aborts. */
function unlessAborted(wait: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = () => {
      signal.removeEventListener("abort", end);
      resolve();
    };
    signal.addEventListener("abort", end);
    void wait.then(end);
    if (signal.aborted) end();
  });
}

interface Started {
  /** Runs a read, again after a rate limit (`runChatTurn`). */
  readonly patiently: <T>(read: () => Promise<T>) => Promise<T>;
  /** How long those waits took so far, in milliseconds. */
  readonly waited: () => number;
  readonly principal: RunToken["principal"];
  readonly account: ChatAccount;
  readonly where: ThreadRef;
  readonly now: () => number;
  /** When the turn started: its time cap and its run token both count from here (NIC-2065). */
  readonly startedAt: number;
  /** What the turn spent, which `runChatTurn` records against its reservation at the end. */
  readonly spent: { usd: number };
  /** The messages the turn posted its outcome in place of, for `runChatTurn` to delete. */
  readonly replaced: string[];
  /**
   * The reads a turn may end without, which `runChatTurn` waits for at its end: who can see the
   * thread, for previews, and the tool list a stopped turn didn't wait for. That may be refreshing
   * the asker's sign-in, and a worker that ends before it is stored loses it.
   */
  readonly unread: Promise<unknown>[];
  /** Posts the working message, and resolves with its id. */
  readonly firstWorking: (message: WorkingMessage) => Promise<string>;
}

/**
 * The tools the run may use, and the system prompt with its notes on sources. The tools are listed
 * before the note, so a source that refused the asker's sign-in while listing (a 401) is named in
 * it too (NIC-1881).
 */
async function readTools(deps: TurnDeps, principal: RunToken["principal"], token: RunToken) {
  const tools = await deps.gateway.listTools(token);
  const unconnected = (await deps.unconnected?.(principal)) ?? [];
  const unanswered = (deps.unanswered?.(token) ?? []).filter(
    ({ name }) => !unconnected.includes(name),
  );
  return {
    tools,
    system: withUnansweredNote(withConnectNote(deps.system, unconnected), unanswered),
  };
}

/** The wait before a working message that couldn't be posted is posted again. */
const FIRST_RETRY_MS = 1000;
/** The wait before a cost that couldn't be recorded is sent again. */
const SETTLE_RETRY_MS = 1000;
/** How long before a message that the answer replaced is deleted again, when that failed. */
const REMOVE_RETRY_MS = 1_000;
/** Ends a crashed try's message that can't be deleted. */
const MOVED_NOTICE = "_I started again below._";

async function answer(
  job: TurnRequest,
  deps: TurnDeps,
  interrupt: AbortSignal,
  {
    principal,
    account,
    where,
    now,
    startedAt,
    spent,
    replaced,
    unread,
    firstWorking,
    patiently,
    waited,
  }: Started,
): Promise<TurnResult> {
  const workspace = { platform: job.platform, workspaceId: job.workspaceId };
  const waitedBefore = waited();
  let workingId = await firstWorking(workingMessage(job.messageId));
  /**
   * Shows the outcome in place of the working message, or as a new one if that was deleted
   * (NIC-2182) or can't be updated for a rate limit, which Slack has apart for new messages
   * (NIC-2283). In the second case the old one, whose Stop button does nothing by then, is deleted
   * once the turn ends (NIC-2383).
   */
  const replaceWorking = async (message: SlackReply): Promise<void> => {
    try {
      await deps.poster.update(job.channelId, workingId, message);
    } catch (error) {
      if (!(error instanceof MessageGoneError || error instanceof UpdateLimitedError)) throw error;
      const old = workingId;
      workingId = await deps.poster.post(where, message);
      if (error instanceof UpdateLimitedError) replaced.push(old);
    }
  };
  /** The model called a write, whatever came of it: the call may be cut short, or its answer lost. */
  let calledWrite = false;
  const watched: ToolGateway = {
    listTools: (run) => deps.gateway.listTools(run),
    call: (run, call) => {
      calledWrite ||= tools.some((tool) => tool.name === call.name && !tool.readOnly);
      return deps.gateway.call(run, call);
    },
  };
  const fail = async (stage: Stage, error: unknown, held = false): Promise<TurnResult> => {
    logFailure(stage, error);
    try {
      // An asker who stopped the turn, or asked again, isn't told to ask again.
      const [notice, checkDm] =
        interrupt.aborted && !gaveUp(interrupt)
          ? [STOPPED_NOTICE, CHECK_DM_NOTICE]
          : [FAILED_NOTICE, CHECK_DM_OR_ASK_NOTICE];
      const text = calledWrite ? `${notice}\n\n${checkDm}` : notice;
      await replaceWorking(failedReply(job, text));
    } catch (refused) {
      // Not after a timeout: the notice may have landed, and the turn's time may be used up. Nor
      // when the answer's own post failed on the way: it may have landed.
      const unanswered = stage !== "deliver" || !isOutage(error);
      if (unanswered && channelRefused(refused) && !job.channelId.startsWith("D")) {
        await deps.poster
          .dm(account, [noticeReply(unpostedNotice(job.channelId, held))])
          .catch(() => undefined);
      }
      if (isOutage(refused) || deps.rateLimitMs?.(refused) !== undefined) {
        logFailure(stage, refused);
        return { kind: "failed", stage, untold: true, ...(calledWrite ? { acted: true } : {}) };
      }
    }
    return { kind: "failed", stage };
  };
  const giveUp = async (): Promise<TurnResult> => {
    // Never as a new message: the turn may have been answered by another run meanwhile.
    const told = await deps.poster
      .update(job.channelId, workingId, noticeReply(GAVE_UP_NOTICE))
      .then(
        () => true,
        () => false,
      );
    return { kind: "gave-up", told };
  };

  let messages: readonly Anthropic.MessageParam[];
  let attached: LabelledField | undefined;
  let startAudience: AudienceMember[] = [];
  let token: RunToken;
  let tools: readonly ToolDescriptor[];
  let system: string;
  try {
    messages = await patiently(() => deps.thread.read(job)).catch((error: unknown) => {
      // Stopped while it waited: the loop, which reads nothing then, says so.
      const stopped = interrupt.aborted && deps.rateLimitMs?.(error) !== undefined;
      if (stopped && !gaveUp(interrupt)) return [];
      throw error;
    });
    // As in step 2: nothing has gone to the model yet.
    if (waited() > waitedBefore && (await deps.paused())) {
      await replaceWorking(noticeReply(PAUSED_NOTICE));
      return { kind: "paused" };
    }
    attached = await deps.attached?.(job);
  } catch (error) {
    if (gaveUp(interrupt) && !(error instanceof QuestionGoneError)) return giveUp();
    if (error instanceof RoutineGoneError) {
      await replaceWorking(noticeReply(ROUTINE_GONE_NOTICE)).catch(async (refused: unknown) => {
        logFailure("thread", refused);
        if (!channelRefused(refused) || job.channelId.startsWith("D")) return;
        const told = `_A routine in <#${job.channelId}> was deleted or paused, so I stopped its run._`;
        await deps.poster.dm(account, [noticeReply(told)]).catch(() => undefined);
      });
      return { kind: "routine-gone" };
    }
    if (!(error instanceof QuestionGoneError)) return fail("thread", error);
    console.warn("coworker: a question was deleted before it was read");
    try {
      await deps.poster.remove(job.channelId, workingId);
    } catch (failed) {
      logFailure("thread", failed);
      // Never as a new message: there is no question to put it under.
      await deps.poster
        .update(job.channelId, workingId, failedReply(job, FAILED_NOTICE))
        .catch(() => undefined);
    }
    return { kind: "question-gone" };
  }
  // Only for previews, so the model doesn't wait for it: a large channel's takes seconds (NIC-2714).
  // Resources aren't known yet: a field labelled for one stops the stream, and the finished reply
  // reads the audience again with its resources. Until it is read, or when it can't be, it is empty,
  // and the stream stops at the first label (NIC-2062).
  const startRead = inTime(resolveAudience(deps.audience, workspace, job.channelId, [])).then(
    (read) => {
      startAudience = read;
    },
    logUnreadAudience,
  );
  // A worker that ended before it would leave a listing that the next question may wait for.
  unread.push(startRead);
  // A webhook's body may be shown to the whole channel, so its run has both reads apart, as its answer
  // is refused when they fall on the same partial listing. Nobody waits for a routine.
  if (attached !== undefined) await startRead;
  try {
    token = await deps.runs.issue(
      principal,
      new Date(startedAt + deps.caps.maxMs),
      { channelId: job.channelId, threadId: job.threadId },
      turnIdFor(job.platform, job.workspaceId, job.channelId, job.messageId),
    );
    // A stop doesn't wait for a slow source (NIC-2658): `runTurn` then ends before it asks the model.
    const reading = readTools(deps, principal, token);
    const read = reading.then(
      () => undefined,
      () => undefined,
    );
    await unlessAborted(read, interrupt);
    ({ tools, system } = interrupt.aborted ? { tools: [], system: deps.system } : await reading);
    if (interrupt.aborted) unread.push(reading);
  } catch (error) {
    return fail("start", error);
  }

  const context = {
    principal,
    channelId: job.channelId,
    threadId: job.threadId,
    decide: deps.decide,
  };
  const stream = new ReplyStream({
    ...context,
    get audience() {
      return startAudience;
    },
    minIntervalMs: deps.previewIntervalMs,
    now,
    show: (preview) =>
      deps.poster.update(job.channelId, workingId, workingMessage(job.messageId, preview), "draft"),
  });

  let outcome;
  try {
    outcome = await runTurn({
      model: deps.model,
      gateway: watched,
      token,
      system,
      tools,
      messages,
      attached,
      caps: deps.caps,
      pricing: deps.pricing,
      maxReplyTokens: deps.maxReplyTokens,
      interrupt,
      onText: (delta, labels) => stream.push(delta, labels),
      maxToolResultChars: deps.maxToolResultChars,
      now,
      startedAt,
    });
  } catch (error) {
    // What the loop spent before it threw is unknown, so all of the reservation counts.
    spent.usd = deps.caps.maxCostUsd;
    await stream.finish(deps.previewSettleMs);
    if (gaveUp(interrupt)) return giveUp();
    return fail("run", error);
  }
  spent.usd = costOf(outcome, deps.caps.maxCostUsd);
  if (outcome.status.kind === "failed") {
    // The loop's own words, never the provider's. A failed model call also logs its error itself.
    console.error("coworker: a turn failed", { stage: "run", reason: outcome.status.reason });
  }
  await stream.finish(deps.previewSettleMs);
  // The answer's own read isn't made beside it: both would share one listing of the accounts, and
  // fail together.
  await startRead;
  if (gaveUp(interrupt)) return giveUp();

  let audience: AudienceMember[] = [];
  try {
    audience = await inTime(
      resolveAudience(deps.audience, workspace, job.channelId, resourcesOf(outcome.labels)),
    );
  } catch (error) {
    logUnreadAudience(error);
    // Unknown: `decide` refuses the thread for an empty audience, so the reply goes by DM or not
    // at all. A turn that read nothing has no labels and may still answer in the thread, since
    // its reply holds only what the model wrote from the thread.
    audience = [];
  }

  /** Why the turn stopped early, which is also said where the answer isn't. */
  const why = outcome.status.kind === "done" ? undefined : statusNotice(outcome);
  let plan: ReplyPlan;
  /** The thread holds the reply's first part, which a later failure must not overwrite. */
  let begun: SlackReply | undefined;
  /** The asker's DM holds the reply's first part, and the thread says so (NIC-2167). */
  let dmBegun: { readonly messageId: string | undefined } | undefined;
  try {
    const notice = statusNotice(outcome);
    const text = [notice === undefined ? outcome.text : closeCode(outcome.text), notice]
      .filter((part) => part !== undefined && part !== "")
      .join("\n\n");
    // A turn that wrote nothing has only the notice or the empty reply, both fixed text that holds
    // nothing the turn read, so the thread gets it, not a DM called an answer (NIC-2230).
    const labels = outcome.text === "" ? [] : outcome.labels;
    plan = markAnswer(
      planReply({ ...context, text, labels, audience, stopped: why }),
      turnIdFor(job.platform, job.workspaceId, job.channelId, job.messageId),
    );
    await deliver(plan, deps.poster, replaceWorking, where, account, {
      thread: (first) => {
        begun = first;
      },
      dm: (messageId) => {
        dmBegun = { messageId };
      },
    });
  } catch (error) {
    // Why the turn stopped was at the end of the reply, so it is said again.
    const lost = why === undefined ? REST_LOST_NOTICE : `${REST_LOST_NOTICE}\n\n${why}`;
    if (dmBegun !== undefined || begun !== undefined) logFailure("deliver", error);
    let told = true;
    const untold = () => (told ? {} : { restUntold: true as const });
    if (dmBegun !== undefined) {
      try {
        await deps.poster.dm(account, [noticeReply(lost)], undefined, dmBegun.messageId);
      } catch {
        // Slack limits new posts apart from updates, so the thread's notice says it instead.
        console.warn("coworker: couldn't send by DM that part of an answer may be missing");
        const both = noticeReply(`${dmNotice(audience, why)}\n\n${REST_LOST_NOTICE}`);
        await replaceWorking(restLostReply(job, both)).catch(() => {
          told = false;
        });
      }
      return { kind: "answered", status: outcome.status, delivery: "dm", ...untold() };
    }
    if (begun !== undefined) {
      try {
        await deps.poster.post(where, failedReply(job, lost, true));
      } catch {
        // Slack limits new posts apart from updates, so the first part says it when it has room
        // (NIC-2153), with as much of why the turn stopped as fits.
        console.warn("coworker: couldn't post that part of an answer may be missing");
        const reasons = why === undefined ? [] : why.split("\n\n");
        const text = [reasons, reasons.slice(-1), reasons.slice(0, 1), []]
          .map((shown) => [begun?.text ?? "", REST_LOST_NOTICE, ...shown].join("\n\n"))
          .find((full) => full.length <= MAX_REPLY_CHARS);
        told = text !== undefined;
        if (text !== undefined) {
          const first = wrap(text, { ...context, audience }, "thread-reply");
          const said = restLostReply(job, first);
          await deps.poster.update(job.channelId, workingId, said).catch(() => {
            told = false;
          });
        }
      }
      return { kind: "answered", status: outcome.status, delivery: "thread", ...untold() };
    }
    return fail("deliver", error, outcome.held);
  }
  return { kind: "answered", status: outcome.status, delivery: plan.kind };
}

/** The text with a code block it stops inside closed, so what follows isn't code (NIC-2287). */
function closeCode(text: string): string {
  return text.split("```").length % 2 === 0 ? `${text}\n\`\`\`` : text;
}

/** The person is told only that something went wrong, so the log says what (NIC-2226). */
function logFailure(stage: Stage, error: unknown): void {
  console.error("coworker: a turn failed", { stage, ...failureDetail(error) });
}

/**
 * How long a turn may read who can see the thread, for its previews (NIC-2451), and again wait for it
 * for the finished reply. In a very large channel the read can take minutes while Slack is slow. The
 * first read only decides what may stream. After the second, what is left of the worker's time after the turn's cap
 * is for posting the answer (NIC-2440). A slow listing of the accounts may take `MAX_LIST_MS` and
 * one request (25 seconds in all), and still answer.
 */
export const AUDIENCE_MS = 25_000;

class AudienceTimeoutError extends Error {
  override name = "AudienceTimeoutError";
}

/** The read's audience, or an error after `AUDIENCE_MS`. The read itself is left to end. */
async function inTime(read: Promise<AudienceMember[]>): Promise<AudienceMember[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AudienceTimeoutError()), AUDIENCE_MS);
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Without the audience, an answer that used a tool goes by DM or nowhere. */
function logUnreadAudience(error: unknown): void {
  console.warn("coworker: couldn't read who can see a thread", failureDetail(error));
}

function gaveUp(interrupt: AbortSignal): boolean {
  return interrupt.aborted && interrupt.reason instanceof LeaseGivenUp;
}

async function deliver(
  plan: ReplyPlan,
  poster: ChatPoster,
  replaceWorking: (message: SlackReply) => Promise<void>,
  where: ThreadRef,
  account: ChatAccount,
  onBegun: {
    readonly thread: (first: SlackReply) => void;
    readonly dm: (messageId?: string) => void;
  },
): Promise<void> {
  switch (plan.kind) {
    case "thread": {
      const [first, ...rest] = plan.messages;
      if (first !== undefined) {
        await replaceWorking(first);
        onBegun.thread(first);
      }
      for (const message of rest) {
        await poster.post(where, message);
      }
      return;
    }
    case "dm": {
      // The notice goes first, so the thread doesn't keep a preview once the reply has moved. The
      // answer is sent even when the notice can't be, which is then tried again (NIC-2283).
      const noticed = await replaceWorking(plan.threadNotice).then(
        () => true,
        () => false,
      );
      let begun = false;
      try {
        await poster.dm(account, plan.messages, (messageId) => {
          begun = true;
          onBegun.dm(messageId);
        });
        begun = true;
      } finally {
        if (!noticed && begun) {
          await replaceWorking(plan.threadNotice).catch((error: unknown) => {
            console.warn("coworker: couldn't say in the thread that an answer went by DM", {
              ...failureDetail(error),
            });
          });
        }
      }
      return;
    }
    case "refused":
      await replaceWorking(plan.threadNotice);
      return;
  }
}

/**
 * What a finished loop spent. The usage of a request it cut short never arrived, so the most that
 * request can have cost counts (`unansweredUsd`, NIC-2087), up to the turn's reservation.
 */
function costOf({ usage, unansweredUsd }: TurnOutcome, reservedUsd: number): number {
  return Math.max(usage.costUsd, Math.min(usage.costUsd + unansweredUsd, reservedUsd));
}

/** The resources that source-access labels name, once each. */
function resourcesOf(labels: readonly Label[]): string[] {
  const resources = new Set<string>();
  for (const label of labels) {
    if (label.readers.kind === "source-access") resources.add(label.readers.resource);
  }
  return [...resources];
}

/**
 * The system prompt with a note naming the custom sources the asker hasn't connected (NIC-1871).
 * The names come from the deploy config, never from a message. The model offers none of their
 * tools, so the note is how it can tell the asker why and what to run.
 */
export function withConnectNote(system: string, unconnected: readonly string[]): string {
  if (unconnected.length === 0) return system;
  const names = unconnected.map((name) => `\`${name}\``).join(", ");
  return `${system}\nThe asker hasn't connected these sources, so you have none of their tools: ${names}. If answering needs one of them, say so, and tell them to run \`/coworker connect <source>\`, which sends them a link only they see.`;
}

/** A source that failed to list its tools. `refused`: it refused the team's token (NIC-2686). */
interface Unanswered {
  readonly name: string;
  readonly refused: boolean;
}

/**
 * The system prompt with a note naming the sources that failed to list their tools for this turn
 * (NIC-2243), so an answer that needs one says so. The names come from the deploy config.
 */
export function withUnansweredNote(system: string, unanswered: readonly Unanswered[]): string {
  const named = (refused: boolean) =>
    unanswered
      .filter((source) => source.refused === refused)
      .map(({ name }) => `\`${name}\``)
      .join(", ");
  const unreached = named(false);
  const refused = named(true);
  return [
    system,
    ...(unreached === ""
      ? []
      : [
          `These sources couldn't be reached just now, so you have none of their tools: ${unreached}. If answering needs one of them, say that you couldn't reach it, and suggest trying again later.`,
        ]),
    ...(refused === ""
      ? []
      : [
          `These sources refused the team's token, so you have none of their tools: ${refused}. If answering needs one of them, say so, and that an admin must check that token, since trying again won't help.`,
        ]),
  ].join("\n");
}
