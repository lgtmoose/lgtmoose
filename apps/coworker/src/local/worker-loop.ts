import type { WakeResult } from "../turn/index.js";

/**
 * How often the worker looks at the queue with no notification (NIC-1927): a notification sent
 * while the worker wasn't listening (it was starting, or its connection had dropped) is lost, and
 * this poll picks the job up instead.
 */
export const POLL_MS = 30_000;

/** How long the worker waits before it looks again after a wake-up that asked to come back. */
export const AGAIN_MS = 5_000;

export interface WorkerLoopOptions {
  /** One wake-up: drains the turn queue and runs the approved writes (`wakeWorker`). */
  wake: () => Promise<WakeResult>;
  pollMs?: number;
  againMs?: number;
}

export interface WorkerLoop {
  /** Asks for a wake-up. One under way runs once more when it ends; kicks never pile up. */
  kick: () => void;
  /** Stops the poll and further wake-ups, and waits for the one under way. */
  stop(): Promise<void>;
}

/**
 * The worker service's wake-ups under Docker Compose (NIC-1927), where a Lambda runs one wake-up
 * per queue message. Wake-ups run one at a time. A kick during one runs one more after it, so a
 * notification is never lost to a busy worker. A wake-up that says `again`, or throws, runs again
 * after `againMs`, as SQS would deliver its message again; the poll runs one every `pollMs`.
 */
export function startWorkerLoop(options: WorkerLoopOptions): WorkerLoop {
  const pollMs = options.pollMs ?? POLL_MS;
  const againMs = options.againMs ?? AGAIN_MS;
  let stopped = false;
  let pending = false;
  let running: Promise<void> | undefined;
  let againTimer: NodeJS.Timeout | undefined;

  const runAgainLater = () => {
    againTimer ??= setTimeout(() => {
      againTimer = undefined;
      kick();
    }, againMs);
  };

  const drain = async () => {
    while (pending && !stopped) {
      pending = false;
      try {
        // Through a promise, so a wake-up that throws before it awaits is caught here too, and
        // the drain always yields before it ends, after `kick` has stored it as `running`.
        if ((await Promise.resolve().then(options.wake)) === "again") runAgainLater();
      } catch (error) {
        console.error("coworker: a wake-up failed", error);
        runAgainLater();
      }
    }
    running = undefined;
  };

  function kick() {
    if (stopped) return;
    pending = true;
    running ??= drain();
  }

  const poll = setInterval(kick, pollMs);
  return {
    kick,
    async stop() {
      stopped = true;
      clearInterval(poll);
      clearTimeout(againTimer);
      await running;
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
}

/**
 * The worker service's timers (NIC-1927), in place of the Lambdas' schedules: the prune runs at
 * start and every `DAY_MS` after, and the weekly summary on Mondays at 09:00 UTC. A run that fails
 * is logged; the next run is on time, and a prune's next run deletes what this one left. A stop
 * waits for the runs under way. Not
 * covered: a summary whose Monday 09:00 passed while the service was down is skipped, not sent late.
 */
export function startSchedules(options: ScheduleOptions): { stop(): Promise<void> } {
  // Runs under way, so a stop waits for them to close their pools.
  const running = new Set<Promise<void>>();
  const run = (name: string, job: () => Promise<unknown>) => {
    const done = job().then(
      () => undefined,
      (error: unknown) => {
        console.error(`coworker: the ${name} failed`, error);
      },
    );
    running.add(done);
    void done.then(() => running.delete(done));
  };
  run("prune", options.prune);
  const prune = setInterval(() => run("prune", options.prune), DAY_MS);
  let summary: NodeJS.Timeout;
  // Each next run is found from the later of now and the run just due, so a timer that fires a
  // little early by the wall clock (a clock stepped back) never sends the same week's twice.
  const scheduleSummary = (after: number) => {
    const now = Date.now();
    const next = nextWeeklySummary(new Date(Math.max(now, after))).getTime();
    summary = setTimeout(() => {
      run("weekly summary", options.summary);
      scheduleSummary(next);
    }, next - now);
  };
  scheduleSummary(0);
  return {
    async stop() {
      clearInterval(prune);
      clearTimeout(summary);
      await Promise.all(running);
    },
  };
}
