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

/** What running the approved actions on a worker wake-up needs (NIC-1899). */
export interface ApprovedActionsDeps {
  readonly runs: ActionRuns;
  /** The runner's checks and write connections (`runApprovedAction`). */
  readonly runner: ActionRunnerDeps;
  /** Tells the asker how their action ended (`createActionResultSender`). */
  tell(action: PendingAction, outcome: ActionOutcome): Promise<void>;
  readonly now: () => Date;
  /** The time left before the worker is stopped, in milliseconds. */
  readonly remainingMs: () => number;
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
 * logged, and the outcome stands. A database error is thrown.
 *
 * Not covered: an asker whose result message can't be sent is never told; the activity page will
 * show it (NIC-1441).
 */
export async function runApprovedActions(deps: ApprovedActionsDeps): Promise<number> {
  const log = deps.log ?? ((message, detail) => console.warn(message, detail));
  const tell = async (action: PendingAction, outcome: ActionOutcome) => {
    try {
      await deps.tell(action, outcome);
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
    await tell(action, { state: "failed", failure: "interrupted" });
  }

  let ran = 0;
  while (deps.remainingMs() >= ACTION_RESERVE_MS) {
    const action = await deps.runs.claim(deps.now());
    if (action === undefined) break;
    ran += 1;
    const outcome = await runApprovedAction(action, deps.runner);
    if (await deps.runs.finish(action.id, outcome, deps.now())) {
      await tell(action, outcome);
    } else {
      log("coworker: an approved write's outcome was recorded before its run ended", {
        actionId: action.id,
      });
    }
  }
  return ran;
}
