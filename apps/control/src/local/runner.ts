import type { QueuedMessage } from "@lgtmoose/db";
import {
  dispatchBatch,
  type DispatchDeps,
  type DispatchStore,
  type Executions,
  type QueueRecord,
} from "../dispatch.js";
import { fail, recordNeverStarted } from "../fail.js";
import { runExecution, type LocalWorkflowDeps } from "./workflow.js";

/** The error a run left by a stopped runner is failed with. */
export const RUNNER_RESTARTED = "Lgtmoose.RunnerRestarted";
/** The error a run whose workflow threw in this runner is failed with (NIC-2495). */
export const RUNNER_CRASHED = "Lgtmoose.RunnerCrashed";

/**
 * The docker compose runner (NIC-843): one process that does what the dispatcher Lambda and the
 * review state machine do on AWS. Each `tick` it
 * 1. takes jobs off the Postgres job queue and dispatches them (`dispatchBatch`, the dispatcher
 *    Lambda's own code), which starts, dedupes and stops executions;
 * 2. picks up executions that nobody runs yet and runs each (`runExecution`) in the background,
 *    up to `maxExecutions` at once.
 * Several runners may share one database (NIC-1056). Each beats in `local_runners`; at start and
 * every so often (`recover`), a runner fails the executions of runners whose heartbeat is stale,
 * as a lost ECS task fails its step: the PR's next push, or a review command, reviews it again. A
 * live runner's executions are never touched. A runner told to stop ends its own the same way
 * (`workflow.stopping`), but lets a post that has begun finish.
 */

/** The queue the gateway puts jobs on (`JOBS_QUEUE` in the gateway's server.ts). */
export const JOBS_QUEUE = "jobs";
/** Where messages that can't be handled go, for someone to look at. */
export const DEAD_QUEUE = "dead";

/** What the runner needs of `PostgresQueue` in @lgtmoose/db. */
export interface RunnerQueue {
  receive(max: number, visibilityMs: number): Promise<QueuedMessage[]>;
  ack(id: number): Promise<void>;
  retryLater(id: number, delayMs: number): Promise<void>;
  deadLetter(
    message: QueuedMessage,
    dead: { readonly name: string },
    reason: string,
  ): Promise<void>;
  prune(): Promise<number>;
}

export interface RunnerDeadQueue {
  readonly name: string;
  send(message: { groupId: string; dedupeId: string; body: string }): Promise<boolean>;
}

/** What the runner needs of `postgresExecutions` in @lgtmoose/db. */
export interface RunnerExecutions extends Executions {
  claim(owner: string, max: number): Promise<{ arn: string; input: unknown }[]>;
  takeOrphans(
    owner: string,
    staleMs: number,
    status?: "RUNNING" | "ABORTED",
  ): Promise<{ arn: string; previousOwner: string }[]>;
  runningOf(owner: string): Promise<string[]>;
  finish(arn: string, status: "SUCCEEDED" | "FAILED", cause?: string): Promise<void>;
}

export interface RunnerDeps {
  jobs: RunnerQueue;
  dead: RunnerDeadQueue;
  executions: RunnerExecutions;
  dispatchStore: DispatchStore;
  /** Which head each PR waits for CI on (`DispatchDeps.checksWaits`, NIC-1078). */
  checksWaits?: DispatchDeps["checksWaits"];
  /** Tenant provisioning store for installation lifecycle jobs (`DispatchDeps.installations`, NIC-1548). */
  installations?: DispatchDeps["installations"];
  /** The workflow's dependencies, without what the runner supplies. */
  workflow: Omit<LocalWorkflowDeps, "executions" | "owner">;
  /** This process: unique per start, so a restart can tell its own executions from orphans. */
  owner: string;
  /**
   * How long a runner's heartbeat may be silent before it counts as stopped and its executions
   * are failed: well above the heartbeat interval.
   */
  staleMs: number;
  /** The most executions run at once. */
  maxExecutions: number;
  /** Where comment jobs go (`DispatchDeps.conversation`). */
  conversation?: DispatchDeps["conversation"];
  /**
   * How long a push's review waits (`DispatchDeps.pushDebounceSeconds`), read as each batch of
   * jobs is dispatched: a runtime setting (NIC-1408). Left out, the default.
   */
  pushDebounceSeconds?: () => Promise<number>;
  /** Jobs taken off the queue per tick. */
  batchSize?: number;
  /** How long a job is in flight before it's handed out again (SQS's visibility timeout). */
  visibilityMs?: number;
  /** How often a job is tried before it's dead-lettered (the queue's `maxReceiveCount`). */
  maxReceives?: number;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** The wait before a failed job is tried again: it holds its PR's later jobs meanwhile. */
const RETRY_DELAY_MS = 30_000;

export function createRunner(deps: RunnerDeps) {
  const running = new Map<string, Promise<void>>();
  const stopping = () => deps.workflow.stopping?.aborted === true;
  /** The latest claim, until each execution it took is in `running`. */
  let starting: Promise<unknown> = Promise.resolve();
  const maxReceives = deps.maxReceives ?? 5;
  const dispatchDeps: DispatchDeps = {
    executions: deps.executions,
    store: deps.dispatchStore,
    ...(deps.checksWaits === undefined ? {} : { checksWaits: deps.checksWaits }),
    ...(deps.installations === undefined ? {} : { installations: deps.installations }),
    async deadLetter(record, reason) {
      await deps.dead.send({
        groupId: record.attributes?.MessageGroupId ?? "",
        dedupeId: `jobs:${record.messageId}`,
        body: JSON.stringify({ queue: JOBS_QUEUE, reason, body: record.body }),
      });
    },
    // Comment jobs go to the conversation queue, which the entrypoint consumes; without one
    // (in tests) they're acknowledged and dropped, as on AWS.
    ...(deps.conversation === undefined ? {} : { conversation: deps.conversation }),
    log: (message, fields) => deps.log(message, fields),
  };

  /** Dispatches a batch of queued jobs; failed ones wait and hold their PR's later jobs. */
  async function dispatchJobs(): Promise<number> {
    const messages = await deps.jobs.receive(deps.batchSize ?? 10, deps.visibilityMs ?? 300_000);
    if (messages.length === 0) return 0;
    const records: QueueRecord[] = messages.map((message) => ({
      messageId: String(message.id),
      body: message.body,
      attributes: { MessageGroupId: message.groupId },
    }));
    const debounce = await deps.pushDebounceSeconds?.();
    const { batchItemFailures } = await dispatchBatch(
      debounce === undefined ? dispatchDeps : { ...dispatchDeps, pushDebounceSeconds: debounce },
      records,
    );
    const failed = new Set(batchItemFailures.map((failure) => failure.itemIdentifier));
    for (const message of messages) {
      if (!failed.has(String(message.id))) {
        await deps.jobs.ack(message.id);
      } else if (message.receiveCount >= maxReceives) {
        await deps.jobs.deadLetter(message, deps.dead, `failed ${message.receiveCount} times`);
        deps.log("job dead-lettered", { messageId: message.id, receives: message.receiveCount });
      } else {
        await deps.jobs.retryLater(message.id, RETRY_DELAY_MS);
      }
    }
    return messages.length;
  }

  /** Starts executions that nobody runs yet, up to the limit. */
  async function startExecutions(): Promise<number> {
    const room = deps.maxExecutions - running.size;
    if (room <= 0 || stopping()) return 0;
    const claimed = await deps.executions.claim(deps.owner, room);
    for (const execution of claimed) {
      const work = runExecution(
        { ...deps.workflow, executions: deps.executions, owner: deps.owner },
        execution,
      )
        .then(async () => {
          // Left where it was as this runner stops: its batches are over and nothing posts.
          if (stopping() && (await deps.executions.status(execution.arn)) === "RUNNING") {
            await end(execution.arn, RUNNER_RESTARTED, "the runner restarted");
          }
        })
        .catch(async (error: unknown) => {
          // A status it couldn't read between batches, say (NIC-2495). Other batches of it may
          // still run or be about to start: `end` allows for them.
          deps.log("execution crashed", {
            executionArn: execution.arn,
            error: error instanceof Error ? error.message : String(error),
          });
          await end(execution.arn, RUNNER_CRASHED, "the runner crashed");
        })
        .finally(() => running.delete(execution.arn));
      running.set(execution.arn, work);
    }
    return claimed.length;
  }

  function notEnded(executionArn: string, error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    deps.log("execution not ended", { executionArn, error: text });
  }

  /**
   * Fails an execution's run, ends the execution, then records which batches it never started.
   * The record comes last because batches may still be starting, here or in a runner that's only
   * slow: each writes its URLs before it reads that the execution still runs (`runContainer`), so
   * the record leaves it out. A run that has ended keeps its status, and an execution that was
   * stopped stays so. Never throws. Returns false when it couldn't: the execution is still
   * RUNNING, then, for `recover` to end. When `anyway`, it's ended even if its run can't be failed,
   * and with no record its batches count at the estimate.
   */
  async function end(
    executionArn: string,
    error: string,
    cause: string,
    anyway = false,
  ): Promise<boolean> {
    let runId: string | undefined;
    try {
      runId = await fail(deps.workflow.control, executionArn, error);
    } catch (failError) {
      deps.log("execution's run not failed", {
        executionArn,
        error: failError instanceof Error ? failError.message : String(failError),
      });
      if (!anyway) return false;
    }
    try {
      await deps.executions.finish(executionArn, "FAILED", cause);
    } catch (finishError) {
      notEnded(executionArn, finishError);
      return false;
    }
    if (runId !== undefined) await recordNeverStarted(deps.workflow.control, runId);
    return true;
  }

  return {
    /**
     * Fails the executions runners that have stopped left running (stale heartbeats), and records
     * which batches they never started (NIC-2486), as `end` does.
     *
     * Also ends those this runner owns and doesn't run (NIC-2492): one an earlier pass couldn't
     * end, say, or one it claimed without getting the answer. One it's claiming is in `running`
     * once `starting` is done, and leaves it only after its end is written, so the order matters.
     * One stopped before its runner was has ended already: only its batches are recorded.
     */
    async recover(): Promise<number> {
      const orphans: { arn: string; previousOwner: string }[] = [];
      const owned = await deps.executions.runningOf(deps.owner);
      await starting.catch(() => undefined);
      for (const arn of owned) {
        if (running.has(arn) || (await deps.executions.status(arn)) !== "RUNNING") continue;
        orphans.push({ arn, previousOwner: deps.owner });
      }
      orphans.push(...(await deps.executions.takeOrphans(deps.owner, deps.staleMs)));
      for (const orphan of orphans) {
        if (!(await end(orphan.arn, RUNNER_RESTARTED, "the runner restarted", true))) continue;
        deps.log("orphaned execution failed", {
          executionArn: orphan.arn,
          owner: orphan.previousOwner,
        });
      }
      const { control } = deps.workflow;
      for (const { arn } of await deps.executions.takeOrphans(
        deps.owner,
        deps.staleMs,
        "ABORTED",
      )) {
        try {
          // Its run is superseded already, and stays so.
          const runId = await control.runs.failRun(arn, RUNNER_RESTARTED);
          if (runId !== undefined) await recordNeverStarted(control, runId);
        } catch (error) {
          notEnded(arn, error);
        }
      }
      return orphans.length;
    },
    /** One round: dispatch queued jobs, then start what can start. Returns what it did. */
    async tick(): Promise<{ jobs: number; started: number }> {
      const jobs = await dispatchJobs();
      const start = startExecutions();
      starting = start;
      const started = await start;
      return { jobs, started };
    },
    /** Resolves once every execution this runner started has ended. */
    async idle(): Promise<void> {
      while (running.size > 0) await Promise.all(running.values());
    },
    /** Executions running in this process. */
    get running(): number {
      return running.size;
    },
    prune: () => deps.jobs.prune(),
  };
}

export type Runner = ReturnType<typeof createRunner>;
