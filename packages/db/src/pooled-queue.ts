import {
  DEFAULT_OVERAGE_UNIT_PRICE_USD,
  getBillingPeriodKey,
  isBotLogin,
  normalizeContributorLogin,
  overageUnitsFromCapUsd,
  overageUsdFromUnits,
} from "@lgtmoose/config";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  notLike,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  DEFAULT_TENANT_ID,
  dispatchedExecutions,
  priorityReviewQueue,
  pullRequests,
  reviewRuns,
  tenantByoCredentials,
  tenantPoolAllowances,
  tenantPoolSubUsage,
  tenantRepositories,
  tenants,
} from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import { ACTIVE_TENANT_STATUSES, type TenantPlan } from "./tenants.js";
import type { Database } from "./usage.js";

const UNIT_SCALE = 10_000;
const STALE_DISPATCH_MS = 6 * 3600 * 1000;
export const DEFAULT_AVERAGE_RUN_SECONDS = 90;
/** Default global concurrency ceiling across all Cloud tenants (`NIC-1060`). */
export const CLOUD_MAX_GLOBAL_CONCURRENT_RUNS = 128;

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
  maxConcurrentBatches: number;
  perRepoDailyLimit?: number | undefined;
  perPersonDailyLimit?: number | undefined;
  overageEnabled: boolean;
  overageCapUsd?: number | undefined;
  overageUnitsCap?: number | undefined;
}

/**
 * Plan defaults for Cloud pooled org allowances & working-day burst buckets (`NIC-1565`, `NIC-1060`).
 * `tenants.limits` can override any field per tenant.
 */
export const DEFAULT_POOL_ALLOWANCES: Readonly<
  Record<TenantPlan, Omit<PoolAllowanceConfig, "overageEnabled">>
> = {
  trial: {
    monthlyUnitsLimit: 50,
    burstBucketCapacity: 15,
    maxConcurrentRuns: 2,
    maxConcurrentBatches: 2,
    perRepoDailyLimit: 25,
    perPersonDailyLimit: 15,
  },
  open_source: {
    monthlyUnitsLimit: 100,
    burstBucketCapacity: 25,
    maxConcurrentRuns: 2,
    maxConcurrentBatches: 2,
    perRepoDailyLimit: 50,
    perPersonDailyLimit: 25,
  },
  pro: {
    monthlyUnitsLimit: 500,
    burstBucketCapacity: 100,
    maxConcurrentRuns: 4,
    maxConcurrentBatches: 4,
    perRepoDailyLimit: 150,
    perPersonDailyLimit: 75,
  },
  business: {
    monthlyUnitsLimit: 2500,
    burstBucketCapacity: 400,
    maxConcurrentRuns: 8,
    maxConcurrentBatches: 6,
    perRepoDailyLimit: 500,
    perPersonDailyLimit: 250,
  },
  enterprise: {
    monthlyUnitsLimit: 10_000,
    burstBucketCapacity: 1500,
    maxConcurrentRuns: 16,
    maxConcurrentBatches: 8,
  },
  self_hosted: {
    monthlyUnitsLimit: 1_000_000,
    burstBucketCapacity: 1_000_000,
    maxConcurrentRuns: 64,
    maxConcurrentBatches: 16,
  },
};

export type PoolDeferralReason =
  | "monthly_exhausted"
  | "burst_exhausted"
  | "overage_cap_reached"
  | "concurrency_full"
  | "global_capacity"
  | "repo_daily_limit"
  | "person_daily_limit";

/** True for paid Business & Enterprise plans receiving reserved cross-tenant priority-lane share. */
export function isPriorityTierPlan(plan: TenantPlan): boolean {
  return plan === "business" || plan === "enterprise";
}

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

/** Resolves effective pooled org allowance, burst capacity, run/batch concurrency, sub-limits, and opt-in overage cap. */
export function resolvePoolAllowanceConfig(
  plan: TenantPlan,
  limits: Readonly<Record<string, unknown>> = {},
): PoolAllowanceConfig {
  const base = DEFAULT_POOL_ALLOWANCES[plan];
  const monthlyUnitsLimit = validPositiveOrZero(limits.monthlyUnitsLimit) ?? base.monthlyUnitsLimit;
  const burstBucketCapacity =
    validPositiveOrZero(limits.burstBucketCapacity) ?? base.burstBucketCapacity;
  const maxConcurrentRuns = validPositiveInt(limits.maxConcurrentRuns) ?? base.maxConcurrentRuns;
  const maxConcurrentBatches =
    validPositiveInt(limits.maxConcurrentBatches) ?? base.maxConcurrentBatches;
  const perRepoDailyLimit = validPositiveOrZero(limits.perRepoDailyLimit) ?? base.perRepoDailyLimit;
  const perPersonDailyLimit =
    validPositiveOrZero(limits.perPersonDailyLimit) ?? base.perPersonDailyLimit;
  const overageEnabled = limits.overageEnabled === true;
  const overageCapUsd = validPositiveOrZero(limits.overageCapUsd);
  const explicitUnitsCap = validPositiveOrZero(limits.overageUnitsCap);
  let overageUnitsCap = explicitUnitsCap;
  if (overageUnitsCap === undefined && overageCapUsd !== undefined) {
    overageUnitsCap = overageUnitsFromCapUsd(overageCapUsd, DEFAULT_OVERAGE_UNIT_PRICE_USD);
  }
  return {
    monthlyUnitsLimit,
    burstBucketCapacity,
    maxConcurrentRuns,
    maxConcurrentBatches,
    overageEnabled,
    ...(overageCapUsd === undefined ? {} : { overageCapUsd }),
    ...(overageUnitsCap === undefined ? {} : { overageUnitsCap }),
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
  // A person's command that a bot's push carries on is still that person's: `actor` is who asked.
  if ((input.botActor === true && input.requested === undefined) || isBotLogin(input.actor)) {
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
  overageEnabled: boolean;
  overageUnitsCap?: number;
  overageUnitsUsed: number;
  overageUnitsReserved: number;
  overageUnitsRemaining?: number;
  overageUsdUsed: number;
  overageCapUsd?: number;
  byoBypass?: boolean;
}

export type AcquirePoolSlotResult =
  | {
      acquired: true;
      reservedUnits: number;
      overageReservedUnits: number;
      byoBypass?: boolean;
      snapshot: PoolAllowanceSnapshot;
    }
  | {
      acquired: false;
      reason: PoolDeferralReason;
      snapshot: PoolAllowanceSnapshot;
    };

/** `lock` keeps the limits as read until `tx` ends. Take it before any lock on the pool row. */
async function readAllowanceConfigInTx(
  tx: Database,
  tenantId: string,
  { lock = false }: { lock?: boolean } = {},
): Promise<PoolAllowanceConfig> {
  const query = tx
    .select({ plan: tenants.plan, limits: tenants.limits })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const [tenantRow] = await (lock ? query.for("share") : query);
  if (tenantRow === undefined) {
    return { ...DEFAULT_POOL_ALLOWANCES.pro, overageEnabled: false };
  }
  return resolvePoolAllowanceConfig(tenantRow.plan, tenantRow.limits);
}

/**
 * Whether an execution, left-joined to its run, may still have work: its run is queued or running,
 * or it has no run and still holds its pool reservation. Without a run, only what ends an
 * execution settles that: its failure path once prepare's retries are over, or its stop
 * (NIC-2092). A run's status decides alone: post settles before the run ends.
 */
export function executionActive(): SQL | undefined {
  return or(
    and(isNull(reviewRuns.id), isNull(dispatchedExecutions.poolSettledAt)),
    inArray(reviewRuns.status, ["queued", "running"]),
  );
}

async function countActiveTenantRunsInTx(
  tx: Database,
  tenantId: string,
  now: Date,
  only?: SQL,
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
        executionActive(),
        only,
      ),
    );
  return Number(row?.count ?? 0);
}

/**
 * Counts currently active/queued executions across all active tenants (`NIC-1060`).
 * Queries each tenant inside its own RLS-scoped `withTenant` session so PostgreSQL `FORCE ROW LEVEL SECURITY` holds cleanly.
 */
export async function countGlobalActiveRuns(
  db: Database,
  now: Date = new Date(),
  tenantIds?: readonly string[],
): Promise<number> {
  const ids =
    tenantIds ??
    (
      await db
        .select({ id: tenants.id })
        .from(tenants)
        .where(inArray(tenants.status, [...ACTIVE_TENANT_STATUSES]))
    ).map((row) => row.id);
  if (ids.length === 0) return 0;
  const counts = await Promise.all(
    ids.map((id) => withTenant(db, id, (tx) => countActiveTenantRunsInTx(tx, id, now))),
  );
  return counts.reduce((sum, count) => sum + count, 0);
}

function toSnapshot(
  row: TenantPoolAllowanceRow,
  effectiveBurst: number,
  effectiveBurstDay: string,
  activeRuns: number,
  options: { byoBypass?: boolean; overageCapUsd?: number | undefined } = {},
): PoolAllowanceSnapshot {
  const monthlyUnitsLimit = roundUnits(Number(row.monthlyUnitsLimit));
  const monthlyUnitsUsed = roundUnits(Number(row.monthlyUnitsUsed));
  const monthlyUnitsReserved = roundUnits(Number(row.monthlyUnitsReserved));
  const monthlyRemaining = roundUnits(
    Math.max(0, monthlyUnitsLimit - (monthlyUnitsUsed + monthlyUnitsReserved)),
  );
  const overageEnabled = row.overageEnabled;
  const overageUnitsCap =
    row.overageUnitsCap === null ? undefined : roundUnits(Number(row.overageUnitsCap));
  const overageUnitsUsed = roundUnits(Number(row.overageUnitsUsed));
  const overageUnitsReserved = roundUnits(Number(row.overageUnitsReserved));
  const overageUnitsRemaining =
    overageUnitsCap === undefined
      ? undefined
      : roundUnits(Math.max(0, overageUnitsCap - overageUnitsUsed - overageUnitsReserved));
  const capUsd =
    options.overageCapUsd ??
    (overageUnitsCap === undefined
      ? undefined
      : overageUsdFromUnits(overageUnitsCap, DEFAULT_OVERAGE_UNIT_PRICE_USD));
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
    overageEnabled,
    ...(overageUnitsCap === undefined ? {} : { overageUnitsCap }),
    overageUnitsUsed,
    overageUnitsReserved,
    ...(overageUnitsRemaining === undefined ? {} : { overageUnitsRemaining }),
    overageUsdUsed: overageUsdFromUnits(overageUnitsUsed, DEFAULT_OVERAGE_UNIT_PRICE_USD),
    ...(capUsd === undefined ? {} : { overageCapUsd: capUsd }),
    ...(options.byoBypass === true ? { byoBypass: true } : {}),
  };
}

/**
 * Core atomic transactional debit inside an active `withTenant(db, tenantId, ...)` transaction.
 * Uses `SELECT ... FOR UPDATE` on `tenant_pool_allowances` (and `tenant_pool_sub_usage` when
 * configured) so concurrent dispatchers / queue drainers never race or overspend.
 * Active BYO-key tenants (`tenant_byo_credentials.status = 'active'` or `bypassPoolAllowance`)
 * bypass monthly/burst/overage limits while still honoring per-tenant & global concurrency caps (`NIC-1083`, `NIC-1060`).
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
    bypassPoolAllowance?: boolean;
    globalActiveRuns?: number;
    maxGlobalConcurrentRuns?: number;
  },
): Promise<AcquirePoolSlotResult> {
  const now = input.now ?? new Date();
  const units = roundUnits(input.units);
  const period = getBillingPeriodKey(now);
  const today = utcDateString(now);
  // Locked: a save of the limits between this and the insert would find no pool row to update, and
  // the month's row would keep the old ones (NIC-2724). Reviews share the lock with each other.
  const defaults = await readAllowanceConfigInTx(tx, input.tenantId, { lock: true });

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
      overageEnabled: defaults.overageEnabled,
      overageUnitsCap:
        defaults.overageUnitsCap === undefined ? null : defaults.overageUnitsCap.toFixed(4),
      overageUnitsUsed: "0.0000",
      overageUnitsReserved: "0.0000",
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

  let byoBypass = input.bypassPoolAllowance === true;
  if (!byoBypass) {
    const [activeByo] = await tx
      .select({ id: tenantByoCredentials.id })
      .from(tenantByoCredentials)
      .where(
        and(
          eq(tenantByoCredentials.tenantId, input.tenantId),
          eq(tenantByoCredentials.status, "active"),
        ),
      )
      .limit(1);
    byoBypass = activeByo !== undefined;
  }

  if (
    input.globalActiveRuns !== undefined &&
    input.maxGlobalConcurrentRuns !== undefined &&
    input.globalActiveRuns >= input.maxGlobalConcurrentRuns
  ) {
    await persistRefillIfNeeded();
    return {
      acquired: false,
      reason: "global_capacity",
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns, {
        ...(byoBypass ? { byoBypass: true } : {}),
        overageCapUsd: defaults.overageCapUsd,
      }),
    };
  }

  if (byoBypass) {
    if (activeRuns >= locked.maxConcurrentRuns) {
      await persistRefillIfNeeded();
      return {
        acquired: false,
        reason: "concurrency_full",
        snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns, {
          byoBypass: true,
          overageCapUsd: defaults.overageCapUsd,
        }),
      };
    }
    await persistRefillIfNeeded();
    return {
      acquired: true,
      reservedUnits: 0,
      overageReservedUnits: 0,
      byoBypass: true,
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns, {
        byoBypass: true,
        overageCapUsd: defaults.overageCapUsd,
      }),
    };
  }

  const includedRemaining = roundUnits(Math.min(monthlyRemaining, burstAvailable));
  let poolUnitsToReserve = units;
  let overageUnitsToReserve = 0;

  if (units > includedRemaining) {
    if (!locked.overageEnabled) {
      await persistRefillIfNeeded();
      return {
        acquired: false,
        reason: monthlyRemaining < units ? "monthly_exhausted" : "burst_exhausted",
        snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns, {
          overageCapUsd: defaults.overageCapUsd,
        }),
      };
    }
    poolUnitsToReserve = roundUnits(Math.max(0, includedRemaining));
    overageUnitsToReserve = roundUnits(units - poolUnitsToReserve);
    const overageCap =
      locked.overageUnitsCap === null ? undefined : roundUnits(Number(locked.overageUnitsCap));
    const overageUsed = roundUnits(Number(locked.overageUnitsUsed));
    const overageReserved = roundUnits(Number(locked.overageUnitsReserved));
    if (
      overageCap === undefined ||
      overageCap <= 0 ||
      roundUnits(overageUsed + overageReserved + overageUnitsToReserve) > overageCap
    ) {
      await persistRefillIfNeeded();
      return {
        acquired: false,
        reason: "overage_cap_reached",
        snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns, {
          overageCapUsd: defaults.overageCapUsd,
        }),
      };
    }
  }

  if (activeRuns >= locked.maxConcurrentRuns) {
    await persistRefillIfNeeded();
    return {
      acquired: false,
      reason: "concurrency_full",
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns, {
        overageCapUsd: defaults.overageCapUsd,
      }),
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
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns, {
        overageCapUsd: defaults.overageCapUsd,
      }),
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
      snapshot: toSnapshot(locked, burstAvailable, burstDay, activeRuns, {
        overageCapUsd: defaults.overageCapUsd,
      }),
    };
  }

  const currentOverageReserved = roundUnits(Number(locked.overageUnitsReserved));
  const nextReserved = roundUnits(monthlyReserved + poolUnitsToReserve);
  const nextBurstAvailable = roundUnits(Math.max(0, burstAvailable - poolUnitsToReserve));
  const nextOverageReserved = roundUnits(currentOverageReserved + overageUnitsToReserve);
  const [updated] = await tx
    .update(tenantPoolAllowances)
    .set({
      monthlyUnitsReserved: nextReserved.toFixed(4),
      burstBucketAvailable: nextBurstAvailable.toFixed(4),
      overageUnitsReserved: nextOverageReserved.toFixed(4),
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
    reservedUnits: poolUnitsToReserve,
    overageReservedUnits: overageUnitsToReserve,
    snapshot: toSnapshot(updated ?? locked, nextBurstAvailable, burstDay, activeRuns, {
      overageCapUsd: defaults.overageCapUsd,
    }),
  };
}

/**
 * Atomically checks monthly allowance, working-day burst bucket, concurrent run limit, optional
 * per-repo/per-person daily limits, global concurrency ceiling, and opt-in overage caps, reserving `units` when allowed.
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
    bypassPoolAllowance?: boolean;
    globalActiveRuns?: number;
    maxGlobalConcurrentRuns?: number;
  },
): Promise<AcquirePoolSlotResult> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  let globalActiveRuns = input.globalActiveRuns;
  if (globalActiveRuns === undefined && input.maxGlobalConcurrentRuns !== undefined) {
    globalActiveRuns = await countGlobalActiveRuns(db, now);
  }
  return withTenant(db, tenantId, (tx) =>
    acquirePoolDispatchSlotInTx(tx, {
      tenantId,
      repo: input.repo,
      actor: input.actor,
      units: input.units,
      now,
      ...(input.activeRunsOverride === undefined
        ? {}
        : { activeRunsOverride: input.activeRunsOverride }),
      ...(input.bypassPoolAllowance === undefined
        ? {}
        : { bypassPoolAllowance: input.bypassPoolAllowance }),
      ...(globalActiveRuns === undefined ? {} : { globalActiveRuns }),
      ...(input.maxGlobalConcurrentRuns === undefined
        ? {}
        : { maxGlobalConcurrentRuns: input.maxGlobalConcurrentRuns }),
    }),
  );
}

export interface SettlePoolUnitsResult {
  billingPeriod: string;
  poolUnits: number;
  overageUnits: number;
}

/**
 * Settles a previously reserved pool/overage run (`reservedUnits` + `overageReservedUnits` -> `actualUnits`),
 * refunding unused pool reservation to `burst_bucket_available` and releasing unused overage reservation.
 */
export async function settlePoolUnitsInTx(
  tx: Database,
  input: {
    tenantId: string;
    reservedUnits: number;
    overageReservedUnits?: number | undefined;
    actualUnits: number;
    now: Date;
    billingPeriod?: string | undefined;
  },
): Promise<SettlePoolUnitsResult> {
  const period = input.billingPeriod ?? getBillingPeriodKey(input.now);
  const poolReserved = roundUnits(input.reservedUnits);
  const overageReserved = roundUnits(input.overageReservedUnits ?? 0);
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
  if (locked === undefined) {
    return { billingPeriod: period, poolUnits: 0, overageUnits: 0 };
  }

  const monthlyLimit = roundUnits(Number(locked.monthlyUnitsLimit));
  const currentUsed = roundUnits(Number(locked.monthlyUnitsUsed));
  const currentReserved = roundUnits(Number(locked.monthlyUnitsReserved));
  const currentBurst = roundUnits(Number(locked.burstBucketAvailable));
  const burstCap = roundUnits(Number(locked.burstBucketCapacity));
  const currentOverageUsed = roundUnits(Number(locked.overageUnitsUsed));
  const currentOverageReserved = roundUnits(Number(locked.overageUnitsReserved));
  const overageCap =
    locked.overageUnitsCap === null ? undefined : roundUnits(Number(locked.overageUnitsCap));

  if (overageReserved === 0 && !locked.overageEnabled) {
    const refund = Math.max(0, poolReserved - actual);
    const extraOver = Math.max(0, actual - poolReserved);
    const nextBurst = Math.min(
      burstCap,
      Math.max(0, roundUnits(currentBurst + refund - extraOver)),
    );
    await tx
      .update(tenantPoolAllowances)
      .set({
        monthlyUnitsUsed: roundUnits(currentUsed + actual).toFixed(4),
        monthlyUnitsReserved: roundUnits(Math.max(0, currentReserved - poolReserved)).toFixed(4),
        burstBucketAvailable: nextBurst.toFixed(4),
        updatedAt: input.now,
      })
      .where(eq(tenantPoolAllowances.id, locked.id));
    return { billingPeriod: period, poolUnits: actual, overageUnits: 0 };
  }

  const basePoolUsed = roundUnits(Math.min(actual, poolReserved));
  const refundPool = roundUnits(Math.max(0, poolReserved - basePoolUsed));
  const remainingActual = roundUnits(Math.max(0, actual - basePoolUsed));
  const otherPoolReserved = roundUnits(Math.max(0, currentReserved - poolReserved));
  const availablePoolRoom =
    overageReserved === 0 && remainingActual > 0
      ? Math.max(
          0,
          Math.min(
            monthlyLimit - (currentUsed + basePoolUsed + otherPoolReserved),
            currentBurst + refundPool,
          ),
        )
      : 0;
  const extraPoolUsed = roundUnits(Math.min(remainingActual, availablePoolRoom));
  const totalPoolUsed = roundUnits(basePoolUsed + extraPoolUsed);
  const neededOverage = roundUnits(Math.max(0, remainingActual - extraPoolUsed));
  const otherOverageReserved = roundUnits(Math.max(0, currentOverageReserved - overageReserved));
  const maxOverageAllowed =
    overageCap === undefined
      ? overageReserved
      : roundUnits(Math.max(0, overageCap - (currentOverageUsed + otherOverageReserved)));
  const actualOverage = roundUnits(Math.min(neededOverage, maxOverageAllowed));
  const nextBurst = Math.min(
    burstCap,
    Math.max(0, roundUnits(currentBurst + refundPool - extraPoolUsed)),
  );

  await tx
    .update(tenantPoolAllowances)
    .set({
      monthlyUnitsUsed: roundUnits(currentUsed + totalPoolUsed).toFixed(4),
      monthlyUnitsReserved: otherPoolReserved.toFixed(4),
      burstBucketAvailable: nextBurst.toFixed(4),
      overageUnitsUsed: roundUnits(currentOverageUsed + actualOverage).toFixed(4),
      overageUnitsReserved: otherOverageReserved.toFixed(4),
      updatedAt: input.now,
    })
    .where(eq(tenantPoolAllowances.id, locked.id));

  return { billingPeriod: period, poolUnits: totalPoolUsed, overageUnits: actualOverage };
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
    overageReservedUnits?: number;
    actualUnits: number;
    now?: Date;
    billingPeriod?: string;
  },
): Promise<SettlePoolUnitsResult> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  return withTenant(db, tenantId, (tx) =>
    settlePoolUnitsInTx(tx, {
      tenantId,
      reservedUnits: input.reservedUnits,
      ...(input.overageReservedUnits === undefined
        ? {}
        : { overageReservedUnits: input.overageReservedUnits }),
      actualUnits: input.actualUnits,
      now,
      ...(input.billingPeriod === undefined ? {} : { billingPeriod: input.billingPeriod }),
    }),
  );
}

export type SettleExecutionPoolResult =
  | {
      settled: true;
      executionArn: string;
      billingPeriod: string;
      poolUnits: number;
      overageUnits: number;
    }
  | { settled: false };

/**
 * Atomically claims and settles an execution's pool & overage reservation (`WHERE pool_settled_at IS NULL`)
 * inside `tx`, returning exact settled pool & overage units for metering (`NIC-1571`).
 */
export async function settleExecutionPoolReservationDetailedInTx(
  tx: Database,
  input: {
    tenantId: string;
    executionArn: string;
    actualUnits: number;
    now?: Date;
  },
): Promise<SettleExecutionPoolResult> {
  const now = input.now ?? new Date();
  const [claimed] = await tx
    .update(dispatchedExecutions)
    .set({ poolSettledAt: now })
    .where(
      and(
        eq(dispatchedExecutions.tenantId, input.tenantId),
        eq(dispatchedExecutions.executionArn, input.executionArn),
        or(
          isNotNull(dispatchedExecutions.poolReservedUnits),
          isNotNull(dispatchedExecutions.poolOverageUnits),
        ),
        isNull(dispatchedExecutions.poolSettledAt),
      ),
    )
    .returning({
      reservedUnits: dispatchedExecutions.poolReservedUnits,
      overageUnits: dispatchedExecutions.poolOverageUnits,
      billingPeriod: dispatchedExecutions.poolBillingPeriod,
    });
  if (claimed === undefined) return { settled: false };
  const result = await settlePoolUnitsInTx(tx, {
    tenantId: input.tenantId,
    reservedUnits: claimed.reservedUnits === null ? 0 : Number(claimed.reservedUnits),
    overageReservedUnits: claimed.overageUnits === null ? 0 : Number(claimed.overageUnits),
    actualUnits: input.actualUnits,
    now,
    ...(claimed.billingPeriod === null ? {} : { billingPeriod: claimed.billingPeriod }),
  });
  return {
    settled: true,
    executionArn: input.executionArn,
    billingPeriod: result.billingPeriod,
    poolUnits: result.poolUnits,
    overageUnits: result.overageUnits,
  };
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
  const result = await settleExecutionPoolReservationDetailedInTx(tx, input);
  return result.settled;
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

/** Idempotently settles a `review_runs` row's reservation inside `tx` with detailed pool/overage output. */
export async function settleRunPoolReservationDetailedInTx(
  tx: Database,
  input: {
    tenantId: string;
    runId: string;
    actualUnits: number;
    now?: Date;
  },
): Promise<SettleExecutionPoolResult> {
  const [run] = await tx
    .select({ executionArn: reviewRuns.executionArn })
    .from(reviewRuns)
    .where(and(eq(reviewRuns.tenantId, input.tenantId), eq(reviewRuns.id, input.runId)))
    .limit(1);
  if (run?.executionArn === null || run?.executionArn === undefined) return { settled: false };
  return settleExecutionPoolReservationDetailedInTx(tx, {
    tenantId: input.tenantId,
    executionArn: run.executionArn,
    actualUnits: input.actualUnits,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}

/** Idempotently settles a `review_runs` row's reservation in its own tenant transaction with detailed output. */
export async function settleRunPoolReservationDetailed(
  db: Database,
  input: {
    tenantId?: string;
    runId: string;
    actualUnits: number;
    now?: Date;
  },
): Promise<SettleExecutionPoolResult> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  return withTenant(db, tenantId, (tx) =>
    settleRunPoolReservationDetailedInTx(tx, {
      tenantId,
      runId: input.runId,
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
  const res = await settleRunPoolReservationDetailedInTx(tx, input);
  return res.settled;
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
  const res = await settleRunPoolReservationDetailed(db, input);
  return res.settled;
}

/** Releases a reserved slot cleanly when a run is canceled or superseded before execution. */
export async function releasePoolUnits(
  db: Database,
  input: {
    tenantId?: string;
    reservedUnits: number;
    overageReservedUnits?: number;
    now?: Date;
    billingPeriod?: string;
  },
): Promise<void> {
  await settlePoolUnits(db, { ...input, actualUnits: 0 });
}

/** Overrides or initializes a tenant's monthly allowance, burst bucket, concurrency, overage, and sub-limits. */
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
    overageEnabled?: boolean;
    overageCapUsd?: number | null;
    overageUnitsCap?: number | null;
  },
): Promise<TenantPoolAllowanceRow> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  const period = input.billingPeriod ?? getBillingPeriodKey(now);
  const burstDay = utcDateString(now);
  const available = input.burstBucketAvailable ?? input.burstBucketCapacity;
  let computedOverageUnitsCap: string | null | undefined;
  if (input.overageUnitsCap !== undefined) {
    computedOverageUnitsCap =
      input.overageUnitsCap === null ? null : roundUnits(input.overageUnitsCap).toFixed(4);
  } else if (input.overageCapUsd !== undefined) {
    computedOverageUnitsCap =
      input.overageCapUsd === null
        ? null
        : overageUnitsFromCapUsd(input.overageCapUsd, DEFAULT_OVERAGE_UNIT_PRICE_USD).toFixed(4);
  }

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
        overageEnabled: input.overageEnabled ?? false,
        overageUnitsCap: computedOverageUnitsCap ?? null,
        overageUnitsUsed: "0.0000",
        overageUnitsReserved: "0.0000",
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
          ...(input.overageEnabled === undefined ? {} : { overageEnabled: input.overageEnabled }),
          ...(computedOverageUnitsCap === undefined
            ? {}
            : { overageUnitsCap: computedOverageUnitsCap }),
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
 * working-day burst or monthly/overage cap boundaries when applicable.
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
  } else if (options.reason === "monthly_exhausted" || options.reason === "overage_cap_reached") {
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
 * How much a queued job does for its head (NIC-2122, NIC-2124): 4 a full review, 3 a `review`
 * command or a full review that may read only what an earlier one missed (`restOnly`, NIC-2568),
 * 2 only the decision again (`claimsOnly`: a `review` of a reviewed head, a verify result), 1 an
 * `override`'s (NIC-2196: any of those decides with it), 0 the rest (a plain push or label, or
 * replies). A base change is 3 (NIC-2363): it may review. A job never replaces or cancels one for
 * its head that does more.
 */
function jobRank(payload: SQL | typeof priorityReviewQueue.jobPayload): SQL<number> {
  return sql<number>`(case
    when ${payload}->'fullForApproval' is not null then 4
    when ${payload}->>'requested' = 'full_review' and ${payload}->'restOnly' is null then 4
    when ${payload}->>'requested' = 'full_review' then 3
    when ${payload}->'baseChanged' is not null then 3
    when ${payload}->>'requested' = 'review' and ${payload}->'claimsOnly' is null then 3
    when ${payload}->'overrideDecision' is not null then 1
    when ${payload}->>'requested' = 'review' then 2
    else 0 end)`;
}

/** Whether a queued entry does more for its head than `job` (`jobRank`). */
function doesMoreThan(job: Record<string, unknown>): SQL {
  const rank = jobRank(sql`${JSON.stringify(job)}::jsonb`);
  return sql`${jobRank(priorityReviewQueue.jobPayload)} > ${rank}`;
}

/**
 * Whether a queued entry is a person's `review` that only decides again, and `job` that decision
 * when nobody asked for it (`verifySettled`, NIC-2354): as strong, but a push carries only the
 * `review` on.
 */
function askedUnlike(job: Record<string, unknown>): SQL {
  const [entry, started] = [priorityReviewQueue.jobPayload, sql`${JSON.stringify(job)}::jsonb`];
  return sql`(${jobRank(entry)} = 2 and ${jobRank(started)} = 2
    and ${entry}->'verifySettled' is null and ${started}->'verifySettled' is not null)`;
}

/**
 * Enqueues a review job into the 4-lane priority queue when pool capacity/burst/allowance is full,
 * canceling any older queued SHA entries for the same PR and returning the item's live position and ETA.
 * An entry in the job's lane that does more for its head (`jobRank`) stays, and the job isn't queued
 * itself: that run makes the decision and answers the replies, from what's stored by then.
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
    /** Queued also beside an entry in a lane before its own (NIC-2126). */
    beside?: boolean;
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
              not(doesMoreThan(input.jobPayload)),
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

    const stronger = and(eq(priorityReviewQueue.lane, input.lane), doesMoreThan(input.jobPayload));
    const [kept] = await tx
      .select()
      .from(priorityReviewQueue)
      .where(
        and(
          eq(priorityReviewQueue.tenantId, tenantId),
          sql`lower(${priorityReviewQueue.repo}) = ${repoLower}`,
          eq(priorityReviewQueue.prNumber, input.prNumber),
          eq(priorityReviewQueue.headSha, input.headSha),
          eq(priorityReviewQueue.status, "queued"),
          input.conversationOnly === true || input.beside === true
            ? stronger
            : or(lt(priorityReviewQueue.lane, input.lane), stronger),
        ),
      )
      .orderBy(asc(priorityReviewQueue.lane), asc(priorityReviewQueue.seq))
      .limit(1);

    const inserted =
      kept ??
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
              actor: input.actor,
              botActor: input.botActor === true,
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
 * The names (lower case) of the tenant's repositories someone turned off. An entry whose name has no
 * row (a rename under way, a repository removed, none ever stored) isn't of one.
 */
function turnedOffRepositories(tenantId: string): SQL {
  const { repo, enabled } = tenantRepositories;
  return sql`(select lower(${repo}) from ${tenantRepositories}
    where ${tenantRepositories.tenantId} = ${tenantId} and not ${enabled})`;
}

/**
 * Cancels the tenant's queued entries of repositories turned off since they were queued (NIC-2516),
 * with the reason the dispatcher's gate gives, and returns them.
 */
export async function cancelQueuedOfTurnedOffRepositories(
  db: Database,
  tenantId: string,
  now: Date = new Date(),
): Promise<PriorityQueueRow[]> {
  assertTenantId(tenantId);
  return withTenant(db, tenantId, (tx) =>
    tx
      .update(priorityReviewQueue)
      .set({ status: "canceled", canceledReason: "repository_disabled", updatedAt: now })
      .where(
        and(
          eq(priorityReviewQueue.tenantId, tenantId),
          eq(priorityReviewQueue.status, "queued"),
          sql`lower(${priorityReviewQueue.repo}) in ${turnedOffRepositories(tenantId)}`,
        ),
      )
      .returning(),
  );
}

/**
 * Drains queued items for a tenant in strict 4-lane / FIFO order (`lane ASC, seq ASC`).
 * Repo/person daily sub-limits skip only the blocked scope so unrelated PRs/authors keep moving.
 * Leaves those of a repository turned off since the pass canceled such entries to the next pass.
 */
export async function drainPriorityQueue(
  db: Database,
  input: {
    tenantId?: string;
    limit?: number;
    now?: Date;
    activeRunsOverride?: number;
    globalActiveRuns?: number;
    maxGlobalConcurrentRuns?: number;
    skipEtaSnapshot?: boolean;
  } = {},
): Promise<{
  dispatched: { entry: PriorityQueueRow; reservedUnits: number; overageReservedUnits: number }[];
  remaining: QueuedEntryEta[];
  blockedReason?: PoolDeferralReason;
}> {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  const maxDrain = Math.max(1, input.limit ?? 20);
  let globalActiveRuns = input.globalActiveRuns;
  if (globalActiveRuns === undefined && input.maxGlobalConcurrentRuns !== undefined) {
    globalActiveRuns = await countGlobalActiveRuns(db, now);
  }

  return withTenant(db, tenantId, async (tx) => {
    const candidates = await tx
      .select()
      .from(priorityReviewQueue)
      .where(
        and(
          eq(priorityReviewQueue.tenantId, tenantId),
          eq(priorityReviewQueue.status, "queued"),
          sql`lower(${priorityReviewQueue.repo}) not in ${turnedOffRepositories(tenantId)}`,
        ),
      )
      .orderBy(asc(priorityReviewQueue.lane), asc(priorityReviewQueue.seq))
      .for("update", { skipLocked: true });

    const dispatched: {
      entry: PriorityQueueRow;
      reservedUnits: number;
      overageReservedUnits: number;
    }[] = [];
    let blockedReason: PoolDeferralReason | undefined;
    let activeCountOverride = input.activeRunsOverride;

    for (const candidate of candidates) {
      if (dispatched.length >= maxDrain) break;
      const units = roundUnits(Number(candidate.estimatedUnits));
      const currentGlobalActive =
        globalActiveRuns === undefined ? undefined : globalActiveRuns + dispatched.length;
      const slot = await acquirePoolDispatchSlotInTx(tx, {
        tenantId,
        repo: candidate.repo,
        actor: candidate.actor,
        units,
        now,
        ...(activeCountOverride === undefined ? {} : { activeRunsOverride: activeCountOverride }),
        ...(currentGlobalActive === undefined ? {} : { globalActiveRuns: currentGlobalActive }),
        ...(input.maxGlobalConcurrentRuns === undefined
          ? {}
          : { maxGlobalConcurrentRuns: input.maxGlobalConcurrentRuns }),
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
      dispatched.push({
        entry: marked ?? candidate,
        reservedUnits: slot.reservedUnits,
        overageReservedUnits: slot.overageReservedUnits,
      });
    }

    if (input.skipEtaSnapshot === true) {
      return {
        dispatched,
        remaining: [],
        ...(blockedReason === undefined ? {} : { blockedReason }),
      };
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
  reason?: PoolDeferralReason,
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
    return computeQueueEtas(rows, {
      now,
      maxConcurrentRuns: defaults.maxConcurrentRuns,
      ...(reason === undefined ? {} : { reason }),
    });
  });
}

/** Whether the daily limit per person keeps `actor` from starting a run of `units` today. */
export async function personAtDailyLimit(
  db: Database,
  input: { tenantId: string; actor: string; units: number; now: Date },
): Promise<boolean> {
  const { tenantId, now } = input;
  assertTenantId(tenantId);
  const [allowance, usage, byo] = [tenantPoolAllowances, tenantPoolSubUsage, tenantByoCredentials];
  const rows = await withTenant(db, tenantId, (tx) =>
    tx
      .select({ id: usage.id })
      .from(usage)
      .innerJoin(allowance, eq(allowance.tenantId, usage.tenantId))
      .where(
        and(
          eq(usage.tenantId, tenantId),
          eq(usage.usageDay, utcDateString(now)),
          eq(usage.scopeKind, "person"),
          eq(usage.scopeKey, normalizeContributorLogin(input.actor)),
          eq(allowance.billingPeriod, getBillingPeriodKey(now)),
          sql`${usage.unitsUsed} + ${input.units}::numeric > ${allowance.perPersonDailyLimit}`,
          // A tenant's own key has no daily limits.
          sql`not exists (select 1 from ${byo} where ${byo.tenantId} = ${tenantId} and ${byo.status} = 'active')`,
        ),
      ),
  );
  return rows.length > 0;
}

/**
 * A PR's queued entries, in the order they'd start. With `taken`, also those for that head a pass
 * took since then, whether or not their executions started (NIC-2125).
 */
export async function listQueuedForPr(
  db: Database,
  input: {
    tenantId: string;
    repo: string;
    prNumber: number;
    taken?: { headSha: string; since: Date } | undefined;
  },
): Promise<PriorityQueueRow[]> {
  assertTenantId(input.tenantId);
  const { status, headSha, dispatchedAt } = priorityReviewQueue;
  const taken =
    input.taken === undefined
      ? undefined
      : and(
          eq(status, "dispatched"),
          eq(headSha, input.taken.headSha),
          gte(dispatchedAt, input.taken.since),
        );
  return withTenant(db, input.tenantId, (tx) =>
    tx
      .select()
      .from(priorityReviewQueue)
      .where(
        and(
          eq(priorityReviewQueue.tenantId, input.tenantId),
          eq(priorityReviewQueue.repo, input.repo.trim().toLowerCase()),
          eq(priorityReviewQueue.prNumber, input.prNumber),
          or(eq(status, "queued"), taken),
        ),
      )
      .orderBy(asc(priorityReviewQueue.lane), asc(priorityReviewQueue.seq)),
  );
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

/** How long passes keep trying to close a canceled entry's check run (its repo may be gone). */
const CLOSE_CANCELED_MS = 24 * 60 * 60 * 1000;

/**
 * A canceled entry whose check run may still be open: the queue pass marks it once closed.
 * Canceling sets `updatedAt`, and a try that fails doesn't.
 */
function canceledCheckRunOpen(now: Date) {
  return and(
    eq(priorityReviewQueue.status, "canceled"),
    gte(priorityReviewQueue.updatedAt, new Date(now.getTime() - CLOSE_CANCELED_MS)),
    isNotNull(priorityReviewQueue.checkRunId),
    or(
      isNull(priorityReviewQueue.canceledReason),
      notLike(priorityReviewQueue.canceledReason, "%[check-closed]"),
    ),
  );
}

/**
 * The canceled entries whose check run is to be closed now (NIC-2090): no review of the commit is
 * queued or running, on any PR. The others wait for a later pass, or for that review's own end.
 * Newest first, so ones that can't be closed don't hold up later ones.
 */
export async function listCanceledToClose(
  db: Database,
  tenantId: string,
  now: Date = new Date(),
): Promise<PriorityQueueRow[]> {
  assertTenantId(tenantId);
  const { repo, headSha, status } = priorityReviewQueue;
  return withTenant(db, tenantId, async (tx) => {
    const inTenant = eq(priorityReviewQueue.tenantId, tenantId);
    const canceled = await tx
      .select()
      .from(priorityReviewQueue)
      .where(and(inTenant, canceledCheckRunOpen(now)))
      .orderBy(desc(priorityReviewQueue.updatedAt));
    const left: PriorityQueueRow[] = [];
    for (const row of canceled) {
      const queued = await tx
        .select({ id: priorityReviewQueue.id })
        .from(priorityReviewQueue)
        .where(and(inTenant, eq(repo, row.repo), eq(headSha, row.headSha), eq(status, "queued")))
        .limit(1);
      const running = and(
        eq(dispatchedExecutions.repo, row.repo),
        eq(dispatchedExecutions.headSha, row.headSha),
      );
      if (queued.length > 0) continue;
      if ((await countActiveTenantRunsInTx(tx, tenantId, now, running)) === 0) left.push(row);
    }
    return left;
  });
}

/** A head whose queue check run a run or a canceled entry leaves open. */
export interface HeadLeft {
  installationId: number;
  repo: string;
  pull: number;
  headSha: string;
  /** The run's, or the entry's, job was a base change's (NIC-2363). */
  baseChanged?: true;
}

/**
 * The head an ended run (or an execution that never had one) was for, when the queue may have
 * left its check run open there (NIC-1758): the queue dispatched a review of the head, or
 * canceled one and hasn't closed its check run (NIC-2090), and no other review of it is queued or
 * running, on any PR: a check run belongs to the commit.
 */
export async function headLeftByQueue(
  db: Database,
  tenantId: string,
  ended: { runId: string } | { executionArn: string },
  now: Date = new Date(),
): Promise<HeadLeft | undefined> {
  assertTenantId(tenantId);
  const { executionArn, repo, number, headSha } = dispatchedExecutions;
  return withTenant(db, tenantId, async (tx) => {
    const entries = await tx
      .select({
        executionArn,
        status: priorityReviewQueue.status,
        request: dispatchedExecutions.request,
        left: { installationId: priorityReviewQueue.installationId, repo, pull: number, headSha },
      })
      .from(dispatchedExecutions)
      .innerJoin(
        priorityReviewQueue,
        and(
          eq(priorityReviewQueue.tenantId, tenantId),
          eq(priorityReviewQueue.repo, repo),
          eq(priorityReviewQueue.headSha, headSha),
          or(ne(priorityReviewQueue.status, "canceled"), canceledCheckRunOpen(now)),
        ),
      )
      .leftJoin(
        reviewRuns,
        and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.executionArn, executionArn)),
      )
      .where(
        and(
          eq(dispatchedExecutions.tenantId, tenantId),
          "runId" in ended ? eq(reviewRuns.id, ended.runId) : eq(executionArn, ended.executionArn),
        ),
      );
    const [entry] = entries;
    if (entry === undefined || entries.some(({ status }) => status === "queued")) return undefined;
    const request = entry.request as { baseChanged?: unknown } | null;
    const left: HeadLeft =
      request?.baseChanged === true ? { ...entry.left, baseChanged: true } : entry.left;
    const others = and(
      ne(executionArn, entry.executionArn),
      eq(repo, left.repo),
      eq(headSha, left.headSha),
    );
    return (await countActiveTenantRunsInTx(tx, tenantId, now, others)) === 0 ? left : undefined;
  });
}

/**
 * Cancels queued entries for a closed or superseded PR and returns the canceled rows. Leaves those
 * for `keepHeadSha`, and those that do more for the head than `keepStronger`'s job, which started
 * (`jobRank`), or that someone asked for when nobody asked for that job (`askedUnlike`).
 */
export async function cancelQueuedReviewsForPr(
  db: Database,
  input: {
    tenantId?: string;
    repo: string;
    prNumber: number;
    reason: string;
    keepHeadSha?: string;
    keepStronger?: { headSha: string; job: Record<string, unknown> };
    /** Only these entries. */
    ids?: readonly string[];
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
          ...(input.ids === undefined ? [] : [inArray(priorityReviewQueue.id, [...input.ids])]),
          ...(input.keepHeadSha === undefined
            ? []
            : [ne(priorityReviewQueue.headSha, input.keepHeadSha)]),
          ...(input.keepStronger === undefined
            ? []
            : [
                or(
                  ne(priorityReviewQueue.headSha, input.keepStronger.headSha),
                  and(
                    not(doesMoreThan(input.keepStronger.job)),
                    not(askedUnlike(input.keepStronger.job)),
                  ),
                ),
              ]),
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
  now: Date = new Date(),
): Promise<boolean> {
  assertTenantId(tenantId);
  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ id: priorityReviewQueue.id })
      .from(priorityReviewQueue)
      .where(
        and(
          eq(priorityReviewQueue.tenantId, tenantId),
          or(eq(priorityReviewQueue.status, "queued"), canceledCheckRunOpen(now)),
        ),
      )
      .limit(1);
    return row !== undefined;
  });
}
