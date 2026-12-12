import { getBillingPeriodKey } from "@lgtmoose/config";
import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { countActiveContributors } from "./contributors.js";
import {
  DEFAULT_POOL_ALLOWANCES,
  PRIORITY_LANE_LABELS,
  computeQueueEtas,
  isWorkingDayUtc,
  nextBillingPeriodStartUtc,
  nextWorkingDayStartUtc,
  resolvePoolAllowanceConfig,
  roundUnits,
  utcDateString,
  type PoolDeferralReason,
  type PriorityLane,
} from "./pooled-queue.js";
import {
  DEFAULT_TENANT_ID,
  dispatchedExecutions,
  priorityReviewQueue,
  reviewRuns,
  tenantMembers,
  tenantPoolAllowances,
  tenantPoolSubUsage,
  tenantTicketCredentials,
  tenants,
} from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import type { TenantPlan } from "./tenants.js";
import type { Database } from "./usage.js";

type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

export const CLOUD_TENANT_SECRET_PREFIX = "lgtmoose/cloud/tenants/";
export const TICKET_PROVIDERS = ["linear"] as const;
export type TicketCredentialProvider = (typeof TICKET_PROVIDERS)[number];
export const TICKET_CREDENTIAL_STATUSES = ["active", "paused", "removed"] as const;
export type TicketCredentialStatus = (typeof TICKET_CREDENTIAL_STATUSES)[number];
export type TenantMemberRole = "owner" | "member";

export type TenantTicketCredentialRow = typeof tenantTicketCredentials.$inferSelect;
export type TenantMemberRow = typeof tenantMembers.$inferSelect;

const STALE_DISPATCH_MS = 6 * 3600 * 1000;
const LINEAR_TEAM_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,15}$/;

function isPermissionDenied(error: unknown): boolean {
  const err = error as { code?: string; cause?: { code?: string } };
  return (err.code ?? err.cause?.code) === "42501";
}

/** Builds canonical tenant-scoped secret name (`lgtmoose/cloud/tenants/<tenantId>/tickets/linear`). */
export function buildLinearTicketSecretName(tenantId: string): string {
  assertTenantId(tenantId);
  return `${CLOUD_TENANT_SECRET_PREFIX}${tenantId.toLowerCase()}/tickets/linear`;
}

/** Validates a Linear API key and returns only its last 4 characters for non-secret display. */
export function validateLinearApiKeyLast4(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed.startsWith("lin_api_") || trimmed.length < 16) {
    throw new Error("Linear API keys must start with lin_api_ and be at least 16 characters.");
  }
  return trimmed.slice(-4);
}

/** Normalizes Linear team keys (uppercase, deduplicated). Rejects malformed keys. */
export function normalizeLinearTeamKeys(teamKeys: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of teamKeys) {
    const key = raw.trim().toUpperCase();
    if (key === "") continue;
    if (!LINEAR_TEAM_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid Linear team key "${raw}": expected 1-16 uppercase letters/digits.`);
    }
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(key);
    }
  }
  return normalized;
}

/** Reads the tenant's ticket credential metadata row (never plaintext secrets). */
export async function getTenantTicketCredential<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  provider: TicketCredentialProvider = "linear",
): Promise<TenantTicketCredentialRow | undefined> {
  assertTenantId(tenantId);
  try {
    return await withTenant(db as unknown as Database, tenantId, async (tx) => {
      const [row] = await tx
        .select()
        .from(tenantTicketCredentials)
        .where(
          and(
            eq(tenantTicketCredentials.tenantId, tenantId),
            eq(tenantTicketCredentials.provider, provider),
          ),
        )
        .limit(1);
      return row;
    });
  } catch (error) {
    if (isPermissionDenied(error)) return undefined;
    throw error;
  }
}

/** Returns the active ticket credential metadata row when `status === "active"`. */
export async function getActiveTenantTicketCredential<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  provider: TicketCredentialProvider = "linear",
): Promise<TenantTicketCredentialRow | undefined> {
  const row = await getTenantTicketCredential(db, tenantId, provider);
  return row?.status === "active" ? row : undefined;
}

/** Inserts or updates the tenant's Linear ticket credential metadata inside `withTenant`. */
export async function upsertTenantTicketCredential<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  input: {
    secretArn: string;
    keyLast4: string;
    teamKeys: readonly string[];
    status?: TicketCredentialStatus;
    updatedBy: string;
    now?: Date;
  },
): Promise<TenantTicketCredentialRow> {
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  const teamKeys = normalizeLinearTeamKeys(input.teamKeys);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [row] = await tx
      .insert(tenantTicketCredentials)
      .values({
        tenantId,
        provider: "linear",
        secretArn: input.secretArn,
        keyLast4: input.keyLast4,
        teamKeys,
        status: input.status ?? "active",
        updatedBy: input.updatedBy,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [tenantTicketCredentials.tenantId, tenantTicketCredentials.provider],
        set: {
          secretArn: input.secretArn,
          keyLast4: input.keyLast4,
          teamKeys,
          status: input.status ?? "active",
          updatedBy: input.updatedBy,
          updatedAt: now,
        },
      })
      .returning();
    if (row === undefined) {
      throw new Error("Failed to store tenant ticket credential metadata.");
    }
    return row;
  });
}

/** Marks the tenant's Linear ticket credential removed inside `withTenant`. */
export async function removeTenantTicketCredential<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  input: { updatedBy: string; now?: Date },
): Promise<TenantTicketCredentialRow | undefined> {
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [row] = await tx
      .update(tenantTicketCredentials)
      .set({
        status: "removed",
        teamKeys: [],
        updatedBy: input.updatedBy,
        updatedAt: now,
      })
      .where(
        and(
          eq(tenantTicketCredentials.tenantId, tenantId),
          eq(tenantTicketCredentials.provider, "linear"),
        ),
      )
      .returning();
    return row;
  });
}

/** Lists active org members for `tenantId` inside `withTenant`, sorted by login. */
export async function listTenantMembers<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>, tenantId: string): Promise<TenantMemberRow[]> {
  assertTenantId(tenantId);
  try {
    return await withTenant(db as unknown as Database, tenantId, (tx) =>
      tx
        .select()
        .from(tenantMembers)
        .where(eq(tenantMembers.tenantId, tenantId))
        .orderBy(asc(tenantMembers.login)),
    );
  } catch (error) {
    if (isPermissionDenied(error)) return [];
    throw error;
  }
}

/** Reads a verified org member's live `dashboardRole` for `(tenantId, githubUserId)`. */
export async function getTenantMemberDashboardRole<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  githubUserId: number,
): Promise<TenantMemberRole | undefined> {
  assertTenantId(tenantId);
  if (!Number.isSafeInteger(githubUserId) || githubUserId <= 0) return undefined;
  try {
    return await withTenant(db as unknown as Database, tenantId, async (tx) => {
      const [row] = await tx
        .select({ dashboardRole: tenantMembers.dashboardRole })
        .from(tenantMembers)
        .where(
          and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.githubUserId, githubUserId)),
        )
        .limit(1);
      return row?.dashboardRole;
    });
  } catch (error) {
    if (isPermissionDenied(error)) return undefined;
    throw error;
  }
}

/**
 * Records or refreshes a verified org member on GitHub OAuth sign-in.
 * Preserves existing `dashboardRole` overrides across subsequent logins while refreshing `githubRole`.
 */
export async function upsertTenantMemberOnLogin<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  input: {
    githubUserId: number;
    login: string;
    githubRole: TenantMemberRole;
    now?: Date;
  },
): Promise<TenantMemberRow> {
  assertTenantId(tenantId);
  if (!Number.isSafeInteger(input.githubUserId) || input.githubUserId <= 0) {
    throw new Error(`Invalid githubUserId: ${input.githubUserId}`);
  }
  const now = input.now ?? new Date();
  const normalizedLogin = input.login.trim().toLowerCase();
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [row] = await tx
      .insert(tenantMembers)
      .values({
        tenantId,
        githubUserId: input.githubUserId,
        login: normalizedLogin,
        githubRole: input.githubRole,
        dashboardRole: input.githubRole,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [tenantMembers.tenantId, tenantMembers.githubUserId],
        set: {
          login: normalizedLogin,
          githubRole: input.githubRole,
          lastSeenAt: now,
          updatedAt: now,
        },
      })
      .returning();
    if (row === undefined) {
      throw new Error("Failed to upsert tenant member.");
    }
    return row;
  });
}

export type UpdateMemberRoleResult =
  { ok: true; member: TenantMemberRow } | { ok: false; reason: "not_found" | "sole_owner" };

/**
 * Updates a member's dashboard role inside a locked tenant transaction, refusing any change that
 * would demote the last remaining dashboard owner.
 */
export async function updateTenantMemberDashboardRole<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  input: {
    memberId?: string;
    githubUserId?: number;
    login?: string;
    dashboardRole: TenantMemberRole;
    updatedBy: string;
    now?: Date;
  },
): Promise<UpdateMemberRoleResult> {
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(tenantMembers)
      .where(eq(tenantMembers.tenantId, tenantId))
      .for("update");
    const targetLogin = input.login?.trim().toLowerCase();
    const target = rows.find((row) => {
      if (input.memberId !== undefined) return row.id === input.memberId;
      if (input.githubUserId !== undefined) return row.githubUserId === input.githubUserId;
      if (targetLogin !== undefined) return row.login.toLowerCase() === targetLogin;
      return false;
    });
    if (target === undefined) {
      return { ok: false, reason: "not_found" };
    }
    if (input.dashboardRole === "member" && target.dashboardRole === "owner") {
      const ownerCount = rows.filter((row) => row.dashboardRole === "owner").length;
      if (ownerCount <= 1) {
        return { ok: false, reason: "sole_owner" };
      }
    }
    if (target.dashboardRole === input.dashboardRole) {
      return { ok: true, member: target };
    }
    const [updated] = await tx
      .update(tenantMembers)
      .set({
        dashboardRole: input.dashboardRole,
        updatedBy: input.updatedBy,
        updatedAt: now,
      })
      .where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.id, target.id)))
      .returning();
    return updated === undefined
      ? { ok: false, reason: "not_found" }
      : { ok: true, member: updated };
  });
}

export interface TenantSpendLimitsInput {
  monthlyUsd?: number | null | undefined;
  perRepoMonthlyUsd?: number | null | undefined;
  overageCapUsd?: number | null | undefined;
  overageEnabled?: boolean | undefined;
}

/** Updates monthly / per-repo / overage USD caps and opt-in overage toggle inside `tenants.limits`, syncing active pool row. */
export async function updateTenantSpendLimits<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  input: TenantSpendLimitsInput,
  now: Date = new Date(),
): Promise<{ plan: TenantPlan; limits: Record<string, unknown> } | undefined> {
  assertTenantId(tenantId);
  const { DEFAULT_OVERAGE_UNIT_PRICE_USD, overageUnitsFromCapUsd } =
    await import("@lgtmoose/config");
  const client = db as unknown as AnyPgDb;
  const [existing] = await client
    .select({ plan: tenants.plan, limits: tenants.limits })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  if (existing === undefined) return undefined;

  const nextLimits: Record<string, unknown> = { ...existing.limits };
  const applyField = (
    key: "monthlyUsd" | "perRepoMonthlyUsd" | "overageCapUsd",
    val: number | null | undefined,
  ) => {
    if (val === undefined) return;
    if (val === null) {
      delete nextLimits[key];
      return;
    }
    if (!Number.isFinite(val) || val < 0) {
      throw new RangeError(`${key} must be a finite non-negative number.`);
    }
    nextLimits[key] = Math.round(val * 100) / 100;
  };
  applyField("monthlyUsd", input.monthlyUsd);
  applyField("perRepoMonthlyUsd", input.perRepoMonthlyUsd);
  applyField("overageCapUsd", input.overageCapUsd);
  if (input.overageEnabled !== undefined) {
    nextLimits.overageEnabled = input.overageEnabled;
  }

  const [updated] = await client
    .update(tenants)
    .set({ limits: nextLimits, updatedAt: now })
    .where(eq(tenants.id, tenantId))
    .returning({ plan: tenants.plan, limits: tenants.limits });

  if (
    updated !== undefined &&
    (input.overageEnabled !== undefined || input.overageCapUsd !== undefined)
  ) {
    const period = getBillingPeriodKey(now);
    const overageCapUsd =
      typeof nextLimits.overageCapUsd === "number" && Number.isFinite(nextLimits.overageCapUsd)
        ? nextLimits.overageCapUsd
        : undefined;
    const overageUnitsCap =
      overageCapUsd === undefined
        ? null
        : overageUnitsFromCapUsd(overageCapUsd, DEFAULT_OVERAGE_UNIT_PRICE_USD).toFixed(4);
    try {
      await withTenant(db as unknown as Database, tenantId, (tx) =>
        tx
          .update(tenantPoolAllowances)
          .set({
            overageEnabled: nextLimits.overageEnabled === true,
            overageUnitsCap,
            updatedAt: now,
          })
          .where(
            and(
              eq(tenantPoolAllowances.tenantId, tenantId),
              eq(tenantPoolAllowances.billingPeriod, period),
            ),
          ),
      );
    } catch (error) {
      if (!isPermissionDenied(error)) throw error;
    }
  }

  return updated;
}

export interface CloudQueueEntryView {
  id: string;
  repo: string;
  prNumber: number;
  headSha: string;
  lane: PriorityLane;
  laneLabel: string;
  position: number;
  estimatedWaitSeconds: number;
  estimatedStartAt: string;
  status: string;
  actor: string;
  enqueuedAt: string;
}

export interface TenantUsageHeadroomSnapshot {
  plan: TenantPlan;
  allowance: {
    billingPeriod: string;
    monthlyUnitsLimit: number;
    monthlyUnitsUsed: number;
    monthlyUnitsReserved: number;
    monthlyUnitsRemaining: number;
    resetsAt: string;
  };
  burst: {
    capacity: number;
    usedToday: number;
    reserved: number;
    remaining: number;
    isWorkingDay: boolean;
    resetsAt: string;
  };
  overage: {
    enabled: boolean;
    unitPriceUsd: number;
    capUsd?: number;
    unitsCap?: number;
    unitsUsed: number;
    unitsReserved: number;
    unitsRemaining?: number;
    usdUsed: number;
  };
  concurrency: {
    active: number;
    limit: number;
  };
  queue: CloudQueueEntryView[];
  activeContributors: {
    billingPeriod: string;
    count: number;
  };
}

/**
 * Reads live Cloud allowance headroom, working-day burst bucket, opt-in overage metering, active
 * concurrency, queued priority runs with ETAs, and active contributor count (`NIC-1566`, `NIC-1571`, `NIC-1067`).
 */
export async function getTenantUsageHeadroomSnapshot<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string = DEFAULT_TENANT_ID,
  now: Date = new Date(),
): Promise<TenantUsageHeadroomSnapshot> {
  assertTenantId(tenantId);
  const { DEFAULT_OVERAGE_UNIT_PRICE_USD, overageUsdFromUnits } = await import("@lgtmoose/config");
  const pgDb = db as unknown as Database;
  const billingPeriod = getBillingPeriodKey(now);
  const todayStr = utcDateString(now);
  const workingDay = isWorkingDayUtc(now);
  const monthReset = nextBillingPeriodStartUtc(now).toISOString();
  const burstReset = nextWorkingDayStartUtc(now).toISOString();

  let plan: TenantPlan = "self_hosted";
  let limits: Record<string, unknown> = {};
  try {
    const [tenantRow] = await (db as unknown as AnyPgDb)
      .select({ plan: tenants.plan, limits: tenants.limits })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    if (tenantRow !== undefined) {
      plan = tenantRow.plan;
      limits = tenantRow.limits;
    }
  } catch (error) {
    if (!isPermissionDenied(error)) throw error;
    plan = tenantId === DEFAULT_TENANT_ID ? "self_hosted" : "trial";
  }

  const config = resolvePoolAllowanceConfig(plan, limits);
  const [contributors, snapshot] = await Promise.all([
    countActiveContributors(pgDb, { at: now, tenantId }),
    withTenant(pgDb, tenantId, async (tx) => {
      const [allowanceRow] = await tx
        .select()
        .from(tenantPoolAllowances)
        .where(
          and(
            eq(tenantPoolAllowances.tenantId, tenantId),
            eq(tenantPoolAllowances.billingPeriod, billingPeriod),
          ),
        )
        .limit(1);

      const monthlyLimit =
        allowanceRow === undefined
          ? config.monthlyUnitsLimit
          : Number(allowanceRow.monthlyUnitsLimit);
      const monthlyUsed = allowanceRow === undefined ? 0 : Number(allowanceRow.monthlyUnitsUsed);
      const monthlyReserved =
        allowanceRow === undefined ? 0 : Number(allowanceRow.monthlyUnitsReserved);
      const monthlyRemaining = roundUnits(
        Math.max(0, monthlyLimit - monthlyUsed - monthlyReserved),
      );

      const burstCapacity =
        allowanceRow === undefined
          ? config.burstBucketCapacity
          : Number(allowanceRow.burstBucketCapacity);
      let burstAvailable = burstCapacity;
      if (allowanceRow !== undefined) {
        burstAvailable =
          allowanceRow.burstDay < todayStr && workingDay
            ? burstCapacity
            : Number(allowanceRow.burstBucketAvailable);
      }

      const [subRows] = await tx
        .select({ total: sql<string>`coalesce(sum(${tenantPoolSubUsage.unitsUsed}), 0)` })
        .from(tenantPoolSubUsage)
        .where(
          and(
            eq(tenantPoolSubUsage.tenantId, tenantId),
            eq(tenantPoolSubUsage.usageDay, todayStr),
            eq(tenantPoolSubUsage.scopeKind, "repo"),
          ),
        );
      const usedToday = roundUnits(Number(subRows?.total ?? 0));
      const burstRemaining = roundUnits(Math.min(Math.max(0, burstAvailable), monthlyRemaining));

      const overageEnabled =
        allowanceRow === undefined ? config.overageEnabled : allowanceRow.overageEnabled;
      let overageUnitsCap: number | undefined;
      if (allowanceRow === undefined) {
        overageUnitsCap = config.overageUnitsCap;
      } else if (allowanceRow.overageUnitsCap !== null) {
        overageUnitsCap = roundUnits(Number(allowanceRow.overageUnitsCap));
      }
      const overageUnitsUsed =
        allowanceRow === undefined ? 0 : roundUnits(Number(allowanceRow.overageUnitsUsed));
      const overageUnitsReserved =
        allowanceRow === undefined ? 0 : roundUnits(Number(allowanceRow.overageUnitsReserved));
      const overageUnitsRemaining =
        overageUnitsCap === undefined
          ? undefined
          : roundUnits(Math.max(0, overageUnitsCap - overageUnitsUsed - overageUnitsReserved));

      let activeRuns = 0;
      try {
        const cutoff = new Date(now.getTime() - STALE_DISPATCH_MS).toISOString();
        const [activeRow] = await tx
          .select({ count: sql<number>`count(*)::int` })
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
              gt(dispatchedExecutions.createdAt, new Date(cutoff)),
              or(isNull(reviewRuns.status), sql`${reviewRuns.status} in ('queued', 'running')`),
            ),
          );
        activeRuns = activeRow?.count ?? 0;
      } catch (error) {
        if (!isPermissionDenied(error)) throw error;
      }

      const queuedRows = await tx
        .select()
        .from(priorityReviewQueue)
        .where(
          and(eq(priorityReviewQueue.tenantId, tenantId), eq(priorityReviewQueue.status, "queued")),
        )
        .orderBy(asc(priorityReviewQueue.lane), asc(priorityReviewQueue.seq));

      const effectiveConcurrency =
        config.maxConcurrentRuns ?? DEFAULT_POOL_ALLOWANCES[plan].maxConcurrentRuns;
      let queueBlockReason: PoolDeferralReason | undefined;
      if (monthlyRemaining <= 0 || burstRemaining <= 0) {
        if (!overageEnabled) {
          queueBlockReason = monthlyRemaining <= 0 ? "monthly_exhausted" : "burst_exhausted";
        } else if (
          overageUnitsCap === undefined ||
          overageUnitsCap <= 0 ||
          (overageUnitsRemaining ?? 0) <= 0
        ) {
          queueBlockReason = "overage_cap_reached";
        }
      }
      if (queueBlockReason === undefined && activeRuns >= effectiveConcurrency) {
        queueBlockReason = "concurrency_full";
      }

      const etas = computeQueueEtas(queuedRows, {
        now,
        maxConcurrentRuns: effectiveConcurrency,
        ...(queueBlockReason === undefined ? {} : { reason: queueBlockReason }),
      });

      const queue: CloudQueueEntryView[] = etas.map((item) => {
        const lane = item.entry.lane as PriorityLane;
        const estimatedWaitSeconds = Math.max(
          0,
          Math.round((item.estimatedStartAt.getTime() - now.getTime()) / 1000),
        );
        return {
          id: item.entry.id,
          repo: item.entry.repo,
          prNumber: item.entry.prNumber,
          headSha: item.entry.headSha,
          lane,
          laneLabel: PRIORITY_LANE_LABELS[lane] ?? `Lane ${lane}`,
          position: item.position,
          estimatedWaitSeconds,
          estimatedStartAt: item.estimatedStartAt.toISOString(),
          status: item.entry.status,
          actor: item.entry.actor,
          enqueuedAt: item.entry.enqueuedAt.toISOString(),
        };
      });

      const capUsd =
        config.overageCapUsd ??
        (overageUnitsCap === undefined
          ? undefined
          : overageUsdFromUnits(overageUnitsCap, DEFAULT_OVERAGE_UNIT_PRICE_USD));

      return {
        allowance: {
          billingPeriod,
          monthlyUnitsLimit: roundUnits(monthlyLimit),
          monthlyUnitsUsed: roundUnits(monthlyUsed),
          monthlyUnitsReserved: roundUnits(monthlyReserved),
          monthlyUnitsRemaining: monthlyRemaining,
          resetsAt: monthReset,
        },
        burst: {
          capacity: roundUnits(burstCapacity),
          usedToday,
          reserved: monthlyReserved,
          remaining: burstRemaining,
          isWorkingDay: workingDay,
          resetsAt: burstReset,
        },
        overage: {
          enabled: overageEnabled,
          unitPriceUsd: DEFAULT_OVERAGE_UNIT_PRICE_USD,
          ...(capUsd === undefined ? {} : { capUsd }),
          ...(overageUnitsCap === undefined ? {} : { unitsCap: overageUnitsCap }),
          unitsUsed: overageUnitsUsed,
          unitsReserved: overageUnitsReserved,
          ...(overageUnitsRemaining === undefined ? {} : { unitsRemaining: overageUnitsRemaining }),
          usdUsed: overageUsdFromUnits(overageUnitsUsed, DEFAULT_OVERAGE_UNIT_PRICE_USD),
        },
        concurrency: {
          active: activeRuns,
          limit: config.maxConcurrentRuns ?? DEFAULT_POOL_ALLOWANCES[plan].maxConcurrentRuns,
        },
        queue,
      };
    }),
  ]);

  return {
    plan,
    ...snapshot,
    activeContributors: contributors,
  };
}
