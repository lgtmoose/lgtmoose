import { getBillingPeriodKey } from "@lgtmoose/config";
import { LIGHTWEIGHT_REVIEW_UNITS, type ReviewJob } from "@lgtmoose/core";
import {
  CLOUD_MAX_GLOBAL_CONCURRENT_RUNS,
  DEFAULT_AVERAGE_RUN_SECONDS,
  PRIORITY_LANE_LABELS,
  cancelQueuedOfTurnedOffRepositories,
  cancelQueuedReviewsForPr,
  classifyPriorityLane,
  countGlobalActiveRuns,
  dispatchedExecutions,
  drainPriorityQueue,
  enqueuePriorityReview,
  hasPendingPriorityQueueWork,
  headLeftByQueue,
  isPriorityTierPlan,
  listActiveInstallationTenants,
  listCanceledToClose,
  listQueuedForPr,
  listQueuedPriorityEntries,
  personAtDailyLimit,
  prHasInitialCompletedReview,
  priorityReviewQueue,
  releasePoolUnits,
  settleExecutionPoolReservation,
  tryAcquirePoolDispatchSlot,
  updateQueuedCheckRunMetadata,
  withTenant,
  type PoolDeferralReason,
  type PriorityLane,
  type PriorityQueueRow,
  type TenantPlan,
} from "@lgtmoose/db";
import type { PullReader } from "@lgtmoose/pipeline";
import type { Poster, PullRef } from "@lgtmoose/poster";
import { and, eq } from "drizzle-orm";
import { endCheckRun, type CheckRunEnd } from "./check-run-lifecycle.js";
import type { DispatchStore, Executions, WorkflowInput } from "./dispatch.js";
import { carriedOf, carriedSchema, recordedRequest, type Carried } from "./job.js";
import type { Db } from "./database.js";
import type { EndedRun, RunStore } from "./ports.js";
import { emitQueueWaitMetric, emitSchedulerTickMetrics } from "./scheduler-metrics.js";

function splitPull(repo: string, pull: number): PullRef {
  const [owner = "", name = ""] = repo.split("/");
  return { owner, repo: name, pull };
}

export const DEFAULT_ESTIMATED_UNITS = 1;
export const LIGHTWEIGHT_ESTIMATED_UNITS = LIGHTWEIGHT_REVIEW_UNITS.command;
export const DEFAULT_ETA_REFRESH_INTERVAL_MS = 45_000;
/** How long a dequeued review's start waits for its check run, and a pass for canceled ones'. */
const DEQUEUE_UPDATE_MS = 5_000;
/** How long an entry a pass took may not have started: longer than a pass may run (45 seconds). */
const TAKEN_MS = 5 * 60_000;
/** Minimum share of open global slots reserved per tick for Business & Enterprise priority tenants (`NIC-1060`). */
export const DEFAULT_PRIORITY_TIER_SHARE = 0.4;

/** Reads configured global concurrent execution cap (`LGTMOOSE_MAX_GLOBAL_CONCURRENT_RUNS`), defaulting to `128`. */
export function readGlobalMaxConcurrentRuns(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env.LGTMOOSE_MAX_GLOBAL_CONCURRENT_RUNS?.trim();
  if (raw === undefined || raw === "") return CLOUD_MAX_GLOBAL_CONCURRENT_RUNS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : CLOUD_MAX_GLOBAL_CONCURRENT_RUNS;
}

const REASON_TEXT: Readonly<Record<PoolDeferralReason, string>> = {
  burst_exhausted: "Daily working-day burst capacity is temporarily full.",
  concurrency_full: "Concurrent pooled review slots are currently full.",
  global_capacity: "Cloud shared runner pool is temporarily at global capacity.",
  monthly_exhausted: "Monthly pooled review-unit allowance has been reached.",
  overage_cap_reached: "Monthly opt-in overage hard cap has been reached.",
  repo_daily_limit: "Repository daily fair-share limit has been reached.",
  person_daily_limit: "Author daily fair-share limit has been reached.",
};

export interface PriorityQueueAdmissionInput {
  tenantId: string;
  job: WorkflowInput & { headSha: string };
  name: string;
  eventAt: Date;
  carried?: Carried | undefined;
  /** The `review` whose place it takes if it's queued: kept with the entry (NIC-2444). */
  replaced?: Carried["command"];
  /** Queued beside a command it doesn't take on (NIC-2126), not left to it. */
  beside?: boolean;
}

export type PriorityQueueAdmissionResult =
  | {
      admitted: true;
      reservedUnits: number;
      overageReservedUnits: number;
      billingPeriod: string;
      lane: PriorityLane;
    }
  | {
      admitted: false;
      queueId: string;
      lane: PriorityLane;
      position: number;
      queueLength: number;
      estimatedStartAt: Date;
      reason: PoolDeferralReason;
      superseded: PriorityQueueRow[];
    };

export interface PriorityQueuePort {
  tryAcquireOrEnqueue(input: PriorityQueueAdmissionInput): Promise<PriorityQueueAdmissionResult>;
  releaseReservation?(input: {
    tenantId: string;
    executionArn?: string;
    reservedUnits: number;
    overageReservedUnits?: number;
    billingPeriod?: string;
  }): Promise<void>;
  cancelForPr?(input: {
    tenantId: string;
    repo: string;
    prNumber: number;
    reason: string;
    keepHeadSha?: string;
    /** Leaves what does more for this head than this job (NIC-2122, NIC-2124). */
    keepStronger?: { headSha: string; job: ReviewJob };
    /** Only these entries. */
    ids?: readonly string[];
  }): Promise<PriorityQueueRow[]>;
  /**
   * The PR's queued jobs (NIC-2123), the first to start first. Those that carry a command whose
   * asker isn't `actor`, and is at their daily limit now, are `held` (NIC-2126); one that only
   * decides again is among `jobs`, without its command (NIC-2199). `checks` are the
   * check jobs among `jobs`, with their entries' IDs (NIC-2140). With `taken`, a job for that head
   * a pass just took counts as queued until the execution it names starts (NIC-2125).
   */
  queuedForPr?(input: {
    tenantId: string;
    repo: string;
    prNumber: number;
    actor: string;
    taken?: { headSha: string; started: (name: string) => Promise<boolean> } | undefined;
  }): Promise<{ jobs: QueuedJob[]; held: QueuedEntry[]; checks: QueuedEntry[] }>;
}

/**
 * A queued job, as it will start. `replaced` is the `review` whose place it took (NIC-2444), unless
 * its asker is at their daily limit: it's no part of what the job does.
 */
export type QueuedJob = WorkflowInput & { headSha: string; replaced?: Carried["command"] };

interface QueuedEntry {
  id: string;
  job: QueuedJob;
}

/**
 * Pure deterministic cross-tenant round-robin allocator with a priority tier (Business / Enterprise)
 * reserved share (`priorityShare`, default 40%) and bidirectional spillover so no slot sits idle (`NIC-1060`).
 *
 * Calls `tryDispatchOne(tenantId)` one slot per tenant turn in cyclical order until either:
 * - `maxSlots` dispatches complete,
 * - `tryDispatchOne` reports global saturation (`stopAll: true`), or
 * - every active tenant returns `{ dispatched: false }` in a full pass.
 */
export async function runTieredRoundRobinAllocation(input: {
  priorityTenants: readonly string[];
  standardTenants: readonly string[];
  maxSlots: number;
  priorityShare?: number;
  tryDispatchOne: (tenantId: string) => Promise<{
    dispatched: boolean;
    retryNext?: boolean | undefined;
    stopAll?: boolean | undefined;
  }>;
}): Promise<{
  totalDispatched: number;
  priorityDispatched: number;
  standardDispatched: number;
  globalStopped: boolean;
}> {
  const budget = Math.max(0, Math.floor(input.maxSlots));
  const share = input.priorityShare ?? DEFAULT_PRIORITY_TIER_SHARE;
  if (budget === 0 || (input.priorityTenants.length === 0 && input.standardTenants.length === 0)) {
    return {
      totalDispatched: 0,
      priorityDispatched: 0,
      standardDispatched: 0,
      globalStopped: false,
    };
  }

  let totalDispatched = 0;
  let priorityDispatched = 0;
  let standardDispatched = 0;
  let globalStopped = false;

  const schedulablePriority = [...input.priorityTenants];
  const schedulableStandard = [...input.standardTenants];

  const MAX_RETRIES_PER_TENANT = 25;
  const drainTier = async (
    tierQueue: string[],
    tierMaxDispatches: number,
    onDispatched: () => void,
  ): Promise<void> => {
    let tierCount = 0;
    let cursor = 0;
    const retriesByTenant = new Map<string, number>();
    while (
      tierQueue.length > 0 &&
      tierCount < tierMaxDispatches &&
      totalDispatched < budget &&
      !globalStopped
    ) {
      if (cursor >= tierQueue.length) cursor = 0;
      const tenantId = tierQueue[cursor]!;
      const res = await input.tryDispatchOne(tenantId);
      if (res.stopAll === true) {
        globalStopped = true;
        break;
      }
      if (res.dispatched) {
        retriesByTenant.delete(tenantId);
        tierCount += 1;
        totalDispatched += 1;
        onDispatched();
        cursor = (cursor + 1) % tierQueue.length;
      } else if (res.retryNext === true) {
        const nextRetries = (retriesByTenant.get(tenantId) ?? 0) + 1;
        retriesByTenant.set(tenantId, nextRetries);
        if (nextRetries >= MAX_RETRIES_PER_TENANT) {
          tierQueue.splice(cursor, 1);
        } else {
          cursor = (cursor + 1) % tierQueue.length;
        }
      } else {
        tierQueue.splice(cursor, 1);
      }
    }
  };

  let priorityQuota = 0;
  if (schedulablePriority.length > 0 && schedulableStandard.length > 0) {
    priorityQuota = Math.max(1, Math.min(budget, Math.ceil(budget * share)));
  } else if (schedulablePriority.length > 0) {
    priorityQuota = budget;
  }

  // Pass 1: Serve priority tier (Business / Enterprise) up to its reserved share (rotating 1 slot/tenant).
  await drainTier(schedulablePriority, priorityQuota, () => {
    priorityDispatched += 1;
  });

  // Pass 2: Serve standard tier (Trial / Open Source / Pro) with remaining budget + unused priority spillover.
  await drainTier(schedulableStandard, budget - totalDispatched, () => {
    standardDispatched += 1;
  });

  // Pass 3: Spill any unused standard capacity back to remaining priority-tier tenants.
  if (!globalStopped && totalDispatched < budget && schedulablePriority.length > 0) {
    await drainTier(schedulablePriority, budget - totalDispatched, () => {
      priorityDispatched += 1;
    });
  }

  return { totalDispatched, priorityDispatched, standardDispatched, globalStopped };
}

/** Estimates normalized review units required by a queued/dispatched workflow job. */
export function estimatedUnitsForJob(
  job: Pick<WorkflowInput, "requested" | "conversationOnly">,
): number {
  if (
    job.conversationOnly === true ||
    job.requested === "explain" ||
    job.requested === "replies" ||
    job.requested === "verify_plan"
  ) {
    return LIGHTWEIGHT_ESTIMATED_UNITS;
  }
  return DEFAULT_ESTIMATED_UNITS;
}

function formatDurationMinutes(deltaMs: number): string {
  const seconds = Math.max(0, Math.round(deltaMs / 1000));
  if (seconds < 60) return "< 1m";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `~${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes === 0 ? `~${hours}h` : `~${hours}h ${remMinutes}m`;
}

function formatUtcClock(at: Date): string {
  return `${at.toISOString().slice(11, 16)} UTC`;
}

/**
 * Formats a concise, live GitHub check-run title and Markdown summary showing queue lane,
 * 1-based queue position, and estimated start time.
 */
export function formatQueueCheckRun(input: {
  lane: PriorityLane;
  position: number;
  queueLength: number;
  estimatedStartAt: Date;
  reason?: PoolDeferralReason | undefined;
  now?: Date;
}): { title: string; summary: string } {
  const now = input.now ?? new Date();
  const laneLabel = PRIORITY_LANE_LABELS[input.lane];
  const waitText = formatDurationMinutes(input.estimatedStartAt.getTime() - now.getTime());
  const clockText = formatUtcClock(input.estimatedStartAt);
  const title = `Queued — Lane ${input.lane} (${laneLabel}), #${input.position} of ${input.queueLength}, est. start ${waitText} (${clockText})`;
  const reasonLine =
    input.reason === undefined ? "" : `\n- **Status:** ${REASON_TEXT[input.reason]}`;
  const summary = [
    `This pull request review is queued in the Cloud pooled priority queue and will start automatically in strict lane order.`,
    ``,
    `- **Priority lane:** Lane ${input.lane} (${laneLabel})`,
    `- **Queue position:** #${input.position} of ${input.queueLength}`,
    `- **Estimated start:** ${waitText} (${input.estimatedStartAt.toISOString()})${reasonLine}`,
    ``,
    `Queue position and ETA refresh automatically every minute. Priority lanes: 1. Human \`@lgtmoose\` commands, 2. First PR reviews, 3. Re-reviews, 4. Bot PRs.`,
  ].join("\n");
  return { title, summary };
}

function executionNameFromPayload(payload: WorkflowInput, nameFallback?: string): string {
  if (typeof nameFallback === "string" && nameFallback.length > 0) return nameFallback;
  return `${payload.repo.toLowerCase().replace("/", "_")}-${payload.prNumber}-${payload.headSha?.slice(0, 12) ?? payload.deliveryId}`;
}

/** Postgres-backed `PriorityQueuePort` wired into `DispatchDeps` in multi-tenant Cloud mode. */
export function drizzlePriorityQueuePort(
  db: Db,
  options: {
    now?: () => Date;
    maxGlobalConcurrentRuns?: number;
    onQueued?: (event: {
      tenantId: string;
      entryId: string;
      installationId: number;
      repo: string;
      prNumber: number;
      headSha: string;
      lane: PriorityLane;
      position: number;
      queueLength: number;
      estimatedStartAt: Date;
      reason: PoolDeferralReason;
      superseded: PriorityQueueRow[];
    }) => Promise<void>;
    onCanceled?: (canceled: readonly PriorityQueueRow[], reason: string) => Promise<void>;
    log?: (message: string, fields?: Record<string, unknown>) => void;
  } = {},
): PriorityQueuePort {
  const clock = options.now ?? (() => new Date());
  const globalCap = options.maxGlobalConcurrentRuns ?? readGlobalMaxConcurrentRuns();
  return {
    async tryAcquireOrEnqueue(input) {
      const now = clock();
      const { tenantId, job, name } = input;
      const requested = job.requested ?? input.carried?.command?.kind;
      const hasInitialReview = await prHasInitialCompletedReview(
        db,
        tenantId,
        job.repo,
        job.prNumber,
      );
      const lane = classifyPriorityLane({
        kind: job.kind,
        requested,
        actor: job.actor,
        botActor: job.botActor,
        hasInitialReview,
      });
      const units = estimatedUnitsForJob(job);

      const attempt = await tryAcquirePoolDispatchSlot(db, {
        tenantId,
        repo: job.repo,
        actor: job.actor,
        units,
        now,
        maxGlobalConcurrentRuns: globalCap,
      });
      if (attempt.acquired) {
        if (options.log !== undefined) {
          emitQueueWaitMetric(options.log, {
            tenantId,
            repo: job.repo,
            prNumber: job.prNumber,
            lane,
            waitMs: 0,
            now,
          });
        }
        return {
          admitted: true,
          reservedUnits: attempt.reservedUnits,
          overageReservedUnits: attempt.overageReservedUnits,
          billingPeriod: attempt.snapshot.billingPeriod,
          lane,
        };
      }

      const queuedResult = await enqueuePriorityReview(db, {
        tenantId,
        installationId: job.installationId,
        repo: job.repo,
        prNumber: job.prNumber,
        headSha: job.headSha,
        actor: job.actor,
        botActor: job.botActor === true,
        deliveryId: job.deliveryId,
        lane,
        conversationOnly: job.conversationOnly === true,
        beside: input.beside === true,
        estimatedUnits: units,
        jobPayload: {
          ...job,
          __executionName: name,
          __eventAt: input.eventAt.toISOString(),
          ...(input.replaced === undefined ? {} : { __replaced: input.replaced }),
        },
        reason: attempt.reason,
        now,
      });

      options.log?.("review deferred into 4-lane priority queue", {
        tenantId,
        repo: job.repo,
        prNumber: job.prNumber,
        headSha: job.headSha,
        lane,
        position: queuedResult.queued.position,
        queueLength: queuedResult.queued.queueLength,
        estimatedStartAt: queuedResult.queued.estimatedStartAt.toISOString(),
        reason: attempt.reason,
      });

      if (options.onQueued !== undefined) {
        await options
          .onQueued({
            tenantId,
            entryId: queuedResult.queued.entry.id,
            installationId: job.installationId,
            repo: job.repo,
            prNumber: job.prNumber,
            headSha: job.headSha,
            lane,
            position: queuedResult.queued.position,
            queueLength: queuedResult.queued.queueLength,
            estimatedStartAt: queuedResult.queued.estimatedStartAt,
            reason: attempt.reason,
            superseded: queuedResult.superseded,
          })
          .catch((error: unknown) => {
            options.log?.("queued check-run notify hook failed", {
              tenantId,
              entryId: queuedResult.queued.entry.id,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }

      return {
        admitted: false,
        queueId: queuedResult.queued.entry.id,
        lane,
        position: queuedResult.queued.position,
        queueLength: queuedResult.queued.queueLength,
        estimatedStartAt: queuedResult.queued.estimatedStartAt,
        reason: attempt.reason,
        superseded: queuedResult.superseded,
      };
    },

    async releaseReservation(input) {
      const now = clock();
      if (input.executionArn !== undefined) {
        const settled = await settleExecutionPoolReservation(db, {
          tenantId: input.tenantId,
          executionArn: input.executionArn,
          actualUnits: 0,
          now,
        });
        if (settled) return;
      }
      await releasePoolUnits(db, {
        tenantId: input.tenantId,
        reservedUnits: input.reservedUnits,
        ...(input.overageReservedUnits === undefined
          ? {}
          : { overageReservedUnits: input.overageReservedUnits }),
        now,
        ...(input.billingPeriod === undefined ? {} : { billingPeriod: input.billingPeriod }),
      });
    },

    async cancelForPr(input) {
      const canceled = await cancelQueuedReviewsForPr(db, {
        tenantId: input.tenantId,
        repo: input.repo,
        prNumber: input.prNumber,
        reason: input.reason,
        ...(input.keepHeadSha === undefined ? {} : { keepHeadSha: input.keepHeadSha }),
        ...(input.ids === undefined ? {} : { ids: input.ids }),
        ...(input.keepStronger === undefined
          ? {}
          : { keepStronger: { ...input.keepStronger, job: { ...input.keepStronger.job } } }),
        now: clock(),
      });
      if (canceled.length > 0 && options.onCanceled !== undefined) {
        await options.onCanceled(canceled, input.reason).catch(() => undefined);
      }
      return canceled;
    },

    async queuedForPr(input) {
      const jobs: QueuedJob[] = [];
      const held: QueuedEntry[] = [];
      const checks: QueuedEntry[] = [];
      const since = new Date(clock().getTime() - TAKEN_MS);
      const taken = input.taken && { headSha: input.taken.headSha, since };
      const rows = await listQueuedForPr(db, { ...input, taken });
      for (const { id, headSha, actor, jobPayload, status } of rows) {
        const { workflowInput, executionName, replaced } = parseStoredPayload(jobPayload);
        if (status === "dispatched" && (await input.taken?.started(executionName))) continue;
        const job: QueuedJob = { ...workflowInput, headSha };
        const { tenantId } = input;
        if (
          replaced !== undefined &&
          !(await othersAtLimit(db, tenantId, replaced, input.actor, clock()))
        ) {
          job.replaced = replaced;
        }
        const others =
          carriedOf(job).command !== undefined && actor.toLowerCase() !== input.actor.toLowerCase();
        const asker = {
          tenantId: input.tenantId,
          actor,
          units: estimatedUnitsForJob(job),
          now: clock(),
        };
        const atLimit = others && (await personAtDailyLimit(db, asker));
        if (atLimit && job.claimsOnly !== true) held.push({ id, job });
        else {
          // Someone else's job doesn't take the command on: one for another commit cancels the entry,
          // one for its own, which was reviewed, leaves it queued.
          if (atLimit) delete job.requested;
          jobs.push(job);
          if (job.kind === "pr_checks") checks.push({ id, job });
        }
      }
      return { jobs, held, checks };
    },
  };
}

export interface RefreshQueueDeps {
  db: Db;
  executions: Pick<Executions, "arnOf" | "start" | "status">;
  storeForTenant(tenantId: string): Pick<DispatchStore, "record" | "carry" | "markStopped">;
  /** `signal` stops the poster's requests once aborted. */
  posterForInstallation(
    installationId: number,
    signal?: AbortSignal,
  ): Promise<Pick<Poster, "upsertQueuedCheckRun" | "closeCheckRun">>;
  /** Reads `gate.check_run` at the PR's base. Without it, a closed check run never passes. */
  readerForInstallation?(
    installationId: number,
    signal?: AbortSignal,
  ): Promise<Pick<PullReader, "pull" | "fileAt">>;
  now?: () => Date;
  log(message: string, fields?: Record<string, unknown>): void;
  refreshIntervalMs?: number;
  dequeueUpdateMs?: number;
  maxToDrain?: number;
  maxGlobalConcurrentRuns?: number;
  priorityTierShare?: number;
}

export interface RefreshQueueCounts {
  tenantsChecked: number;
  drained: number;
  checkRunsRefreshed: number;
  errors: number;
  priorityDispatched?: number;
  standardDispatched?: number;
  globalConcurrencyInUse?: number;
  queueDepth?: number;
}

/** Whether the `review` that `actor`'s job replaced is someone else's, at their daily limit. */
async function othersAtLimit(
  db: Db,
  tenantId: string,
  replaced: { actor: string },
  actor: string,
  now: Date,
): Promise<boolean> {
  if (replaced.actor.toLowerCase() === actor.toLowerCase()) return false;
  const asker = { tenantId, actor: replaced.actor, units: DEFAULT_ESTIMATED_UNITS, now };
  return personAtDailyLimit(db, asker);
}

function parseStoredPayload(raw: Record<string, unknown>): {
  workflowInput: WorkflowInput;
  executionName: string;
  eventAt: Date;
  replaced: Carried["command"];
} {
  const { __executionName, __eventAt, __replaced, ...rest } = raw;
  const workflowInput = rest as unknown as WorkflowInput;
  const executionName = executionNameFromPayload(
    workflowInput,
    typeof __executionName === "string" ? __executionName : undefined,
  );
  const eventAt =
    typeof __eventAt === "string" && !Number.isNaN(Date.parse(__eventAt))
      ? new Date(__eventAt)
      : new Date();
  const replaced = carriedSchema.shape.command.safeParse(__replaced).data;
  return { workflowInput, executionName, eventAt, replaced };
}

/**
 * Cancels the queued reviews of repositories turned off since (NIC-2516), before the pass closes
 * canceled ones' check runs. When that fails, the drain still skips them.
 */
async function cancelTurnedOff(deps: RefreshQueueDeps, tenantId: string, now: Date): Promise<void> {
  try {
    for (const row of await cancelQueuedOfTurnedOffRepositories(deps.db, tenantId, now)) {
      deps.log("queued review canceled: its repository is turned off", {
        tenantId,
        entryId: row.id,
        repo: row.repo,
        prNumber: row.prNumber,
      });
    }
  } catch (error) {
    deps.log("queued reviews of turned-off repositories not canceled", {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Closes the check runs canceled entries left, as `endCheckRun` closes any the queue left: never
 * passing on code nobody reviewed (NIC-2090). One that can't be closed now, the next pass closes.
 */
async function closeCanceledCheckRunsForTenant(
  deps: RefreshQueueDeps,
  tenantId: string,
  now: Date,
): Promise<void> {
  const signal = AbortSignal.timeout(deps.dequeueUpdateMs ?? DEQUEUE_UPDATE_MS);
  // Not every request stops at the signal: the installation token's doesn't.
  const timedOut = new Promise<false>((resolve) => {
    signal.addEventListener("abort", () => resolve(false), { once: true });
  });
  const closedRows: PriorityQueueRow[] = [];
  for (const row of await listCanceledToClose(deps.db, tenantId, now)) {
    if (signal.aborted) break;
    const { installationId, repo, prNumber: pull, headSha } = row;
    const baseChanged = row.jobPayload.baseChanged === true;
    const left = async () => ({
      installationId,
      repo,
      pull,
      headSha,
      ...(baseChanged ? { baseChanged } : {}),
    });
    // It never had an execution: this only names it in the log.
    const ended = { executionArn: `queue-entry:${row.id}` };
    const closing = closeQueued(deps, left, ended, "canceled", signal);
    if (await Promise.race([closing, timedOut])) closedRows.push(row);
  }
  if (closedRows.length === 0) return;

  await withTenant(deps.db, tenantId, async (tx) => {
    for (const row of closedRows) {
      const reason = row.canceledReason ?? "canceled";
      await tx
        .update(priorityReviewQueue)
        .set({ canceledReason: `${reason} [check-closed]`, updatedAt: now })
        .where(eq(priorityReviewQueue.id, row.id));
    }
  }).catch(() => undefined);
}

/**
 * The entry's stored check run, to update without looking it up. None once a review of the commit
 * was dispatched, on any PR (NIC-2091): its run may have taken the check run over and decided it,
 * so the poster looks for one that still has the queue's ID, and creates one when there's none.
 */
async function storedCheckRun(
  deps: RefreshQueueDeps,
  tenantId: string,
  entry: PriorityQueueRow,
): Promise<number | null> {
  if (entry.checkRunId === null) return null;
  const { executionArn, repo, headSha } = dispatchedExecutions;
  const dispatched = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({ executionArn })
      .from(dispatchedExecutions)
      .where(
        and(
          eq(dispatchedExecutions.tenantId, tenantId),
          eq(repo, entry.repo),
          eq(headSha, entry.headSha),
        ),
      )
      .limit(1),
  ).catch(() => undefined);
  return dispatched?.length === 0 ? entry.checkRunId : null;
}

/**
 * Shows a dequeued entry's check run in progress, within `dequeueUpdateMs` in all. Past that it
 * throws, and sends no more: GitHub may still act on a request it already has, which the run's own
 * end then puts right (`headLeftByQueue`).
 */
async function showDequeued(deps: RefreshQueueDeps, entry: PriorityQueueRow): Promise<void> {
  const signal = AbortSignal.timeout(deps.dequeueUpdateMs ?? DEQUEUE_UPDATE_MS);
  const timedOut = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
  });
  const update = async () => {
    const poster = await deps.posterForInstallation(entry.installationId, signal);
    await poster.upsertQueuedCheckRun(splitPull(entry.repo, entry.prNumber), {
      headSha: entry.headSha,
      ...(entry.checkRunId === null ? {} : { existingId: entry.checkRunId }),
      status: "in_progress",
      title: "Review starting — dequeued from priority queue",
      summary: `Dequeued from Lane ${entry.lane} (${PRIORITY_LANE_LABELS[entry.lane as PriorityLane] ?? "Pool"}); review execution starting.`,
    });
  };
  await Promise.race([update(), timedOut]);
}

/** Closes a dequeued entry's check run when its execution didn't start: no run will. */
async function closeNotStarted(deps: RefreshQueueDeps, tenantId: string, executionArn: string) {
  // A start that threw may have started it all the same: that run closes it.
  const status = await deps.executions.status(executionArn).catch(() => "RUNNING");
  if (status === "RUNNING") return;
  const left = (ended: EndedRun) => headLeftByQueue(deps.db, tenantId, ended);
  await closeQueued(deps, left, { executionArn }, "failed");
}

/**
 * Closes the queue's check run on a head no run will close it on (`endCheckRun`).
 */
function closeQueued(
  deps: RefreshQueueDeps,
  headLeft: NonNullable<RunStore["headLeftByQueue"]>,
  ended: EndedRun,
  end: CheckRunEnd,
  signal?: AbortSignal,
): Promise<boolean> {
  const parts = {
    ...deps,
    store: { getText: async () => undefined },
    runs: { headLeftByQueue: headLeft },
    async github(installationId: number) {
      const poster = await deps.posterForInstallation(installationId, signal);
      const reader = await deps.readerForInstallation?.(installationId, signal);
      return { poster: () => poster, ...(reader === undefined ? {} : { reader }) };
    },
  };
  return endCheckRun(parts, ended, end);
}

async function dispatchDrainedEntry(
  deps: RefreshQueueDeps,
  tenantId: string,
  item: { entry: PriorityQueueRow; reservedUnits: number; overageReservedUnits: number },
  billingPeriod: string,
  now: Date,
): Promise<{ dispatched: boolean; errors: number }> {
  const store = deps.storeForTenant(tenantId);
  const { reservedUnits, overageReservedUnits } = item;
  // Read before this execution is recorded: only another one's run can have the check run.
  const entry = { ...item.entry, checkRunId: await storedCheckRun(deps, tenantId, item.entry) };
  const { workflowInput, executionName, eventAt, replaced } = parseStoredPayload(entry.jobPayload);
  const executionArn = deps.executions.arnOf(executionName);
  /** Records the `review` it replaced with its run (NIC-2444). False when that failed. */
  const carryReplaced = async (): Promise<boolean> => {
    if (replaced === undefined) return true;
    try {
      if (!(await othersAtLimit(deps.db, tenantId, replaced, entry.actor, now))) {
        await store.carry(executionArn, { command: replaced, labels: [] });
      }
      return true;
    } catch (error) {
      deps.log("replaced review not recorded with its run", {
        tenantId,
        entryId: entry.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };
  let recorded = false;
  try {
    await store.record(entry.repo, entry.prNumber, {
      executionArn,
      headSha: entry.headSha,
      eventAt,
      poolReservedUnits: reservedUnits,
      poolOverageUnits: overageReservedUnits,
      poolBillingPeriod: billingPeriod,
      ...recordedRequest(workflowInput),
    });
    recorded = true;
    // Before the start: until then, a push reads it from the entry (`queuedForPr`).
    const carried = await carryReplaced();
    // Before the start (NIC-1760): after it, this could undo the run's takeover of the check run,
    // or open it again once the run closed it. A failure doesn't keep the review from starting.
    try {
      await showDequeued(deps, entry);
    } catch (error) {
      deps.log("dequeued check run not updated", {
        tenantId,
        entryId: entry.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const started = await deps.executions.start(executionName, workflowInput);
    if (!carried) await carryReplaced();
    if (!started.started) {
      const running =
        (await deps.executions.status(executionArn).catch(() => undefined)) === "RUNNING";
      if (running) {
        await releasePoolUnits(deps.db, {
          tenantId,
          reservedUnits,
          overageReservedUnits,
          billingPeriod,
          now,
        }).catch(() => undefined);
      } else {
        const settled = await settleExecutionPoolReservation(deps.db, {
          tenantId,
          executionArn,
          actualUnits: 0,
          now,
        }).catch(() => false);
        if (!settled) {
          await releasePoolUnits(deps.db, {
            tenantId,
            reservedUnits,
            overageReservedUnits,
            billingPeriod,
            now,
          }).catch(() => undefined);
        }
        await store.markStopped(executionArn).catch(() => undefined);
        await closeNotStarted(deps, tenantId, executionArn);
      }
      return { dispatched: false, errors: 0 };
    }

    const waitMs = Math.max(0, now.getTime() - entry.enqueuedAt.getTime());
    emitQueueWaitMetric((message, fields) => deps.log(message, fields), {
      tenantId,
      repo: entry.repo,
      prNumber: entry.prNumber,
      lane: entry.lane,
      waitMs,
      now,
    });
    return { dispatched: true, errors: 0 };
  } catch (error) {
    const settled = recorded
      ? await settleExecutionPoolReservation(deps.db, {
          tenantId,
          executionArn,
          actualUnits: 0,
          now,
        }).catch(() => false)
      : false;
    if (!settled) {
      await releasePoolUnits(deps.db, {
        tenantId,
        reservedUnits,
        overageReservedUnits,
        billingPeriod,
        now,
      }).catch(() => undefined);
    }
    if (recorded) {
      await store.markStopped(executionArn).catch(() => undefined);
      await closeNotStarted(deps, tenantId, executionArn);
    }
    deps.log("failed to dispatch dequeued priority item", {
      tenantId,
      entryId: entry.id,
      repo: entry.repo,
      prNumber: entry.prNumber,
      error: error instanceof Error ? error.message : String(error),
    });
    return { dispatched: false, errors: 1 };
  }
}

async function refreshTenantCheckRunEtas(
  deps: RefreshQueueDeps,
  tenantId: string,
  remaining: Awaited<ReturnType<typeof listQueuedPriorityEntries>>,
  blockedReason: PoolDeferralReason | undefined,
  now: Date,
  refreshIntervalMs: number,
): Promise<{ refreshed: number; errors: number }> {
  let refreshed = 0;
  let errors = 0;
  for (const item of remaining) {
    const lane = (
      item.entry.lane >= 1 && item.entry.lane <= 4 ? item.entry.lane : 3
    ) as PriorityLane;
    const formatted = formatQueueCheckRun({
      lane,
      position: item.position,
      queueLength: item.queueLength,
      estimatedStartAt: item.estimatedStartAt,
      reason: blockedReason,
      now,
    });
    const lastUpdatedMs = item.entry.lastEtaUpdatedAt?.getTime() ?? 0;
    const needsRefresh =
      item.entry.checkRunId === null ||
      item.entry.checkRunTitle !== formatted.title ||
      now.getTime() - lastUpdatedMs >= refreshIntervalMs;
    if (!needsRefresh) continue;

    try {
      const poster = await deps.posterForInstallation(item.entry.installationId);
      const pull = splitPull(item.entry.repo, item.entry.prNumber);
      const existingId = await storedCheckRun(deps, tenantId, item.entry);
      const checkRunId = await poster.upsertQueuedCheckRun(pull, {
        headSha: item.entry.headSha,
        ...(existingId === null ? {} : { existingId }),
        status: "queued",
        title: formatted.title,
        summary: formatted.summary,
      });
      await updateQueuedCheckRunMetadata(deps.db, {
        tenantId,
        entryId: item.entry.id,
        ...(checkRunId === undefined ? {} : { checkRunId }),
        checkRunTitle: formatted.title,
        estimatedStartAt: item.estimatedStartAt,
        lastEtaUpdatedAt: now,
      });
      refreshed += 1;
    } catch (error) {
      errors += 1;
      deps.log("failed to refresh queued check-run ETA", {
        tenantId,
        entryId: item.entry.id,
        repo: item.entry.repo,
        prNumber: item.entry.prNumber,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { refreshed, errors };
}

/**
 * Drains admitted items from `priority_review_queue` in strict lane/FIFO order (`lane ASC, seq ASC`),
 * starts their Step Functions executions, transitions dequeued check runs to `in_progress`, and
 * refreshes queued PR check runs' position & ETA on GitHub at least once per minute.
 */
export async function refreshAndDrainTenantQueue(
  deps: RefreshQueueDeps,
  tenantId: string,
): Promise<Omit<RefreshQueueCounts, "tenantsChecked">> {
  const now = (deps.now ?? (() => new Date()))();
  const refreshIntervalMs = deps.refreshIntervalMs ?? DEFAULT_ETA_REFRESH_INTERVAL_MS;
  const globalCap = deps.maxGlobalConcurrentRuns ?? readGlobalMaxConcurrentRuns();
  const counts = { drained: 0, checkRunsRefreshed: 0, errors: 0 };

  await cancelTurnedOff(deps, tenantId, now);
  await closeCanceledCheckRunsForTenant(deps, tenantId, now).catch(() => undefined);

  const drained = await drainPriorityQueue(deps.db, {
    tenantId,
    limit: deps.maxToDrain ?? 20,
    maxGlobalConcurrentRuns: globalCap,
    now,
  });

  const billingPeriod = getBillingPeriodKey(now);
  for (const item of drained.dispatched) {
    const res = await dispatchDrainedEntry(deps, tenantId, item, billingPeriod, now);
    if (res.dispatched) counts.drained += 1;
    counts.errors += res.errors;
  }

  const etaResult = await refreshTenantCheckRunEtas(
    deps,
    tenantId,
    drained.remaining,
    drained.blockedReason,
    now,
    refreshIntervalMs,
  );
  counts.checkRunsRefreshed += etaResult.refreshed;
  counts.errors += etaResult.errors;

  return counts;
}

/**
 * Multi-tenant cross-tenant round-robin scheduler pass (`NIC-1060`).
 *
 * - Partitions waiting tenants into priority tier (`business`, `enterprise`) and standard tier
 *   (`trial`, `open_source`, `pro`), reserving a minimum priority-lane share (default 40%) with
 *   automatic bidirectional spillover so available slots never sit idle.
 * - Enforces both per-tenant `maxConcurrentRuns` and global `CLOUD_MAX_GLOBAL_CONCURRENT_RUNS`
 *   (default `128`), queuing overflow cleanly as `"global_capacity"`.
 * - Emits CloudWatch EMF telemetry (`TenantQueueWaitMs`, `GlobalConcurrencyInUse`, `QueueDepth`).
 */
export async function refreshAndDrainAllTenants(
  deps: RefreshQueueDeps,
  targetTenantId?: string,
): Promise<RefreshQueueCounts> {
  const now = (deps.now ?? (() => new Date()))();
  const refreshIntervalMs = deps.refreshIntervalMs ?? DEFAULT_ETA_REFRESH_INTERVAL_MS;
  const globalCap = deps.maxGlobalConcurrentRuns ?? readGlobalMaxConcurrentRuns();
  const billingPeriod = getBillingPeriodKey(now);
  const total: RefreshQueueCounts = {
    tenantsChecked: 0,
    drained: 0,
    checkRunsRefreshed: 0,
    errors: 0,
    priorityDispatched: 0,
    standardDispatched: 0,
    globalConcurrencyInUse: 0,
    queueDepth: 0,
  };

  const activeTenants: { tenantId: string; plan: TenantPlan }[] =
    await listActiveInstallationTenants(deps.db).then((rows) =>
      rows.map((r) => ({ tenantId: r.tenantId, plan: r.plan })),
    );
  const planByTenant = new Map(activeTenants.map((r) => [r.tenantId, r.plan] as const));

  const candidateIds =
    targetTenantId !== undefined
      ? [targetTenantId]
      : activeTenants.map((tenant) => tenant.tenantId);

  const pendingTenants: { tenantId: string; plan: TenantPlan }[] = [];
  for (const tenantId of candidateIds) {
    try {
      if (
        targetTenantId === undefined &&
        !(await hasPendingPriorityQueueWork(deps.db, tenantId, now))
      ) {
        continue;
      }
      pendingTenants.push({ tenantId, plan: planByTenant.get(tenantId) ?? "pro" });
    } catch (error) {
      total.errors += 1;
      deps.log("tenant pending-work check failed", {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  total.tenantsChecked = pendingTenants.length;
  let currentGlobalActive = await countGlobalActiveRuns(deps.db, now).catch(() => 0);

  for (const { tenantId } of pendingTenants) {
    await cancelTurnedOff(deps, tenantId, now);
    await closeCanceledCheckRunsForTenant(deps, tenantId, now).catch(() => undefined);
  }

  const priorityTenants = pendingTenants
    .filter((t) => isPriorityTierPlan(t.plan))
    .map((t) => t.tenantId);
  const standardTenants = pendingTenants
    .filter((t) => !isPriorityTierPlan(t.plan))
    .map((t) => t.tenantId);

  const remainingGlobal = Math.max(0, globalCap - currentGlobalActive);
  const tickBudget =
    deps.maxToDrain === undefined ? remainingGlobal : Math.min(remainingGlobal, deps.maxToDrain);
  const lastBlockedReason = new Map<string, PoolDeferralReason>();

  const allocation = await runTieredRoundRobinAllocation({
    priorityTenants,
    standardTenants,
    maxSlots: tickBudget,
    ...(deps.priorityTierShare === undefined ? {} : { priorityShare: deps.priorityTierShare }),
    async tryDispatchOne(tenantId) {
      if (currentGlobalActive >= globalCap) {
        lastBlockedReason.set(tenantId, "global_capacity");
        return { dispatched: false, stopAll: true };
      }
      try {
        const one = await drainPriorityQueue(deps.db, {
          tenantId,
          limit: 1,
          now,
          globalActiveRuns: currentGlobalActive,
          maxGlobalConcurrentRuns: globalCap,
          skipEtaSnapshot: true,
        });
        if (one.blockedReason !== undefined) {
          lastBlockedReason.set(tenantId, one.blockedReason);
        }
        const item = one.dispatched[0];
        if (item === undefined) {
          return { dispatched: false, stopAll: one.blockedReason === "global_capacity" };
        }
        const res = await dispatchDrainedEntry(deps, tenantId, item, billingPeriod, now);
        total.errors += res.errors;
        if (!res.dispatched) {
          return { dispatched: false, retryNext: res.errors === 0 };
        }
        currentGlobalActive += 1;
        total.drained += 1;
        return { dispatched: true };
      } catch (error) {
        total.errors += 1;
        deps.log("tenant priority queue round-robin turn failed", {
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        });
        return { dispatched: false };
      }
    },
  });

  total.priorityDispatched = allocation.priorityDispatched;
  total.standardDispatched = allocation.standardDispatched;
  total.globalConcurrencyInUse = currentGlobalActive;

  let queueDepth = 0;
  for (const { tenantId } of pendingTenants) {
    try {
      const reason =
        lastBlockedReason.get(tenantId) ??
        (allocation.globalStopped || currentGlobalActive >= globalCap
          ? "global_capacity"
          : undefined);
      const remaining = await listQueuedPriorityEntries(deps.db, tenantId, now, reason);
      queueDepth += remaining.length;
      const etaResult = await refreshTenantCheckRunEtas(
        deps,
        tenantId,
        remaining,
        reason,
        now,
        refreshIntervalMs,
      );
      total.checkRunsRefreshed += etaResult.refreshed;
      total.errors += etaResult.errors;
    } catch (error) {
      total.errors += 1;
      deps.log("tenant priority queue ETA refresh failed", {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  total.queueDepth = queueDepth;

  emitSchedulerTickMetrics((message, fields) => deps.log(message, fields), {
    globalConcurrencyInUse: currentGlobalActive,
    queueDepth,
    drainedCount: total.drained,
    priorityDispatched: allocation.priorityDispatched,
    standardDispatched: allocation.standardDispatched,
    now,
  });

  return total;
}

export const POOL_ETA_AVERAGE_RUN_SECONDS = DEFAULT_AVERAGE_RUN_SECONDS;
