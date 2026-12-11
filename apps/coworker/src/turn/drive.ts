import type { TurnJob } from "../contracts/index.js";
import type { Heartbeat, StartedTurn, TurnStart } from "../queue/index.js";
import type { TurnResult } from "./run.js";

/** The parts of the turn queue a worker uses while it runs turns (NIC-1419). */
export interface TurnLeases {
  schedule(): Promise<{ readonly started: readonly StartedTurn[] }>;
  heartbeat(turn: TurnStart): Promise<Heartbeat>;
  finish(turn: TurnStart): Promise<boolean>;
  fail(turn: TurnStart): Promise<void>;
}

export type RunTurn = (
  job: Extract<TurnJob, { kind: "turn" }>,
  interrupt: AbortSignal,
) => Promise<TurnResult>;

export interface DriveOptions {
  /** The time between heartbeats, in milliseconds. Keep it well under `leaseMs`. */
  readonly heartbeatMs: number;
  /** The queue's lease (`leaseSeconds`), in milliseconds. */
  readonly leaseMs: number;
  readonly now?: () => number;
}

/**
 * How a started turn ended for the queue:
 * - `finished`: the run returned, and the queue marked it done (or dropped, when it was stopped).
 * - `retry`: the run threw before it posted anything, and the queue will start it again after a
 *   backoff, or mark it failed when it is out of attempts.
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
 * would. It gives up one heartbeat early, whether or not a heartbeat answers: a database that is
 * down or hangs can't keep a run going that another worker may start again.
 *
 * A turn that returns is finished whatever its result: a failure already replaced the working
 * message with a notice, so running it again would answer twice. A turn that throws failed before
 * its working message was posted (`runChatTurn` throws only from the asker check or its first
 * post), so it is retried, unless it was stopped meanwhile: then it is finished, which drops it.
 * Every call to the queue names this start (`attempt`), so it can't end a later start of the turn.
 *
 * Aborting is all a worker can do: a run that already posted keeps what it posted.
 */
export async function driveTurn(
  turn: StartedTurn,
  leases: Pick<TurnLeases, "heartbeat" | "finish" | "fail">,
  run: RunTurn,
  options: DriveOptions & { readonly leasedAt: number },
): Promise<DriveOutcome> {
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  let extendedAt = options.leasedAt;
  let lost = false;
  let done = false;
  let inFlight = false;

  const loseLease = (): void => {
    lost = true;
    controller.abort(new Error("The turn's lease ran out"));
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
      loseLease();
    } else if (answer?.kind === "interrupted") {
      controller.abort(new Error(`The turn was stopped: ${answer.reason}`));
    } else if (answer?.kind === "continue") {
      extendedAt = Math.max(extendedAt, sentAt);
    }
  };

  const tick = (): void => {
    if (done || lost) return;
    if (now() - extendedAt >= options.leaseMs - options.heartbeatMs) {
      loseLease();
      return;
    }
    if (!inFlight) void beat();
  };
  const timer = setInterval(tick, options.heartbeatMs);

  let threw = false;
  try {
    await run(turn.job, controller.signal);
  } catch {
    threw = true;
  } finally {
    done = true;
    clearInterval(timer);
  }

  if (lost) return "lost";
  try {
    if (threw && !controller.signal.aborted) {
      await leases.fail(turn);
      return "retry";
    }
    return (await leases.finish(turn)) ? "finished" : "lost";
  } catch {
    // The queue couldn't be told. The lease runs out, and the queue's recovery takes it from there.
    return "lost";
  }
}

/**
 * One worker wake-up (NIC-1419): starts what the queue allows and runs those turns side by side
 * until each has ended. Turns that wait for their workspace's cap start on a later wake-up.
 */
export async function drainTurns(
  leases: TurnLeases,
  run: RunTurn,
  options: DriveOptions,
): Promise<DriveOutcome[]> {
  const leasedAt = (options.now ?? Date.now)();
  const { started } = await leases.schedule();
  return Promise.all(started.map((turn) => driveTurn(turn, leases, run, { ...options, leasedAt })));
}
