import { getBillingPeriodKey } from "@lgtmoose/config";
import { LIGHTWEIGHT_REVIEW_UNITS } from "@lgtmoose/core";
import {
  DEFAULT_AVERAGE_RUN_SECONDS,
  PRIORITY_LANE_LABELS,
  cancelQueuedReviewsForPr,
  classifyPriorityLane,
  drainPriorityQueue,
  enqueuePriorityReview,
  hasPendingPriorityQueueWork,
  listActiveInstallationTenants,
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
} from "@lgtmoose/db";
import type { Poster, PullRef } from "@lgtmoose/poster";
import { and, eq, isNotNull, isNull, notLike, or } from "drizzle-orm";
import type { DispatchStore, Executions, WorkflowInput } from "./dispatch.js";
import { carriedOf, asksFor, type Carried } from "./job.js";
import type { Db } from "./database.js";

function splitPull(repo: string, pull: number): PullRef {
  const [owner = "", name = ""] = repo.split("/");
  return { owner, repo: name, pull };
}

export const DEFAULT_ESTIMATED_UNITS = 1;
export const LIGHTWEIGHT_ESTIMATED_UNITS = LIGHTWEIGHT_REVIEW_UNITS.command;
export const DEFAULT_ETA_REFRESH_INTERVAL_MS = 45_000;

const REASON_TEXT: Readonly<Record<PoolDeferralReason, string>> = {
  burst_exhausted: "Daily working-day burst capacity is temporarily full.",
  concurrency_full: "Concurrent pooled review slots are currently full.",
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
  }): Promise<PriorityQueueRow[]>;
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
      });
      if (attempt.acquired) {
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
        estimatedUnits: units,
        jobPayload: {
          ...job,
          __executionName: name,
          __eventAt: input.eventAt.toISOString(),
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
        now: clock(),
      });
      if (canceled.length > 0 && options.onCanceled !== undefined) {
        await options.onCanceled(canceled, input.reason).catch(() => undefined);
      }
      return canceled;
    },
  };
}

export interface RefreshQueueDeps {
  db: Db;
  executions: Pick<Executions, "arnOf" | "start" | "status">;
  storeForTenant(tenantId: string): Pick<DispatchStore, "record" | "markStopped">;
  posterForInstallation(
    installationId: number,
  ): Promise<Pick<Poster, "upsertQueuedCheckRun" | "completeCheckRun">>;
  now?: () => Date;
  log(message: string, fields?: Record<string, unknown>): void;
  refreshIntervalMs?: number;
  maxToDrain?: number;
}

export interface RefreshQueueCounts {
  tenantsChecked: number;
  drained: number;
  checkRunsRefreshed: number;
  errors: number;
}

function parseStoredPayload(raw: Record<string, unknown>): {
  workflowInput: WorkflowInput;
  executionName: string;
  eventAt: Date;
} {
  const { __executionName, __eventAt, ...rest } = raw;
  const workflowInput = rest as unknown as WorkflowInput;
  const executionName = executionNameFromPayload(
    workflowInput,
    typeof __executionName === "string" ? __executionName : undefined,
  );
  const eventAt =
    typeof __eventAt === "string" && !Number.isNaN(Date.parse(__eventAt))
      ? new Date(__eventAt)
      : new Date();
  return { workflowInput, executionName, eventAt };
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
  const counts = { drained: 0, checkRunsRefreshed: 0, errors: 0 };

  // 1. Read unclosed canceled rows in a short read-only tx, then call GitHub outside any DB tx.
  const canceledRows = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select()
      .from(priorityReviewQueue)
      .where(
        and(
          eq(priorityReviewQueue.tenantId, tenantId),
          eq(priorityReviewQueue.status, "canceled"),
          isNotNull(priorityReviewQueue.checkRunId),
          or(
            isNull(priorityReviewQueue.canceledReason),
            notLike(priorityReviewQueue.canceledReason, "%[check-closed]"),
          ),
        ),
      ),
  ).catch(() => [] as PriorityQueueRow[]);

  if (canceledRows.length > 0) {
    const closedRows: PriorityQueueRow[] = [];
    for (const row of canceledRows) {
      const ok = await completeCanceledQueuedCheckRuns(
        [row],
        row.canceledReason ?? "canceled",
        (installationId) => deps.posterForInstallation(installationId),
      );
      if (ok) closedRows.push(row);
    }
    if (closedRows.length > 0) {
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
  }

  // 2. Drain eligible rows atomically from Postgres before calling Step Functions / GitHub.
  const drained = await drainPriorityQueue(deps.db, {
    tenantId,
    limit: deps.maxToDrain ?? 20,
    now,
  });

  const store = deps.storeForTenant(tenantId);
  const billingPeriod = getBillingPeriodKey(now);
  for (const { entry, reservedUnits, overageReservedUnits } of drained.dispatched) {
    const { workflowInput, executionName, eventAt } = parseStoredPayload(entry.jobPayload);
    const executionArn = deps.executions.arnOf(executionName);
    const request = carriedOf(workflowInput);
    let recorded = false;
    try {
      await store.record(entry.repo, entry.prNumber, {
        executionArn,
        headSha: entry.headSha,
        eventAt,
        poolReservedUnits: reservedUnits,
        poolOverageUnits: overageReservedUnits,
        poolBillingPeriod: billingPeriod,
        ...(asksFor(request) ? { request } : {}),
      });
      recorded = true;
      const started = await deps.executions.start(executionName, workflowInput);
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
        }
      } else {
        counts.drained += 1;
        const poster = await deps.posterForInstallation(entry.installationId);
        const pull = splitPull(entry.repo, entry.prNumber);
        await poster
          .upsertQueuedCheckRun(pull, {
            headSha: entry.headSha,
            ...(entry.checkRunId === null ? {} : { existingId: entry.checkRunId }),
            status: "in_progress",
            title: "Review starting — dequeued from priority queue",
            summary: `Dequeued from Lane ${entry.lane} (${PRIORITY_LANE_LABELS[entry.lane as PriorityLane] ?? "Pool"}); review execution started.`,
          })
          .catch(() => undefined);
      }
    } catch (error) {
      counts.errors += 1;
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
      }
      deps.log("failed to dispatch dequeued priority item", {
        tenantId,
        entryId: entry.id,
        repo: entry.repo,
        prNumber: entry.prNumber,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const item of drained.remaining) {
    const lane = (
      item.entry.lane >= 1 && item.entry.lane <= 4 ? item.entry.lane : 3
    ) as PriorityLane;
    const formatted = formatQueueCheckRun({
      lane,
      position: item.position,
      queueLength: item.queueLength,
      estimatedStartAt: item.estimatedStartAt,
      reason: drained.blockedReason,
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
      const checkRunId = await poster.upsertQueuedCheckRun(pull, {
        headSha: item.entry.headSha,
        ...(item.entry.checkRunId === null ? {} : { existingId: item.entry.checkRunId }),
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
      counts.checkRunsRefreshed += 1;
    } catch (error) {
      counts.errors += 1;
      deps.log("failed to refresh queued check-run ETA", {
        tenantId,
        entryId: item.entry.id,
        repo: item.entry.repo,
        prNumber: item.entry.prNumber,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return counts;
}

/** Completes canceled queued check runs (`skipped`) so closed/superseded commits don't stay queued. */
export async function completeCanceledQueuedCheckRuns(
  canceled: readonly PriorityQueueRow[],
  reason: string,
  posterForInstallation: (installationId: number) => Promise<Pick<Poster, "completeCheckRun">>,
): Promise<boolean> {
  let allSucceeded = true;
  for (const entry of canceled) {
    if (entry.checkRunId === null) continue;
    try {
      const poster = await posterForInstallation(entry.installationId);
      const pull = splitPull(entry.repo, entry.prNumber);
      await poster.completeCheckRun(pull, {
        headSha: entry.headSha,
        existingId: entry.checkRunId,
        conclusion: "skipped",
        title: "Removed from priority queue",
        summary: `This queued review was canceled (${reason}).`,
        annotations: [],
      });
    } catch {
      allSucceeded = false;
    }
  }
  return allSucceeded;
}

/**
 * Multi-tenant scheduled pass across active Cloud tenants (invoked every minute by
 * `QueueRefreshSchedule` and via `QueueRefreshTriggerQueue` on enqueue/cancel).
 * Uses a fast RLS-scoped pending-work check so idle tenants exit without full drain/GitHub calls.
 */
export async function refreshAndDrainAllTenants(
  deps: RefreshQueueDeps,
  targetTenantId?: string,
): Promise<RefreshQueueCounts> {
  const total: RefreshQueueCounts = {
    tenantsChecked: 0,
    drained: 0,
    checkRunsRefreshed: 0,
    errors: 0,
  };
  const tenantIds =
    targetTenantId !== undefined
      ? [targetTenantId]
      : (await listActiveInstallationTenants(deps.db)).map((tenant) => tenant.tenantId);

  for (const tenantId of tenantIds) {
    try {
      if (targetTenantId === undefined && !(await hasPendingPriorityQueueWork(deps.db, tenantId))) {
        continue;
      }
      total.tenantsChecked += 1;
      const part = await refreshAndDrainTenantQueue(deps, tenantId);
      total.drained += part.drained;
      total.checkRunsRefreshed += part.checkRunsRefreshed;
      total.errors += part.errors;
    } catch (error) {
      total.errors += 1;
      deps.log("tenant priority queue refresh failed", {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return total;
}

export const POOL_ETA_AVERAGE_RUN_SECONDS = DEFAULT_AVERAGE_RUN_SECONDS;
