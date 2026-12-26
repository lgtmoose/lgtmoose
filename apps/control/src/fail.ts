import { runKeys } from "@lgtmoose/pipeline";
import { endCheckRun } from "./check-run-lifecycle.js";
import { BYO_CREDENTIAL_PAUSED } from "./credentials.js";
import type { ControlDeps } from "./ports.js";
import { dispatchedBatches, postedResult } from "./post.js";
import { readManifest } from "./prepare.js";
import { NEVER_STARTED } from "./spend.js";

/** Longest error kept on the run. */
const MAX_ERROR = 500;

/**
 * The failure path: marks the execution's run failed and posts nothing, so a broken run never
 * leaves a partial review on the PR, and frees the replies and explains it took. The check run
 * it left in progress is completed (NIC-1755), with its own result when post got its review out
 * before failing (NIC-2106). `error` is the Step Functions error name of the
 * step that failed (such as `States.TaskFailed`), never its cause: an ECS task's cause describes
 * the task, overrides and presigned URLs included.
 */
export async function fail(deps: ControlDeps, executionArn: string, error: string): Promise<void> {
  const text = error.length > MAX_ERROR ? `${error.slice(0, MAX_ERROR - 1)}…` : error;
  const failed = await deps.runs.failRun(executionArn, text);
  if (failed === undefined) await endCheckRun(deps, { executionArn }, "failed");
  else await endCheckRun(deps, { runId: failed }, "failed", await postedResult(deps, failed));
  // Its retries are over: what its run took and left unanswered is free for the next run
  // (NIC-1210), whatever its status (post may have recorded it succeeded before failing).
  try {
    await deps.replies?.release?.({ executionArn });
  } catch (error) {
    deps.log("claimed replies not released", {
      executionArn,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // A bootstrap's execution (NIC-1080) has no review run: its bootstrap is failed instead.
  const bootstrap = await deps.bootstrap?.store.failByExecution(executionArn, text);
  const runId = failed ?? bootstrap;
  if (error === BYO_CREDENTIAL_PAUSED && runId !== undefined) await recordNeverStarted(deps, runId);
  deps.log("failed", { executionArn, error: text });
}

/**
 * Records which batches never started in a run that stopped because an organization's own key is
 * paused (NIC-2469), so the reconciler settles them at nothing. The workflow has stopped by now,
 * so none can start later. A batch started if it ever had its sandbox task's URLs written
 * (`batchUrls`), which the workflow does before each task: one with them isn't recorded, whatever
 * came of it. A failure is logged. A batch with no record and no output counts at the run's average
 * estimate per batch.
 */
async function recordNeverStarted(deps: ControlDeps, runId: string): Promise<void> {
  try {
    const keys = runKeys(runId);
    const text = await deps.store.getText(keys.prepared);
    if (text === undefined) return;
    const stored = JSON.parse(text) as { kind?: unknown; batches?: { index: number }[] };
    const dispatched =
      stored.kind === "bootstrap" ? (stored.batches ?? []) : dispatchedBatches(readManifest(text));
    let batches = 0;
    for (const { index } of dispatched) {
      if ((await deps.store.getText(keys.batchUrls(index))) !== undefined) continue;
      await deps.store.putText(keys.batchNeverStarted(index), NEVER_STARTED);
      batches += 1;
    }
    deps.log("batches never started", { runId, batches });
  } catch (error) {
    deps.log("batches that never started not recorded", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
