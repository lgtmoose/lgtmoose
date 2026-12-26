import { setTimeout } from "node:timers/promises";

import type { PendingAction } from "../contracts/index.js";
import { errorKind } from "../gateway/index.js";
import { runApprovedAction, type ActionRunnerDeps } from "./execute.js";
import { CLAIM_TIMEOUT_MS, type ActionOutcome, type ActionRuns } from "./runs.js";

/**
 * The least time left, in milliseconds, for a worker to claim another approved action: one run
 * opens a write connection and sends one call (each up to `SOURCE_TIMEOUT_MS`, 30 seconds), then
 * records the outcome and DMs the asker, with time to spare.
 */
export const ACTION_RESERVE_MS = 2 * 60_000;

/** How often a write's outcome is recorded before its database error is thrown. */
const FINISH_TRIES = 3;
/** The wait between two tries. */
const FINISH_RETRY_MS = 1000;

/** What running the approved actions on a worker wake-up needs (NIC-1899). */
export interface ApprovedActionsDeps {
  readonly runs: ActionRuns;
  /** The runner's checks and write connections (`runApprovedAction`). */
  readonly runner: ActionRunnerDeps;
  /**
   * Tells the asker how their action ended (`createActionResultSender`). `abandoned` when a crashed
   * worker left it, and this one didn't run it.
   */
  tell(action: PendingAction, outcome: ActionOutcome, abandoned: boolean): Promise<void>;
  readonly now: () => Date;
  /** The time left before the worker is stopped, in milliseconds. */
  readonly remainingMs: () => number;
  /**
   * Sends a fresh wake-up, for approved actions this worker ran out of time for (NIC-1907). A
   * worker woken for an action whose source was busy has ended its wake-up, so without one they
   * would wait for a wake-up for something else.
   */
  readonly wakeAgain?: () => Promise<void>;
  /** Waits this many milliseconds; a test passes its own. */
  readonly wait?: (ms: number) => Promise<unknown>;
  /** Logs a failure's kind, never its message or the action's values. */
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

/**
 * Runs the approved actions on a worker wake-up (NIC-1899). First it fails each claim a crashed
 * worker left (`failAbandoned`) and tells its asker that it was interrupted. Then, while at least
 * `ACTION_RESERVE_MS` is left, it claims the approved action decided first, runs it
 * (`runApprovedAction`), records the outcome, and tells the asker. Returns how many it ran.
 *
 * Each action runs at most once: a claim is never handed out again, and a worker stopped between
 * the claim and the outcome leaves the action for a later `failAbandoned`, which fails it as
 * `interrupted` and tells its asker then. An outcome that can't be recorded because the action was
 * already failed as abandoned isn't told again. A message to the asker that can't be sent is
 * logged, and the outcome stands. A database error is thrown; recording an outcome is first tried
 * `FINISH_TRIES` times (NIC-2384), because without it the asker hears that nobody can tell.
 *
 * A worker that ran at least one action and then has too little time left, while approved actions
 * still wait, sends a fresh wake-up (`wakeAgain`), so they run soon: a worker woken for one of them
 * may have found its source busy (NIC-1907) and ended. A worker that ran none sends none, so a worker
 * whose time is too short never wakes itself in a loop. A wake-up that can't be sent is thrown.
 *
 * Not covered: an asker whose result message can't be sent, even after waiting out one rate limit
 * (`tellAskerPatiently`), is never told; the activity page will
 * show it (NIC-1441).
 */
export async function runApprovedActions(deps: ApprovedActionsDeps): Promise<number> {
  const log = deps.log ?? ((message, detail) => console.warn(message, detail));
  const tell = async (action: PendingAction, outcome: ActionOutcome, abandoned = false) => {
    try {
      await deps.tell(action, outcome, abandoned);
    } catch (error) {
      log("coworker: couldn't tell an asker how their approved write ended", {
        actionId: action.id,
        outcome: outcome.state,
        ...errorKind(error),
      });
    }
  };

  const swept = deps.now();
  const abandoned = await deps.runs.failAbandoned(
    new Date(swept.getTime() - CLAIM_TIMEOUT_MS),
    swept,
  );
  for (const action of abandoned) {
    await tell(action, { state: "failed", failure: "interrupted" }, true);
  }

  let ran = 0;
  let short = false;
  for (;;) {
    if (deps.remainingMs() < ACTION_RESERVE_MS) {
      short = true;
      break;
    }
    const claimedAt = deps.now();
    const action = await deps.runs.claim(claimedAt);
    if (action === undefined) break;
    ran += 1;
    const outcome = await runApprovedAction(action, deps.runner);
    if (await record(deps, action.id, outcome, claimedAt)) {
      await tell(action, outcome);
    } else {
      log("coworker: an approved write's outcome was recorded before its run ended", {
        actionId: action.id,
      });
    }
  }
  if (short && ran > 0 && deps.wakeAgain !== undefined && (await deps.runs.waiting())) {
    await deps.wakeAgain();
  }
  return ran;
}

/**
 * Records the outcome of the action claimed at `claimedAt`, trying again after a database error. A
 * failed try may have taken effect with only its answer lost, which `finish` then counts as
 * recorded.
 */
async function record(
  deps: ApprovedActionsDeps,
  actionId: string,
  outcome: ActionOutcome,
  claimedAt: Date,
): Promise<boolean> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await deps.runs.finish(actionId, outcome, deps.now(), claimedAt);
    } catch (error) {
      if (tries >= FINISH_TRIES) throw error;
    }
    await (deps.wait ?? setTimeout)(FINISH_RETRY_MS);
  }
}
