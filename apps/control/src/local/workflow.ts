import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isBootstrapInput, postBootstrap, prepareBootstrap } from "../bootstrap.js";
import { workflowJobSchema } from "../job.js";
import type { ControlDeps } from "../ports.js";
import { fail, recordNeverStarted } from "../fail.js";
import { post } from "../post.js";
import {
  prepare,
  resolveTenantBatchConcurrency,
  type PersonBatch,
  type PrepareSettings,
} from "../prepare.js";
import { POST_FAILED, PREPARE_FAILED, VERIFY_FAILED } from "../run.js";
import { planVerification } from "../verify.js";
import { message, retried as retry } from "./retry.js";

/**
 * Post attempts running in this process, by the name they claim under (`<runner>#<attempt>`).
 * An earlier attempt of a run, retried in the same process, has ended when it's not here: its
 * claim can be taken over, as a stopped ECS task's can.
 */
const livePosts = new Set<string>();

/**
 * A review claim's holder, as `taskStatus` reports one: one of this process's post attempts is
 * running while it's live; another runner's stands while that runner is alive. A claim named by
 * this runner alone (from before attempts were named) is taken to be running, as before.
 */
async function holderStatus(
  holder: string,
  owner: string,
  runnerAlive: (runnerId: string) => Promise<boolean>,
): Promise<string> {
  const mark = holder.lastIndexOf("#");
  const runner = mark === -1 ? holder : holder.slice(0, mark);
  if (runner === owner) return mark === -1 || livePosts.has(holder) ? "RUNNING" : "STOPPED";
  return (await runnerAlive(runner)) ? "RUNNING" : "STOPPED";
}

/**
 * The review workflow without Step Functions, for docker compose (NIC-843): the state machine in
 * infra/cdk/lib/review-workflow.ts, run in the runner's process. It calls the same steps the
 * control task runs (`prepare`, `post`, `fail`): only the orchestration around them is new.
 *
 * Debounce → prepare → (superseded: done) → each batch, up to `maxConcurrency` at once → the
 * verifier on new findings → post.
 * Prepare or post failing for good fails the run (`fail`), so a broken run never leaves a partial
 * review. A batch failing leaves its output missing, which the post step reads as a failed batch
 * (the review is then incomplete and can't approve), as on AWS.
 */

/** One of the runner's executions, as the workflow reads and ends it. */
export interface LocalExecutions {
  /** RUNNING, ABORTED…: an execution stopped by the dispatcher (a newer push) reads ABORTED. */
  status(arn: string): Promise<string | undefined>;
  finish(arn: string, status: "SUCCEEDED" | "FAILED", cause?: string): Promise<void>;
}

/** One batch of a run: the sandbox reviews it and writes its output, or fails. */
export type BatchRunner = (batch: {
  runId: string;
  index: number;
  executionArn: string;
  /**
   * The PR author whose own credentials the batch tries first, and on which personal providers
   * (`PrepareOutput.batches[].person`).
   */
  person?: {
    userId: number;
    providers?: readonly string[];
    waitWhenLimited?: boolean;
    stayWhenLimited?: boolean;
    moveOnWhenLimited?: boolean;
    onePass?: boolean;
    exhausted?: boolean;
  };
}) => Promise<void>;

export interface LocalWorkflowDeps {
  control: ControlDeps;
  /**
   * The deps and settings an execution runs with, read as it starts (NIC-1408): for the deploy
   * file's runtime settings with the overrides on top, as each AWS task reads them. Left out,
   * `control` and `settings`.
   */
  forExecution?: () => Promise<{ control: ControlDeps; settings: PrepareSettings }>;
  executions: LocalExecutions;
  runBatch: BatchRunner;
  settings: PrepareSettings;
  /** This runner, as the post step's review claim names it (an ECS task ARN on AWS). */
  owner: string;
  /**
   * Whether another runner is alive (its heartbeat isn't stale), for a review claim it holds:
   * a live runner's claim stands, as a running ECS task's does; a stopped runner's can be taken
   * over (NIC-1056).
   */
  runnerAlive(runnerId: string): Promise<boolean>;
  /** The most batches of one run reviewed at once (the map state's `maxConcurrency`). */
  maxConcurrency: number;
  /** How many times prepare and post are tried before the run fails (the states' retries). */
  attempts?: number;
  /**
   * Aborted once this runner is stopping: an execution goes no further than the step it's in, and
   * is left RUNNING for the runner to end. A post that has begun may finish, and one stopped
   * already (a newer push) still gets its post, which closes its check run.
   */
  stopping?: AbortSignal;
  sleep(ms: number): Promise<void>;
}

/** The execution input the dispatcher started it with (`WorkflowInput`). */
const inputSchema = workflowJobSchema.extend({
  debounceSeconds: z.number().int().min(0).max(3600).optional(),
});

/** How often a debouncing execution checks whether it was stopped. */
const DEBOUNCE_STEP_MS = 1_000;

/** Runs `items` through `work`, at most `limit` at a time. */
async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      if (item !== undefined) await work(item);
    }
  });
  await Promise.all(lanes);
}

/**
 * Runs one execution to its end. Never throws: whatever happens, the execution is finished
 * (or left ABORTED by whoever stopped it, or RUNNING when this runner is `stopping`).
 */
export async function runExecution(
  deps: LocalWorkflowDeps,
  execution: { arn: string; input: unknown },
): Promise<void> {
  const { arn } = execution;
  let { control, settings } = deps;
  const stopping = () => deps.stopping?.aborted === true;
  const attempts = deps.attempts ?? 3;
  const readRunning = async () => (await deps.executions.status(arn)) === "RUNNING";
  const failRun = async (error: string, cause: string) => {
    try {
      await fail(control, arn, error);
    } catch (failError) {
      control.log("fail step failed", { executionArn: arn, error: message(failError) });
    }
    await deps.executions.finish(arn, "FAILED", `${error}: ${cause}`);
  };
  if (deps.forExecution !== undefined) {
    try {
      ({ control, settings } = await deps.forExecution());
    } catch (error) {
      await failRun(PREPARE_FAILED, message(error));
      return;
    }
  }
  if (stopping()) return;
  /**
   * On a stopped execution, records which batches it never started, so post settles them at nothing
   * (NIC-2480). Called once a stage's batches have all ended: a stopped execution starts no more.
   * Returns whether it was stopped, so post knows that batches may have been cut short.
   */
  const recordUnstarted = async (runId: string): Promise<boolean> => {
    try {
      if (await running()) return false;
    } catch (error) {
      control.log("execution status check failed", { executionArn: arn, error: message(error) });
      return false;
    }
    await recordNeverStarted(control, runId);
    return true;
  };
  /** Tries `step` up to `attempts` times, waiting longer each time; it's told which try it is. */
  const retried = <T>(name: string, step: (attempt: number) => Promise<T>): Promise<T> =>
    retry(name, step, {
      attempts,
      sleep: (ms) => deps.sleep(ms),
      log: (event, fields) => control.log(event, fields),
      fields: { executionArn: arn },
    });
  /**
   * Whether the execution still runs. One short database error mustn't end the review (NIC-2497);
   * a read that fails every time throws, so it never counts as running.
   */
  const running = () => retried("execution status check", readRunning);

  /**
   * Once a stage's batches are over: whether this runner is stopping and has the execution to end.
   * A status it can't read is taken for RUNNING, which `recover` ends if the runner doesn't.
   */
  const leaves = async () => stopping() && (await readRunning().catch(() => true));

  // A bootstrap (NIC-1080): its own prepare and post steps, no debounce.
  if (isBootstrapInput(execution.input)) {
    let prepared;
    try {
      prepared = await retried("prepare", () =>
        prepareBootstrap(control, execution.input, settings),
      );
    } catch (error) {
      await failRun(PREPARE_FAILED, message(error));
      return;
    }
    if (prepared.superseded) {
      await deps.executions.finish(arn, "SUCCEEDED");
      return;
    }
    await eachLimited(prepared.batches, deps.maxConcurrency, async (batch) => {
      if (stopping() || !(await running())) return;
      try {
        await deps.runBatch({ runId: prepared.runId, index: batch.index, executionArn: arn });
      } catch (error) {
        control.log("batch failed", {
          executionArn: arn,
          index: batch.index,
          error: message(error),
        });
      }
    });
    if (await leaves()) return;
    try {
      await retried("post", () => postBootstrap(control, prepared.runId));
    } catch (error) {
      await failRun(POST_FAILED, message(error));
      return;
    }
    await deps.executions.finish(arn, "SUCCEEDED");
    return;
  }

  const parsed = inputSchema.safeParse(execution.input);
  if (!parsed.success) {
    // Started by our own dispatcher, so this is a bug, not bad input: fail it and say so.
    await failRun("Lgtmoose.BadInput", "the execution's input isn't a review job");
    return;
  }
  const { debounceSeconds = 0, ...job } = parsed.data;

  // Debounce: the next push in a burst stops this execution before it clones.
  for (let waited = 0; waited < debounceSeconds * 1000; waited += DEBOUNCE_STEP_MS) {
    if (stopping() || !(await running())) return;
    await deps.sleep(Math.min(DEBOUNCE_STEP_MS, debounceSeconds * 1000 - waited));
  }
  if (stopping() || !(await running())) return;

  let prepared;
  try {
    prepared = await retried("prepare", () => prepare(control, job, arn, settings));
  } catch (error) {
    await failRun(PREPARE_FAILED, message(error));
    return;
  }
  if (prepared.superseded) {
    await deps.executions.finish(arn, "SUCCEEDED");
    return;
  }

  const batchConcurrency = resolveTenantBatchConcurrency({
    tenantBatchLimit: prepared.maxConcurrentBatches,
    deployMaxConcurrency: deps.maxConcurrency,
  });
  await eachLimited(prepared.batches, batchConcurrency, async (batch) => {
    // A stopped execution starts no more batches: its run is superseded.
    if (stopping() || !(await running())) return;
    try {
      await deps.runBatch({
        runId: prepared.runId,
        index: batch.index,
        executionArn: arn,
        ...(batch.person === undefined ? {} : { person: batch.person }),
      });
    } catch (error) {
      control.log("batch failed", {
        executionArn: arn,
        runId: prepared.runId,
        index: batch.index,
        error: message(error),
      });
    }
  });

  if (await leaves()) return;
  await recordUnstarted(prepared.runId);

  // The verifier, once the review's findings exist (NIC-1239). A failed batch leaves no verdict,
  // and post keeps that finding. Planning failing for good fails the run, as prepare does.
  let verification: { batches: { index: number; person?: PersonBatch }[] } = { batches: [] };
  try {
    verification = await retried("verify", () =>
      planVerification(control, prepared.runId, settings),
    );
  } catch (error) {
    await failRun(VERIFY_FAILED, message(error));
    return;
  }
  await eachLimited(verification.batches, deps.maxConcurrency, async (batch) => {
    if (stopping() || !(await running())) return;
    try {
      await deps.runBatch({
        runId: prepared.runId,
        index: batch.index,
        executionArn: arn,
        // A run that waits on its author verifies on their credentials only.
        ...(batch.person === undefined ? {} : { person: batch.person }),
      });
    } catch (error) {
      control.log("verifier batch failed", {
        executionArn: arn,
        runId: prepared.runId,
        index: batch.index,
        error: message(error),
      });
    }
  });

  if (await leaves()) return;
  const stopped = await recordUnstarted(prepared.runId);

  // A stopped execution's post still runs, as on AWS (post waits for its task token, so a stop
  // doesn't cut it short): it sees the execution isn't running and marks the run superseded. Unlike
  // there, batches may have been cut short (`stopped`).
  try {
    await retried("post", async (attempt) => {
      // Named apart, so the next try can take over this one's claim once it has ended.
      const id = randomUUID();
      const task = `${deps.owner}#${id}`;
      livePosts.add(task);
      try {
        return await post(control, prepared.runId, {
          // Post is retried as a whole, so its read isn't tried again on its own.
          running: readRunning,
          stopped,
          // Which try this is, of how many, as on AWS: the last one never fails the run over a
          // note on a thread once its review is out.
          attempt: { id, taskArn: task, number: attempt, of: attempts },
          taskStatus: (holder) =>
            holderStatus(holder, deps.owner, (runner) => deps.runnerAlive(runner)),
          executionStatus: (executionArn) => deps.executions.status(executionArn),
        });
      } finally {
        livePosts.delete(task);
      }
    });
  } catch (error) {
    await failRun(POST_FAILED, message(error));
    return;
  }
  await deps.executions.finish(arn, "SUCCEEDED");
}
