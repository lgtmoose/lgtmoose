import { drainTurns, type DriveOptions, type RunTurn, type TurnLeases } from "./drive.js";

/** What one wake-up needs: the queue, how to run a turn, and the lease timings. */
export interface WakeDeps {
  readonly leases: TurnLeases;
  readonly run: RunTurn;
  readonly drive: DriveOptions;
  /** The time left before the worker is stopped, in milliseconds (Lambda's remaining time). */
  readonly remainingMs: () => number;
  /**
   * The least time a drain needs: the longest a turn may run (its time cap) plus the time to tell
   * the queue how it ended. No drain starts with less time left than this.
   */
  readonly minRemainingMs: number;
  /**
   * Sends a fresh wake-up to the turn queue (NIC-1676). Called when a turn ends while others still
   * run (NIC-2137), and when time runs short after at least one drain, unless `startableWork` reads 0 (NIC-1680), so what a new worker could start (a turn
   * that waited for its workspace's cap, say) starts now, not when the waking message comes back
   * minutes later. Without it, or when it
   * fails, the wake-up asks to come back instead.
   */
  readonly wakeAgain?: () => Promise<void>;
  /**
   * Sends a wake-up that arrives once a retried turn is due (NIC-2183). Called when the queue took a
   * failed turn back, which is also so when it is out of attempts; that wake-up finds nothing.
   * Without it, or when it fails, the retry waits for the waking message to come back.
   */
  readonly wakeForRetry?: () => Promise<void>;
  /**
   * How much a new worker could start now (NIC-1680): due turns, turns whose worker crashed and
   * whose lease has run out, and approved writes that wait (NIC-2130). When it reads 0, no
   * fresh wake-up is sent. When it can't be read, the wake-up is sent anyway.
   */
  readonly startableWork?: () => Promise<number>;
  /**
   * Runs the approved writes waiting to run (NIC-1899), once, after a drain that started nothing,
   * so it never takes a turn's time. It fails left claims and tells their askers. When it throws,
   * that is logged and the wake-up asks to come back, so the message wakes a worker again.
   */
  readonly actions?: () => Promise<void>;
}

/**
 * How a wake-up ended for the message that woke the worker:
 * - `done`: every turn this wake-up ran is finished, and either the queue started nothing more or
 *   time ran short, and then either nothing was startable or a fresh wake-up was sent
 *   (`wakeAgain`).
 * - `again`: a turn failed (the queue retries it, or marks it failed when it is out of attempts),
 *   a turn's lease was lost, or time ran short with something maybe startable and no fresh wake-up
 *   was sent. The waking message should come back later (SQS redelivers it), so the retry or the
 *   queue's recovery gets a wake-up of its own. A turn whose lease ran out is due again as soon as
 *   the queue recovers it.
 */
export type WakeResult = "done" | "again";

/**
 * One worker wake-up (NIC-1419): drains the turn queue until a drain starts nothing, then runs the
 * approved writes waiting to run (`actions`, NIC-1899); or, until too
 * little time is left for another drain, when it sends a fresh wake-up (`wakeAgain`) if a new
 * worker could start something (`startableWork`). Each finished turn may free its thread
 * or its workspace's cap for a turn that waited, so the worker looks again rather than wait for
 * another message. While other turns of the drain still run, it asks for a fresh wake-up instead,
 * so another worker starts the turn that waited. A turn to retry gets a wake-up for when it is due
 * (`wakeForRetry`, NIC-2183); the waking message still comes back later, in case that one is lost.
 *
 * It throws when the queue can't be read; the caller reports the message failed, so SQS retries.
 *
 * Not covered: a retry whose backoff is longer than the waking message's redelivery delay (the SQS
 * visibility timeout). When the message comes back, the retry isn't due, so nothing starts and the
 * message is done; the retry waits for the next message in any thread. Keep the queue's longest
 * backoff (`retryAfterSeconds` doubled per attempt) under the visibility timeout. Also a lost
 * lease that hasn't run out yet when the message comes back: the turn still looks running, so
 * nothing starts. Keep the visibility timeout longer than the worker's timeout plus the lease.
 */
export async function wakeWorker(deps: WakeDeps): Promise<WakeResult> {
  let result: WakeResult = "done";
  let drained = false;
  for (;;) {
    if (deps.remainingMs() < deps.minRemainingMs) {
      // A wake-up that drained nothing never sends another: a worker whose timeout is too short
      // would otherwise wake itself in a loop. Its message comes back instead.
      if (!drained || deps.wakeAgain === undefined) return "again";
      return (await wakeAnother(deps)) ? result : "again";
    }
    drained = true;
    const outcomes = await drainTurns(
      deps.leases,
      deps.run,
      deps.drive,
      async () => {
        await wakeAnother(deps);
      },
      () => wakeForRetry(deps),
    );
    if (outcomes.some((outcome) => outcome !== "finished")) result = "again";
    if (outcomes.length === 0) {
      // The queue starts nothing more, so the approved writes take the time left, never a turn's.
      if (!(await runActions(deps))) result = "again";
      return result;
    }
  }
}

/** Sends a fresh wake-up unless nothing is startable; false when it can't be sent (logged). */
async function wakeAnother(deps: WakeDeps): Promise<boolean> {
  if (deps.wakeAgain === undefined || (await startableOrUnknown(deps)) === 0) return true;
  try {
    await deps.wakeAgain();
    return true;
  } catch (error) {
    console.error("coworker: the worker couldn't send a fresh wake-up", error);
    return false;
  }
}

/** Sends the wake-up for a retried turn; a failure is logged, and the waking message comes back anyway. */
async function wakeForRetry(deps: WakeDeps): Promise<void> {
  try {
    await deps.wakeForRetry?.();
  } catch (error) {
    console.error("coworker: the worker couldn't send a retry's wake-up", error);
  }
}

/** Runs the approved writes (`actions`); false when that throws (logged). */
async function runActions(deps: WakeDeps): Promise<boolean> {
  if (deps.actions === undefined) return true;
  try {
    await deps.actions();
    return true;
  } catch (error) {
    console.error(
      "coworker: the worker couldn't run the approved writes",
      error instanceof Error ? error.name : typeof error,
    );
    return false;
  }
}

/** What a new worker could start (`startableWork`), or undefined when that can't be read (logged). */
async function startableOrUnknown(deps: WakeDeps): Promise<number | undefined> {
  if (deps.startableWork === undefined) return undefined;
  try {
    return await deps.startableWork();
  } catch (error) {
    console.error(
      "coworker: couldn't count what is startable before a fresh wake-up",
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}
