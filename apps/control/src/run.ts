import { randomUUID } from "node:crypto";
import { withoutQueryParams } from "@lgtmoose/db/errors";
import { redactSensitive, type RedactionKind } from "@lgtmoose/learnings";
import {
  bootstrapJobSchema,
  isBootstrapInput,
  postBootstrap,
  prepareBootstrap,
} from "./bootstrap.js";
import { endCheckRun } from "./check-run-lifecycle.js";
import type { ControlCommand, ReviewSettings } from "./env.js";
import { fail, PREPARE_FAILED, recordNeverStarted, releaseUnstarted } from "./fail.js";
import { parseJob } from "./job.js";
import type { ControlDeps } from "./ports.js";
import { countAttempt, post, postedResult } from "./post.js";
import { prepare, resolveTenantBatchConcurrency } from "./prepare.js";
import { isDeadToken } from "./sfn.js";
import { planVerification } from "./verify.js";
import type { VerifyCompute } from "./verify-compute.js";
import {
  finishVerifyRun,
  prepareVerifyRun,
  verifyRunJobSchema,
  type ReviewQueue,
} from "./verify-run-task.js";
import {
  queueVerifyAfterReview,
  type ReviewedClean,
  type VerifyAfterReviewJob,
} from "./verify-after-review-job.js";

export { PREPARE_FAILED };
export const VERIFY_FAILED = "Lgtmoose.VerifyFailed";
/** The task-token error for a verify run's prepare step that failed (NIC-1357). */
export const VERIFY_RUN_PREPARE_FAILED = "Lgtmoose.VerifyRunPrepareFailed";
/** The task-token error for a post step that failed. */
export const POST_FAILED = "Lgtmoose.PostFailed";

/**
 * How often a step tells Step Functions it's alive. Prepare and post wait for a task token
 * with a heartbeat timeout (`TASK_HEARTBEAT` in the CDK app), so a control task that dies
 * before it reports fails the step within that timeout, not the step's full one.
 */
export const HEARTBEAT_INTERVAL_MS = 30_000;

/** What a step needs besides the control task's dependencies. */
export interface StepDeps extends ControlDeps {
  /** The execution's status (RUNNING, ABORTED…), or undefined when there's no such execution. */
  executionStatus(executionArn: string): Promise<string | undefined>;
  /** Sends a heartbeat on a task token. */
  heartbeat(taskToken: string): Promise<void>;
  /** For tests: the heartbeat interval. */
  heartbeatIntervalMs?: number;
  /** For tests: the wait between execution status checks after a dead token. */
  statusRetryMs?: number;
  /**
   * This task's ECS task ARN, which post's review claim names; undefined off ECS. Read when
   * the post step starts, so a failure to read it fails the step like any other.
   */
  taskArn(): Promise<string | undefined>;
  /** An ECS task's last status, or MISSING: whether a review claim's holder still runs. */
  taskStatus(taskArn: string): Promise<string>;
  /**
   * A verify run's runner compute (NIC-1381): its price and its task's times. Left out, the
   * verify workflow's steps fail.
   */
  verifyCompute?: VerifyCompute;
  /**
   * The gateway's job queue, where a verify run with `verify.blocking`, or one that closed a
   * blocking finding or raised it again as should-fix, asks for the PR's decision again (NIC-1396,
   * NIC-1616, NIC-2105). Left out, it doesn't: the next review counts its findings.
   */
  reviewQueue?: ReviewQueue;
  /**
   * The same queue, where a clean review asks for a verify run (NIC-1987). Left out unless the
   * deployment sets `verify.allowAfterReview`: then post asks for none.
   */
  verifyAfterReviewQueue?: { send(job: VerifyAfterReviewJob): Promise<void> };
}

/** What `confirmedStatus` says when every check failed. */
const STATUS_UNKNOWN = "UNKNOWN";

/**
 * Tries to read the execution's status a few times: its status, MISSING when there's no such
 * execution, or STATUS_UNKNOWN when every try failed.
 */
async function confirmedStatus(deps: StepDeps, executionArn: string): Promise<string> {
  for (let attempt = 1; attempt <= STATUS_ATTEMPTS; attempt += 1) {
    try {
      return (await deps.executionStatus(executionArn)) ?? "MISSING";
    } catch (error) {
      deps.log("execution status check failed", { attempt, error: causeOf(error) });
      if (attempt < STATUS_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, deps.statusRetryMs ?? 1_000));
      }
    }
  }
  return STATUS_UNKNOWN;
}

const STATUS_ATTEMPTS = 3;

/** This attempt of the step was given up: a retry has taken over. */
export class StepAbandoned extends Error {
  override readonly name = "StepAbandoned";
}

/**
 * Runs `work` while sending heartbeats on its task token: one at once, then every interval. A
 * failed heartbeat (throttling, a network blip) is logged and the beats go on. A dead token
 * stops them, and then:
 * - on an execution confirmed RUNNING, this attempt timed out and a retry has the step: `work`
 *   is given up (StepAbandoned), so the two don't race;
 * - otherwise (stopped, or unknown because every status check failed), `work` finishes and its
 *   outcome is found dead on the token afterwards. A stop mustn't cut a post short, and if a
 *   retry does overlap, post's review claim keeps it to one review.
 */
async function withHeartbeat<T>(
  deps: StepDeps,
  executionArn: string,
  taskToken: string,
  work: () => Promise<T>,
): Promise<T> {
  let beating = true;
  let abandon: (reason: StepAbandoned) => void = () => undefined;
  const abandoned = new Promise<never>((_, reject) => {
    abandon = reject;
  });
  // Rejected only to end the race below; never left unhandled.
  abandoned.catch(() => undefined);
  const onDead = async () => {
    beating = false;
    if ((await confirmedStatus(deps, executionArn)) === "RUNNING") {
      abandon(new StepAbandoned("a retry has taken over this step"));
    }
  };
  const beat = () => {
    if (!beating) return;
    deps.heartbeat(taskToken).catch(async (error: unknown) => {
      const dead = isDeadToken(error);
      deps.log("heartbeat failed", { error: causeOf(error), stopping: dead });
      if (dead) await onDead();
    });
  };
  beat();
  const timer = setInterval(beat, deps.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS);
  timer.unref();
  try {
    return await Promise.race([work(), abandoned]);
  } finally {
    clearInterval(timer);
  }
}

/** How much of a failure is sent on the task token. */
const MAX_CAUSE = 1000;
/** The underlying error is kept in front, so a long query doesn't push it off the end. */
const MAX_NESTED_CAUSE = 400;

const CREDENTIAL_KINDS = new Set<RedactionKind>([
  "private key",
  "token",
  "aws key",
  "jwt",
  "credential in url",
  "secret value",
]);

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * A nested error's message, with a credential replaced. One that is already in the outer
 * message, or that isn't an error, is left out.
 */
function nestedCause(error: unknown, text: string): string {
  if (!(error instanceof Error) || !(error.cause instanceof Error)) return "";
  const message = withoutQueryParams(error.cause.message);
  if (message.length === 0 || text.includes(message)) return "";
  const scanned = redactSensitive(message);
  const credential = scanned.found.some((kind) => CREDENTIAL_KINDS.has(kind));
  return credential ? scanned.text : message;
}

/** Message of an error, short, for the task token's cause. A credential in the cause is redacted. */
export function causeOf(error: unknown): string {
  const text = withoutQueryParams(error instanceof Error ? error.message : String(error));
  const nested = nestedCause(error, text);
  if (nested.length === 0) return clip(text, MAX_CAUSE);
  const head = clip(nested, MAX_NESTED_CAUSE);
  return `${head}\n${clip(text, MAX_CAUSE - head.length - 1)}`;
}

/**
 * Sends a step's outcome on its task token. A dead token on an aborted execution means it was
 * stopped while the step ran (a newer push, or the PR closed), so no later step will record
 * the run's outcome: `abandoned` does. On a running execution it's this attempt's own timeout,
 * and the retry reports instead.
 */
async function report(
  deps: StepDeps,
  executionArn: string,
  send: () => Promise<void>,
  abandoned: () => Promise<void>,
): Promise<void> {
  try {
    await send();
  } catch (error) {
    if (!isDeadToken(error)) throw error;
    const status = await confirmedStatus(deps, executionArn);
    if (status === STATUS_UNKNOWN) {
      // Can't tell whether to mark the run: fail the task, and leave the run to MarkFailed or
      // the dispatcher.
      deps.log("task token dead, and the execution's status unknown", { executionArn });
      throw error;
    }
    if (status !== "ABORTED") {
      // Running: this attempt timed out and a retry reports. Ended any other way: the
      // execution's own steps recorded how.
      deps.log("task token no longer counts", { executionArn, status });
      return;
    }
    await abandoned();
    deps.log("execution stopped during the step", { executionArn });
  }
}

/** A retry has the step: this attempt reports nothing. The process exits with its work. */
function gaveUp(deps: StepDeps, executionArn: string): void {
  deps.log("gave up the step: a retry has taken over", { executionArn });
}

/**
 * Runs one workflow step. Prepare and post report back through their task tokens, so a failure
 * there is sent as a task failure (the state machine retries or takes the failure path) and
 * not thrown; fail throws, which fails its ECS task.
 *
 * Post waits for its task token rather than running as `.sync`, so stopping the execution
 * doesn't kill a post halfway through: it finishes, and the review it posts is for an older
 * head, which the next run's review follows.
 */
function readDeployMaxConcurrency(
  explicit?: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number | undefined {
  if (explicit !== undefined && Number.isSafeInteger(explicit) && explicit > 0) return explicit;
  const raw = env.LGTMOOSE_MAX_CONCURRENCY?.trim();
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export async function runCommand(
  deps: StepDeps,
  command: ControlCommand,
  settings: ReviewSettings,
  tenantId?: string,
  deployMaxConcurrency?: number,
): Promise<void> {
  const { executionArn } = command;
  switch (command.command) {
    case "prepare": {
      let output;
      let failure: unknown;
      let bootstrapId: string | undefined;
      try {
        // A bootstrap (NIC-1080) runs on the review workflow with its own job.
        const input: unknown = JSON.parse(command.job);
        if (isBootstrapInput(input)) ({ bootstrapId } = bootstrapJobSchema.parse(input));
        output = isBootstrapInput(input)
          ? await withHeartbeat(deps, executionArn, command.taskToken, () =>
              prepareBootstrap(deps, input, settings),
            )
          : await (async () => {
              const job = parseJob(command.job);
              return withHeartbeat(deps, executionArn, command.taskToken, () =>
                prepare(deps, job, executionArn, settings),
              );
            })();
      } catch (error) {
        if (error instanceof StepAbandoned) return gaveUp(deps, executionArn);
        failure = error;
        deps.log("prepare failed", { executionArn, error: causeOf(error) });
      }
      // How long the batches after the first wait: read here, as the step starts (NIC-1470).
      const tenantField = tenantId === undefined ? {} : { tenantId };
      const deployCap = readDeployMaxConcurrency(deployMaxConcurrency);
      let batchLimitField: { maxConcurrentBatches?: number } = {};
      if (tenantId !== undefined && output !== undefined && !output.superseded) {
        const tenantLimit = output.maxConcurrentBatches ?? 4;
        batchLimitField = {
          maxConcurrentBatches:
            deployCap === undefined
              ? Math.max(1, Math.floor(tenantLimit))
              : resolveTenantBatchConcurrency({
                  tenantBatchLimit: tenantLimit,
                  deployMaxConcurrency: deployCap,
                }),
        };
      }
      const prepared =
        output === undefined
          ? undefined
          : {
              ...output,
              staggerSeconds: settings.batchStaggerSeconds ?? 0,
              ...tenantField,
              ...batchLimitField,
            };
      await report(
        deps,
        executionArn,
        () =>
          prepared === undefined
            ? deps.tokens.fail(command.taskToken, PREPARE_FAILED, causeOf(failure))
            : deps.tokens.succeed(command.taskToken, prepared),
        async () => {
          let stopped: string | undefined;
          if (prepared === undefined) {
            stopped = await deps.runs.failRun(executionArn, PREPARE_FAILED);
          } else {
            await deps.runs.supersedeRun(prepared.runId);
            stopped = prepared.runId;
          }
          // Stopped before its batches could start: it spent nothing (NIC-2478).
          const reserved = stopped ?? bootstrapId;
          if (reserved !== undefined) {
            await releaseUnstarted(deps, reserved, false);
            await recordNeverStarted(deps, reserved);
          }
          await endCheckRun(
            deps,
            stopped === undefined ? { executionArn } : { runId: stopped },
            "stopped",
          );
        },
      );
      return;
    }
    case "post": {
      let failure: unknown;
      let verifyAfter: ReviewedClean | undefined;
      // Counted first, before anything that could fail: the last attempt knows it's the last.
      const counted = await countAttempt(deps, command.runId).catch((error: unknown) => {
        deps.log("post attempt not counted", { executionArn, error: causeOf(error) });
        return undefined;
      });
      try {
        const running = async () => (await deps.executionStatus(executionArn)) === "RUNNING";
        const bootstrap = (await deps.bootstrap?.store.get(command.runId)) !== undefined;
        const posted = await withHeartbeat(deps, executionArn, command.taskToken, async () =>
          bootstrap
            ? postBootstrap(deps, command.runId).then(() => undefined)
            : post(deps, command.runId, {
                running,
                attempt: {
                  id: randomUUID(),
                  taskArn: await deps.taskArn(),
                  ...(command.attempts === undefined ? {} : { of: command.attempts }),
                  ...(command.retry === undefined ? {} : { retry: command.retry }),
                  ...(counted === undefined ? {} : { number: counted }),
                },
                taskStatus: (taskArn) => deps.taskStatus(taskArn),
                executionStatus: (arn) => deps.executionStatus(arn),
              }),
        );
        verifyAfter = posted?.verifyAfter;
      } catch (error) {
        if (error instanceof StepAbandoned) return gaveUp(deps, executionArn);
        failure = error;
        deps.log("post failed", { executionArn, error: causeOf(error) });
      }
      await report(
        deps,
        executionArn,
        () =>
          failure === undefined
            ? deps.tokens.succeed(command.taskToken, {})
            : deps.tokens.fail(command.taskToken, POST_FAILED, causeOf(failure)),
        // A finished post recorded its run; a failed one leaves it for this to fail.
        async () => {
          if (failure === undefined) return;
          const stopped = await deps.runs.failRun(executionArn, POST_FAILED);
          if (stopped === undefined) return;
          // Its review may be out: then never the head's earlier result (NIC-2108).
          const posted = await postedResult(deps, stopped);
          await endCheckRun(deps, { runId: stopped }, "stopped", posted);
        },
      );
      // Last, with the review out and the step reported, so this neither fails nor delays it.
      const queue = deps.verifyAfterReviewQueue;
      if (verifyAfter !== undefined && queue !== undefined) {
        await queueVerifyAfterReview(
          { queue, log: (message, fields) => deps.log(message, fields) },
          command.runId,
          verifyAfter,
          tenantId,
        );
      }
      return;
    }
    case "verify": {
      let output;
      let failure: unknown;
      try {
        output = await withHeartbeat(deps, executionArn, command.taskToken, () =>
          planVerification(deps, command.runId, settings),
        );
      } catch (error) {
        if (error instanceof StepAbandoned) return gaveUp(deps, executionArn);
        failure = error;
        deps.log("verify failed", { executionArn, error: causeOf(error) });
      }
      const planned = output;
      await report(
        deps,
        executionArn,
        () =>
          planned === undefined
            ? deps.tokens.fail(command.taskToken, VERIFY_FAILED, causeOf(failure))
            : deps.tokens.succeed(command.taskToken, planned),
        async () => {
          if (planned === undefined) await deps.runs.failRun(executionArn, VERIFY_FAILED);
          else await deps.runs.supersedeRun(command.runId);
          await endCheckRun(deps, { runId: command.runId }, "stopped");
        },
      );
      return;
    }
    case "fail":
      await fail(deps, executionArn, command.error);
      return;
    case "verify-run-prepare": {
      const { verifyRuns, verifyCompute, readVerifyEnvironment } = deps;
      if (
        verifyRuns === undefined ||
        verifyCompute === undefined ||
        readVerifyEnvironment === undefined
      ) {
        throw new Error("This deployment records no verify runs.");
      }
      let output;
      let failure: unknown;
      try {
        const job = verifyRunJobSchema.parse(JSON.parse(command.job));
        output = await withHeartbeat(deps, executionArn, command.taskToken, () =>
          prepareVerifyRun({ ...deps, verifyRuns, verifyCompute, readVerifyEnvironment }, job),
        );
      } catch (error) {
        if (error instanceof StepAbandoned) return gaveUp(deps, executionArn);
        failure = error;
        deps.log("verify run prepare failed", { executionArn, error: causeOf(error) });
      }
      const prepared = output;
      // A stopped execution runs no finish step: nothing to record then, the run stays as it is.
      await report(
        deps,
        executionArn,
        () =>
          prepared === undefined
            ? deps.tokens.fail(command.taskToken, VERIFY_RUN_PREPARE_FAILED, causeOf(failure))
            : deps.tokens.succeed(command.taskToken, prepared),
        () => Promise.resolve(),
      );
      return;
    }
    case "verify-run-finish": {
      const { verifyRuns, verifyFindings, verifyCompute } = deps;
      if (verifyRuns === undefined || verifyFindings === undefined || verifyCompute === undefined) {
        throw new Error("This deployment records no verify runs.");
      }
      await finishVerifyRun(
        { ...deps, verifyRuns, verifyFindings, verifyCompute },
        command.verifyRunId,
        command.error,
        command.taskArn,
        tenantId,
        command.setupTaskArn,
      );
      return;
    }
  }
}
