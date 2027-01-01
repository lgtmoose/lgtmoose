import { createHash } from "node:crypto";
import {
  ALL_INSTALLATION_ACTIONS,
  INSTALLATION_ACTIONS,
  INSTALLATION_LIFECYCLE_KINDS,
  INSTALLATION_REPOSITORY_ACTIONS,
  PULL_REQUEST_JOB_KINDS,
  isInstallationLifecycleJob,
  type CheckRerunJob,
  type CommitStatusJob,
  type InstallationLifecycleJob,
  type InstallationRepositoryRef,
  type ReviewJob,
} from "@lgtmoose/core";
import type { GatedRepository, PriorityLane, TenantGateDecision } from "@lgtmoose/db";
import { z } from "zod";
import {
  asksFor,
  carriedOf,
  carrying,
  combine,
  NOTHING_CARRIED,
  workflowJobSchema,
  type Carried,
  type Sourced,
  type WorkflowJob,
  waitsOnReviewedHead,
  withoutCommand,
  withoutConversation,
  recordedRequest,
} from "./job.js";
import { logTenantGateDrop } from "./log.js";
import { emitOnboardingFunnelEvent } from "./onboarding-telemetry.js";
import type { ChecksWaitStore } from "./ports.js";
import { verifyAfterReviewSchema, type VerifyAfterReviewJob } from "./verify-after-review-job.js";
import type {
  PriorityQueueAdmissionResult,
  PriorityQueuePort,
  QueuedJob,
} from "./priority-queue.js";

/**
 * The dispatcher: reads review jobs from the FIFO queue and turns them into review workflow
 * executions. It never calls GitHub or a model; the workflow's prepare step does that.
 *
 * GitHub doesn't deliver a PR's events in order, so each job carries its event time (the PR's
 * `updated_at`) and the dispatcher keeps the newest it has acted on per PR (`DispatchStore`):
 *
 * - A job older than that is stale and does nothing: it neither starts nor stops anything.
 * - A push, open or ready job starts an execution named after the PR and its head
 *   (`executionName`), so a second start for the same head is a no-op. A job for a head that
 *   has no succeeded run and no running execution (the PR was closed during its review and
 *   reopened, the review failed, or a force-push went back to a stopped head) starts a retry.
 * - It then stops the PR's executions started by older jobs, marking each run superseded
 *   first (StopExecution skips the workflow's fail step). Jobs with the same event time both
 *   run: whole-second times can't order them, and each prepare step checks the PR's real head.
 * - Pushes are debounced: the execution waits `reviewDebounceSeconds` (a minute by default)
 *   before it does anything, so the next push in a burst stops it before it clones (see
 *   `debounceSeconds`).
 * - A label added (`pr_labeled`) is handled like a push without the wait, also on a paused PR.
 *   Whether it starts a review is the repo's `review` config, which the prepare step reads (the
 *   dispatcher can't read GitHub): a head already reviewed, or being reviewed, is a duplicate.
 * - A PR marked ready (`pr_ready`) whose head was reviewed, as a draft or before it became one, has
 *   its decision made again, with no review batches (`verifySettled`), also on a paused PR: a draft's
 *   approval is held until then (NIC-2113).
 * - A changed base (`baseChanged`, NIC-2363) starts an execution of its own, without the wait, for
 *   a head that was reviewed or is being: its prepare step ends it when the diff is the same. The
 *   runs reviewing the head are stopped and their requests carried on. A push otherwise: it starts
 *   nothing for a head with no review, unless its trigger turned a run for it away: then it's a
 *   push, gated by the new base's settings. On a paused PR it starts for a reviewed head, where its
 *   prepare step reviews nothing: a changed diff's check run waits (NIC-2373). A push, an open or
 *   a reopen on a reviewed head is run as one too (`mayHaveNewBase`), but stops nothing.
 * - Closing a PR stops the executions of jobs up to the close. A reopen with the same time as
 *   the close is taken as older: the PR stays closed.
 * - A paused PR (`@lgtmoose pause`) starts no review for a push, open or ready job; its event
 *   time still advances. A review a person asked for (`review`, `full_review`) runs anyway.
 * - A requested `full_review` starts a new execution for the head even when it was reviewed,
 *   unless one for the head is running. So does a run for `replies` waiting for the reply
 *   judge, except on a paused PR, and a `review` that rechecks only fix claims on a reviewed
 *   head (`claimsOnly`, NIC-1206), and the full review the reconciler queues for a head the
 *   approval gate holds (`fullForApproval`, NIC-1659), except on a paused PR: it's no command,
 *   so a push neither carries it on nor counts it as a request. A run for replies or `explain`
 *   while one for the head is running starts beside it, and only answers (`conversationOnly`,
 *   NIC-1209).
 * - A run for `verify-plan` (NIC-1284) starts its own execution, on a paused PR too and when a
 *   newer event came first, and isn't recorded with the PR's executions: it only makes and posts
 *   the head's plan, or says the PR moved on. There's one per head at a time (NIC-1291): a
 *   request while the head's plan run is running starts nothing.
 * - A review someone asked for isn't lost to a push (NIC-1204). When a push, open or ready job
 *   stops a running execution whose job was a request (`review` or `full review` from a person,
 *   or a label a person added), or supersedes a wait for CI or a queued job (NIC-2123) that holds
 *   one, the new job carries it: the strongest command's kind and asker, and every label (a few)
 *   to fall back on. So does a check job, for the request waiting for CI on its head. Nothing is
 *   kept on the PR: the new job is the request now, and if a push stops it in turn, that push
 *   carries it on. A run that finishes is the end of it, whatever it did, except one that found
 *   the push's commit on GitHub before the push got here (NIC-2193, `inherited`).
 * - A command for a head whose only running execution is a plain push's (waiting out its
 *   debounce) starts its own execution and stops the push's.
 * - Comment and review-comment jobs are forwarded to the conversation queue, whose handler
 *   reads them on GitHub (the dispatcher can't): `@lgtmoose` commands, and later replies.
 *   Review jobs wait for M5. Thread jobs update the finding behind the thread here.
 */

/** How long a push waits for the next one before its review starts. */
export const PUSH_DEBOUNCE_SECONDS = 60;

/** Step Functions limits execution names to 80 characters. */
const MAX_NAME = 80;
/** Head SHAs are cut to SHA-1 length in names; the full SHA is in the execution input. */
const NAME_SHA_LENGTH = 40;
/** Hex digits of the repository hash that keeps names of different repositories apart. */
const REPO_HASH_LENGTH = 12;
/** Hex digits of the delivery hash that names a retry: `-` and these follow the SHA. */
const RETRY_HASH_LENGTH = 8;

function hex(text: string, length: number): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

/** The queue message, validated: the gateway wrote it, but it's still read from the network. */
export const reviewJobSchema = workflowJobSchema.extend({
  kind: z.enum(PULL_REQUEST_JOB_KINDS),
  deliveryId: z.string().min(1),
  actor: z.string().min(1),
  commentId: z.number().int().positive().optional(),
  reviewId: z.number().int().positive().optional(),
  threadNodeId: z.string().min(1).optional(),
  label: z.string().min(1).max(100).optional(),
  botActor: z.literal(true).optional(),
  receivedAt: z.iso.datetime(),
  // Required: the dispatcher orders a PR's jobs by it. A job without one is invalid.
  eventAt: z.iso.datetime(),
});

/** A queued job, as the dispatcher accepts it: with the event time it orders jobs by. */
export type DispatchJob = ReviewJob & { eventAt: string };

/** Any job on the queue: a webhook's, or the one a clean review leaves (NIC-1987). */
export type AnyJob =
  DispatchJob | CommitStatusJob | CheckRerunJob | InstallationLifecycleJob | VerifyAfterReviewJob;

const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** A `status` webhook, grouped by repository and SHA. No pull request and no actor. */
const commitStatusSchema = z.object({
  kind: z.literal("commit_status"),
  deliveryId: z.string().min(1),
  installationId: z.number().int().positive(),
  tenantId: workflowJobSchema.shape.tenantId,
  repo: workflowJobSchema.shape.repo,
  githubRepoId: workflowJobSchema.shape.githubRepoId,
  sha: z.string().regex(COMMIT_SHA),
  receivedAt: z.iso.datetime(),
});

/** A `rerequested` check run or suite (NIC-2114), for the conversation handler. */
const checkRerunSchema = commitStatusSchema.extend({
  kind: z.literal("check_rerun"),
  checkRunId: z.number().int().positive().optional(),
  checkSuiteId: z.number().int().positive().optional(),
  actor: z.string().min(1),
  botActor: z.literal(true).optional(),
});

const installationRepoSchema = z.object({
  id: z.number().int().positive().optional(),
  fullName: workflowJobSchema.shape.repo,
  private: z.boolean().optional(),
});

/** An `installation` or `installation_repositories` lifecycle webhook job (NIC-1548). */
const installationJobSchema = z
  .object({
    kind: z.enum(INSTALLATION_LIFECYCLE_KINDS),
    action: z.enum(ALL_INSTALLATION_ACTIONS),
    deliveryId: z.string().min(1),
    installationId: z.number().int().positive(),
    accountId: z.number().int().positive().optional(),
    login: z.string().min(1).max(200),
    accountType: z.string().min(1).max(64),
    repositorySelection: z.enum(["all", "selected"]).optional(),
    repositoriesAdded: z.array(installationRepoSchema).optional(),
    repositoriesRemoved: z.array(installationRepoSchema).optional(),
    receivedAt: z.iso.datetime(),
    eventAt: z.iso.datetime().optional(),
  })
  .superRefine((job, ctx) => {
    const valid: readonly string[] =
      job.kind === "installation" ? INSTALLATION_ACTIONS : INSTALLATION_REPOSITORY_ACTIONS;
    if (!valid.includes(job.action)) {
      ctx.addIssue({
        code: "custom",
        path: ["action"],
        message: `Invalid action ${job.action} for ${job.kind}`,
      });
    }
  });

/** Where an execution's run is, as a requested review sees it (`DispatchStore.runState`). */
export type RunState = "preparing" | "taken" | "waiting" | "reviewing" | "conversation";

/** The review workflow's input: the job, and how long to wait before preparing. */
export interface WorkflowInput extends ReviewJob {
  debounceSeconds: number;
  /** Labels the job carries (`WorkflowJob.carriedLabels`, NIC-1204). */
  carriedLabels?: WorkflowJob["carriedLabels"];
  /** It answers replies and explains if it can't review (`WorkflowJob.answersConversation`). */
  answersConversation?: true;
  /** It only answers, beside another run on its head (`WorkflowJob.conversationOnly`). */
  conversationOnly?: true;
}

/** A job as the dispatcher starts it: with its head, and any labels it carries. */
type StartJob = ReviewJob & {
  headSha: string;
  /**
   * The `review` queued only to decide again whose place it takes (NIC-2444). It isn't its own
   * command and never in its run's input: a push that replaces or stops it carries the `review` on.
   */
  replaced?: Carried["command"];
  carriedLabels?: WorkflowJob["carriedLabels"];
  answersConversation?: true;
  conversationOnly?: true;
};

/**
 * The start of every execution name for one PR: `<repo>-<hash>-<pr>-`. The repository part is
 * lowercased with `/` as `_` and `.` as `-` (Step Functions advises against dots in names when
 * logging to CloudWatch), then cut to fit. GitHub names are case-insensitive, and the hash of
 * the full name keeps two repositories apart when their cut or mapped names would match.
 */
export function executionPrefix(repo: string, prNumber: number): string {
  const name = repo.toLowerCase();
  const tail = `-${hex(name, REPO_HASH_LENGTH)}-${prNumber}-`;
  const room = MAX_NAME - NAME_SHA_LENGTH - (1 + RETRY_HASH_LENGTH) - tail.length;
  const readable = name.replace("/", "_").replaceAll(".", "-");
  return `${readable.slice(0, Math.max(room, 0))}${tail}`;
}

/**
 * The execution for a PR at a head: the same name for the same head, so starts dedupe. A retry
 * adds a hash of the delivery that asked for it, so a redelivery of that job dedupes too.
 */
export function executionName(
  repo: string,
  prNumber: number,
  headSha: string,
  retryFor?: string,
): string {
  const name = `${executionPrefix(repo, prNumber)}${headSha.slice(0, NAME_SHA_LENGTH)}`;
  return retryFor === undefined ? name : `${name}-${hex(retryFor, RETRY_HASH_LENGTH)}`;
}

/**
 * The head's execution name. The one it has already, when the repository was renamed since it
 * started (NIC-2510): under the new name the head would be reviewed again beside it.
 */
function headExecution(
  { repo, prNumber, headSha }: StartJob,
  unstopped: readonly DispatchedExecution[],
): string {
  const suffix = `-${prNumber}-${headSha.slice(0, NAME_SHA_LENGTH)}`;
  const started = unstopped.find(({ executionArn }) => executionArn.endsWith(suffix));
  return started?.executionArn.split(":").at(-1) ?? executionName(repo, prNumber, headSha);
}

/**
 * Pushes wait, so the next push in a burst stops the execution before it clones. Opening a PR,
 * marking it ready or adding a label starts at once: those come one at a time. `pushSeconds` is
 * the deployment's `reviewDebounceSeconds`.
 */
export function debounceSeconds(
  job: Pick<ReviewJob, "kind" | "requested" | "baseChanged">,
  pushSeconds: number = PUSH_DEBOUNCE_SECONDS,
): number {
  if (job.kind === "pr_checks") return CHECKS_DEBOUNCE_SECONDS;
  const pushed = job.kind === "pr_updated" && job.baseChanged !== true;
  return pushed && job.requested === undefined ? pushSeconds : 0;
}

/**
 * How long a run for a finished check waits before it reads the head's checks: a push's CI
 * finishes in a burst, and the checks finishing meanwhile find this run running and start none.
 */
export const CHECKS_DEBOUNCE_SECONDS = 20;

/**
 * Whether a job runs on a paused PR: a person's review or explain command does, and so does a
 * label added (it may be the repo's review trigger, NIC-1077, which the prepare step checks). A
 * push, and a run for replies, don't.
 */
export function runsWhenPaused(job: Pick<ReviewJob, "kind" | "requested">): boolean {
  return (
    job.requested === "review" ||
    job.requested === "full_review" ||
    job.requested === "explain" ||
    job.kind === "pr_labeled"
  );
}

/** The review state machine, as the dispatcher uses it. */
export interface Executions {
  /** The ARN the named execution has, or will have once started. */
  arnOf(name: string): string;
  /**
   * Starts an execution. `started` is false when one with this name already exists with a
   * different input or has finished (Step Functions keeps names for 90 days). Starting a
   * running execution again with the same input returns it.
   */
  start(name: string, input: WorkflowInput): Promise<{ started: boolean }>;
  /** The execution's status (RUNNING, SUCCEEDED, ABORTED…), if there is one. */
  status(executionArn: string): Promise<string | undefined>;
  /** The `deliveryId` of the job the execution was started with, if there is one. */
  deliveryOf(executionArn: string): Promise<string | undefined>;
  /** Stops an execution; one that has ended, or never started, is left as it is. */
  stop(executionArn: string, cause: string): Promise<void>;
}

/** An execution the dispatcher started and hasn't stopped yet. */
export interface DispatchedExecution {
  executionArn: string;
  headSha: string;
  eventAt: Date;
  /** The reviews someone asked for that its job is, its own or carried (NIC-1204). */
  request?: Carried;
  /**
   * Requests of jobs that were duplicates of it while it ran (NIC-1204): its run doesn't do them,
   * but a push that stops it carries them on. Read back by `unstopped`; not recorded.
   */
  merged?: Carried;
  /** Normalized review units reserved from the tenant pool for this execution (`NIC-1565`). */
  poolReservedUnits?: number;
  /** Opt-in overage review units reserved from the tenant pool for this execution (`NIC-1571`). */
  poolOverageUnits?: number;
  /** Billing period (`YYYY-MM`) of the tenant pool reservation (`NIC-1565`). */
  poolBillingPeriod?: string;
}

/** The dispatcher's records in the database. `repo` is passed as the job has it. */
export interface DispatchStore {
  /**
   * The newest event the dispatcher acted on for the PR, whether it closed the PR, and the PR's
   * head as of it (NIC-1204), when an event with one has been recorded.
   */
  latest(
    repo: string,
    prNumber: number,
  ): Promise<{ eventAt: Date; closed: boolean; headSha?: string } | undefined>;
  /** Records the job's event as the PR's newest, with its head if it has one. */
  advance(
    repo: string,
    prNumber: number,
    eventAt: Date,
    closed: boolean,
    headSha?: string,
  ): Promise<void>;
  /**
   * Records an execution before it's started, so a crash in between can't lose track of it. One
   * recorded already (a job whose start was a duplicate of it) is left as it is.
   */
  record(repo: string, prNumber: number, execution: DispatchedExecution): Promise<void>;
  /**
   * Merges `carried` into the requests duplicates of the execution asked for (`merged`,
   * NIC-1204): the stronger command, the stored one on a tie, and every label.
   */
  carry(executionArn: string, carried: Carried): Promise<void>;
  /**
   * The PR's executions that haven't been stopped, oldest first: by their job's event time, then
   * when each was recorded, then ARN, so the order is the same on every read (NIC-1204).
   */
  unstopped(repo: string, prNumber: number): Promise<DispatchedExecution[]>;
  /** Notes that the dispatcher handled this command delivery for the PR (NIC-1204). */
  noteDelivery(repo: string, prNumber: number, deliveryId: string): Promise<void>;
  /**
   * Whether the dispatcher settled this command delivery for the PR before (NIC-1204): one it
   * noted. A delivery whose handling threw (an execution recorded, its start throttled) isn't.
   */
  startedFor(repo: string, prNumber: number, deliveryId: string): Promise<boolean>;
  /**
   * Where the execution's run is (NIC-1204). `reviewing`: planned to review the head (an empty
   * plan still is), or finished having reviewed it (succeeded or covered). `conversation`:
   * planned only to judge replies and answer explains, reviewing no code. `preparing`: still
   * queued, not recorded yet or preparing, not planned (its trigger may yet turn it away, and it
   * may yet take the PR's replies and explains). `taken`: preparing, not planned, but past its
   * take of the PR's replies and explains (NIC-1288): it takes no more. `waiting`: superseded,
   * turned away (NIC-1221) or failed: it reviews and answers nothing.
   */
  runState(executionArn: string): Promise<RunState>;
  /**
   * Whether the execution's run ended as superseded in the last hour, before it planned a review
   * (NIC-2193): its prepare found a newer commit on GitHub.
   */
  supersededUnplanned(executionArn: string): Promise<boolean>;
  /** Marks the execution's run superseded, if it has one that hasn't finished. */
  supersedeRun(executionArn: string): Promise<void>;
  /** Marks the execution stopped, so later jobs leave it alone. */
  markStopped(executionArn: string): Promise<void>;
  /**
   * Whether a run for the PR at this head succeeded. A retry is always safe besides: the post
   * step never submits a second review for a head that has one of ours.
   */
  reviewed(repo: string, prNumber: number, headSha: string): Promise<boolean>;
  /** Whether a run for the PR at this head was turned away by its trigger (`turnedAway`). */
  waitedForTrigger(repo: string, prNumber: number, headSha: string): Promise<boolean>;
  /** Whether automatic reviews of the PR are paused (`@lgtmoose pause`). */
  paused(repo: string, prNumber: number): Promise<boolean>;
  /**
   * Follows `actor` resolving or unresolving one of our review threads, by the thread's first
   * comment (the one the finding records). Unresolved: one resolved that way is open again.
   * Resolved: an open or outdated finding becomes `resolved_by_human`, unless it's blocking or
   * in a protected category (`needsTrustedResolver`). Then the resolution is held: the finding
   * stays open, with a `resolved` event that didn't count. The dispatcher can't read GitHub, so
   * it can't check the resolver's write access; the next run's thread sync does, and resolves
   * it then if they have it. Returns how many findings changed and how many were held (both 0
   * when the comment isn't one of ours, or the finding is already there).
   */
  followThread(
    repo: string,
    prNumber: number,
    firstCommentId: number,
    resolved: boolean,
    actor: string,
  ): Promise<{ changed: number; held: number }>;
}

export interface InstallationProvisioningStore {
  upsertFromInstallation(input: {
    githubInstallationId: number;
    githubAccountId?: number;
    login: string;
    accountType: string;
    repositories?: readonly InstallationRepositoryRef[];
  }): Promise<{ tenantId: string; status: string }>;
  updateLifecycleStatus(input: {
    githubInstallationId: number;
    action: "deleted" | "suspend" | "unsuspend";
  }): Promise<{ tenantId: string; status: string } | undefined>;
  syncRepositories(input: {
    githubInstallationId: number;
    added?: readonly InstallationRepositoryRef[];
    removed?: readonly InstallationRepositoryRef[];
  }): Promise<{ tenantId: string; added: number; removed: number } | undefined>;
}

export interface DispatchDeps {
  executions: Executions;
  store: DispatchStore;
  /** Puts a message that isn't a valid job on the dead-letter queue, for someone to look at. */
  deadLetter(record: QueueRecord, reason: string): Promise<void>;
  /**
   * The conversation queue, for comment jobs and checks to run again. Unset, they're
   * acknowledged and dropped, as before commands.
   */
  conversation?: { send(job: DispatchJob | CheckRerunJob | VerifyAfterReviewJob): Promise<void> };
  /** How long a push's review waits (`reviewDebounceSeconds`). Left out: `PUSH_DEBOUNCE_SECONDS`. */
  pushDebounceSeconds?: number;
  /**
   * Which head each PR's review waits for CI on (NIC-1078). Left out, a finished check starts
   * nothing.
   */
  checksWaits?: Pick<ChecksWaitStore, "get"> & Partial<Pick<ChecksWaitStore, "byHead" | "clear">>;
  /**
   * Tenant provisioning and repository sync store (NIC-1548). Required when dispatching
   * `installation` or `installation_repositories` lifecycle jobs.
   */
  installations?: InstallationProvisioningStore;
  /** Multi-tenant Cloud mode (`MULTI_TENANT=true`): gates by active tenant and scopes DB stores. */
  multiTenant?: boolean;
  /** Resolves and gates a GitHub App installation (+ optional repo) to an active tenant. */
  resolveTenant?: ResolveTenant;
  /** Returns a `DispatchStore` scoped to `tenantId`. */
  storeForTenant?(tenantId: string): DispatchStore;
  /** Returns a `ChecksWaitStore` scoped to `tenantId`. */
  checksWaitsForTenant?(tenantId: string): NonNullable<DispatchDeps["checksWaits"]>;
  /** Multi-tenant pooled allowance + 4-lane priority queue gate (`NIC-1565`). */
  priorityQueue?: PriorityQueuePort;
  /** Injectable clock for metrics/tests. */
  now?: () => Date;
  log(message: string, fields?: Record<string, unknown>): void;
}

/** What the dispatcher did with a job; for logs and tests. */
export type DispatchResult =
  | { action: "started"; executionArn: string; stopped: string[] }
  | { action: "retried"; executionArn: string; stopped: string[] }
  | {
      action: "queued";
      queueId: string;
      lane: PriorityLane;
      position: number;
      queueLength: number;
      estimatedStartAt: string;
      stopped: string[];
    }
  | { action: "duplicate"; name: string; stopped: string[] }
  | { action: "stopped"; stopped: string[] }
  | { action: "stale"; reason: string }
  | { action: "deferred"; reason: string }
  | { action: "forwarded" }
  | { action: "paused" }
  | { action: "resolved" | "unresolved"; changed: number; held: number }
  | { action: "fanned"; count: number }
  | { action: "provisioned"; tenantId: string; status: string }
  | { action: "lifecycle"; tenantId: string; status: string }
  | { action: "repositories_synced"; tenantId: string; added: number; removed: number }
  | { action: "ignored"; reason: string };

type QueuedAdmission = Extract<PriorityQueueAdmissionResult, { admitted: false }>;

function queuedDispatchResult(queued: QueuedAdmission, stopped: string[]): DispatchResult {
  return {
    action: "queued",
    queueId: queued.queueId,
    lane: queued.lane,
    position: queued.position,
    queueLength: queued.queueLength,
    estimatedStartAt: queued.estimatedStartAt.toISOString(),
    stopped,
  };
}

/**
 * Stops the PR's `unstopped` executions from jobs before `before` (up to and including it with
 * `inclusive`), except those for `keepHead`: they review the head this job is for. Each run is
 * marked superseded before its execution is stopped, and the execution marked stopped after: a
 * failure in between leaves it for the retried job to stop again, never a stopped run still
 * marked running. Executions are stopped in parallel; if any fails, the others still finish,
 * then the first error is thrown.
 */
async function stopOlder(
  deps: DispatchDeps,
  unstopped: readonly DispatchedExecution[],
  cause: string,
  before: Date,
  options: { inclusive?: boolean; keepHead?: string } = {},
): Promise<string[]> {
  const cutoff = before.getTime();
  const stale = unstopped.filter((execution) => {
    if (execution.headSha === options.keepHead) return false;
    const at = execution.eventAt.getTime();
    return options.inclusive ? at <= cutoff : at < cutoff;
  });
  const results = await Promise.allSettled(
    stale.map(async ({ executionArn }) => {
      await deps.store.supersedeRun(executionArn);
      await deps.executions.stop(executionArn, cause);
      await deps.store.markStopped(executionArn);
    }),
  );
  const failed = results.find((result) => result.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  return stale.map((execution) => execution.executionArn);
}

/**
 * Records and starts the named execution, with the request its job is (NIC-1204). `debounced`
 * is the job its wait is reckoned from: a push carrying a request still waits like a push. It's
 * queued `beside` a command that waits for its asker's daily limit, not left to it (NIC-2126).
 */
async function startExecution(
  deps: DispatchDeps,
  job: StartJob,
  name: string,
  eventAt: Date,
  debounced: Pick<ReviewJob, "kind" | "requested" | "baseChanged"> = job,
  beside = false,
): Promise<{ started: boolean; executionArn: string; queued?: QueuedAdmission }> {
  const executionArn = deps.executions.arnOf(name);
  const request = carriedOf(job);
  const { replaced, ...input } = job;
  const payload: WorkflowInput = {
    ...input,
    debounceSeconds: debounceSeconds(debounced, deps.pushDebounceSeconds),
  };

  let reservedUnits: number | undefined;
  let overageReservedUnits: number | undefined;
  let billingPeriod: string | undefined;
  if (deps.priorityQueue !== undefined && job.tenantId !== undefined) {
    const existingStatus = await deps.executions.status(executionArn);
    if (existingStatus !== undefined) {
      return { started: false, executionArn };
    }
    // The full review the approval gate waits for (NIC-1659) is of a reviewed head on purpose, and
    // so may a base change's be (NIC-2363).
    if (
      !asksFor(request) &&
      job.requested === undefined &&
      job.fullForApproval !== true &&
      job.baseChanged !== true &&
      (await deps.store.reviewed(job.repo, job.prNumber, job.headSha))
    ) {
      return { started: false, executionArn };
    }
    const admission = await deps.priorityQueue.tryAcquireOrEnqueue({
      tenantId: job.tenantId,
      job: { ...payload, headSha: job.headSha },
      name,
      eventAt,
      carried: request,
      replaced,
      beside,
    });
    if (!admission.admitted) {
      return { started: false, executionArn, queued: admission };
    }
    reservedUnits = admission.reservedUnits;
    overageReservedUnits = admission.overageReservedUnits;
    billingPeriod = admission.billingPeriod;
  }

  let recorded = false;
  try {
    await deps.store.record(job.repo, job.prNumber, {
      executionArn,
      headSha: job.headSha,
      eventAt,
      ...(reservedUnits === undefined ? {} : { poolReservedUnits: reservedUnits }),
      ...(overageReservedUnits === undefined ? {} : { poolOverageUnits: overageReservedUnits }),
      ...(billingPeriod === undefined ? {} : { poolBillingPeriod: billingPeriod }),
      ...recordedRequest(job),
    });
    recorded = true;
    const { started } = await deps.executions.start(name, payload);
    if (
      !started &&
      (reservedUnits !== undefined || overageReservedUnits !== undefined) &&
      job.tenantId !== undefined
    ) {
      const running =
        (await deps.executions.status(executionArn).catch(() => undefined)) === "RUNNING";
      if (deps.priorityQueue?.releaseReservation !== undefined) {
        await deps.priorityQueue
          .releaseReservation({
            tenantId: job.tenantId,
            ...(running ? {} : { executionArn }),
            reservedUnits: reservedUnits ?? 0,
            ...(overageReservedUnits === undefined ? {} : { overageReservedUnits }),
            ...(billingPeriod === undefined ? {} : { billingPeriod }),
          })
          .catch(() => undefined);
      }
      if (!running) {
        await deps.store.markStopped(executionArn).catch(() => undefined);
      }
    }
    return { started, executionArn };
  } catch (error) {
    if (
      (reservedUnits !== undefined || overageReservedUnits !== undefined) &&
      job.tenantId !== undefined &&
      deps.priorityQueue?.releaseReservation !== undefined
    ) {
      await deps.priorityQueue
        .releaseReservation({
          tenantId: job.tenantId,
          ...(recorded ? { executionArn } : {}),
          reservedUnits: reservedUnits ?? 0,
          ...(overageReservedUnits === undefined ? {} : { overageReservedUnits }),
          ...(billingPeriod === undefined ? {} : { billingPeriod }),
        })
        .catch(() => undefined);
    }
    if (recorded && (reservedUnits !== undefined || overageReservedUnits !== undefined)) {
      await deps.store.markStopped(executionArn).catch(() => undefined);
    }
    throw error;
  }
}

/** The jobs that take on a request whose run they supersede (NIC-1204): a push, open or ready. */
const INHERITS: ReadonlySet<ReviewJob["kind"]> = new Set(["pr_updated", "pr_opened", "pr_ready"]);

/**
 * What a push, open or ready job takes on (NIC-1204): the requests of those it's about to
 * supersede, merged. Running executions of older jobs for other heads (one that ended is done
 * with its request), each with what its duplicates asked for, oldest first, and a wait for CI on
 * another head last. And its queued jobs (NIC-2123), which starting or queuing this one cancels.
 *
 * One for `lastHead` that ended isn't done with its request when its run found this push's commit
 * on GitHub before the push got here (NIC-2193). As in `queuedJobs`, only the first push off that
 * head takes it on.
 */
async function inherited(
  deps: DispatchDeps,
  job: StartJob,
  eventAt: Date,
  unstopped: readonly DispatchedExecution[],
  entries: readonly QueuedJob[],
  lastHead: string | undefined,
): Promise<{ carried: Carried; waitElsewhere: boolean }> {
  if (!INHERITS.has(job.kind) || job.requested !== undefined) {
    // A command or a label takes on only what's queued for its own head.
    const here = entries.filter((entry) => entry.headSha === job.headSha);
    if (here.length === 0) return { carried: NOTHING_CARRIED, waitElsewhere: false };
    return { carried: withQueued(deps, job, here), waitElsewhere: false };
  }
  // Oldest first, as `unstopped` lists them on a tie (by when each was recorded): the sort is
  // stable.
  const older = unstopped
    .filter(
      (execution) =>
        (execution.request !== undefined || execution.merged !== undefined) &&
        execution.headSha !== job.headSha &&
        execution.eventAt.getTime() < eventAt.getTime(),
    )
    .sort((a, b) => a.eventAt.getTime() - b.eventAt.getTime());
  const unfinished = await Promise.all(
    older.map(async ({ executionArn, headSha }) => {
      if ((await deps.executions.status(executionArn)) === "RUNNING") return true;
      // Read after the status: a run is marked superseded before its execution ends.
      return headSha === lastHead && (await deps.store.supersededUnplanned(executionArn));
    }),
  );
  const running = older.filter((_, index) => unfinished[index]).reverse();
  const wait = await deps.checksWaits?.get(job.repo, job.prNumber);
  const waitElsewhere = wait !== undefined && wait.headSha !== job.headSha;
  // Newest first. What each run's own job asked for is never pushed out by what duplicates of it
  // added (`combine`); the wait's request (it passed its gate) comes before those.
  const { carried, dropped } = combine([
    { carried: carriedOf(job), source: "own" },
    ...entries.map((entry) => queuedRequest(entry, job.headSha)),
    ...running.map((execution) => ({
      carried: execution.request ?? NOTHING_CARRIED,
      source: `own ${execution.executionArn}`,
    })),
    { carried: (waitElsewhere ? wait.request : undefined) ?? NOTHING_CARRIED, source: "wait" },
    ...running.map((execution) => ({
      carried: execution.merged ?? NOTHING_CARRIED,
      source: `merged ${execution.executionArn}`,
    })),
  ]);
  droppedLabels(deps, job, dropped);
  return { carried, waitElsewhere };
}

/**
 * The PR's queued jobs that `job` can take on, and whether it runs `beside` one it can't: a command
 * whose asker is at their daily limit (NIC-2126), which `job` would wait with. Someone else's push,
 * `review` or `full review` ends that command, and takes on what else its entry holds. A label, which may review nothing, leaves it queued.
 *
 * A push also takes on what a pass took from the queue for `lastHead`, the head of the PR's event
 * before it, and hasn't started (NIC-2125): that run ends as superseded once it does. Only the
 * first push off that head does, so a later push doesn't run it again, unless a force-push went
 * back to that head in between.
 */
async function queuedJobs(
  deps: DispatchDeps,
  job: StartJob,
  lastHead: string | undefined,
): Promise<{ entries: QueuedJob[]; beside: boolean }> {
  const { tenantId, repo, prNumber, actor, requested } = job;
  if (tenantId === undefined || deps.priorityQueue?.queuedForPr === undefined) {
    return { entries: [], beside: false };
  }
  const pushed = INHERITS.has(job.kind) && requested === undefined && lastHead !== job.headSha;
  const taken =
    pushed && lastHead !== undefined
      ? {
          headSha: lastHead,
          started: async (name: string) =>
            (await deps.executions.status(deps.executions.arnOf(name))) !== undefined,
        }
      : undefined;
  const pull = { tenantId, repo, prNumber, actor };
  const { jobs, held } = await deps.priorityQueue.queuedForPr({ ...pull, taken });
  if (job.kind === "pr_labeled" && requested === undefined) {
    return { entries: jobs, beside: held.some((entry) => entry.job.headSha === job.headSha) };
  }
  const reviews = requested !== "replies" && requested !== "explain" && job.claimsOnly !== true;
  if (held.length > 0 && reviews) {
    const reason = "its asker is at their daily limit, and someone else's review goes ahead";
    const ids = held.map(({ id }) => id);
    await deps.priorityQueue.cancelForPr?.({ tenantId, repo, prNumber, reason, ids });
  }
  const rest = held.map((entry) => {
    const without = { ...entry.job };
    delete without.requested;
    return without;
  });
  return { entries: [...jobs, ...rest], beside: false };
}

/** What a job asks for, or else the `review` whose place it took (NIC-2444). */
function requestOf(job: StartJob): Carried {
  const asked = carriedOf(job);
  if (asked.command !== undefined || job.replaced === undefined) return asked;
  return { ...asked, command: job.replaced };
}

/**
 * What a queued job asks for that another, for `headSha`, takes on (NIC-2123). On its own head, not
 * the command of one that only decides again: the head was reviewed. On another head that command
 * is a review, as when a push stops its run (NIC-2199), and so is one it took the place of.
 */
function queuedRequest(job: StartJob, headSha: string): Sourced {
  const carried = job.headSha === headSha ? carriedOf(job) : requestOf(job);
  return {
    carried: job.claimsOnly === true && job.headSha === headSha ? withoutCommand(carried) : carried,
    source: `queued ${job.deliveryId}`,
  };
}

/** The entries for `headSha` that are, or hold, a `review` only to decide again. */
function decidingAgain(entries: readonly QueuedJob[], headSha: string): QueuedJob[] {
  return entries.filter(
    (entry) =>
      entry.headSha === headSha && (entry.claimsOnly === true || entry.replaced !== undefined),
  );
}

/**
 * `job` with the `review` whose place in the queue it takes if it has to wait (NIC-2444). Not a
 * job that is a command itself: a push carries that one on.
 */
function holding(job: StartJob, entries: readonly QueuedJob[]): StartJob {
  if (carriedOf(job).command !== undefined) return job;
  const replaced = decidingAgain(entries, job.headSha)
    .map((entry) => requestOf(entry).command)
    .find((command) => command !== undefined);
  return replaced === undefined ? job : { ...job, replaced };
}

/** What `job` asks for, with what `entries` do. */
function withQueued(deps: DispatchDeps, job: StartJob, entries: readonly StartJob[]): Carried {
  const own = { carried: carriedOf(job), source: "own" };
  const { carried, dropped } = combine([
    own,
    ...entries.map((entry) => queuedRequest(entry, job.headSha)),
  ]);
  droppedLabels(deps, job, dropped);
  return carried;
}

/**
 * The review or replies queued for a label's head, with the label added (NIC-2124): it's started
 * in place of the label's own job, which may review nothing. A bot's label adds nothing to it.
 */
function labelled(
  deps: DispatchDeps,
  job: StartJob,
  entries: readonly QueuedJob[],
): StartJob | undefined {
  const entry = entries.find(
    (queued) =>
      queued.headSha === job.headSha &&
      queued.kind !== "pr_labeled" &&
      queued.claimsOnly !== true &&
      queued.conversationOnly !== true,
  );
  if (entry === undefined) return undefined;
  const { labels } = withQueued(deps, entry, [job]);
  return labels.length === 0 ? entry : { ...entry, carriedLabels: labels };
}

/** What names a head's plan runs (`planExecutionName`): never a delivery's ID. */
const PLAN_RUN = "verify-plan";

/**
 * How many of a head's plan runs may end with no plan kept before a request runs one named after
 * itself (NIC-1291).
 */
const PLAN_GENERATIONS = 5;

/**
 * The first plan run for a PR at a head (NIC-1291): the same name for every `verify-plan` at that
 * head, so a second request while it runs starts nothing.
 */
export function planExecutionName(repo: string, prNumber: number, headSha: string): string {
  return executionName(repo, prNumber, headSha, PLAN_RUN);
}

/**
 * A run for `verify-plan` (NIC-1284), queued only when the head has no plan stored: an execution
 * of its own that only makes the head's plan and posts it, also on a paused PR. It takes no
 * replies or explains and carries no request, so it isn't recorded with the PR's executions: no
 * other job waits on it, stops it, takes it over or hands it a duty, and theirs stay as they were.
 *
 * One plan run per head at a time (NIC-1291): it's named after the head, so a request while it
 * runs is a duplicate, and the plan it posts on the PR answers that request too. One that ended
 * usually kept no plan for the PR's diff (else the conversation Lambda would have posted it), so a
 * later request starts the next, named after the one that ended: requests after the same run
 * collide on it. A redelivery
 * of the request that started a run that ended is that run; one of a request that was a
 * duplicate of it starts the next (accepted: a queue rarely redelivers a handled message). Past
 * `PLAN_GENERATIONS` ended runs, a request starts one named after itself, so a redelivery still
 * dedupes.
 */
async function planRun(
  deps: DispatchDeps,
  job: ReviewJob & { headSha: string },
): Promise<DispatchResult> {
  const input: WorkflowInput = { ...job, conversationOnly: true, debounceSeconds: 0 };
  let name = planExecutionName(job.repo, job.prNumber, job.headSha);
  for (let generation = 0; generation < PLAN_GENERATIONS; generation += 1) {
    const executionArn = deps.executions.arnOf(name);
    if ((await deps.executions.start(name, input)).started) {
      return { action: "started", executionArn, stopped: [] };
    }
    // Running, it posts the plan for this request too. Ended, it was this request's, delivered
    // again, or the next one is.
    if (
      (await runningAlready(deps, name)) ||
      (await deps.executions.deliveryOf(executionArn)) === job.deliveryId
    ) {
      return { action: "duplicate", name, stopped: [] };
    }
    name = executionName(job.repo, job.prNumber, job.headSha, `${PLAN_RUN} after ${name}`);
  }
  const retry = executionName(job.repo, job.prNumber, job.headSha, job.deliveryId);
  const executionArn = deps.executions.arnOf(retry);
  if ((await deps.executions.start(retry, input)).started) {
    return { action: "started", executionArn, stopped: [] };
  }
  return { action: "duplicate", name: retry, stopped: [] };
}

/**
 * Whether the job stops the runs reviewing its head: a base change does. A `review` someone asked
 * for after one (NIC-2363) waits behind them, like any other: they may be the new base's.
 */
function replacesReviews(job: Pick<StartJob, "baseChanged" | "requested">): boolean {
  return job.baseChanged === true && job.requested === undefined;
}

/** Whether the job's head was reviewed, or a run for it is going (NIC-2363). */
async function hasReview(deps: DispatchDeps, job: StartJob): Promise<boolean> {
  if (await deps.store.reviewed(job.repo, job.prNumber, job.headSha)) return true;
  for (const { executionArn, headSha } of await deps.store.unstopped(job.repo, job.prNumber)) {
    if (headSha !== job.headSha) continue;
    if ((await deps.executions.status(executionArn)) === "RUNNING") return true;
  }
  return false;
}

/**
 * Whether a push, open or reopen job for a reviewed head starts a run that compares the PR's base
 * with the one reviewed (NIC-2363): the base may have changed while the PR was closed or had
 * another head. The run ends in its prepare step when the diff is the same. Not when a run for the
 * head has seen the base since: one that's going, or one for this event or a later one (a
 * redelivery). A job for a review that waited on credentials has the PR's time, so it's told by its
 * delivery ID instead.
 */
async function mayHaveNewBase(
  deps: DispatchDeps,
  job: StartJob,
  eventAt: Date,
  unstopped: readonly DispatchedExecution[],
): Promise<boolean> {
  const waited = job.credentialsAdded === true || job.labelGone === true;
  const asked = job.requested !== undefined && !(waited && job.requested === "review");
  if (asked || job.kind === "pr_ready" || (job.kind === "pr_labeled" && !waited)) return false;
  if (!(await deps.store.reviewed(job.repo, job.prNumber, job.headSha))) return false;
  const sameHead = unstopped.filter(({ headSha }) => headSha === job.headSha);
  if (!waited && sameHead.some((execution) => execution.eventAt >= eventAt)) return false;
  for (const { executionArn } of sameHead) {
    if ((await deps.executions.status(executionArn)) !== "RUNNING") continue;
    if ((await deps.store.runState(executionArn)) !== "conversation") return false;
  }
  return true;
}

/** `lastHead` is the head of the PR's event before this one, unless that closed the PR. */
async function review(
  deps: DispatchDeps,
  job: StartJob,
  eventAt: Date,
  lastHead?: string,
): Promise<DispatchResult> {
  if (job.requested === "verify_plan") return planRun(deps, job);
  // Most bots' labels are LGTMoose's own status labels, set as it posts a review: on a head
  // that's reviewed, a bot's label starts nothing, so nothing is recorded or started for it.
  // (The gateway can't tell our App's bot from others: it holds only the webhook secret.)
  if (
    job.kind === "pr_labeled" &&
    job.botActor === true &&
    (await deps.store.reviewed(job.repo, job.prNumber, job.headSha))
  ) {
    return { action: "ignored", reason: "a bot's label on a reviewed head" };
  }
  if (
    job.kind === "pr_ready" &&
    job.requested === undefined &&
    (await deps.store.reviewed(job.repo, job.prNumber, job.headSha))
  ) {
    job = { ...job, requested: "review", claimsOnly: true, verifySettled: true };
  }
  // The run that first reviews this head reads the base as it is then. Nothing is recorded, so the
  // push of a head not seen yet isn't stale when it arrives after.
  if (job.baseChanged === true && !(await hasReview(deps, job))) {
    if (!(await deps.store.waitedForTrigger(job.repo, job.prNumber, job.headSha))) {
      return { action: "ignored", reason: "the base changed on a head with no review" };
    }
    // Its trigger turned it away on the old base: gated again on the new one, as a push, whose
    // settings may review it (`review.skip_target_branches`).
    const push = { ...job };
    delete push.baseChanged;
    job = push;
  }
  await deps.store.advance(job.repo, job.prNumber, eventAt, false, job.headSha);
  // The head's result may be of another diff now (NIC-2373): the prepare step compares them, and
  // holds the review itself while the PR is paused.
  const compares =
    job.baseChanged === true && (await deps.store.reviewed(job.repo, job.prNumber, job.headSha));
  if (!runsWhenPaused(job) && !compares && (await deps.store.paused(job.repo, job.prNumber))) {
    return { action: "paused" };
  }
  // Started on a paused PR so its trigger gate can say the PR waits for its label, but marked:
  // gated as a push (the trigger changed since), it must not review a paused PR.
  if (job.labelGone === true && (await deps.store.paused(job.repo, job.prNumber))) {
    job = { ...job, pausedPr: true };
  }
  const { repo, prNumber, deliveryId } = job;
  // Delivered again: noted below, it's part of a job that has another name.
  if (job.requested === undefined && (await deps.store.startedFor(repo, prNumber, deliveryId))) {
    return { action: "ignored", reason: "handled with a queued job" };
  }
  const { entries, beside } = await queuedJobs(deps, job, lastHead);
  const queuedJob = job.kind === "pr_labeled" ? labelled(deps, job, entries) : undefined;
  // On a paused PR a label runs, and a push queued before doesn't.
  if (
    queuedJob !== undefined &&
    (runsWhenPaused(queuedJob) || !(await deps.store.paused(repo, prNumber)))
  ) {
    const result = await review(deps, queuedJob, eventAt);
    await deps.store.noteDelivery(repo, prNumber, deliveryId);
    // A push that carries a command starts as that command now, not under the push's name.
    if (queuedJob.requested !== undefined) {
      await deps.store.noteDelivery(repo, prNumber, queuedJob.deliveryId);
    }
    return result;
  }
  // A run for replies or an explain is a run of its own even when the head was reviewed, like
  // a full review: it judges the replies (or explains the findings) waiting, then posts. So is a
  // claims-only recheck (NIC-1206): the head was reviewed, and only its fix claims are checked.
  // And the full review the approval gate waits for (NIC-1659): the head was reviewed too. And one
  // for a base change (NIC-2363), whose diff may be another.
  if (
    job.baseChanged === true ||
    job.requested === "full_review" ||
    job.fullForApproval === true ||
    job.requested === "replies" ||
    job.requested === "explain" ||
    job.claimsOnly === true
  ) {
    return fullReview(deps, job, eventAt, entries);
  }
  const unstopped = await deps.store.unstopped(job.repo, job.prNumber);
  // Requests whose runs this job is about to supersede are carried on by it (NIC-1204).
  const inherit = await inherited(deps, job, eventAt, unstopped, entries, lastHead);
  let run: StartJob = asksFor(inherit.carried) ? carrying(job, inherit.carried) : job;
  const comparesBase = await mayHaveNewBase(deps, job, eventAt, unstopped);
  if (comparesBase) {
    run = { ...run, baseChanged: true };
    // What's queued for the head may only decide again, and this job takes its place.
    if (run.requested === undefined && entries.some(({ headSha }) => headSha === job.headSha)) {
      run = { ...run, requested: "review", claimsOnly: true, verifySettled: true };
    }
    run = holding(run, entries);
  }
  if (asksFor(inherit.carried)) {
    deps.log("carrying a requested review", {
      repo: job.repo,
      prNumber: job.prNumber,
      command: inherit.carried.command?.kind,
      labels: inherit.carried.labels.length,
    });
  }
  // The command it runs beside may have the head's name.
  let name = beside
    ? executionName(job.repo, job.prNumber, job.headSha, deliveryId)
    : headExecution(job, unstopped);
  // That name is new, so it doesn't tell that the head was reviewed.
  if (beside && (await deps.store.reviewed(repo, prNumber, job.headSha))) {
    return { action: "duplicate", name, stopped: [] };
  }
  let { started, executionArn, queued } = await startExecution(
    deps,
    run,
    name,
    eventAt,
    job,
    beside,
  );
  if (beside) await deps.store.noteDelivery(repo, prNumber, deliveryId);
  let action: "started" | "retried" = "started";
  let startedConversationOnly = false;
  // A job for a head that was reviewed, or is being, is a duplicate, unless it compares the base.
  if (
    queued === undefined &&
    !started &&
    (comparesBase || (await needsRetry(deps, job, name, unstopped)))
  ) {
    name = executionName(job.repo, job.prNumber, job.headSha, job.deliveryId);
    ({ started, executionArn, queued } = await startExecution(deps, run, name, eventAt, job));
    action = "retried";
  }
  const asked = carriedOf(run);
  if (queued === undefined && !started && asksFor(asked)) {
    // Its start a duplicate, a command or a push carrying a request may still run as asked
    // (NIC-1204). Not over a run of the head that's reviewing it or a request itself: that's the
    // head's review. Over plain pushes' executions still waiting out their debounce, it runs and
    // stops them. Beside a run for replies or `explain` that's answering them, reviewing no code,
    // it runs too, leaving that run be. With nothing running (the head was reviewed), a carried
    // full review runs; a plain review or a label is done already.
    // Its own execution, from a delivery of it whose follow-ups failed, doesn't block it.
    const retry = executionName(job.repo, job.prNumber, job.headSha, job.deliveryId);
    const { blocked, pushes, alongside, running } = await takeable(deps, job, unstopped, retry);
    const full = inherit.carried.command?.kind === "full_review";
    const beside =
      alongside.length > 0 &&
      (full || !(await deps.store.reviewed(job.repo, job.prNumber, job.headSha)));
    // A command, or labels, it carries; a run for replies' duty alone doesn't stop a push.
    const mayTake =
      job.requested === "review" ||
      inherit.carried.command !== undefined ||
      inherit.carried.labels.length > 0;
    if (mayTake && !blocked && (pushes.length > 0 || full || beside)) {
      name = retry;
      // It carries on what the executions it stops asked for (a label's run, say).
      const taking = takenOver(deps, run, asked, pushes, alongside);
      ({ started, executionArn, queued } = await startExecution(deps, taking, name, eventAt, job));
      action = "retried";
      if (queued === undefined && !started && (await runningAlready(deps, name))) {
        // A redelivery: what it takes over now (a label carried on a push since) goes on its
        // execution, which runs with the first delivery's input, so a push that stops it
        // carries it on.
        await carryOnto(deps, executionArn, taking);
        started = true;
      }
      if (started || queued !== undefined) {
        await stopAll(deps, pushes, `Superseded by a requested review of ${job.headSha}.`);
      }
    }
    // A redelivery whose execution started before is that execution, whatever it took over.
    if (queued === undefined && !started && (await runningAlready(deps, retry))) {
      name = retry;
      executionArn = deps.executions.arnOf(retry);
      started = true;
      action = "retried";
    }
    // Still a duplicate: what it asked for goes on the executions running for the head (the one
    // under way, say), so a push that stops them carries it on. A run for replies' duty it
    // carries is answered now, by a run beside them that only answers (NIC-1209), once they're
    // all past preparing: one still preparing takes the replies itself, or reads the duty when
    // its trigger turns it away (`carriesConversation`).
    if (queued === undefined && !started) {
      const answers =
        asked.conversation === true && running.length > 0 && (await pastPreparing(deps, running));
      const rest = answers ? withoutConversation(asked) : asked;
      for (const execution of running) await deps.store.carry(execution.executionArn, rest);
      if (answers) {
        ({ started, executionArn, queued } = await startExecution(
          deps,
          answering(job),
          retry,
          eventAt,
        ));
        if (started) {
          name = retry;
          action = "retried";
          startedConversationOnly = true;
        } else if (queued === undefined) {
          // Its run ended already (an earlier delivery's): the duty stays with the runs.
          for (const execution of running) await deps.store.carry(execution.executionArn, asked);
        }
      }
    }
  }
  // Only a run that compares the base takes the place of one that decides the head again.
  if (started && comparesBase && !startedConversationOnly) {
    await carryReplaced(deps, executionArn, run, entries);
  }
  // A wait for CI on another head is over: what it held is carried by this push's run, or by the
  // executions running for its head, or was done already on a reviewed head (NIC-1204).
  if (inherit.waitElsewhere) await deps.checksWaits?.clear?.(job.repo, job.prNumber);
  // This job is the PR's newest, so what older jobs started for other heads can go, duplicate
  // or not. Those for this head (this one, or a retry still running) are its review.
  if (
    (started || queued !== undefined) &&
    job.tenantId !== undefined &&
    deps.priorityQueue?.cancelForPr !== undefined
  ) {
    const keepHead = queued !== undefined || startedConversationOnly ? job.headSha : undefined;
    await deps.priorityQueue.cancelForPr({
      tenantId: job.tenantId,
      repo: job.repo,
      prNumber: job.prNumber,
      reason: `superseded by ${job.headSha}`,
      ...(keepHead === undefined ? {} : { keepHeadSha: keepHead }),
      keepStronger: { headSha: job.headSha, job: run },
    });
  }
  const stopped = await stopOlder(deps, unstopped, `Superseded by ${job.headSha}.`, eventAt, {
    keepHead: job.headSha,
  });
  if (queued !== undefined) return queuedDispatchResult(queued, stopped);
  return started ? { action, executionArn, stopped } : { action: "duplicate", name, stopped };
}

/**
 * A full review a person asked for: a new execution for the head, named after the request so a
 * redelivery dedupes, unless an execution for the head is running (its review is under way).
 */
async function fullReview(
  deps: DispatchDeps,
  job: StartJob,
  eventAt: Date,
  entries: readonly QueuedJob[],
): Promise<DispatchResult> {
  const unstopped = await deps.store.unstopped(job.repo, job.prNumber);
  const name = executionName(job.repo, job.prNumber, job.headSha, job.deliveryId);
  const sameHead = unstopped.filter((execution) => execution.headSha === job.headSha);
  const others = sameHead.filter(
    (execution) => execution.executionArn !== deps.executions.arnOf(name),
  );
  const statuses = await Promise.all(
    others.map((execution) => deps.executions.status(execution.executionArn)),
  );
  const stopped = await stopOlder(deps, unstopped, `Superseded by ${job.headSha}.`, eventAt, {
    keepHead: job.headSha,
  });
  // A running execution for the head is its review under way, unless they're all plain pushes'
  // (waiting out their debounce, say): then the full review runs as asked, and they go. A
  // claims-only recheck (NIC-1206) does the same, so a run answering replies or explains on the
  // head doesn't drop it: it runs beside that run.
  // A run for replies or `explain` runs beside the running executions for the head once they're
  // all past preparing, only answering (NIC-1209): they took their replies already, and may never
  // answer these (turned away, waiting for CI, stopped by a spend cap). Each run answers only
  // what it claims (NIC-1210), and the review is left to them. Beside one still preparing, it's a
  // duplicate as before, its duty carried onto them: that run takes the replies itself, or
  // answers them if its trigger turns it away (`carriesConversation`).
  const conversation = job.requested === "replies" || job.requested === "explain";
  const runningOthers = others.filter((_, index) => statuses[index] === "RUNNING");
  const besideRunning =
    conversation && runningOthers.length > 0 && (await pastPreparing(deps, runningOthers));
  // A base change (NIC-2363) stops every one that reviews: it may read the diff from before. It
  // carries on what they were asked for, and what's queued for the head.
  const based = replacesReviews(job);
  const { blocked, pushes, alongside, running } =
    based ||
    job.baseChanged === true ||
    job.requested === "full_review" ||
    job.fullForApproval === true ||
    job.claimsOnly === true
      ? await takeable(deps, job, unstopped, name)
      : {
          blocked: runningOthers.length > 0 && !besideRunning,
          pushes: [],
          alongside: [],
          running: conversation ? runningOthers : [],
        };
  if (blocked) {
    // The full review goes on the executions running for the head, so a push that stops them
    // carries it on (NIC-1204).
    const asked = carriedOf(job);
    if (asksFor(asked)) {
      for (const execution of running) await deps.store.carry(execution.executionArn, asked);
    }
    return { action: "duplicate", name, stopped };
  }
  const here = based ? entries.filter((entry) => entry.headSha === job.headSha) : [];
  const own = here.length > 0 ? withQueued(deps, job, here) : carriedOf(job);
  let taking: StartJob =
    pushes.length > 0 || alongside.length > 0 || here.length > 0
      ? takenOver(deps, job, own, pushes, alongside)
      : job;
  if (
    based &&
    taking.requested === undefined &&
    pushes.length + here.length > 0 &&
    (await deps.store.reviewed(job.repo, job.prNumber, job.headSha))
  ) {
    // One it takes the place of may only have been deciding again: with the same diff, this does.
    taking = { ...taking, requested: "review", claimsOnly: true, verifySettled: true };
  }
  if (besideRunning) taking = { ...taking, conversationOnly: true };
  else if (conversation) {
    // It's gated as a push, and takes the place of a push or label queued for the head: it tries
    // the labels those would have.
    const here = entries.filter((entry) => entry.headSha === job.headSha);
    const { labels } = withQueued(deps, job, here);
    if (labels.length > 0) taking = { ...taking, carriedLabels: labels };
  }
  const replaces = based || job.fullForApproval === true || job.verifySettled === true;
  const run = replaces ? holding(taking, entries) : taking;
  const start = await startExecution(deps, run, name, eventAt);
  const { executionArn, queued } = start;
  let { started } = start;
  if (queued === undefined && !started && (await runningAlready(deps, name))) {
    // A redelivery, as in `review`.
    await carryOnto(deps, executionArn, taking);
    started = true;
  }
  if (started && replaces) await carryReplaced(deps, executionArn, taking, entries);
  if ((started || queued !== undefined) && pushes.length > 0) {
    const by = based ? "a review for the new base" : "a requested full review";
    await stopAll(deps, pushes, `Superseded by ${by} of ${job.headSha}.`);
  }
  if (
    (started || queued !== undefined) &&
    job.tenantId !== undefined &&
    deps.priorityQueue?.cancelForPr !== undefined
  ) {
    const keepHead =
      queued !== undefined || taking.conversationOnly === true ? job.headSha : undefined;
    await deps.priorityQueue.cancelForPr({
      tenantId: job.tenantId,
      repo: job.repo,
      prNumber: job.prNumber,
      reason: `superseded by ${job.headSha}`,
      ...(keepHead === undefined ? {} : { keepHeadSha: keepHead }),
      keepStronger: { headSha: job.headSha, job: taking },
    });
  }
  if (queued !== undefined) return queuedDispatchResult(queued, stopped);
  return started
    ? { action: "retried", executionArn, stopped }
    : { action: "duplicate", name, stopped };
}

/**
 * The running executions for the job's head (but `except`), as a requested review sees them
 * (NIC-1204). `blocked` when one's own job is a command, or its run is reviewing the head
 * (`runState`): that's the head's review. Otherwise `pushes` are executions that won't review it
 * as asked (plain pushes waiting out their debounce, a label's run its gate turned away, a run
 * for replies still preparing), for a requested review to stop and take over; and `alongside`
 * are runs planned only to answer replies and explains (reviewing no code), which it leaves to
 * answer them, running beside them without taking any. For a base change (NIC-2363), `pushes` are
 * all but those.
 */
async function takeable(
  deps: DispatchDeps,
  job: StartJob,
  unstopped: readonly DispatchedExecution[],
  except?: string,
): Promise<{
  blocked: boolean;
  pushes: DispatchedExecution[];
  alongside: DispatchedExecution[];
  running: DispatchedExecution[];
}> {
  const sameHead = unstopped.filter(
    (execution) =>
      execution.headSha === job.headSha &&
      (except === undefined || execution.executionArn !== deps.executions.arnOf(except)),
  );
  const statuses = await Promise.all(
    sameHead.map((execution) => deps.executions.status(execution.executionArn)),
  );
  const running = sameHead.filter((_, index) => statuses[index] === "RUNNING");
  const based = replacesReviews(job);
  if (!based && running.some((execution) => execution.request?.command !== undefined)) {
    return { blocked: true, pushes: [], alongside: [], running };
  }
  const states = await Promise.all(
    running.map((execution) => deps.store.runState(execution.executionArn)),
  );
  if (based) {
    const answers = (_: unknown, index: number) => states[index] === "conversation";
    return {
      blocked: false,
      pushes: running.filter((execution, index) => !answers(execution, index)),
      alongside: running.filter(answers),
      running,
    };
  }
  if (states.includes("reviewing")) return { blocked: true, pushes: [], alongside: [], running };
  return {
    blocked: false,
    pushes: running.filter(
      (_, index) =>
        states[index] === "waiting" || states[index] === "preparing" || states[index] === "taken",
    ),
    alongside: running.filter((_, index) => states[index] === "conversation"),
    running,
  };
}

/**
 * The job a requested review starts to take over `stopping` (NIC-1204), carrying what they asked
 * for. Beside runs answering replies and explains (`alongside`) it carries no duty to answer
 * them: those runs have it. It still takes any they haven't taken, and none is answered twice,
 * since a run claims what it answers (NIC-1210). A duty it would have taken from a run it stops
 * is the PR's replies and explains still waiting: they stay waiting, for the next run that
 * answers them or the reconciler. With the priority queue, a verify run's decision, or a ready
 * mark's, isn't made that command: it holds it (`StartJob.replaced`).
 */
function takenOver<T extends StartJob>(
  deps: DispatchDeps,
  job: T,
  asked: Carried,
  stopping: readonly DispatchedExecution[],
  alongside: readonly DispatchedExecution[],
): T {
  let carried = stopping.length > 0 ? takeOver(deps, job, asked, stopping) : asked;
  const decides = deps.priorityQueue !== undefined && job.verifySettled === true;
  if (decides && carried.command?.kind === "review") {
    job = { ...job, replaced: carried.command };
    carried = withoutCommand(carried);
  }
  if (alongside.length === 0) return carrying(job, carried);
  const taking = carrying(job, withoutConversation(carried));
  delete taking.answersConversation;
  return taking;
}

/**
 * Whether every one of `running` is past preparing (NIC-1209): past its take of the PR's replies
 * and explains (NIC-1288), planned (it took them), or turned away, superseded or failed (it takes
 * none). One whose prepare hasn't taken them yet may still take them.
 */
async function pastPreparing(
  deps: DispatchDeps,
  running: readonly DispatchedExecution[],
): Promise<boolean> {
  const states = await Promise.all(
    running.map((execution) => deps.store.runState(execution.executionArn)),
  );
  return !states.includes("preparing");
}

/**
 * A run for replies made of `job`, that only answers the PR's replies and explains beside the
 * runs on its head (NIC-1209). It carries no command or label: those stay with the runs.
 */
function answering(job: StartJob): StartJob {
  const only: StartJob = { ...job, requested: "replies", conversationOnly: true };
  delete only.carriedLabels;
  delete only.answersConversation;
  delete only.claimsOnly;
  return only;
}

/** What `asked` comes to with what the executions it stops asked for (NIC-1204). */
function takeOver(
  deps: DispatchDeps,
  job: StartJob,
  asked: Carried,
  stopping: readonly DispatchedExecution[],
): Carried {
  // The stopped runs' own requests first, so the cap can't cut the label that started one; they
  // hold no command (one that did would have blocked, but for a base change), so `asked`'s still counts.
  const { carried, dropped } = combine([
    ...stopping.map((execution) => ({
      carried: execution.request ?? NOTHING_CARRIED,
      source: `own ${execution.executionArn}`,
    })),
    { carried: asked, source: "asked" },
    ...stopping.map((execution) => ({
      carried: execution.merged ?? NOTHING_CARRIED,
      source: `merged ${execution.executionArn}`,
    })),
  ]);
  droppedLabels(deps, job, dropped);
  return carried;
}

/** Logs the labels the cap left out (NIC-1204), with where each came from. */
function droppedLabels(
  deps: DispatchDeps,
  job: StartJob,
  dropped: { label: string; source: string }[],
): void {
  if (dropped.length === 0) return;
  deps.log("carried labels dropped at the cap", {
    repo: job.repo,
    prNumber: job.prNumber,
    dropped,
  });
}

/**
 * Whether the execution named after a command's delivery is running already (NIC-1204): started
 * by an earlier delivery of it whose follow-ups (stopping what it took over, say) then failed. A
 * redelivery finishes those follow-ups instead of counting as its own duplicate.
 */
async function runningAlready(deps: DispatchDeps, name: string): Promise<boolean> {
  return (await deps.executions.status(deps.executions.arnOf(name))) === "RUNNING";
}

/** What `job` asks for, carried onto `executionArn` (NIC-1204), when it asks for anything. */
async function carryOnto(deps: DispatchDeps, executionArn: string, job: StartJob): Promise<void> {
  const asked = carriedOf(job);
  if (asksFor(asked)) await deps.store.carry(executionArn, asked);
}

/**
 * Carries onto `job`'s execution, started at once, each `review` queued for its head only to decide
 * again, whose place it takes: the reconciler's full review (NIC-2354), or a run that compares the
 * base (NIC-2406). It does what the `review` would, but nobody asked for it: a push that stops it
 * carries the `review` on. One that has to wait keeps it in its queue entry instead (`holding`). A
 * verify run's decision, or a ready mark's, leaves the `review` queued, and takes only the place of
 * another such decision, with the `review` that one holds (NIC-2444).
 */
async function carryReplaced(
  deps: DispatchDeps,
  executionArn: string,
  job: StartJob,
  entries: readonly QueuedJob[],
): Promise<void> {
  const decides = job.verifySettled === true && job.baseChanged !== true;
  const replaced = decidingAgain(entries, job.headSha).filter(
    (entry) => !decides || (entry.verifySettled === true && entry.baseChanged !== true),
  );
  const held = job.replaced === undefined ? [] : [{ command: job.replaced, labels: [] }];
  for (const asked of [...held, ...replaced.map(requestOf)]) {
    if (asksFor(asked)) await deps.store.carry(executionArn, asked);
  }
}

/** Stops `executions`, as `stopOlder` does: each run marked superseded first. */
async function stopAll(
  deps: DispatchDeps,
  executions: readonly DispatchedExecution[],
  cause: string,
): Promise<void> {
  for (const { executionArn } of executions) {
    await deps.store.supersedeRun(executionArn);
    await deps.executions.stop(executionArn, cause);
    await deps.store.markStopped(executionArn);
  }
}

/**
 * A job for a head that already had an execution needs another only when the head was never
 * reviewed and no execution for it is running, the base one or an earlier retry: the PR was
 * closed mid-review and reopened, the review failed, or a force-push went back to a head whose
 * review a later push stopped. Ordering keeps a stale redelivery from getting here.
 */
async function needsRetry(
  deps: DispatchDeps,
  job: ReviewJob & { headSha: string },
  name: string,
  unstopped: readonly DispatchedExecution[],
): Promise<boolean> {
  if (await deps.store.reviewed(job.repo, job.prNumber, job.headSha)) return false;
  const candidates = new Set([deps.executions.arnOf(name)]);
  for (const execution of unstopped) {
    if (execution.headSha === job.headSha) candidates.add(execution.executionArn);
  }
  const statuses = await Promise.all([...candidates].map((arn) => deps.executions.status(arn)));
  return !statuses.includes("RUNNING");
}

/**
 * A check finished on a PR's head (`pr_checks`, NIC-1078). It matters only when the PR's review
 * waits for CI on that very head: then a run is started to read the checks again, which reviews
 * once they pass. Anything else (no wait, another head, a reviewed head unless the wait holds a
 * full review, a closed or paused PR) starts nothing, so CI on PRs that don't wait costs one
 * database read.
 *
 * It's not a PR event: it neither advances the PR's event time nor stops other executions, and
 * the run it starts takes the PR's newest event time, so it never orders before or after the
 * push it's about. While a run for the head that will read its checks is running, a check
 * finishing meanwhile starts none: that run waits `CHECKS_DEBOUNCE_SECONDS` before it reads the
 * checks, and the reconciler catches a check that finished just after the read. A run that only
 * answers replies and explains (NIC-1209), or is ending turned away, superseded or failed,
 * doesn't count: it won't read them.
 *
 * A check job queued at capacity for the head resumes the same review. This one takes on what it
 * holds (a label added since, say) and cancels it once started, so the head is reviewed once
 * (NIC-2140). Any other queued job is left as it is.
 */
async function checksJob(deps: DispatchDeps, job: DispatchJob): Promise<DispatchResult> {
  const headSha = job.headSha;
  if (headSha === undefined) return { action: "ignored", reason: "no head SHA" };
  const wait = await deps.checksWaits?.get(job.repo, job.prNumber);
  if (wait === undefined || wait.headSha !== headSha) {
    return { action: "ignored", reason: "not waiting for CI on this head" };
  }
  const latest = await deps.store.latest(job.repo, job.prNumber);
  if (latest === undefined || latest.closed) {
    return { action: "ignored", reason: "the PR is closed" };
  }
  if (await deps.store.paused(job.repo, job.prNumber)) return { action: "paused" };
  // A full review that waits (a `full review` asked for, or the one the approval gate waits for)
  // runs once CI passes even on a reviewed head (NIC-1684), whether a webhook or the
  // reconciler (NIC-1746) asks. The run that reads the checks clears the wait as it starts the
  // review, so it's resumed once.
  if (
    !waitsOnReviewedHead(wait.request) &&
    (await deps.store.reviewed(job.repo, job.prNumber, headSha))
  ) {
    return { action: "ignored", reason: "the head is reviewed" };
  }
  const unstopped = await deps.store.unstopped(job.repo, job.prNumber);
  const forHead = unstopped.filter((execution) => execution.headSha === headSha);
  const statuses = await Promise.all(
    forHead.map((execution) => deps.executions.status(execution.executionArn)),
  );
  const name = executionName(job.repo, job.prNumber, headSha, job.deliveryId);
  // Only a run still preparing or reviewing will read the checks. One that only answers never
  // does (NIC-1209): started beside the head's runs (`answersOnly`), or planned to answer only
  // (`conversation`). Nor does one ending turned away, superseded or failed (`waiting`).
  const running = forHead.filter((_, index) => statuses[index] === "RUNNING");
  const reads = await Promise.all(
    running.map(async (execution) => {
      if (execution.request?.answersOnly === true) return false;
      const state = await deps.store.runState(execution.executionArn);
      return state === "preparing" || state === "taken" || state === "reviewing";
    }),
  );
  if (reads.includes(true)) return { action: "duplicate", name, stopped: [] };
  // The review someone asked for that waited for CI on this head is this run's (NIC-1204).
  const base = { ...job, headSha, eventAt: latest.eventAt.toISOString() };
  const waiting = asksFor(wait.request) ? carrying(base, wait.request) : base;
  const { tenantId, repo, prNumber } = job;
  const queued =
    tenantId === undefined
      ? undefined
      : await deps.priorityQueue?.queuedForPr?.({ tenantId, repo, prNumber, actor: waiting.actor });
  const same = (queued?.checks ?? []).filter((entry) => entry.job.headSha === headSha);
  const jobs = same.map((entry) => entry.job);
  const ordered = same.length === 0 ? waiting : carrying(waiting, withQueued(deps, waiting, jobs));
  const start = await startExecution(deps, ordered, name, latest.eventAt, job);
  const { started, executionArn } = start;
  if (start.queued !== undefined) return queuedDispatchResult(start.queued, []);
  if (started && tenantId !== undefined && same.length > 0) {
    await deps.priorityQueue?.cancelForPr?.({
      tenantId,
      repo,
      prNumber,
      reason: `a check job for ${headSha} started`,
      ids: same.map((entry) => entry.id),
    });
  }
  return started
    ? { action: "retried", executionArn, stopped: [] }
    : { action: "duplicate", name, stopped: [] };
}

/**
 * A commit status changed. Statuses name a commit, so every pull request of the repository
 * waiting on that commit gets the check path. None waiting is one database read and no review.
 * One match returns that path's result. Several return how many were asked, each through
 * `checksJob`. A failure still asks the rest, then the message fails so the failed one is retried.
 */
async function statusJob(deps: DispatchDeps, job: CommitStatusJob): Promise<DispatchResult> {
  const byHead = deps.checksWaits?.byHead;
  if (byHead === undefined) {
    throw new Error("A commit status needs a checks-wait store that can find a head SHA.");
  }
  const numbers = await byHead(job.repo, job.sha);
  if (numbers.length === 0) {
    return { action: "ignored", reason: "not waiting for CI on this head" };
  }
  const results: DispatchResult[] = [];
  const failures: unknown[] = [];
  for (const prNumber of numbers) {
    try {
      results.push(
        await checksJob(deps, {
          kind: "pr_checks",
          deliveryId: job.deliveryId,
          installationId: job.installationId,
          ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
          repo: job.repo,
          prNumber,
          headSha: job.sha,
          actor: "commit-status",
          receivedAt: job.receivedAt,
          eventAt: job.receivedAt,
        }),
      );
    } catch (error) {
      failures.push(error);
    }
  }
  // One pull request's failure must not skip the others. The message still fails so the failed
  // one is retried; a start that already happened dedupes by its execution name.
  if (failures.length > 0) throw failures[0];
  if (results.length === 1) {
    const only = results[0];
    if (only !== undefined) return only;
  }
  return { action: "fanned", count: numbers.length };
}

/**
 * Comment jobs and submitted reviews go to the conversation handler, which reads them on GitHub:
 * commands in all three, replies for the judge in review comments. Without a conversation queue
 * they're acknowledged and dropped.
 *
 * A review is forwarded under a delivery ID made from its review ID, so the conversation queue
 * dedupes it by review: a review is submitted once, however often GitHub delivers the event.
 */
async function conversation(
  deps: DispatchDeps,
  job: DispatchJob | CheckRerunJob | VerifyAfterReviewJob,
): Promise<DispatchResult> {
  if (deps.conversation === undefined) {
    return { action: "deferred", reason: `${job.kind} jobs arrive with M5` };
  }
  if (
    job.kind === "comment" ||
    job.kind === "review_comment" ||
    job.kind === "check_rerun" ||
    job.kind === "verify_after_review"
  ) {
    await deps.conversation.send(job);
    return { action: "forwarded" };
  }
  if (job.kind === "review" && job.reviewId !== undefined) {
    await deps.conversation.send({ ...job, deliveryId: `review-${job.reviewId}` });
    return { action: "forwarded" };
  }
  return { action: "ignored", reason: `${job.kind} job without a review ID` };
}

/**
 * A person resolved or unresolved a review thread: the finding behind it follows at once, with
 * no review run. The person's latest action wins, as in the post step's thread sync: resolving
 * takes the finding out of the decision, unresolving puts it back. The bot never reopens a
 * finding a person resolved on its own. A blocking or protected finding isn't cleared here at
 * all (see `DispatchStore.followThread`): the conversation handler reads its author's as a fix
 * claim (`handleResolve`). The decision on GitHub catches up on the next run that decides, which
 * `review` starts on a reviewed head too (`decisionStaleAt`).
 */
async function threadJob(deps: DispatchDeps, job: DispatchJob): Promise<DispatchResult> {
  if (job.commentId === undefined) {
    return { action: "ignored", reason: "the thread's first comment isn't in the event" };
  }
  const resolved = job.kind === "thread_resolved";
  const { changed, held } = await deps.store.followThread(
    job.repo,
    job.prNumber,
    job.commentId,
    resolved,
    job.actor,
  );
  if (changed + held === 0) {
    return { action: "ignored", reason: "not a thread of one of our open findings" };
  }
  deps.log("review thread followed", {
    repo: job.repo,
    prNumber: job.prNumber,
    commentId: job.commentId,
    resolved,
    changed,
    held,
  });
  // One the PR's author can't clear is a claim that it's fixed (NIC-2273). Who the author is, and
  // whether `decline.blocking_by` lists them, takes GitHub: the conversation handler asks.
  if (resolved && held > 0) await deps.conversation?.send(job);
  return { action: resolved ? "resolved" : "unresolved", changed, held };
}

async function installationJob(
  deps: DispatchDeps,
  job: InstallationLifecycleJob,
): Promise<DispatchResult> {
  const store = deps.installations;
  if (store === undefined) {
    throw new Error("An installation job needs an installation provisioning store.");
  }
  if (job.kind === "installation") {
    if (job.action === "created") {
      const tenant = await store.upsertFromInstallation({
        githubInstallationId: job.installationId,
        ...(job.accountId === undefined ? {} : { githubAccountId: job.accountId }),
        login: job.login,
        accountType: job.accountType,
        ...(job.repositoriesAdded === undefined ? {} : { repositories: job.repositoriesAdded }),
      });
      if (deps.multiTenant === true) {
        emitOnboardingFunnelEvent((message, fields) => deps.log(message, fields), {
          tenantId: tenant.tenantId,
          stage: "install",
          source: "dispatch.installation",
          eventId: `install:${tenant.tenantId}:${job.installationId}`,
          ...(job.eventAt === undefined ? {} : { occurredAt: job.eventAt }),
        });
      }
      return { action: "provisioned", tenantId: tenant.tenantId, status: tenant.status };
    }
    if (job.action === "deleted" || job.action === "suspend" || job.action === "unsuspend") {
      const updated = await store.updateLifecycleStatus({
        githubInstallationId: job.installationId,
        action: job.action,
      });
      if (updated === undefined) {
        return { action: "ignored", reason: `unknown installation: ${job.installationId}` };
      }
      return { action: "lifecycle", tenantId: updated.tenantId, status: updated.status };
    }
    return { action: "ignored", reason: `unsupported action: installation.${job.action}` };
  }
  const synced = await store.syncRepositories({
    githubInstallationId: job.installationId,
    ...(job.repositoriesAdded === undefined ? {} : { added: job.repositoriesAdded }),
    ...(job.repositoriesRemoved === undefined ? {} : { removed: job.repositoriesRemoved }),
  });
  if (synced === undefined) {
    return { action: "ignored", reason: `unknown installation: ${job.installationId}` };
  }
  return {
    action: "repositories_synced",
    tenantId: synced.tenantId,
    added: synced.added,
    removed: synced.removed,
  };
}

/** The gate: `resolveTenantForInstallation` with a job's installation, repository and `renameFacts`. */
export type ResolveTenant = (
  installationId: number,
  repo?: string,
  rename?: Omit<GatedRepository, "repo">,
) => Promise<TenantGateDecision>;

/** What the gate follows a renamed repository by. A status or a re-run has no time of its own. */
export function renameFacts(
  job: Exclude<AnyJob, InstallationLifecycleJob>,
): Omit<GatedRepository, "repo"> {
  return {
    ...(job.githubRepoId === undefined ? {} : { githubRepoId: job.githubRepoId }),
    ...("eventAt" in job ? { eventAt: new Date(job.eventAt) } : {}),
  };
}

/**
 * A job the gate let through: its tenant's, under the name its repository is stored by, with the
 * ID the prepare step finds a later name by.
 */
export function asGated<T extends Exclude<AnyJob, InstallationLifecycleJob>>(
  job: T,
  { tenantId, repo, githubRepoId }: Extract<TenantGateDecision, { allowed: true }>,
): T {
  return {
    ...job,
    tenantId,
    ...(repo === undefined ? {} : { repo }),
    ...(githubRepoId === undefined ? {} : { githubRepoId }),
  };
}

/** Handles one job. Throws when it should be retried (and, in the end, dead-lettered). */
export async function dispatch(deps: DispatchDeps, job: AnyJob): Promise<DispatchResult> {
  if (isInstallationLifecycleJob(job)) return installationJob(deps, job);
  if (deps.multiTenant === true) {
    if (deps.resolveTenant === undefined) {
      throw new Error("Multi-tenant dispatch requires resolveTenant.");
    }
    const decision = await deps.resolveTenant(job.installationId, job.repo, renameFacts(job));
    if (!decision.allowed) {
      logTenantGateDrop((message, fields) => deps.log(message, fields), {
        component: "dispatcher",
        reason: decision.reason,
        installationId: job.installationId,
        repo: job.repo,
        deliveryId: job.deliveryId,
        ...(decision.tenantId === undefined ? {} : { tenantId: decision.tenantId }),
        ...(decision.status === undefined ? {} : { status: decision.status }),
        ...(deps.now === undefined ? {} : { timestamp: deps.now().getTime() }),
      });
      return { action: "ignored", reason: decision.reason };
    }
    const tenantId = decision.tenantId;
    deps = {
      ...deps,
      store: deps.storeForTenant === undefined ? deps.store : deps.storeForTenant(tenantId),
      ...(deps.checksWaitsForTenant === undefined
        ? {}
        : { checksWaits: deps.checksWaitsForTenant(tenantId) }),
    };
    job = asGated(job, decision);
  }
  if (job.kind === "commit_status") return statusJob(deps, job);
  if (job.kind === "check_rerun" || job.kind === "verify_after_review") {
    return conversation(deps, job);
  }
  switch (job.kind) {
    case "comment":
    case "review":
    case "review_comment":
      return conversation(deps, job);
    case "thread_resolved":
    case "thread_unresolved":
      return threadJob(deps, job);
    case "pr_checks":
      return checksJob(deps, job);
    case "pr_opened":
    case "pr_ready":
    case "pr_updated":
    case "pr_labeled":
    case "pr_closed":
      break;
  }
  const eventAt = new Date(job.eventAt);
  const latest = await deps.store.latest(job.repo, job.prNumber);
  if (latest !== undefined) {
    const last = latest.eventAt.getTime();
    const at = eventAt.getTime();
    // A close wins a tie: a reopen in the same second as the close is taken as before it.
    if (at < last || (at === last && latest.closed && job.kind !== "pr_closed")) {
      // A command takes a trip through the conversation queue (reading the comment on GitHub),
      // so a push made just after it is often dispatched first. It's still asked for (NIC-1204):
      // it runs on the head of the PR's newest event, ordered with that event. A redelivery of a
      // command handled already stays stale, and so does one on a PR whose newest event was
      // recorded before its head was kept with it.
      const headSha = latest.headSha;
      // `verify-plan` (NIC-1284) too, on the head it was asked at: its run says the PR moved on,
      // rather than leave the command's 👍 the last word.
      if (job.requested === "verify_plan" && !latest.closed && job.headSha !== undefined) {
        return planRun(deps, { ...job, headSha: job.headSha });
      }
      if (
        (job.requested === "review" || job.requested === "full_review") &&
        !latest.closed &&
        headSha === undefined
      ) {
        deps.log("requested review dropped: no head recorded", {
          level: "warn",
          repo: job.repo,
          prNumber: job.prNumber,
          deliveryId: job.deliveryId,
        });
      }
      if (
        (job.requested === "review" || job.requested === "full_review") &&
        !latest.closed &&
        headSha !== undefined &&
        // A verify run's decision (NIC-1396) or an override's (NIC-2196) is for its own head only.
        ((job.verifySettled !== true && job.overrideDecision !== true) ||
          headSha === job.headSha) &&
        !(await deps.store.startedFor(job.repo, job.prNumber, job.deliveryId))
      ) {
        deps.log("a command older than the PR's newest event, run on its newest head", {
          repo: job.repo,
          prNumber: job.prNumber,
          headSha,
        });
        const ordered: DispatchJob & { headSha: string } = {
          ...job,
          headSha,
          eventAt: latest.eventAt.toISOString(),
        };
        // A claims-only recheck was for the head it saw reviewed (NIC-1206): on another head it's
        // the review it was asked as, which rechecks the claims too.
        if (headSha !== job.headSha) delete ordered.claimsOnly;
        return settled(deps, job, await review(deps, ordered, latest.eventAt));
      }
      return {
        action: "stale",
        reason: `older than the PR's ${latest.eventAt.toISOString()} event`,
      };
    }
  }
  if (job.kind === "pr_closed") {
    await deps.store.advance(job.repo, job.prNumber, eventAt, true);
    if (deps.priorityQueue?.cancelForPr !== undefined && job.tenantId !== undefined) {
      await deps.priorityQueue.cancelForPr({
        tenantId: job.tenantId,
        repo: job.repo,
        prNumber: job.prNumber,
        reason: "pull_request_closed",
      });
    }
    const unstopped = await deps.store.unstopped(job.repo, job.prNumber);
    const stopped = await stopOlder(deps, unstopped, "Pull request closed.", eventAt, {
      inclusive: true,
    });
    return { action: "stopped", stopped };
  }
  if (job.headSha === undefined) return { action: "ignored", reason: "no head SHA" };
  const lastHead = latest?.closed === true ? undefined : latest?.headSha;
  const result = await review(deps, { ...job, headSha: job.headSha }, eventAt, lastHead);
  return settled(deps, job, result);
}

/**
 * A command whose outcome is settled (started, a duplicate, paused: `review` returned) is noted,
 * so a redelivery, however stale, never runs it again (NIC-1204). One that threw (a throttled
 * start, say) isn't: its redelivery tries again.
 */
async function settled(
  deps: DispatchDeps,
  job: ReviewJob,
  result: DispatchResult,
): Promise<DispatchResult> {
  if (job.requested === "review" || job.requested === "full_review") {
    await deps.store.noteDelivery(job.repo, job.prNumber, job.deliveryId);
  }
  return result;
}

/** A queue message's job. Errors name the bad fields, never their values. */
export function parseQueuedJob(body: string): AnyJob {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error("The message isn't JSON.");
  }
  const kind =
    typeof value === "object" && value !== null && "kind" in value ? value.kind : undefined;
  let parsed;
  if (kind === "commit_status") {
    parsed = commitStatusSchema.safeParse(value);
  } else if (kind === "check_rerun") {
    parsed = checkRerunSchema.safeParse(value);
  } else if (kind === "verify_after_review") {
    parsed = verifyAfterReviewSchema.safeParse(value);
  } else if (kind === "installation" || kind === "installation_repositories") {
    parsed = installationJobSchema.safeParse(value);
  } else {
    parsed = reviewJobSchema.safeParse(value);
  }
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join(".") || "(root)");
    throw new Error(`The message isn't a review job: ${fields.join(", ")}.`);
  }
  // JSON has no undefined, so an optional field is absent rather than set to undefined, as
  // ReviewJob's exact optional properties want.
  return parsed.data as AnyJob;
}

/** One SQS record, as Lambda delivers it. */
export interface QueueRecord {
  messageId: string;
  body: string;
  attributes?: { MessageGroupId?: string };
}

function dispatchedLogFields(job: AnyJob): Record<string, unknown> {
  if (isInstallationLifecycleJob(job)) {
    return {
      installationId: job.installationId,
      login: job.login,
      lifecycleAction: job.action,
    };
  }
  const tenant = job.tenantId === undefined ? {} : { tenantId: job.tenantId };
  if (job.kind === "commit_status" || job.kind === "check_rerun") {
    return { ...tenant, repo: job.repo, sha: job.sha };
  }
  return { ...tenant, repo: job.repo, prNumber: job.prNumber };
}

/**
 * Handles a batch from the FIFO queue in order. A failed message is returned for redelivery
 * with every later message of its group (its PR), which must not overtake it; other groups go
 * on. A message that isn't a valid job can't succeed on a retry, so it isn't failed (that
 * would hold its group back until it was dead-lettered): it's put on the dead-letter queue
 * directly and acknowledged.
 */
export async function dispatchBatch(
  deps: DispatchDeps,
  records: readonly QueueRecord[],
): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  const failedGroups = new Set<string>();
  const failures: { itemIdentifier: string }[] = [];
  for (const record of records) {
    // A record without a group (never on a FIFO queue) could be any PR's: after a failure it's
    // held back, and its own failure holds back everything after it.
    const group = record.attributes?.MessageGroupId ?? "";
    const held =
      group === "" ? failedGroups.size > 0 : failedGroups.has(group) || failedGroups.has("");
    if (held) {
      failures.push({ itemIdentifier: record.messageId });
      continue;
    }
    let job: AnyJob | undefined;
    try {
      try {
        job = parseQueuedJob(record.body);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await deps.deadLetter(record, reason);
        deps.log("invalid job dead-lettered", { messageId: record.messageId, reason });
        continue;
      }
      const result = await dispatch(deps, job);
      deps.log("dispatched", {
        messageId: record.messageId,
        deliveryId: job.deliveryId,
        ...dispatchedLogFields(job),
        kind: job.kind,
        ...result,
      });
    } catch (error) {
      deps.log("dispatch failed", {
        messageId: record.messageId,
        deliveryId: job?.deliveryId,
        error: error instanceof Error ? error.message : String(error),
      });
      failedGroups.add(group);
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failures };
}
