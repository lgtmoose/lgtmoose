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
   * Sends a fresh wake-up to the turn queue (NIC-1676). Called when time runs short after at least
   * one drain, unless `queuedTurns` reads 0 (NIC-1680), so a turn still queued (one that waited for its workspace's cap) starts in a new
   * worker now, not when the waking message comes back minutes later. Without it, or when it
   * fails, the wake-up asks to come back instead.
   */
  readonly wakeAgain?: () => Promise<void>;
  /**
   * How many turns are queued and due (NIC-1680). When it reads 0, no fresh wake-up is sent. When it
   * can't be read, the wake-up is sent anyway. Not counted: a turn whose worker crashed and whose
   * lease has run out (still `running` until a look for turns recovers it); it waits for its own
   * waking message to come back, which its worker never deleted.
   */
  readonly queuedTurns?: () => Promise<number>;
}

/**
 * How a wake-up ended for the message that woke the worker:
 * - `done`: every turn this wake-up ran is finished, and either the queue started nothing more or
 *   time ran short, and then either no turn was queued or a fresh wake-up was sent (`wakeAgain`).
 * - `again`: a turn failed (the queue retries it, or marks it failed when it is out of attempts),
 *   a turn's lease was lost, or time ran short with turns maybe still queued and no fresh wake-up
 *   was sent. The waking message should come back later (SQS redelivers it), so the retry or the
 *   queue's recovery gets a wake-up of its own. A turn whose lease ran out is due again as soon as
 *   the queue recovers it.
 */
export type WakeResult = "done" | "again";

/**
 * One worker wake-up (NIC-1419): drains the turn queue until a drain starts nothing, or until too
 * little time is left for another drain, when it sends a fresh wake-up (`wakeAgain`) if turns are
 * still queued (`queuedTurns`). Each finished
 * turn may free its thread or its workspace's cap for a turn that waited, so the worker looks again
 * rather than wait for another message.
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
      if ((await queuedOrUnknown(deps)) === 0) return result;
      try {
        await deps.wakeAgain();
      } catch (error) {
        console.error("coworker: the worker couldn't send a fresh wake-up", error);
        return "again";
      }
      return result;
    }
    drained = true;
    const outcomes = await drainTurns(deps.leases, deps.run, deps.drive);
    if (outcomes.some((outcome) => outcome !== "finished")) result = "again";
    if (outcomes.length === 0) return result;
  }
}

/** The queue's due turns, or undefined when they can't be read (logged). */
async function queuedOrUnknown(deps: WakeDeps): Promise<number | undefined> {
  if (deps.queuedTurns === undefined) return undefined;
  try {
    return await deps.queuedTurns();
  } catch (error) {
    console.error(
      "coworker: couldn't read the turn queue's depth before a fresh wake-up",
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}
