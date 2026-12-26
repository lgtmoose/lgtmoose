import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { providerUsage, reviewRuns, tenants } from "./schema.js";
import { withTenant } from "./tenant.js";
import type { TenantPlan } from "./tenants.js";
import { ON_OWN_KEY_SQL, type Database } from "./usage.js";

/** Any Drizzle Postgres database (`node-postgres` or `PGlite`), with or without schema types. */
type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

/** Default monthly plan list prices in USD used when computing implied gross margin. */
export const DEFAULT_PLAN_TIER_PRICES_USD: Readonly<Record<TenantPlan, number>> = {
  open_source: 0,
  trial: 0,
  pro: 29,
  business: 99,
  enterprise: 499,
  self_hosted: 0,
};

/** Default included monthly review volume per paid tier for per-review implied revenue checks. */
export const DEFAULT_PLAN_INCLUDED_REVIEWS: Readonly<Partial<Record<TenantPlan, number>>> = {
  pro: 100,
  business: 400,
  enterprise: 2500,
};

export const DEFAULT_MARGIN_TARGET_PCT = 70;

const USD_SCALE = 10_000;
const PCT_SCALE = 100;

function roundUsd(value: number): number {
  const rounded = Math.round(value * USD_SCALE) / USD_SCALE;
  return rounded === 0 ? 0 : rounded;
}

function roundPct(value: number): number {
  const rounded = Math.round(value * PCT_SCALE) / PCT_SCALE;
  return rounded === 0 ? 0 : rounded;
}

/** Linearly interpolated percentile matching PostgreSQL `percentile_cont(p)` on sorted ascending values. */
export function percentile(sortedValues: readonly number[], p: number): number {
  if (p < 0 || p > 1 || !Number.isFinite(p)) {
    throw new RangeError(`Percentile must be in [0, 1], got ${p}.`);
  }
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return roundUsd(sortedValues[0] ?? 0);
  const pos = (sortedValues.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const lowVal = sortedValues[lo] ?? 0;
  const highVal = sortedValues[hi] ?? 0;
  return roundUsd(lowVal + (highVal - lowVal) * (pos - lo));
}

export interface ReviewCostSample {
  tenantId: string;
  /** What the review cost the deployment: 0 when it all ran on the organization's own key. */
  costUsd: number;
  reviewUnits: number;
}

export interface PlanMarginReport {
  plan: TenantPlan;
  sampleCount: number;
  tenantCount: number;
  /** This cost and the ones below leave out what ran on organizations' own keys (NIC-2466). */
  totalCostUsd: number;
  avgCostUsd: number;
  p50CostUsd: number;
  p95CostUsd: number;
  totalReviewUnits: number;
  avgReviewUnits: number;
  planMonthlyPriceUsd: number;
  includedReviewsPerMonth: number | null;
  impliedRevenuePerReviewUsd: number | null;
  observedGrossMarginPct: number | null;
  p50GrossMarginPct: number | null;
  p95GrossMarginPct: number | null;
  meetsMarginTarget: boolean | null;
}

export interface PlanMarginOptions {
  planPricesUsd?: Partial<Record<TenantPlan, number>>;
  includedReviewsPerMonth?: Partial<Record<TenantPlan, number>>;
  targetMarginPct?: number;
}

function grossMarginPct(revenue: number, cost: number): number | null {
  if (!Number.isFinite(revenue) || revenue <= 0) return null;
  return roundPct(((revenue - cost) / revenue) * 100);
}

/** Computes real cost-per-review percentiles (`p50`, `p95`) and gross-margin metrics for one plan. */
export function computePlanMarginStats(
  plan: TenantPlan,
  samples: readonly ReviewCostSample[],
  options: PlanMarginOptions = {},
): PlanMarginReport {
  const targetMarginPct = options.targetMarginPct ?? DEFAULT_MARGIN_TARGET_PCT;
  const planMonthlyPriceUsd = options.planPricesUsd?.[plan] ?? DEFAULT_PLAN_TIER_PRICES_USD[plan];
  const includedReviewsPerMonth =
    options.includedReviewsPerMonth?.[plan] ?? DEFAULT_PLAN_INCLUDED_REVIEWS[plan] ?? null;

  const tenantCount = new Set(samples.map((sample) => sample.tenantId)).size;
  const sampleCount = samples.length;
  const sortedCosts = samples.map((sample) => sample.costUsd).sort((a, b) => a - b);
  const totalCostUsd = roundUsd(samples.reduce((sum, sample) => sum + sample.costUsd, 0));
  const totalReviewUnits = roundUsd(samples.reduce((sum, sample) => sum + sample.reviewUnits, 0));
  const avgCostUsd = sampleCount === 0 ? 0 : roundUsd(totalCostUsd / sampleCount);
  const avgReviewUnits = sampleCount === 0 ? 0 : roundUsd(totalReviewUnits / sampleCount);
  const p50CostUsd = percentile(sortedCosts, 0.5);
  const p95CostUsd = percentile(sortedCosts, 0.95);

  const impliedRevenuePerReviewUsd =
    planMonthlyPriceUsd > 0 && includedReviewsPerMonth !== null && includedReviewsPerMonth > 0
      ? roundUsd(planMonthlyPriceUsd / includedReviewsPerMonth)
      : null;

  const totalPlanRevenueUsd =
    planMonthlyPriceUsd > 0 && tenantCount > 0 ? planMonthlyPriceUsd * tenantCount : 0;
  const observedGrossMarginPct = grossMarginPct(totalPlanRevenueUsd, totalCostUsd);
  const p50GrossMarginPct =
    impliedRevenuePerReviewUsd === null
      ? null
      : grossMarginPct(impliedRevenuePerReviewUsd, p50CostUsd);
  const p95GrossMarginPct =
    impliedRevenuePerReviewUsd === null
      ? null
      : grossMarginPct(impliedRevenuePerReviewUsd, p95CostUsd);

  let meetsMarginTarget: boolean | null = null;
  if (observedGrossMarginPct !== null) {
    meetsMarginTarget =
      observedGrossMarginPct >= targetMarginPct &&
      (p95GrossMarginPct === null || p95GrossMarginPct >= targetMarginPct);
  }

  return {
    plan,
    sampleCount,
    tenantCount,
    totalCostUsd,
    avgCostUsd,
    p50CostUsd,
    p95CostUsd,
    totalReviewUnits,
    avgReviewUnits,
    planMonthlyPriceUsd,
    includedReviewsPerMonth,
    impliedRevenuePerReviewUsd,
    observedGrossMarginPct,
    p50GrossMarginPct,
    p95GrossMarginPct,
    meetsMarginTarget,
  };
}

export interface CostPerReviewMarginReport {
  since: string;
  until: string;
  targetMarginPct: number;
  plans: PlanMarginReport[];
}

export interface CostPerReviewMarginOptions extends PlanMarginOptions {
  since?: Date;
  until?: Date;
  plans?: readonly TenantPlan[];
  tenantIds?: readonly string[];
}

/** A batch's `provider_usage` rows from this attempt on. */
const FROM_THIS_ATTEMPT = sql`(partition by ${reviewRuns.id}, ${providerUsage.details}->>'batchIndex' order by (${providerUsage.details}->>'attempt')::integer rows between current row and unbounded following)`;

/**
 * Whether the tenant's own key paid for a `provider_usage` row's cost: the attempt ran on it, and
 * either a later attempt's row has a cost, so this one's is its own, or the batch ended with no
 * attempt on another key after it. Otherwise the cost may be that of a later provider whose
 * attempt failed outright or wasn't recorded, so the deployment is taken to have paid, as the
 * spend ledger does (`outputOnOwnKey` in @lgtmoose/pipeline, NIC-2447).
 */
const PAID_BY_OWN_KEY = sql<boolean>`${ON_OWN_KEY_SQL} and (count(${providerUsage.costUsd}) over ${FROM_THIS_ATTEMPT} > 1 or (bool_and(${ON_OWN_KEY_SQL}) over ${FROM_THIS_ATTEMPT} and bool_or(${providerUsage.details}->>'outcome' <> 'fell_back') over ${FROM_THIS_ATTEMPT}))`;

/**
 * Generates the cost-per-review margin report segmented by `tenants.plan` (`NIC-1552`).
 *
 * Iterates per tenant inside `withTenant(db, tenant.id, ...)` so queries remain strictly
 * RLS-compliant on both PGlite and PostgreSQL (`FORCE ROW LEVEL SECURITY` on `review_runs`
 * and `provider_usage`).
 *
 * Costs are what the deployment paid: what ran on an organization's own provider key is left out
 * (NIC-2466), while its reviews and their review units still count. A row that doesn't say who
 * paid is the deployment's, and so is the run's own cost, used when no row has one.
 */
export async function costPerReviewMarginReport<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  options: CostPerReviewMarginOptions = {},
): Promise<CostPerReviewMarginReport> {
  const until = options.until ?? new Date();
  const since = options.since ?? new Date(until.getTime() - 30 * 24 * 3600 * 1000);
  const targetMarginPct = options.targetMarginPct ?? DEFAULT_MARGIN_TARGET_PCT;

  const client = db as unknown as AnyPgDb;
  const conditions = [
    ...(options.plans && options.plans.length > 0
      ? [inArray(tenants.plan, [...options.plans])]
      : []),
    ...(options.tenantIds && options.tenantIds.length > 0
      ? [inArray(tenants.id, [...options.tenantIds])]
      : []),
  ];
  const tenantRows = await client
    .select({ id: tenants.id, plan: tenants.plan })
    .from(tenants)
    .where(conditions.length === 0 ? undefined : and(...conditions));

  const samplesByPlan = new Map<TenantPlan, ReviewCostSample[]>();

  for (const tenant of tenantRows) {
    const runs = await withTenant(db as unknown as Database, tenant.id, async (tx) => {
      const usage = tx
        .select({
          runId: reviewRuns.id,
          runCostUsd: sql<string | null>`${reviewRuns.costUsd}`.as("run_cost_usd"),
          costUsd: sql<string | null>`${providerUsage.costUsd}`.as("usage_cost_usd"),
          reviewUnits: providerUsage.reviewUnits,
          paidByOwnKey: PAID_BY_OWN_KEY.as("paid_by_own_key"),
        })
        .from(reviewRuns)
        .leftJoin(
          providerUsage,
          and(eq(providerUsage.tenantId, tenant.id), eq(providerUsage.runId, reviewRuns.id)),
        )
        .where(
          and(
            eq(reviewRuns.tenantId, tenant.id),
            eq(reviewRuns.status, "succeeded"),
            sql`coalesce(${reviewRuns.reviewsCode}, true)`,
            gte(reviewRuns.createdAt, since),
            lt(reviewRuns.createdAt, until),
          ),
        )
        .as("usage");
      return tx
        .select({
          runId: usage.runId,
          runCostUsd: usage.runCostUsd,
          // Null only when no row has a cost: a run all on the own key is 0, not the run's cost.
          usageCostUsd: sql<
            string | null
          >`sum(${usage.costUsd}) - coalesce(sum(${usage.costUsd}) filter (where ${usage.paidByOwnKey}), 0)`,
          reviewUnits: sql<string>`coalesce(sum(${usage.reviewUnits}), 0)`,
        })
        .from(usage)
        .groupBy(usage.runId, usage.runCostUsd);
    });

    if (runs.length === 0) continue;
    const list = samplesByPlan.get(tenant.plan) ?? [];
    for (const row of runs) {
      const cost = Number(row.usageCostUsd ?? row.runCostUsd ?? 0);
      list.push({
        tenantId: tenant.id,
        costUsd: roundUsd(cost),
        reviewUnits: roundUsd(Number(row.reviewUnits ?? 0)),
      });
    }
    samplesByPlan.set(tenant.plan, list);
  }

  const plans = [...samplesByPlan.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([plan, samples]) => computePlanMarginStats(plan, samples, options));

  return {
    since: since.toISOString(),
    until: until.toISOString(),
    targetMarginPct,
    plans,
  };
}
