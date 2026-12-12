import { getBillingPeriodKey, isBotLogin, normalizeContributorLogin } from "@lgtmoose/config";
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, notLike, or, sql } from "drizzle-orm";
import {
  DEFAULT_TENANT_ID,
  dispatchedExecutions,
  priorityReviewQueue,
  pullRequests,
  reviewRuns,
  tenantPoolAllowances,
  tenantPoolSubUsage,
  tenants,
} from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import type { TenantPlan } from "./tenants.js";
import type { Database } from "./usage.js";

const UNIT_SCALE = 10_000;
const STALE_DISPATCH_MS = 6 * 3600 * 1000;
export const DEFAULT_AVERAGE_RUN_SECONDS = 90;

export const PRIORITY_LANES = [1, 2, 3, 4] as const;
export type PriorityLane = (typeof PRIORITY_LANES)[number];

export type PriorityLaneLabel = "Human command" | "First PR review" | "Re-review" | "Bot PR";

export const PRIORITY_LANE_LABELS: Readonly<Record<PriorityLane, PriorityLaneLabel>> = {
  1: "Human command",
  2: "First PR review",
  3: "Re-review",
  4: "Bot PR",
};

export interface PoolAllowanceConfig {
  monthlyUnitsLimit: number;
  burstBucketCapacity: number;
  maxConcurrentRuns: number;
  perRepoDailyLimit?: number | undefined;
  perPersonDailyLimit?: number | undefined;
}

/**
 * Plan defaults for Cloud pooled org allowances & working-day burst buckets (`NIC-1565`).
 * `tenants.limits` can override any field per tenant.
 */
export const DEFAULT_POOL_ALLOWANCES: Readonly<Record<TenantPlan, PoolAllowanceConfig>> = {
  trial: {
    monthlyUnitsLimit: 50,
    burstBucketCapacity: 15,
    maxConcurrentRuns: 2,
    perRepoDailyLimit: 25,
    perPersonDailyLimit: 15,
  },
  open_source: {
    monthlyUnitsLimit: 100,
    burstBucketCapacity: 25,
    maxConcurrentRuns: 2,
    perRepoDailyLimit: 50,
    perPersonDailyLimit: 25,
  },
  pro: {
    monthlyUnitsLimit: 500,
    burstBucketCapacity: 100,
    maxConcurrentRuns: 4,
    perRepoDailyLimit: 150,
    perPersonDailyLimit: 75,
  },
  business: {
    monthlyUnitsLimit: 2500,
    burstBucketCapacity: 400,
    maxConcurrentRuns: 8,
    perRepoDailyLimit: 500,
    perPersonDailyLimit: 250,
  },
  enterprise: {
    monthlyUnitsLimit: 10_000,
    burstBucketCapacity: 1500,
    maxConcurrentRuns: 16,
  },
  self_hosted: {
    monthlyUnitsLimit: 1_000_000,
    burstBucketCapacity: 1_000_000,
    maxConcurrentRuns: 64,
  },
};

export type PoolDeferralReason =
  | "monthly_exhausted"
  | "burst_exhausted"
  | "concurrency_full"
  | "repo_daily_limit"
  | "person_daily_limit";

export type PriorityQueueRow = typeof priorityReviewQueue.$inferSelect;
export type TenantPoolAllowanceRow = typeof tenantPoolAllowances.$inferSelect;

export function roundUnits(units: number): number {
  if (!Number.isFinite(units) || units < 0) {
    throw new RangeError(`Pool units must be a finite non-negative number, got ${units}.`);
  }
  const rounded = Math.round(units * UNIT_SCALE) / UNIT_SCALE;
  return rounded === 0 ? 0 : rounded;
}

function validPositiveOrZero(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function validPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Resolves effective pooled org allowance, burst capacity, concurrency, and sub-limits. */
export function resolvePoolAllowanceConfig(
  plan: TenantPlan,
  limits: Readonly<Record<string, unknown>> = {},
): PoolAllowanceConfig {
  const base = DEFAULT_POOL_ALLOWANCES[plan];
  const monthlyUnitsLimit = validPositiveOrZero(limits.monthlyUnitsLimit) ?? base.monthlyUnitsLimit;
  const burstBucketCapacity =
    validPositiveOrZero(limits.burstBucketCapacity) ?? base.burstBucketCapacity;
  const maxConcurrentRuns = validPositiveInt(limits.maxConcurrentRuns) ?? base.maxConcurrentRuns;
  const perRepoDailyLimit = validPositiveOrZero(limits.perRepoDailyLimit) ?? base.perRepoDailyLimit;
  const perPersonDailyLimit =
    validPositiveOrZero(limits.perPersonDailyLimit) ?? base.perPersonDailyLimit;
  return {
    monthlyUnitsLimit,
    burstBucketCapacity,
    maxConcurrentRuns,
    ...(perRepoDailyLimit === undefined ? {} : { perRepoDailyLimit }),
    ...(perPersonDailyLimit === undefined ? {} : { perPersonDailyLimit }),
  };
}

/** Returns true for Monday–Friday in UTC (working days when daily burst capacity refills). */
export function isWorkingDayUtc(at: Date): boolean {
  const day = at.getUTCDay();
  return day >= 1 && day <= 5;
}

/** Formats `at` as UTC `YYYY-MM-DD`. */
export function utcDateString(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Returns `00:00:00Z` of the next UTC working day (Monday–Friday) strictly after `at`. */
export function nextWorkingDayStartUtc(at: Date): Date {
  const candidate = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1, 0, 0, 0, 0),
  );
  while (!isWorkingDayUtc(candidate)) {
    candidate.setUTCDate(candidate.getUTCDate() + 1);
  }
  return candidate;
}

/** Returns `00:00:00Z` of the first day of the next UTC calendar month. */
export function nextBillingPeriodStartUtc(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1, 0, 0, 0, 0));
}

/**
 * Classifies an inbound review event into strict 4-lane priority (`1` highest -> `4` lowest):
 * 1. Human `@lgtmoose` commands (`issue_comment`, `pull_request_review`, `pull_request_review_comment`, `requested`)
 * 2. First PR reviews (PR has not completed an initial review yet)
 * 3. Re-reviews / incremental pushes
 * 4. Bot PRs (`isBotLogin` / `botActor`)
 */
export function classifyPriorityLane(input: {
  kind: string;
  requested?: string | undefined;
  sourceEvent?: string | undefined;
  actor: string;
  botActor?: boolean | undefined;
  hasInitialReview: boolean;
}): PriorityLane {
  if (input.botActor === true || isBotLogin(input.actor)) {
    return 4;
  }
  if (
    input.requested !== undefined ||
    input.sourceEvent === "issue_comment" ||
    input.sourceEvent === "pull_request_review" ||
    input.sourceEvent === "pull_request_review_comment" ||
    input.kind === "comment" ||
    input.kind === "review" ||
    input.kind === "review_comment"
  ) {
    return 1;
  }
  return input.hasInitialReview ? 3 : 2;
}

export interface PoolAllowanceSnapshot {
  billingPeriod: string;
  monthlyUnitsLimit: number;
  monthlyUnitsUsed: number;
  monthlyUnitsReserved: number;
  monthlyRemaining: number;
  burstBucketCapacity: number;
  burstBucketAvailable: number;
  burstDay: string;
  maxConcurrentRuns: number;
  activeRuns: number;
  perRepoDailyLimit?: number;
  perPersonDailyLimit?: number;
}

export type AcquirePoolSlotResult =
  | {
      acquired: true;
      reservedUnits: number;
      snapshot: PoolAllowanceSnapshot;
    }
  | {
      acquired: false;
      reason: PoolDeferralReason;
      snapshot: PoolAllowanceSnapshot;
    };

async function readAllowanceConfigInTx(
  tx: Database,
  tenantId: string,
): Promise<PoolAllowanceConfig> {
  const [tenantRow] = await tx
    .select({ plan: tenants.plan, limits: tenants.limits })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (tenantRow === undefined) {
    return DEFAULT_POOL_ALLOWANCES.pro;
  }
  return resolvePoolAllowanceConfig(tenantRow.plan, tenantRow.limits);
}

async function countActiveTenantRunsInTx(
  tx: Database,
  tenantId: string,
  now: Date,
): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_DISPATCH_MS).toISOString();
  const [row] = await tx
    .select({
      count: sql<number>`count(*)::int`,
    })
    .from(dispatchedExecutions)
    .leftJoin(
      reviewRuns,
      and(
        eq(reviewRuns.tenantId, dispatchedExecutions.tenantId),
        eq(reviewRuns.executionArn, dispatchedExecutions.executionArn),
      ),
    )
    .where(
      and(
        eq(dispatchedExecutions.tenantId, tenantId),
        isNull(dispatchedExecutions.stoppedAt),
        sql`${dispatchedExecutions.createdAt} >= ${cutoff}::timestamptz`,
        sql`(${reviewRuns.id} is null or ${reviewRuns.status} in ('queued', 'running'))`,
      ),
    );
  return Number(row?.count ?? 0);
}

function toSnapshot(
  row: TenantPoolAllowanceRow,
  effectiveBurst: number,
  effectiveBurstDay: string,
  activeRuns: number,
): PoolAllowanceSnapshot {
  const monthlyUnitsLimit = roundUnits(Number(row.monthlyUnitsLimit));
  const monthlyUnitsUsed = roundUnits(Number(row.monthlyUnitsUsed));
  const monthlyUnitsReserved = roundUnits(Number(row.monthlyUnitsReserved));
  const monthlyRemaining = roundUnits(
    Math.max(0, monthlyUnitsLimit - (monthlyUnitsUsed + monthlyUnitsReserved)),
  );
  return {
    billingPeriod: row.billingPeriod,
    monthlyUnitsLimit,
    monthlyUnitsUsed,
    monthlyUnitsReserved,
    monthlyRemaining,
    burstBucketCapacity: roundUnits(Number(row.burstBucketCapacity)),
    burstBucketAvailable: roundUnits(effectiveBurst),
    burstDay: effectiveBurstDay,
    maxConcurrentRuns: row.maxConcurrentRuns,
    activeRuns,
    ...(row.perRepoDailyLimit === null
      ? {}
      : { perRepoDailyLimit: roundUnits(Number(row.perRepoDailyLimit)) }),
    ...(row.perPersonDailyLimit === null
      ? {}
      : { perPersonDailyLimit: roundUnits(Number(row.perPersonDailyLimit)) }),
  };
}

/**
 * Core atomic transactional debit inside an active `withTenant(db, tenantId, ...)` transaction.
 * Uses `SELECT ... FOR UPDATE` on `tenant_pool_allowances` (and `tenant_pool_sub_usage` when
 * configured) so concurrent dispatchers / queue drainers never race or overspend.
 */
export async function acquirePoolDispatchSlotInTx(
  tx: Database,
  input: {
    tenantId: string;
    repo: string;
    actor: string;
    units: number;
    now?: Date;
    activeRunsOverride?: number;
  },
): Promise<AcquirePoolSlotResult> {
  const now = input.now ?? new Date();
  const units = roundUnits(input.units);
  const period = getBillingPeriodKey(now);
  const today = utcDateString(now);
  const defaults = await readAllowanceConfigInTx(tx, input.tenantId);

  const initialBurst = isWorkingDayUtc(now)
    ? Math.min(defaults.burstBucketCapacity, defaults.monthlyUnitsLimit)
    : Math.min(defaults.burstBucketCapacity, defaults.monthlyUnitsLimit);

  await tx
    .insert(tenantPoolAllowances)
    .values({
      tenantId: input.tenantId,
      billingPeriod: period,
      monthlyUnitsLimit: defaults.monthlyUnitsLimit.toFixed(4),
      monthlyUnitsUsed: "0.0000",
      monthlyUnitsReserved: "0.0000",
      burstBucketCapacity: defaults.burstBucketCapacity.toFixed(4),
      burstBucketAvailable: initialBurst.toFixed(4),
      burstDay: today,
      maxConcurrentRuns: defaults.maxConcurrentRuns,
      perRepoDailyLimit:
        defaults.perRepoDailyLimit === undefined ? null : defaults.perRepoDailyLimit.toFixed(4),
      perPersonDailyLimit:
        defaults.perPersonDailyLimit === undefined ? null : defaults.perPersonDailyLimit.toFixed(4),
    })
    .onConflictDoNothing({
      target: [tenantPoolAllowances.tenantId, tenantPoolAllowances.billingPeriod],
    });

  const [locked] = await tx
    .select()
    .from(tenantPoolAllowances)
    .where(
      and(
        eq(tenantPoolAllowances.tenantId, input.tenantId),
        eq(tenantPoolAllowances.billingPeriod, period),
      ),
    )
    .for("update");
  if (locked === undefined) {
    throw new Error(`Missing tenant_pool_allowances row for ${input.tenantId} (${period}).`);
  }

  const monthlyLimit = roundUnits(Number(locked.monthlyUnitsLimit));
  const monthlyUsed = roundUnits(Number(locked.monthlyUnitsUsed));
  const monthlyReserved = roundUnits(Number(locked.monthlyUnitsReserved));
  const monthlyRemaining = roundUnits(Math.max(0, monthlyLimit - (monthlyUsed + monthlyReserved)));
  const burstCapacity = roundUnits(Number(locked.burstBucketCapacity));
  let burstAvailable = roundUnits(Number(locked.burstBucketAvailable));
  let burstDay = locked.burstDay;
  let burstRefilled = false;

  if (isWorkingDayUtc(now) && today > locked.burstDay) {
    burstAvailable = roundUnits(Math.min(burstCapacity, monthlyRemaining));
    burstDay = today;
    burstRefilled = true;
  }

  const activeRuns =
    input.activeRunsOverride ?? (await countActiveTenantRunsInTx(tx, input.tenantId, now));
  const persistRefillIfNeeded = async () => {
    if (!burstRefilled) return;
    await tx
      .update(tenantPoolAllowances)
      .set({
        burstBucketAvailable: burstAvailable.toFixed(4),
        burstDay,
        updatedAt: now,
      })
      .where(eq(tenantPoolAllowances.id, locked.id));
  };

  if (monthlyRemaining < units) {
    await persistRefillIfNeeded();
    return {
      acquired: false,
      reason: "monthly_exhausted",
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns),
    };
  }
  if (burstAvailable < units) {
    await persistRefillIfNeeded();
    return {
      acquired: false,
      reason: "burst_exhausted",
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns),
    };
  }
  if (activeRuns >= locked.maxConcurrentRuns) {
    await persistRefillIfNeeded();
    return {
      acquired: false,
      reason: "concurrency_full",
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns),
    };
  }

  const repoLimit =
    locked.perRepoDailyLimit === null ? undefined : roundUnits(Number(locked.perRepoDailyLimit));
  const personLimit =
    locked.perPersonDailyLimit === null
      ? undefined
      : roundUnits(Number(locked.perPersonDailyLimit));
  const repoKey = input.repo.trim().toLowerCase();
  const personKey = normalizeContributorLogin(input.actor);

  const scopes: { kind: "repo" | "person"; key: string; limit: number | undefined }[] = [
    { kind: "repo", key: repoKey, limit: repoLimit },
    { kind: "person", key: personKey, limit: personLimit },
  ];

  for (const scope of scopes) {
    await tx
      .insert(tenantPoolSubUsage)
      .values({
        tenantId: input.tenantId,
        usageDay: today,
        scopeKind: scope.kind,
        scopeKey: scope.key,
        unitsUsed: "0.0000",
      })
      .onConflictDoNothing({
        target: [
          tenantPoolSubUsage.tenantId,
          tenantPoolSubUsage.usageDay,
          tenantPoolSubUsage.scopeKind,
          tenantPoolSubUsage.scopeKey,
        ],
      });
  }

  const subRows = await tx
    .select()
    .from(tenantPoolSubUsage)
    .where(
      and(
        eq(tenantPoolSubUsage.tenantId, input.tenantId),
        eq(tenantPoolSubUsage.usageDay, today),
        sql`((${tenantPoolSubUsage.scopeKind} = 'repo' and ${tenantPoolSubUsage.scopeKey} = ${repoKey}) or (${tenantPoolSubUsage.scopeKind} = 'person' and ${tenantPoolSubUsage.scopeKey} = ${personKey}))`,
      ),
    )
    .orderBy(asc(tenantPoolSubUsage.scopeKind), asc(tenantPoolSubUsage.scopeKey))
    .for("update");

  const repoSub = subRows.find((r) => r.scopeKind === "repo" && r.scopeKey === repoKey);
  const personSub = subRows.find((r) => r.scopeKind === "person" && r.scopeKey === personKey);

  if (repoLimit !== undefined && roundUnits(Number(repoSub?.unitsUsed ?? 0)) + units > repoLimit) {
    await persistRefillIfNeeded();
    return {
      acquired: false,
      reason: "repo_daily_limit",
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns),
    };
  }
  if (
    personLimit !== undefined &&
    roundUnits(Number(personSub?.unitsUsed ?? 0)) + units > personLimit
  ) {
    await persistRefillIfNeeded();
    return {
      acquired: false,
      reason: "person_daily_limit",
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns),
    };
  }

  const nextReserved = roundUnits(monthlyReserved + units);
  const nextBurstAvailable = roundUnits(burstAvailable - units);
  const [updated] = await tx
    .update(tenantPoolAllowances)
    .set({
      monthlyUnitsReserved: nextReserved.toFixed(4),
      burstBucketAvailable: nextBurstAvailable.toFixed(4),
      burstDay,
      updatedAt: now,
    })
    .where(eq(tenantPoolAllowances.id, locked.id))
    .returning();

  for (const sub of [repoSub, personSub]) {
    if (sub === undefined) continue;
    const nextSubUsed = roundUnits(Number(sub.unitsUsed) + units);
    await tx
      .update(tenantPoolSubUsage)
      .set({ unitsUsed: nextSubUsed.toFixed(4), updatedAt: now })
      .where(eq(tenantPoolSubUsage.id, sub.id));
  }

  return {
    acquired: true,
    reservedUnits: units,
    snapshot: toSnapshot(updated ?? locked, nextBurstAvailable, burstDay, activeRuns),
  };
}

/**
 * Atomically checks monthly allowance, working-day burst bucket, concurrent run limit, and
 * optional per-repo/per-person daily limits, debiting/reserving `units` when capacity allows.
 */
export async function tryAcquirePoolDispatchSlot(
  db: Database,
  input: {
    tenantId?: string;
    repo: string;
    actor: string;
    units: number;
    now?: Date;
    activeRunsOverride?: number;
  },
): Promise<AcquirePoolSlotResult> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  return withTenant(db, tenantId, (tx) =>
    acquirePoolDispatchSlotInTx(tx, {
      tenantId,
      repo: input.repo,
      actor: input.actor,
      units: input.units,
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(input.activeRunsOverride === undefined
        ? {}
        : { activeRunsOverride: input.activeRunsOverride }),
    }),
  );
}

/**
 * Settles a previously reserved pool run (`reservedUnits` -> `actualUnits`), refunding any unused
 * reservation back into `burst_bucket_available` (capped at `burst_bucket_capacity`).
 */
export async function settlePoolUnitsInTx(
  tx: Database,
  input: {
    tenantId: string;
    reservedUnits: number;
    actualUnits: number;
    now: Date;
    billingPeriod?: string | undefined;
  },
): Promise<void> {
  const period = input.billingPeriod ?? getBillingPeriodKey(input.now);
  const reserved = roundUnits(input.reservedUnits);
  const actual = roundUnits(input.actualUnits);
  const [locked] = await tx
    .select()
    .from(tenantPoolAllowances)
    .where(
      and(
        eq(tenantPoolAllowances.tenantId, input.tenantId),
        eq(tenantPoolAllowances.billingPeriod, period),
      ),
    )
    .for("update");
  if (locked === undefined) return;

  const currentUsed = roundUnits(Number(locked.monthlyUnitsUsed));
  const currentReserved = roundUnits(Number(locked.monthlyUnitsReserved));
  const currentBurst = roundUnits(Number(locked.burstBucketAvailable));
  const burstCap = roundUnits(Number(locked.burstBucketCapacity));
  const refund = Math.max(0, reserved - actual);
  const extraOver = Math.max(0, actual - reserved);
  const nextBurst = Math.min(burstCap, Math.max(0, roundUnits(currentBurst + refund - extraOver)));

  await tx
    .update(tenantPoolAllowances)
    .set({
      monthlyUnitsUsed: roundUnits(currentUsed + actual).toFixed(4),
      monthlyUnitsReserved: roundUnits(Math.max(0, currentReserved - reserved)).toFixed(4),
      burstBucketAvailable: nextBurst.toFixed(4),
      updatedAt: input.now,
    })
    .where(eq(tenantPoolAllowances.id, locked.id));
}

/**
 * Settles a previously reserved pool run (`reservedUnits` -> `actualUnits`), refunding any unused
 * reservation back into `burst_bucket_available` (capped at `burst_bucket_capacity`).
 */
export async function settlePoolUnits(
  db: Database,
  input: {
    tenantId?: string;
    reservedUnits: number;
    actualUnits: number;
    now?: Date;
    billingPeriod?: string;
  },
): Promise<void> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  await withTenant(db, tenantId, (tx) =>
    settlePoolUnitsInTx(tx, {
      tenantId,
      reservedUnits: input.reservedUnits,
      actualUnits: input.actualUnits,
      now,
      ...(input.billingPeriod === undefined ? {} : { billingPeriod: input.billingPeriod }),
    }),
  );
}

/**
 * Atomically claims and settles an execution's pool reservation (`WHERE pool_settled_at IS NULL`)
 * inside `tx`. Safe across retries and concurrent fail/supersede/post transitions: only the first
 * caller settles or refunds units. Returns true when this call performed settlement.
 */
export async function settleExecutionPoolReservationInTx(
  tx: Database,
  input: {
    tenantId: string;
    executionArn: string;
    actualUnits: number;
    now?: Date;
  },
): Promise<boolean> {
  const now = input.now ?? new Date();
  const [claimed] = await tx
    .update(dispatchedExecutions)
    .set({ poolSettledAt: now })
    .where(
      and(
        eq(dispatchedExecutions.tenantId, input.tenantId),
        eq(dispatchedExecutions.executionArn, input.executionArn),
        isNotNull(dispatchedExecutions.poolReservedUnits),
        isNull(dispatchedExecutions.poolSettledAt),
      ),
    )
    .returning({
      reservedUnits: dispatchedExecutions.poolReservedUnits,
      billingPeriod: dispatchedExecutions.poolBillingPeriod,
    });
  if (claimed === undefined || claimed.reservedUnits === null) return false;
  await settlePoolUnitsInTx(tx, {
    tenantId: input.tenantId,
    reservedUnits: Number(claimed.reservedUnits),
    actualUnits: input.actualUnits,
    now,
    ...(claimed.billingPeriod === null ? {} : { billingPeriod: claimed.billingPeriod }),
  });
  return true;
}

/** Idempotently settles or releases an execution's pool reservation in its own tenant transaction. */
export async function settleExecutionPoolReservation(
  db: Database,
  input: {
    tenantId?: string;
    executionArn: string;
    actualUnits: number;
    now?: Date;
  },
): Promise<boolean> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  return withTenant(db, tenantId, (tx) =>
    settleExecutionPoolReservationInTx(tx, {
      tenantId,
      executionArn: input.executionArn,
      actualUnits: input.actualUnits,
      ...(input.now === undefined ? {} : { now: input.now }),
    }),
  );
}

/** Idempotently settles or releases a `review_runs` row's pool reservation inside `tx`. */
export async function settleRunPoolReservationInTx(
  tx: Database,
  input: {
    tenantId: string;
    runId: string;
    actualUnits: number;
    now?: Date;
  },
): Promise<boolean> {
  const [run] = await tx
    .select({ executionArn: reviewRuns.executionArn })
    .from(reviewRuns)
    .where(and(eq(reviewRuns.tenantId, input.tenantId), eq(reviewRuns.id, input.runId)))
    .limit(1);
  if (run?.executionArn === null || run?.executionArn === undefined) return false;
  return settleExecutionPoolReservationInTx(tx, {
    tenantId: input.tenantId,
    executionArn: run.executionArn,
    actualUnits: input.actualUnits,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}

/** Idempotently settles or releases a `review_runs` row's pool reservation in its own tenant transaction. */
export async function settleRunPoolReservation(
  db: Database,
  input: {
    tenantId?: string;
    runId: string;
    actualUnits: number;
    now?: Date;
  },
): Promise<boolean> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  return withTenant(db, tenantId, (tx) =>
    settleRunPoolReservationInTx(tx, {
      tenantId,
      runId: input.runId,
      actualUnits: input.actualUnits,
      ...(input.now === undefined ? {} : { now: input.now }),
    }),
  );
}

/** Releases a reserved slot cleanly when a run is canceled or superseded before execution. */
export async function releasePoolUnits(
  db: Database,
  input: {
    tenantId?: string;
    reservedUnits: number;
    now?: Date;
    billingPeriod?: string;
  },
): Promise<void> {
  return settlePoolUnits(db, { ...input, actualUnits: 0 });
}

/** Overrides or initializes a tenant's monthly allowance, burst bucket, concurrency, and sub-limits. */
export async function upsertTenantPoolAllowance(
  db: Database,
  input: {
    tenantId?: string;
    billingPeriod?: string;
    now?: Date;
    monthlyUnitsLimit: number;
    burstBucketCapacity: number;
    burstBucketAvailable?: number;
    maxConcurrentRuns?: number;
    perRepoDailyLimit?: number | null;
    perPersonDailyLimit?: number | null;
  },
): Promise<TenantPoolAllowanceRow> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  const period = input.billingPeriod ?? getBillingPeriodKey(now);
  const burstDay = utcDateString(now);
  const available = input.burstBucketAvailable ?? input.burstBucketCapacity;

  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .insert(tenantPoolAllowances)
      .values({
        tenantId,
        billingPeriod: period,
        monthlyUnitsLimit: roundUnits(input.monthlyUnitsLimit).toFixed(4),
        monthlyUnitsUsed: "0.0000",
        monthlyUnitsReserved: "0.0000",
        burstBucketCapacity: roundUnits(input.burstBucketCapacity).toFixed(4),
        burstBucketAvailable: roundUnits(available).toFixed(4),
        burstDay,
        maxConcurrentRuns: input.maxConcurrentRuns ?? 4,
        perRepoDailyLimit:
          input.perRepoDailyLimit === undefined || input.perRepoDailyLimit === null
            ? null
            : roundUnits(input.perRepoDailyLimit).toFixed(4),
        perPersonDailyLimit:
          input.perPersonDailyLimit === undefined || input.perPersonDailyLimit === null
            ? null
            : roundUnits(input.perPersonDailyLimit).toFixed(4),
      })
      .onConflictDoUpdate({
        target: [tenantPoolAllowances.tenantId, tenantPoolAllowances.billingPeriod],
        set: {
          monthlyUnitsLimit: roundUnits(input.monthlyUnitsLimit).toFixed(4),
          burstBucketCapacity: roundUnits(input.burstBucketCapacity).toFixed(4),
          ...(input.burstBucketAvailable === undefined
            ? {}
            : { burstBucketAvailable: roundUnits(input.burstBucketAvailable).toFixed(4) }),
          ...(input.maxConcurrentRuns === undefined
            ? {}
            : { maxConcurrentRuns: input.maxConcurrentRuns }),
          ...(input.perRepoDailyLimit === undefined
            ? {}
            : {
                perRepoDailyLimit:
                  input.perRepoDailyLimit === null
                    ? null
                    : roundUnits(input.perRepoDailyLimit).toFixed(4),
              }),
          ...(input.perPersonDailyLimit === undefined
            ? {}
            : {
                perPersonDailyLimit:
                  input.perPersonDailyLimit === null
                    ? null
                    : roundUnits(input.perPersonDailyLimit).toFixed(4),
              }),
          updatedAt: now,
        },
      })
      .returning();
    if (row === undefined) throw new Error("Failed to upsert tenant_pool_allowances.");
    return row;
  });
}

export interface QueuedEntryEta {
  entry: PriorityQueueRow;
  /** 1-based position across the tenant's active priority queue (`lane ASC, seq ASC`). */
  position: number;
  queueLength: number;
  estimatedStartAt: Date;
}

/**
 * Computes deterministic 1-based queue position and estimated start time for ordered queued rows.
 * Considers concurrency slot turnover (`avgRunSeconds / maxConcurrentRuns`) and delays past
 * working-day burst or monthly allowance boundaries when applicable.
 */
export function computeQueueEtas(
  orderedEntries: readonly PriorityQueueRow[],
  options: {
    now: Date;
    maxConcurrentRuns: number;
    avgRunSeconds?: number;
    reason?: PoolDeferralReason | undefined;
  },
): QueuedEntryEta[] {
  const concurrency = Math.max(1, options.maxConcurrentRuns);
  const avgRunSeconds = options.avgRunSeconds ?? DEFAULT_AVERAGE_RUN_SECONDS;
  const nowMs = options.now.getTime();
  let floorMs = nowMs;
  if (options.reason === "burst_exhausted") {
    floorMs = Math.max(floorMs, nextWorkingDayStartUtc(options.now).getTime());
  } else if (options.reason === "monthly_exhausted") {
    floorMs = Math.max(floorMs, nextBillingPeriodStartUtc(options.now).getTime());
  }
  const queueLength = orderedEntries.length;
  return orderedEntries.map((entry, idx) => {
    const position = idx + 1;
    const wave = Math.ceil(position / concurrency);
    const delayMs = wave * avgRunSeconds * 1000;
    return {
      entry,
      position,
      queueLength,
      estimatedStartAt: new Date(floorMs + delayMs),
    };
  });
}

/** Checks whether `(repo, prNumber)` already has a completed initial review in `pull_requests` or `review_runs`. */
export async function prHasInitialCompletedReview(
  db: Database,
  tenantId: string,
  repo: string,
  prNumber: number,
): Promise<boolean> {
  const normalizedRepo = repo.trim().toLowerCase();
  return withTenant(db, tenantId, async (tx) => {
    const [pr] = await tx
      .select({
        id: pullRequests.id,
        lastReviewedSha: pullRequests.lastReviewedSha,
      })
      .from(pullRequests)
      .where(
        and(
          eq(pullRequests.tenantId, tenantId),
          sql`lower(${pullRequests.repo}) = ${normalizedRepo}`,
          eq(pullRequests.number, prNumber),
        ),
      )
      .limit(1);
    if (pr === undefined) return false;
    if (pr.lastReviewedSha !== null) return true;
    const [completed] = await tx
      .select({ id: reviewRuns.id })
      .from(reviewRuns)
      .where(
        and(
          eq(reviewRuns.tenantId, tenantId),
          eq(reviewRuns.pullRequestId, pr.id),
          inArray(reviewRuns.status, ["succeeded", "covered"]),
        ),
      )
      .limit(1);
    return completed !== undefined;
  });
}

/**
 * Enqueues a review job into the 4-lane priority queue when pool capacity/burst/allowance is full,
 * canceling any older queued SHA entries for the same PR and returning the item's live position and ETA.
 */
export async function enqueuePriorityReview(
  db: Database,
  input: {
    tenantId?: string;
    installationId: number;
    repo: string;
    prNumber: number;
    headSha: string;
    actor: string;
    botActor?: boolean;
    deliveryId: string;
    lane: PriorityLane;
    conversationOnly?: boolean;
    estimatedUnits: number;
    jobPayload: Record<string, unknown>;
    reason?: PoolDeferralReason | undefined;
    now?: Date;
    avgRunSeconds?: number;
  },
): Promise<{
  queued: QueuedEntryEta;
  superseded: PriorityQueueRow[];
}> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  const repoLower = input.repo.trim().toLowerCase();

  return withTenant(db, tenantId, async (tx) => {
    const cancelFilter =
      input.conversationOnly === true
        ? ne(priorityReviewQueue.headSha, input.headSha)
        : or(
            ne(priorityReviewQueue.headSha, input.headSha),
            and(
              eq(priorityReviewQueue.headSha, input.headSha),
              gt(priorityReviewQueue.lane, input.lane),
            ),
          );
    const superseded = await tx
      .update(priorityReviewQueue)
      .set({
        status: "canceled",
        canceledReason: `superseded by lane ${input.lane} (${input.headSha})`,
        updatedAt: now,
      })
      .where(
        and(
          eq(priorityReviewQueue.tenantId, tenantId),
          sql`lower(${priorityReviewQueue.repo}) = ${repoLower}`,
          eq(priorityReviewQueue.prNumber, input.prNumber),
          eq(priorityReviewQueue.status, "queued"),
          cancelFilter,
        ),
      )
      .returning();

    let existingHigher: PriorityQueueRow | undefined;
    if (input.conversationOnly !== true) {
      const [higher] = await tx
        .select()
        .from(priorityReviewQueue)
        .where(
          and(
            eq(priorityReviewQueue.tenantId, tenantId),
            sql`lower(${priorityReviewQueue.repo}) = ${repoLower}`,
            eq(priorityReviewQueue.prNumber, input.prNumber),
            eq(priorityReviewQueue.headSha, input.headSha),
            eq(priorityReviewQueue.status, "queued"),
            sql`${priorityReviewQueue.lane} < ${input.lane}`,
          ),
        )
        .orderBy(asc(priorityReviewQueue.lane), asc(priorityReviewQueue.seq))
        .limit(1);
      existingHigher = higher;
    }

    const inserted =
      existingHigher ??
      (
        await tx
          .insert(priorityReviewQueue)
          .values({
            tenantId,
            lane: input.lane,
            status: "queued",
            installationId: input.installationId,
            repo: repoLower,
            prNumber: input.prNumber,
            headSha: input.headSha,
            actor: input.actor,
            botActor: input.botActor === true,
            deliveryId: input.deliveryId,
            estimatedUnits: roundUnits(input.estimatedUnits).toFixed(4),
            jobPayload: input.jobPayload,
            enqueuedAt: now,
          })
          .onConflictDoUpdate({
            target: [
              priorityReviewQueue.tenantId,
              priorityReviewQueue.repo,
              priorityReviewQueue.prNumber,
              priorityReviewQueue.headSha,
              priorityReviewQueue.lane,
            ],
            targetWhere: sql`${priorityReviewQueue.status} = 'queued'`,
            set: {
              deliveryId: input.deliveryId,
              jobPayload: input.jobPayload,
              estimatedUnits: roundUnits(input.estimatedUnits).toFixed(4),
              updatedAt: now,
            },
          })
          .returning()
      )[0];
    if (inserted === undefined) {
      throw new Error("Failed to enqueue priority review job.");
    }

    const ordered = await tx
      .select()
      .from(priorityReviewQueue)
      .where(
        and(eq(priorityReviewQueue.tenantId, tenantId), eq(priorityReviewQueue.status, "queued")),
      )
      .orderBy(asc(priorityReviewQueue.lane), asc(priorityReviewQueue.seq));

    const defaults = await readAllowanceConfigInTx(tx, tenantId);
    const etas = computeQueueEtas(ordered, {
      now,
      maxConcurrentRuns: defaults.maxConcurrentRuns,
      ...(input.avgRunSeconds === undefined ? {} : { avgRunSeconds: input.avgRunSeconds }),
      reason: input.reason,
    });
    const matched = etas.find((item) => item.entry.id === inserted.id);
    if (matched === undefined) {
      throw new Error("Enqueued entry missing from tenant priority queue snapshot.");
    }

    await tx
      .update(priorityReviewQueue)
      .set({ estimatedStartAt: matched.estimatedStartAt, updatedAt: now })
      .where(eq(priorityReviewQueue.id, inserted.id));

    return {
      queued: {
        ...matched,
        entry: { ...matched.entry, estimatedStartAt: matched.estimatedStartAt },
      },
      superseded,
    };
  });
}

/**
 * Drains queued items for a tenant in strict 4-lane / FIFO order (`lane ASC, seq ASC`).
 * Repo/person daily sub-limits skip only the blocked scope so unrelated PRs/authors keep moving.
 */
export async function drainPriorityQueue(
  db: Database,
  input: {
    tenantId?: string;
    limit?: number;
    now?: Date;
    activeRunsOverride?: number;
  } = {},
): Promise<{
  dispatched: { entry: PriorityQueueRow; reservedUnits: number }[];
  remaining: QueuedEntryEta[];
  blockedReason?: PoolDeferralReason;
}> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  const maxDrain = Math.max(1, input.limit ?? 20);

  return withTenant(db, tenantId, async (tx) => {
    const candidates = await tx
      .select()
      .from(priorityReviewQueue)
      .where(
        and(eq(priorityReviewQueue.tenantId, tenantId), eq(priorityReviewQueue.status, "queued")),
      )
      .orderBy(asc(priorityReviewQueue.lane), asc(priorityReviewQueue.seq))
      .for("update", { skipLocked: true });

    const dispatched: { entry: PriorityQueueRow; reservedUnits: number }[] = [];
    let blockedReason: PoolDeferralReason | undefined;
    let activeCountOverride = input.activeRunsOverride;

    for (const candidate of candidates) {
      if (dispatched.length >= maxDrain) break;
      const units = roundUnits(Number(candidate.estimatedUnits));
      const slot = await acquirePoolDispatchSlotInTx(tx, {
        tenantId,
        repo: candidate.repo,
        actor: candidate.actor,
        units,
        now,
        ...(activeCountOverride === undefined ? {} : { activeRunsOverride: activeCountOverride }),
      });

      if (!slot.acquired) {
        blockedReason ??= slot.reason;
        if (slot.reason === "repo_daily_limit" || slot.reason === "person_daily_limit") {
          continue;
        }
        break;
      }

      if (activeCountOverride !== undefined) {
        activeCountOverride += 1;
      }
      const [marked] = await tx
        .update(priorityReviewQueue)
        .set({
          status: "dispatched",
          dispatchedAt: now,
          updatedAt: now,
        })
        .where(eq(priorityReviewQueue.id, candidate.id))
        .returning();
      dispatched.push({ entry: marked ?? candidate, reservedUnits: slot.reservedUnits });
    }

    const stillQueued = await tx
      .select()
      .from(priorityReviewQueue)
      .where(
        and(eq(priorityReviewQueue.tenantId, tenantId), eq(priorityReviewQueue.status, "queued")),
      )
      .orderBy(asc(priorityReviewQueue.lane), asc(priorityReviewQueue.seq));

    const defaults = await readAllowanceConfigInTx(tx, tenantId);
    const remaining = computeQueueEtas(stillQueued, {
      now,
      maxConcurrentRuns: defaults.maxConcurrentRuns,
      reason: blockedReason,
    });
    return {
      dispatched,
      remaining,
      ...(blockedReason === undefined ? {} : { blockedReason }),
    };
  });
}

/** Lists all currently queued entries for a tenant with computed positions and ETAs. */
export async function listQueuedPriorityEntries(
  db: Database,
  tenantId: string = DEFAULT_TENANT_ID,
  now: Date = new Date(),
): Promise<QueuedEntryEta[]> {
  assertTenantId(tenantId);
  return withTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(priorityReviewQueue)
      .where(
        and(eq(priorityReviewQueue.tenantId, tenantId), eq(priorityReviewQueue.status, "queued")),
      )
      .orderBy(asc(priorityReviewQueue.lane), asc(priorityReviewQueue.seq));
    const defaults = await readAllowanceConfigInTx(tx, tenantId);
    return computeQueueEtas(rows, { now, maxConcurrentRuns: defaults.maxConcurrentRuns });
  });
}

/** Updates a queued entry's GitHub check-run ID, displayed title, and refreshed ETA timestamp. */
export async function updateQueuedCheckRunMetadata(
  db: Database,
  input: {
    tenantId?: string;
    entryId: string;
    checkRunId?: number | undefined;
    checkRunTitle: string;
    estimatedStartAt: Date;
    lastEtaUpdatedAt: Date;
  },
): Promise<void> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  await withTenant(db, tenantId, async (tx) => {
    await tx
      .update(priorityReviewQueue)
      .set({
        ...(input.checkRunId === undefined ? {} : { checkRunId: input.checkRunId }),
        checkRunTitle: input.checkRunTitle,
        estimatedStartAt: input.estimatedStartAt,
        lastEtaUpdatedAt: input.lastEtaUpdatedAt,
        updatedAt: input.lastEtaUpdatedAt,
      })
      .where(
        and(eq(priorityReviewQueue.tenantId, tenantId), eq(priorityReviewQueue.id, input.entryId)),
      );
  });
}

/** Cancels queued entries for a closed or superseded PR and returns the canceled rows. */
export async function cancelQueuedReviewsForPr(
  db: Database,
  input: {
    tenantId?: string;
    repo: string;
    prNumber: number;
    reason: string;
    keepHeadSha?: string;
    now?: Date;
  },
): Promise<PriorityQueueRow[]> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  const repoLower = input.repo.trim().toLowerCase();

  return withTenant(db, tenantId, (tx) =>
    tx
      .update(priorityReviewQueue)
      .set({
        status: "canceled",
        canceledReason: input.reason,
        updatedAt: now,
      })
      .where(
        and(
          eq(priorityReviewQueue.tenantId, tenantId),
          sql`lower(${priorityReviewQueue.repo}) = ${repoLower}`,
          eq(priorityReviewQueue.prNumber, input.prNumber),
          eq(priorityReviewQueue.status, "queued"),
          ...(input.keepHeadSha === undefined
            ? []
            : [ne(priorityReviewQueue.headSha, input.keepHeadSha)]),
        ),
      )
      .returning(),
  );
}

/**
 * Returns true if `tenantId` currently has any queued items or canceled items whose GitHub check
 * run still needs closing — allowing the 1-minute refresher to skip idle tenants with one fast
 * RLS-scoped indexed check.
 */
export async function hasPendingPriorityQueueWork(
  db: Database,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<boolean> {
  assertTenantId(tenantId);
  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ id: priorityReviewQueue.id })
      .from(priorityReviewQueue)
      .where(
        and(
          eq(priorityReviewQueue.tenantId, tenantId),
          or(
            eq(priorityReviewQueue.status, "queued"),
            and(
              eq(priorityReviewQueue.status, "canceled"),
              isNotNull(priorityReviewQueue.checkRunId),
              or(
                isNull(priorityReviewQueue.canceledReason),
                notLike(priorityReviewQueue.canceledReason, "%[check-closed]"),
              ),
            ),
          ),
        ),
      )
      .limit(1);
    return row !== undefined;
  });
}
