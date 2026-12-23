import { endCheckRun } from "./check-run-lifecycle.js";
import type { ControlDeps } from "./ports.js";
import { postedResult } from "./post.js";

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
  await deps.bootstrap?.store.failByExecution(executionArn, text);
  deps.log("failed", { executionArn, error: text });
}
