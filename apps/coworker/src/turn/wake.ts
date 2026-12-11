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
}

/**
 * How a wake-up ended for the message that woke the worker:
 * - `done`: the queue started nothing more, and every turn this wake-up ran is finished.
 * - `again`: a turn will be retried or was lost, or time ran short with turns maybe still queued.
 *   The waking message should come back later (SQS redelivers it), so the retry or the queue's
 *   recovery gets a wake-up of its own.
 */
export type WakeResult = "done" | "again";

/**
 * One worker wake-up (NIC-1419): drains the turn queue until a drain starts nothing. Each finished
 * turn may free its thread or its workspace's cap for a turn that waited, so the worker looks again
 * rather than wait for another message.
 *
 * It throws when the queue can't be read; the caller reports the message failed, so SQS retries.
 *
 * Not covered: a retry whose backoff is longer than the waking message's redelivery delay (the SQS
 * visibility timeout). When the message comes back, the retry isn't due, so nothing starts and the
 * message is done; the retry waits for the next message in any thread. Keep the queue's longest
 * backoff (`retryAfterSeconds` doubled per attempt) under the visibility timeout.
 */
export async function wakeWorker(deps: WakeDeps): Promise<WakeResult> {
  let result: WakeResult = "done";
  for (;;) {
    if (deps.remainingMs() < deps.minRemainingMs) return "again";
    const outcomes = await drainTurns(deps.leases, deps.run, deps.drive);
    if (outcomes.some((outcome) => outcome !== "finished")) result = "again";
    if (outcomes.length === 0) return result;
  }
}
