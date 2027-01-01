import type { TurnJob } from "../contracts/index.js";
import { nextRun, parseSchedule } from "./schedule.js";
import { CHANNEL_GONE_REASON, type DueRoutine, type Routine, type RoutineStore } from "./store.js";

/** The most routines one pass starts; the rest are due still and start on the next pass. */
export const MAX_DUE_PER_PASS = 50;

/**
 * The time a pass keeps to start one more routine (NIC-1966): a channel lookup and two tries at
 * the header, each up to the Slack client's 10-second timeout, the wait between them
 * (`MAX_RETRY_WAIT_MS`), the queue and the wake-up. A
 * pass with less than this left claims no more, so a routine it claims is started or logged
 * before the pass is cut off. The rest stay due and start on the next pass, late.
 */
export const RUN_BUDGET_MS = 40_000;

/** The time a pass keeps to send one DM: two calls of up to 10 seconds, and the 15 a DM may wait out a rate limit. */
export const TELL_BUDGET_MS = 35_000;

/** The longest a pass waits to post a header again after Slack rate-limits it (NIC-1966). */
export const MAX_RETRY_WAIT_MS = 5_000;

export interface SchedulerDeps {
  readonly store: Pick<RoutineStore, "claimDue" | "pause" | "toldCapped" | "assignRequest">;
  /** The routine's spend this month, and the month (`readRoutineSpend`, NIC-1978). */
  readonly spend: (
    routineId: number,
  ) => Promise<{ readonly period: string; readonly spentUsd: number }>;
  /** The monthly spend at which a routine stops (`routineCapUsd`). */
  readonly capUsd: number;
  /** Whether the coworker's own monthly cap would refuse a turn now (NIC-2138). */
  readonly monthSpent: () => Promise<boolean>;
  /** Whether the kill switch is on (`PauseSwitch.state`, NIC-1661). */
  readonly paused: () => Promise<boolean>;
  /**
   * Whether the coworker may answer in a channel: on and not paused, as stored
   * (`ChannelPauses.storedState`), or a group DM, which is always on.
   */
  readonly channelOn: (channelId: string) => Promise<boolean>;
  /** Posts the routine's header in its channel and resolves with the message's id (`ts`). */
  readonly postHeader: (channelId: string, text: string) => Promise<string>;
  /** Sends the routine's creator a DM. */
  readonly tellCreator: (routine: Routine, text: string) => Promise<void>;
  /** Queues the routine's run on the turn queue (`TurnQueue.enqueue`). */
  readonly enqueue: (job: TurnJob, eventId: string) => Promise<unknown>;
  /** Wakes a worker to run what was queued. */
  readonly wake: () => Promise<void>;
  readonly now: () => Date;
  /**
   * Whether an error from checking the channel or posting the header says the bot can never post
   * there (NIC-1962), such as Slack's `channel_not_found`: the routine is paused rather than failed
   * at every due time.
   */
  readonly channelGone: (error: unknown) => boolean;
  /**
   * How long Slack asked to wait, in milliseconds, when an error says a post was rate-limited
   * (NIC-1966); undefined for any other error.
   */
  readonly retryAfterMs: (error: unknown) => number | undefined;
  /** Milliseconds left before the pass is cut off, as a Lambda's remaining time. */
  readonly timeLeft: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface SchedulerResult {
  readonly started: number;
  readonly skipped: number;
  readonly failed: number;
  /** Runs whose routine was paused, its channel gone (NIC-1962). */
  readonly paused: number;
}

/** The header a routine's run answers under, in its channel. */
export function routineHeaderText(routine: Routine): string {
  return `*Routine ${String(routine.id)}*: \`${routine.schedule}\` in ${routine.timeZone}. I answer in this thread, or by DM to whoever added it when not everyone here may read what I looked up.`;
}

/**
 * The monthly spend at which a routine stops (NIC-1978): `coworker.routineMonthlyCapUsd`, else a
 * quarter of the coworker's own cap.
 */
export function routineCapUsd(config: {
  readonly routineMonthlyCapUsd?: number | undefined;
  readonly monthlyCapUsd: number;
}): number {
  return config.routineMonthlyCapUsd ?? config.monthlyCapUsd / 4;
}

/** What a routine that reached its cap says in its channel, once a month, and again at a raised cap. It is not a header. */
export function routineCappedText(routine: Routine): string {
  return `*Routine ${String(routine.id)}* has stopped for this month: it has reached its monthly spend cap. <@${routine.createdBy}>, it runs again on its schedule from the 1st (UTC), or sooner if \`coworker.routineMonthlyCapUsd\` is raised.`;
}

/** What a routine's creator is told by DM when it is paused because its channel is gone (NIC-2704). */
export function routineStoppedText(routine: Routine): string {
  const direct = routine.channelId.startsWith("D");
  const where = direct ? "a DM" : `<#${routine.channelId}>`;
  // Nobody can add an app to a DM between people, or to a group DM that exists.
  const fix = direct
    ? "To have it again, an admin adds it in a DM with me, or in a channel I'm in,"
    : "To have it again, make sure I'm in that channel and may post there. Then, in that channel (for a group DM, in a new one that I'm in), an admin adds it again";
  return `*Routine ${String(routine.id)}* in ${where} has stopped, because I can't post there, and it won't start again by itself. ${fix} with \`/coworker routine add\`, sets up its webhook again if it had one, and deletes the old one. \`/coworker routine list\` shows what it asks.`;
}

/** The routine a header names (`routineHeaderText`), or undefined for any other text (NIC-1960). */
export function routineIdOfHeader(text: string): number | undefined {
  const match = /^\*Routine (\d{1,15})\*: /.exec(text);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/** A routine's next run after `now`, or undefined when its schedule has none (or no longer reads). */
export function nextRunOf(routine: Routine, now: Date): Date | undefined {
  const parsed = parseSchedule(routine.schedule);
  return parsed.ok ? nextRun(parsed.schedule, now, routine.timeZone) : undefined;
}

/**
 * One pass of the routine scheduler (NIC-1961), run once a minute. It claims the routines that are
 * due and sets each one's next run after now, so runs missed while the scheduler was down collapse
 * into one: the first pass back starts the routine once, late. Then, for each:
 *
 * - While the kill switch is on, or the routine's channel is off or paused (a DM, `D…`, or a group
 *   DM is always on), it skips the run and logs it.
 * - Once the routine's finished runs this month have cost its cap (`routineCapUsd`, NIC-1978), it
 *   skips the run, and the first time in a month, or since it last ran, tells its creator in the
 *   channel.
 * - While the coworker's own monthly cap would refuse the run's turn (NIC-2138), it skips the run
 *   and logs it.
 * - Otherwise it posts the routine's header in its channel, and queues a `routine` job that
 *   answers in the header's thread, as the routine's creator. The job is deduped on the routine
 *   and the time it was due.
 *
 * It claims one routine at a time, and only while at least `RUN_BUDGET_MS` is left (NIC-1966); the
 * routines it leaves are due still and start on the next pass. A header post that Slack
 * rate-limits is tried once more after Slack's wait, when that is at most `MAX_RETRY_WAIT_MS`.
 * Any other run that fails to post or queue is logged and not retried: the routine's next run is
 * on time.
 * One whose channel Slack says the bot can never post in (`channelGone`) pauses its routine
 * instead (NIC-1962), and its creator is told by DM (NIC-2704), after the wake-up and only while there is time. A DM not sent is only logged.
 * Once anything is queued, it wakes a worker; a wake-up that can't be sent throws. The kill switch
 * is read before the claim, so a failed read claims nothing. The worker runs the job as a turn: admission, the
 * creator's rights, the spend cap and the audience check apply then (NIC-1959).
 */
export async function startDueRoutines(deps: SchedulerDeps): Promise<SchedulerResult> {
  const stopped: DueRoutine[] = [];
  try {
    return await startDue(deps, stopped);
  } finally {
    // Also when the pass failed: no later pass looks at a paused routine.
    for (const routine of stopped) await tellStopped(deps, routine);
  }
}

/** The pass, which adds each routine it paused to `stopped`. */
async function startDue(deps: SchedulerDeps, stopped: DueRoutine[]): Promise<SchedulerResult> {
  const now = deps.now();
  // Read before the claim, so a failed read claims nothing and every due run waits for the next
  // pass.
  const paused = await deps.paused();
  const next = (routine: Routine) => nextRunOf(routine, now);
  if (paused) {
    // Nothing is posted, so the pass claims every due run at once.
    const due = await deps.store.claimDue(now, MAX_DUE_PER_PASS, next);
    if (due.length > 0) {
      console.log("coworker: skipped the routines due while paused", {
        routines: due.map((routine) => routine.id),
      });
    }
    return { started: 0, skipped: due.length, failed: 0, paused: 0 };
  }
  let started = 0;
  let skipped = 0;
  let failed = 0;
  let pausedRoutines = 0;
  // One claim at a time, each only while the pass has time to start it (NIC-1966), so a slow
  // Slack never leaves a claimed run unstarted and unlogged when the pass is cut off.
  for (let claimed = 0; claimed < MAX_DUE_PER_PASS; claimed += 1) {
    if (deps.timeLeft() < RUN_BUDGET_MS) {
      console.log("coworker: left the routines still due for the next pass: out of time", {
        claimed,
      });
      break;
    }
    // A claim that pauses its routine, its schedule having no run left, returns nothing too, so the
    // pass ends there and the routines behind it start on the next pass.
    let routine: DueRoutine | undefined;
    try {
      [routine] = await deps.store.claimDue(now, 1, next);
    } catch (error) {
      // Runs queued before the failed claim still need a worker.
      if (started > 0) await deps.wake();
      throw error;
    }
    if (routine === undefined) break;
    try {
      const outcome = await startOne(deps, routine, now);
      if (outcome !== "started") {
        skipped += 1;
        console.log(SKIPPED_LOG[outcome], { routine: routine.id, channel: routine.channelId });
        continue;
      }
      started += 1;
    } catch (error) {
      if (deps.channelGone(error) && (await pauseGone(deps, routine))) {
        stopped.push(routine);
        pausedRoutines += 1;
        continue;
      }
      failed += 1;
      console.error("coworker: a routine couldn't start", {
        routine: routine.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // A wake-up that can't be sent throws, so the pass fails and its alarm fires: the runs are
  // queued, and a later pass wakes a worker for them (`wakeForLeftWork`, NIC-2385).
  if (started > 0) await deps.wake();
  return { started, skipped, failed, paused: pausedRoutines };
}

/** Pauses a routine whose channel is gone; false, so the run counts as failed, if it can't. */
async function pauseGone(deps: SchedulerDeps, routine: DueRoutine): Promise<boolean> {
  try {
    await deps.store.pause(routine.id, CHANNEL_GONE_REASON);
  } catch {
    return false;
  }
  console.log("coworker: paused a routine: I can't post in its channel", {
    routine: routine.id,
    channel: routine.channelId,
  });
  return true;
}

async function tellStopped(deps: SchedulerDeps, routine: DueRoutine): Promise<void> {
  try {
    if (deps.timeLeft() < TELL_BUDGET_MS) throw new Error("out of time");
    await deps.tellCreator(routine, routineStoppedText(routine));
  } catch (error) {
    console.warn("coworker: couldn't tell a routine's creator that it stopped", {
      routine: routine.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** What the log says of a run that was skipped, by why. */
const SKIPPED_LOG = {
  capped: "coworker: skipped a routine: it reached its monthly cap",
  "month-spent": "coworker: skipped a routine: the coworker reached its monthly cap",
  off: "coworker: skipped a routine: I'm off or paused in its channel",
};

async function startOne(
  deps: SchedulerDeps,
  routine: DueRoutine,
  now: Date,
): Promise<"started" | keyof typeof SKIPPED_LOG> {
  const direct = routine.channelId.startsWith("D");
  if (!direct && !(await deps.channelOn(routine.channelId))) return "off";
  const { period, spentUsd } = await deps.spend(routine.id);
  if (spentUsd >= deps.capUsd) {
    // With the cap, so a routine that reaches a raised one says so again (NIC-2428).
    const [month, toldUsd] = (routine.cappedPeriod ?? "").split("@");
    if (month !== period || !(Number(toldUsd) >= deps.capUsd)) {
      await postHeader(deps, routine.channelId, routineCappedText(routine));
      await deps.store.toldCapped(routine.id, `${period}@${String(deps.capUsd)}`);
    }
    return "capped";
  }
  if (await deps.monthSpent()) return "month-spent";
  // It runs again, so its creator is told again if a lowered cap stops it (NIC-2532).
  if (routine.cappedPeriod !== undefined) await deps.store.toldCapped(routine.id, undefined);
  const header = await postHeader(deps, routine.channelId, routineHeaderText(routine));
  // Before the job is queued, so the run finds the request's body (NIC-1980).
  if (routine.requestId !== undefined) {
    await deps.store.assignRequest(routine.requestId, header);
  }
  const job: TurnJob = {
    version: 1,
    kind: "routine",
    routineId: String(routine.id),
    messageId: header,
    platform: routine.platform,
    workspaceId: routine.workspaceId,
    channelId: routine.channelId,
    threadId: header,
    userId: routine.createdBy,
    receivedAt: now.toISOString(),
  };
  await deps.enqueue(job, `routine:${String(routine.id)}:${routine.dueAt.toISOString()}`);
  return "started";
}

/**
 * Posts a routine's header, and once more if Slack rate-limits the post and asks to wait no longer
 * than `MAX_RETRY_WAIT_MS` (NIC-1966), as when several routines in one channel are due together.
 */
async function postHeader(deps: SchedulerDeps, channelId: string, text: string): Promise<string> {
  try {
    return await deps.postHeader(channelId, text);
  } catch (error) {
    const wait = deps.retryAfterMs(error);
    if (wait === undefined || wait > MAX_RETRY_WAIT_MS) throw error;
    await deps.sleep(wait);
    return deps.postHeader(channelId, text);
  }
}
