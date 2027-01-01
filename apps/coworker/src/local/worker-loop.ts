import { crashDetail, type WakeResult } from "../turn/index.js";
import { TURN_QUEUE_OPTIONS } from "../worker/index.js";

/**
 * How often the worker looks at the queue with no notification (NIC-1927): a notification sent
 * while the worker wasn't listening (it was starting, or its connection had dropped) is lost, and
 * this poll picks the job up instead.
 */
export const POLL_MS = 30_000;

/** How long the worker waits before it looks again after a wake-up that asked to come back. */
export const AGAIN_MS = 5_000;

/**
 * The most wake-ups the worker runs at once (NIC-1928), as several Lambdas would run on AWS: one for
 * each turn a workspace may run at once, and two more. A stop, or a newer message in a thread, only
 * takes effect once a wake-up reads it, so one has to be free while every turn runs (NIC-2231).
 */
export const MAX_WAKES = TURN_QUEUE_OPTIONS.maxRunningPerWorkspace + 2;

/** How long Slack counts as reachable after it answered. */
export const REACHABLE_MS = 60_000;

/** How old Slack's last answer may be for a check not to ask again, so what it lets start has time. */
export const ASK_AGAIN_MS = 20_000;

export interface Reachable {
  /** Whether Slack answers: asked now, unless it answered within `ASK_AGAIN_MS`. */
  check(): Promise<boolean>;
  /** Whether Slack answered within the last `REACHABLE_MS`, by the wall clock. */
  answeredLately(): boolean;
}

/**
 * Whether the host's network is up (NIC-2698): `ask` calls Slack, and is true when Slack gave any
 * answer. After a power cut, a wake from sleep or an outage, work waits for this: each try of it
 * would fail, and a turn has three.
 */
export function createReachable(ask: () => Promise<boolean>): Reachable {
  let answeredAt = -Infinity;
  let asking: Promise<boolean> | undefined;
  let isDown = false;
  const askOnce = async () => {
    const isUp = await ask();
    if (isUp) answeredAt = Date.now();
    if (isUp === isDown) {
      console.log(`coworker: Slack ${isUp ? "answers again" : "can't be reached; work waits"}`);
    }
    isDown = !isUp;
    return isUp;
  };
  const answeredWithin = (ms: number) => {
    const age = Date.now() - answeredAt;
    return age >= 0 && age < ms;
  };
  return {
    answeredLately: () => answeredWithin(REACHABLE_MS),
    async check() {
      if (answeredWithin(ASK_AGAIN_MS)) return true;
      asking ??= askOnce().finally(() => (asking = undefined));
      return asking;
    },
  };
}

export interface WorkerLoopOptions {
  /** One wake-up: drains the turn queue and runs the approved writes (`wakeWorker`). */
  wake: () => Promise<WakeResult>;
  pollMs?: number;
  againMs?: number;
  maxWakes?: number;
}

export interface WorkerLoop {
  /**
   * Asks for a wake-up. It starts now, beside those under way, unless `maxWakes` run; then one
   * more starts when one ends, however many kicks came. Kicks never pile up.
   */
  kick: () => void;
  /** Stops the poll and further wake-ups, and waits for those under way. */
  stop(): Promise<void>;
}

/**
 * The worker service's wake-ups under Docker Compose (NIC-1927), where a Lambda runs one wake-up
 * per queue message. Each kick starts a wake-up beside those under way, up to `maxWakes` at once
 * (NIC-1928), so a turn queued while a long one runs starts at once, as on AWS. Past that, a kick
 * starts one more when one ends, so a notification is never lost to a busy worker. The turn
 * queue's leases keep two wake-ups from running one turn, and an approved write's claim keeps two
 * from running one write, as between Lambdas. A wake-up that says `again`, or throws, runs again
 * after `againMs`, as SQS would deliver its message again; the poll runs one every `pollMs`.
 */
export function startWorkerLoop(options: WorkerLoopOptions): WorkerLoop {
  const pollMs = options.pollMs ?? POLL_MS;
  const againMs = options.againMs ?? AGAIN_MS;
  const maxWakes = options.maxWakes ?? MAX_WAKES;
  let stopped = false;
  let pending = false;
  const running = new Set<Promise<void>>();
  let againTimer: NodeJS.Timeout | undefined;

  const runAgainLater = () => {
    againTimer ??= setTimeout(() => {
      againTimer = undefined;
      kick();
    }, againMs);
  };

  const wakeOnce = async () => {
    try {
      // Through a promise, so a wake-up that throws before it awaits is caught here too.
      if ((await Promise.resolve().then(options.wake)) === "again") runAgainLater();
    } catch (error) {
      console.error("coworker: a wake-up failed", crashDetail(error));
      runAgainLater();
    }
  };

  const start = () => {
    const run: Promise<void> = wakeOnce().then(() => {
      running.delete(run);
      if (pending && !stopped) {
        pending = false;
        start();
      }
    });
    running.add(run);
  };

  function kick() {
    if (stopped) return;
    if (running.size < maxWakes) start();
    else pending = true;
  }

  const poll = setInterval(kick, pollMs);
  return {
    kick,
    async stop() {
      stopped = true;
      clearInterval(poll);
      clearTimeout(againTimer);
      // A wake-up that ends while stopping starts no other, so these are the last.
      await Promise.all(running);
    },
  };
}

/** A day, the prune's interval, as its Lambda runs daily. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** The next Monday at 09:00 UTC after `now`, when the weekly summary runs, as its Lambda does. */
export function nextWeeklySummary(now: Date): Date {
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 9, 0, 0, 0),
  );
  // Days until Monday (UTC day 1), counting today if it is Monday and 09:00 hasn't passed.
  next.setUTCDate(next.getUTCDate() + ((8 - next.getUTCDay()) % 7));
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 7);
  return next;
}

export interface ScheduleOptions {
  /** The daily prune (`createPruneHandler`). */
  prune: () => Promise<unknown>;
  /** The weekly spend summary (`createSummaryHandler`). */
  summary: () => Promise<unknown>;
  /** The routine scheduler (`createRoutineHandler`, NIC-1961), every `MINUTE_MS`. */
  routines?: () => Promise<unknown>;
}

/** How long after each failed weekly summary it runs again, as Lambda runs a failed one twice more (NIC-2628). */
export const SUMMARY_RETRY_MS: readonly number[] = [60 * 1000, 2 * 60 * 1000];

/** A minute, the routine scheduler's interval, as its Lambda's schedule runs it. */
export const MINUTE_MS = 60 * 1000;

/**
 * The worker service's timers (NIC-1927), in place of the Lambdas' schedules: the prune runs at
 * start and every `DAY_MS` after, the weekly summary on Mondays at 09:00 UTC, and the routine
 * scheduler, when given, every `MINUTE_MS` (NIC-1961). What is due is read from the wall clock each
 * minute, because a long timer stands still while the computer sleeps (NIC-2701). A run that fails is logged; the next run
 * is on time, and a prune's next run deletes what this one left. A failed summary runs again after
 * each of `SUMMARY_RETRY_MS`. A stop waits for the runs under way, and drops a summary's next try.
 * Not covered: a summary whose Monday 09:00 passed while the service was down, or over a day before
 * the computer woke, is skipped.
 */
export function startSchedules(options: ScheduleOptions): { stop(): Promise<void> } {
  // Runs under way, so a stop waits for them to close their pools.
  const running = new Set<Promise<void>>();
  let stopped = false;
  let summaryRetry: NodeJS.Timeout | undefined;
  const run = (name: string, job: () => Promise<unknown>, onError?: () => void) => {
    const done = job().then(
      () => undefined,
      (error: unknown) => {
        console.error(`coworker: the ${name} failed`, crashDetail(error));
        onError?.();
      },
    );
    running.add(done);
    void done.then(() => running.delete(done));
  };
  const runSummary = ([delay, ...later]: readonly number[]) => {
    run("weekly summary", options.summary, () => {
      if (delay === undefined || stopped) return;
      summaryRetry = setTimeout(() => runSummary(later), delay);
    });
  };
  let prunedAt = Date.now();
  let summaryAt = nextWeeklySummary(new Date()).getTime();
  run("prune", options.prune);
  const tick = setInterval(() => {
    const now = Date.now();
    // Either way round: a clock set back far must not hold the prune for as long.
    if (Math.abs(now - prunedAt) >= DAY_MS) {
      prunedAt = now;
      run("prune", options.prune);
    }
    const lateMs = now - summaryAt;
    if (lateMs >= 0) {
      summaryAt = nextWeeklySummary(new Date(now)).getTime();
      if (lateMs < DAY_MS) runSummary(SUMMARY_RETRY_MS);
    } else if (lateMs < -8 * DAY_MS) {
      // The clock was set back. A day more than a week, so a small step never sends one twice.
      summaryAt = nextWeeklySummary(new Date(now)).getTime();
    }
    if (options.routines !== undefined) run("routine scheduler", options.routines);
  }, MINUTE_MS);
  return {
    async stop() {
      stopped = true;
      clearTimeout(summaryRetry);
      clearInterval(tick);
      await Promise.all(running);
    },
  };
}
