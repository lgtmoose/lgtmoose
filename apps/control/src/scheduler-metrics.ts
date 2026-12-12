/**
 * CloudWatch Embedded Metric Format (EMF) emitters for the multi-tenant fair scheduler &
 * 5-minute p95 time-to-first-comment SLO (`NIC-1060`).
 *
 * Uses aggregate `Scope: "fair_scheduler"` dimensions so CloudWatch alarms remain cardinality-safe
 * while carrying structured diagnostic fields (`tenantId`, `runId`, etc.) in JSON logs without PII
 * or secret values.
 */

export const FAIR_SCHEDULER_NAMESPACE = "LGTMoose";
export const FAIR_SCHEDULER_SCOPE = "fair_scheduler";

export type SchedulerMetricEmitter = (message: string, fields?: Record<string, unknown>) => void;

export interface EmfMetricDescriptor {
  Name: string;
  Unit: "Milliseconds" | "Count";
}

function resolveTimestamp(at?: Date | number): number {
  if (at instanceof Date) {
    return Number.isFinite(at.getTime()) ? at.getTime() : Date.now();
  }
  if (typeof at === "number" && Number.isFinite(at)) {
    return at;
  }
  return Date.now();
}

function buildEmfPayload(
  timestamp: number,
  metrics: readonly EmfMetricDescriptor[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  return {
    _aws: {
      Timestamp: timestamp,
      CloudWatchMetrics: [
        {
          Namespace: FAIR_SCHEDULER_NAMESPACE,
          Dimensions: [["Scope"]],
          Metrics: metrics,
        },
      ],
    },
    Scope: FAIR_SCHEDULER_SCOPE,
    ...values,
  };
}

/** Emits `TenantQueueWaitMs` (0 ms when admitted immediately; elapsed queue wait when dequeued). */
export function emitQueueWaitMetric(
  emit: SchedulerMetricEmitter,
  input: {
    tenantId: string;
    repo: string;
    prNumber: number;
    lane: number;
    waitMs: number;
    now?: Date;
  },
): void {
  const waitMs = Math.max(0, Math.round(input.waitMs));
  emit(
    "scheduler queue wait metric",
    buildEmfPayload(
      resolveTimestamp(input.now),
      [{ Name: "TenantQueueWaitMs", Unit: "Milliseconds" }],
      {
        TenantQueueWaitMs: waitMs,
        tenantId: input.tenantId,
        repo: input.repo,
        prNumber: input.prNumber,
        lane: input.lane,
      },
    ),
  );
}

/** Emits `GlobalConcurrencyInUse` and `QueueDepth` for each cross-tenant fair-scheduler tick. */
export function emitSchedulerTickMetrics(
  emit: SchedulerMetricEmitter,
  input: {
    globalConcurrencyInUse: number;
    queueDepth: number;
    drainedCount: number;
    priorityDispatched: number;
    standardDispatched: number;
    now?: Date;
  },
): void {
  const globalConcurrencyInUse = Math.max(0, Math.round(input.globalConcurrencyInUse));
  const queueDepth = Math.max(0, Math.round(input.queueDepth));
  emit(
    "scheduler tick metrics",
    buildEmfPayload(
      resolveTimestamp(input.now),
      [
        { Name: "GlobalConcurrencyInUse", Unit: "Count" },
        { Name: "QueueDepth", Unit: "Count" },
      ],
      {
        GlobalConcurrencyInUse: globalConcurrencyInUse,
        QueueDepth: queueDepth,
        drainedCount: input.drainedCount,
        priorityDispatched: input.priorityDispatched,
        standardDispatched: input.standardDispatched,
      },
    ),
  );
}

/**
 * Emits `TenantRunDurationMs` and (when first review/comment lands on a PR) `TimeToFirstCommentMs`
 * feeding the multi-tenant 5-minute (300,000 ms) p95 SLO CloudWatch alarm.
 */
export function emitRunTimingMetrics(
  emit: SchedulerMetricEmitter,
  input: {
    tenantId: string;
    runId: string;
    runDurationMs: number;
    timeToFirstCommentMs?: number | undefined;
    now?: Date;
  },
): void {
  const runDurationMs = Math.max(0, Math.round(input.runDurationMs));
  const metrics: EmfMetricDescriptor[] = [{ Name: "TenantRunDurationMs", Unit: "Milliseconds" }];
  const extra: Record<string, unknown> = {
    TenantRunDurationMs: runDurationMs,
    tenantId: input.tenantId,
    runId: input.runId,
  };
  if (input.timeToFirstCommentMs !== undefined && Number.isFinite(input.timeToFirstCommentMs)) {
    const firstCommentMs = Math.max(0, Math.round(input.timeToFirstCommentMs));
    metrics.push({ Name: "TimeToFirstCommentMs", Unit: "Milliseconds" });
    extra.TimeToFirstCommentMs = firstCommentMs;
  }
  emit("scheduler run timing metric", buildEmfPayload(resolveTimestamp(input.now), metrics, extra));
}
