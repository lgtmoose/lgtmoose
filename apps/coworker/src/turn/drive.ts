import type { Heartbeat, RunJob, StartedTurn, TurnStart } from "../queue/index.js";
import { LeaseGivenUp, type TurnResult } from "./run.js";

/** The parts of the turn queue a worker uses while it runs turns (NIC-1419). */
export interface TurnLeases {
  schedule(): Promise<{ readonly started: readonly StartedTurn[] }>;
  heartbeat(turn: TurnStart): Promise<Heartbeat>;
  finish(turn: TurnStart): Promise<boolean>;
  fail(turn: TurnStart): Promise<boolean>;
}

export type RunTurn = (job: RunJob, interrupt: AbortSignal) => Promise<TurnResult>;

export interface DriveOptions {
  /** The time between heartbeats, in milliseconds. Less than a third of `leaseMs`. */
  readonly heartbeatMs: number;
  /** The queue's lease (`leaseSeconds`), in milliseconds. */
  readonly leaseMs: number;
  readonly now?: () => number;
}

/**
 * How a started turn ended for the queue:
 * - `finished`: the run returned, and the queue marked it done (or dropped, when it was stopped).
 * - `retry`: the run threw before it posted anything, or gave up after the worker gave up its lease
 *   (it posted only `GAVE_UP_NOTICE`), and the queue still held the lease. The queue will start
 *   the turn again after a backoff, or mark it failed when it is out of attempts.
 * - `lost`: the lease ran out or may have, or the queue couldn't be told. The turn is no longer
 *   this worker's; the queue's recovery takes over.
 */
export type DriveOutcome = "finished" | "retry" | "lost";

/**
 * Runs one started turn (NIC-1423): heartbeats while it runs, aborts the run when the queue says
 * stop or the lease may have run out, then tells the queue how it ended.
 *
 * The lease is counted on this worker's clock from when the last heartbeat that extended it was
 * sent (at first, `leasedAt`: just before `schedule` started the turn). The queue sets the lease
 * from when it gets the request, which is later, so this worker gives up no later than the queue
 * would. It gives up at least one heartbeat before the lease runs out, whether or not a heartbeat
 * answers: a database that is down or hangs can't keep a run going that another worker may start
 * again. Then it still tells the queue how the turn ended, and the queue decides: if the lease
 * held after all, the queue acts on it as below; if not, the turn isn't touched.
 *
 * A turn that returns is finished whatever its result (a failure already replaced the working
 * message with a notice, so running it again would answer twice), except `gave-up`, below. A turn
 * that throws failed before its working message was posted (`runChatTurn` throws only from the
 * asker check, a notice it posts in place of the turn, or its first post), so it is retried. A
 * turn that returns `gave-up` is retried too: it posted no answer, only a notice that it stopped.
 * Either is finished instead when a heartbeat said it was stopped, which drops it. A stop this
 * worker didn't hear of (its heartbeats were failing) makes the retry fail, so the outcome is
 * `lost`, and the queue drops the stopped turn once its lease runs out.
 * Every call to the queue names this start (`attempt`), so it can't end a later start of the turn.
 *
 * Aborting is all a worker can do: a run that already posted keeps what it posted. A lease given
 * up aborts with `LeaseGivenUp`, so the run knows to post no reply of its own (`runChatTurn`).
 */
export async function driveTurn(
  turn: StartedTurn,
  leases: Pick<TurnLeases, "heartbeat" | "finish" | "fail">,
  run: RunTurn,
  options: DriveOptions & { readonly leasedAt: number },
): Promise<DriveOutcome> {
  checkOptions(options);
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  let extendedAt = options.leasedAt;
  let lost = false;
  /** The queue said the lease is gone, so asking it to finish is pointless. */
  let lostByQueue = false;
  /** The queue said the turn was stopped (the stop button, or a newer message). */
  let stopped = false;
  let done = false;
  let inFlight = false;

  const loseLease = (): void => {
    lost = true;
    controller.abort(new LeaseGivenUp("The turn's lease ran out"));
  };

  const beat = async (): Promise<void> => {
    inFlight = true;
    const sentAt = now();
    let answer: Heartbeat | undefined;
    try {
      answer = await leases.heartbeat(turn);
    } catch {
      answer = undefined;
    } finally {
      inFlight = false;
    }
    if (done || lost) return;
    if (answer?.kind === "lost") {
      lostByQueue = true;
      loseLease();
    } else if (answer?.kind === "interrupted") {
      stopped = true;
      controller.abort(new Error(`The turn was stopped: ${answer.reason}`));
    } else if (answer?.kind === "continue") {
      extendedAt = Math.max(extendedAt, sentAt);
    }
  };

  const tick = (): void => {
    if (done || lost) return;
    // Give up on the last tick before the next one could be within a heartbeat of the lease's end.
    if (now() + options.heartbeatMs - extendedAt >= options.leaseMs - options.heartbeatMs) {
      loseLease();
      return;
    }
    if (!inFlight) void beat();
  };
  const timer = setInterval(tick, options.heartbeatMs);

  let threw = false;
  /** The run gave up after the worker gave up the lease, posting only `GAVE_UP_NOTICE`. */
  let gaveUp = false;
  try {
    gaveUp = (await run(turn.job, controller.signal)).kind === "gave-up";
  } catch {
    threw = true;
  } finally {
    done = true;
    clearInterval(timer);
  }

  if (lostByQueue) return "lost";
  try {
    // Giving up on the lease isn't a stop: a turn that threw is still retried, if the queue agrees.
    // So is a run that gave up: it posted no answer, so if the queue still held the lease after
    // all, the turn runs again rather than ending with only the notice.
    if ((threw || gaveUp) && !stopped) {
      return (await leases.fail(turn)) ? "retry" : "lost";
    }
    return (await leases.finish(turn)) ? "finished" : "lost";
  } catch {
    // The queue couldn't be told. The lease runs out, and the queue's recovery takes it from there.
    return "lost";
  }
}

/**
 * One worker wake-up (NIC-1419): starts what the queue allows and runs those turns side by side
 * until each has ended. When one ends while others still run, and `mayStart` allows, it asks the
 * queue again, so a turn that waited for its workspace's cap needn't wait for the slowest
 * (NIC-2137). Throws when the first read of the queue fails; a later one is logged and left to
 * the next drain.
 */
export async function drainTurns(
  leases: TurnLeases,
  run: RunTurn,
  options: DriveOptions,
  mayStart: () => boolean,
): Promise<DriveOutcome[]> {
  checkOptions(options);
  const outcomes: DriveOutcome[] = [];
  let running = 0;
  const drain = async (): Promise<void> => {
    const leasedAt = (options.now ?? Date.now)();
    const { started } = await leases.schedule();
    running += started.length;
    await Promise.all(
      started.map(async (turn) => {
        outcomes.push(await driveTurn(turn, leases, run, { ...options, leasedAt }));
        running -= 1;
        if (running === 0 || !mayStart()) return;
        await drain().catch((error: unknown) => {
          console.error(
            "coworker: couldn't look for waiting turns while others run",
            error instanceof Error ? error.message : String(error),
          );
        });
      }),
    );
  };
  await drain();
  return outcomes;
}

function checkOptions(options: DriveOptions): void {
  if (!(options.heartbeatMs > 0 && options.heartbeatMs * 3 < options.leaseMs)) {
    throw new RangeError("heartbeatMs must be more than 0 and less than a third of leaseMs");
  }
}
