import type { Heartbeat, RunJob, StartedTurn, TurnStart } from "../queue/index.js";
import { failureDetail } from "./failure.js";
import { LeaseGivenUp, type TurnResult } from "./run.js";

/** The parts of the turn queue a worker uses while it runs turns (NIC-1419). */
export interface TurnLeases {
  schedule(): Promise<{ readonly started: readonly StartedTurn[] }>;
  heartbeat(turn: TurnStart): Promise<Heartbeat>;
  /** `restUntold` when part of its answer is missing and nothing says so (NIC-2626). */
  finish(turn: StartedTurn, restUntold?: boolean): Promise<boolean>;
  /** `told` when the thread already says that the turn stopped, `final` when it may not run again. */
  fail(turn: TurnStart, told: boolean, final?: boolean): Promise<boolean>;
}

/** Runs a turn. `attempt` is 1 the first time it starts. */
export type RunTurn = (job: RunJob, interrupt: AbortSignal, attempt: number) => Promise<TurnResult>;

export interface DriveOptions {
  /** The time between heartbeats, in milliseconds. Less than a third of `leaseMs`. */
  readonly heartbeatMs: number;
  /** The queue's lease (`leaseSeconds`), in milliseconds. */
  readonly leaseMs: number;
  readonly now?: () => number;
}

/** The wait before a heartbeat that failed is sent again (NIC-2250). */
export const HEARTBEAT_RETRY_MS = 1000;
/** How often a worker tells the queue that a turn may not run again before it gives up (NIC-2185). */
const FINISH_TRIES = 3;
/** The wait between those tries. */
const FINISH_RETRY_MS = 1000;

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
 * again. One that fails is sent again after `HEARTBEAT_RETRY_MS`, so a passing failure doesn't end a
 * turn (NIC-2250). Then it still tells the queue how the turn ended, and the queue decides: if the lease
 * held after all, the queue acts on it as below; if not, the turn isn't touched.
 *
 * A turn that returns is finished whatever its result (a failure already replaced the working
 * message with a notice, so running it again would answer twice), except `gave-up` and `untold`, below. A turn
 * that throws failed before its working message was posted (`runChatTurn` throws only from the
 * asker check, a notice it posts in place of the turn, or its first post or the look before it), so it is retried. A
 * turn that returns `gave-up` is retried too: it posted no answer, only a notice that it stopped.
 * So is one that failed and couldn't say so (`untold`, NIC-2598): the next run ends the message it
 * left, or, after the last attempt, the queue's next look does. One that already says the answer went by
 * DM stays: the next run sends that DM.
 * Any of these is finished instead when a heartbeat said it was stopped, which drops it. A stop this
 * worker didn't hear of (its heartbeats were failing) makes the retry fail, so the outcome is
 * `lost`, and the queue drops the stopped turn once its lease runs out.
 * A turn whose finish the queue couldn't be told would run again and answer twice, so that call is
 * tried up to `FINISH_TRIES` times while the lease lasts (NIC-2185). When a try took effect and only its
 * answer was lost, the next one reads `lost`, which is harmless: the queue has the turn as done.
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

  let retry: NodeJS.Timeout | undefined;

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
    if (answer === undefined) {
      clearTimeout(retry);
      retry = setTimeout(tick, HEARTBEAT_RETRY_MS);
    }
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
  /** The run failed, and the thread doesn't say so. */
  let untold = false;
  /** It called a write, so it may not run again: the queue only tells its asker (NIC-2599). */
  let acted = false;
  /** Part of its answer is missing, and nothing says so: the queue tells its asker (NIC-2626). */
  let restUntold = false;
  /** The run gave up after the worker gave up the lease, posting only `GAVE_UP_NOTICE`. */
  let gaveUp = false;
  /** That notice was written. */
  let told = false;
  try {
    const result = await run(turn.job, controller.signal, turn.attempt);
    gaveUp = result.kind === "gave-up";
    told = result.kind === "gave-up" && result.told;
    untold = result.kind === "failed" && result.untold === true;
    acted = result.kind === "failed" && result.acted === true;
    restUntold = result.kind === "answered" && result.restUntold === true;
  } catch (error) {
    threw = true;
    console.error("coworker: a turn stopped before it posted its working message", {
      attempt: turn.attempt,
      ...failureDetail(error),
    });
  } finally {
    done = true;
    clearInterval(timer);
    clearTimeout(retry);
  }

  if (lostByQueue) return "lost";
  try {
    // Giving up on the lease isn't a stop: a turn that threw is still retried, if the queue agrees.
    // So is a run that gave up: it posted no answer, so if the queue still held the lease after
    // all, the turn runs again rather than ending with only the notice.
    if ((threw || gaveUp || (untold && !acted)) && !stopped) {
      return (await leases.fail(turn, told)) ? "retry" : "lost";
    }
    // This try, or a crashed one, may have left its message, which the queue's next look then ends (NIC-2321).
    const end = () =>
      threw || untold ? leases.fail(turn, false, acted) : leases.finish(turn, restUntold);
    return (await finish(end, now, extendedAt + options.leaseMs)) ? "finished" : "lost";
  } catch {
    // The queue couldn't be told. The lease runs out, and the queue's recovery takes it from there.
    return "lost";
  }
}

/** Ends the turn, trying again after a failure while another try fits before `leaseEnds`. */
async function finish(
  end: () => Promise<boolean>,
  now: () => number,
  leaseEnds: number,
): Promise<boolean> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await end();
    } catch (error) {
      if (tries >= FINISH_TRIES || now() + FINISH_RETRY_MS >= leaseEnds) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, FINISH_RETRY_MS));
  }
}

/**
 * One worker wake-up (NIC-1419): starts what the queue allows and runs those turns side by side
 * until each has ended. Turns that wait for their workspace's cap start on a later wake-up, so it
 * calls `freed` each time a turn ends while others still run (NIC-2137). `freed` must not throw.
 */
export async function drainTurns(
  leases: TurnLeases,
  run: RunTurn,
  options: DriveOptions,
  freed: () => Promise<void>,
): Promise<DriveOutcome[]> {
  checkOptions(options);
  const leasedAt = (options.now ?? Date.now)();
  const { started } = await leases.schedule();
  let running = started.length;
  return Promise.all(
    started.map(async (turn) => {
      const outcome = await driveTurn(turn, leases, run, { ...options, leasedAt });
      running -= 1;
      if (running > 0) await freed();
      return outcome;
    }),
  );
}

function checkOptions(options: DriveOptions): void {
  if (!(options.heartbeatMs > 0 && options.heartbeatMs * 3 < options.leaseMs)) {
    throw new RangeError("heartbeatMs must be more than 0 and less than a third of leaseMs");
  }
}
