import type { TurnJob } from "../contracts/index.js";
import type { Heartbeat, StartedTurn } from "../queue/index.js";
import type { TurnResult } from "./run.js";

/** The parts of the turn queue a worker uses while it runs turns (NIC-1419). */
export interface TurnLeases {
  schedule(): Promise<{ readonly started: readonly StartedTurn[] }>;
  heartbeat(id: string): Promise<Heartbeat>;
  finish(id: string): Promise<boolean>;
  fail(id: string): Promise<void>;
}

export type RunTurn = (
  job: Extract<TurnJob, { kind: "turn" }>,
  interrupt: AbortSignal,
) => Promise<TurnResult>;

export interface DriveOptions {
  /** The time between heartbeats, in milliseconds. Keep it well under the queue's lease. */
  readonly heartbeatMs: number;
}

/**
 * How a started turn ended for the queue:
 * - `finished`: the run returned, and the queue marked it done (or dropped, when it was stopped).
 * - `retry`: the run threw before it could post anything that says so, and the queue will start it
 *   again after a backoff, or mark it failed when it is out of attempts.
 * - `lost`: the lease ran out, so the turn is no longer this worker's; the queue isn't told.
 */
export type DriveOutcome = "finished" | "retry" | "lost";

/**
 * Runs one started turn (NIC-1423): heartbeats while it runs, aborts the run when the queue says
 * stop or the lease is lost, then tells the queue how it ended.
 *
 * A turn that returns is finished whatever its result: a failure already replaced the working
 * message with a notice, so running it again would answer twice. A turn that throws failed before
 * its working message was posted (`runChatTurn` throws only from the asker check or its first
 * post), so it is retried. A heartbeat that fails is tried again at the next beat; if the lease runs out meanwhile,
 * the next one says so.
 *
 * Aborting is all a worker can do: a run that already posted keeps what it posted.
 */
export async function driveTurn(
  turn: StartedTurn,
  leases: Pick<TurnLeases, "heartbeat" | "finish" | "fail">,
  run: RunTurn,
  options: DriveOptions,
): Promise<DriveOutcome> {
  const controller = new AbortController();
  let lost = false;
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const beat = async (): Promise<void> => {
    let answer: Heartbeat | undefined;
    try {
      answer = await leases.heartbeat(turn.id);
    } catch {
      answer = undefined;
    }
    if (done) return;
    if (answer?.kind === "lost") {
      lost = true;
      controller.abort(new Error("The turn's lease ran out"));
      return;
    }
    if (answer?.kind === "interrupted") {
      controller.abort(new Error(`The turn was stopped: ${answer.reason}`));
    }
    timer = setTimeout(() => void beat(), options.heartbeatMs);
  };
  timer = setTimeout(() => void beat(), options.heartbeatMs);

  let threw = false;
  try {
    await run(turn.job, controller.signal);
  } catch {
    threw = true;
  } finally {
    done = true;
    clearTimeout(timer);
  }

  if (lost) return "lost";
  try {
    if (threw) {
      await leases.fail(turn.id);
      return "retry";
    }
    return (await leases.finish(turn.id)) ? "finished" : "lost";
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
  const { started } = await leases.schedule();
  return Promise.all(started.map((turn) => driveTurn(turn, leases, run, options)));
}
