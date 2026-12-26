import { runKeys } from "@lgtmoose/pipeline";
import { endCheckRun } from "./check-run-lifecycle.js";
import { BYO_CREDENTIAL_PAUSED } from "./credentials.js";
import type { ControlDeps } from "./ports.js";
import { dispatchedBatches, postedResult } from "./post.js";
import { readManifest } from "./prepare.js";
import { NEVER_STARTED } from "./spend.js";

/** The task-token error for a prepare step that failed, as the state machine's catch sees it. */
export const PREPARE_FAILED = "Lgtmoose.PrepareFailed";

/**
 * Step Functions' error for a step that stopped sending heartbeats: prepare, the verifier's plan or
 * post. Each comes before the batches start or after they've all ended.
 */
const HEARTBEAT_TIMEOUT = "States.HeartbeatTimeout";

/** Longest error kept on the run. */
const MAX_ERROR = 500;

/**
 * The failure path: marks the execution's run failed and posts nothing, so a broken run never
 * leaves a partial review on the PR, and frees the replies and explains it took. The check run
 * it left in progress is completed (NIC-1755), with its own result when post got its review out
 * before failing (NIC-2106). `error` is the Step Functions error name of the
 * step that failed (such as `States.TaskFailed`), never its cause: an ECS task's cause describes
 * the task, overrides and presigned URLs included. Returns the execution's run or bootstrap.
 */
export async function fail(
  deps: ControlDeps,
  executionArn: string,
  error: string,
): Promise<string | undefined> {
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
  if (runId !== undefined) {
    // The workflow takes this error from its prepare step alone, so it dispatched nothing.
    const inPrepare = error === PREPARE_FAILED;
    await releaseUnstarted(deps, runId, inPrepare);
    if (inPrepare || error === HEARTBEAT_TIMEOUT || error === BYO_CREDENTIAL_PAUSED) {
      await recordNeverStarted(deps, runId);
    }
  }
  deps.log("failed", { executionArn, error: text });
  return runId;
}

/**
 * Drops the reservation of a run whose workflow is over and never got past its prepare step
 * (NIC-2478). The ledger keeps a row that a prepare try finished on. A row from before NIC-2475
 * doesn't always say so, so a second fact is needed: `inPrepare`, the workflow failed in its
 * prepare step, or no prepared review was stored, which each try does before it finishes. A
 * failure is logged, and the reconciler settles the run.
 */
export async function releaseUnstarted(
  deps: ControlDeps,
  runId: string,
  inPrepare: boolean,
): Promise<void> {
  if (deps.spend === undefined) return;
  try {
    if (!inPrepare && (await deps.store.getText(runKeys(runId).prepared)) !== undefined) return;
    await deps.spend.store.release(runId);
  } catch (error) {
    deps.log("reservation not released", {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Records which batches never started in a run that stopped because an organization's own key is
 * paused (NIC-2469), in its prepare step (NIC-2478), or on docker compose before they all started
 * (NIC-2480) or in a runner that stopped (NIC-2486), so whoever settles the run settles them at
 * nothing. Only once the workflow can start none later. A batch started if it ever had its sandbox
 * task's URLs written (`batchUrls`), which the workflow does before each task: one with them isn't
 * recorded, whatever came of it. A failure is logged. A batch with no record and no output counts at the run's average
 * estimate per batch.
 */
export async function recordNeverStarted(deps: ControlDeps, runId: string): Promise<void> {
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
