import { RESERVED_PROVIDER_ID, isCooldownReason } from "@lgtmoose/config";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { DEFAULT_TENANT_ID, providerCooldowns, providerUsage } from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";

/** Any Drizzle Postgres database: node-postgres in the tasks, PGlite in tests. */
export type Database = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

/** Matches `provider_usage.review_units` scale (4 decimal places). */
const REVIEW_UNIT_SCALE = 10_000;

function normalizeReviewUnits(units: number | undefined): number {
  if (units === undefined) return 0;
  if (!Number.isFinite(units) || units < 0) {
    throw new RangeError(`reviewUnits must be a finite non-negative number, got ${units}.`);
  }
  const rounded = Math.round(units * REVIEW_UNIT_SCALE) / REVIEW_UNIT_SCALE;
  return rounded === 0 ? 0 : rounded;
}

/**
 * One provider attempt from a fallback chain, as `@lgtmoose/harness`'s `ProviderAttempt` gives
 * it. Declared here by shape so the database package doesn't depend on the harness.
 */
export interface ProviderUsageAttempt {
  providerId: string;
  tier: string;
  model: string | undefined;
  outcome:
    | "ok"
    | "rate_limit"
    | "plan_limit"
    | "auth"
    | "input_too_large"
    | "shallow"
    | "cooling_down"
    | "failed";
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    costUsd?: number;
    modelCalls?: number;
    firstRequestTokens?: number;
    largestContextTokens?: number;
  };
  /** Normalized review units consumed by this attempt (`NIC-1555`). Defaults to `0`. */
  reviewUnits?: number | undefined;
  cooledUntil?: Date;
  error?: string;
}

export type ProviderUsageRow = typeof providerUsage.$inferInsert;

/** Longest error text kept in `details`: enough to see the reason, never a whole transcript. */
const ERROR_LIMIT = 500;

/**
 * The `provider_usage` rows for one role's run through a fallback chain: one per attempt, in
 * order. A limit hit or a cooldown skip records the provider the run moved on to as
 * `fell_back_to`. Tokens and cost come from the harness's usage report, where it gave one.
 */
export function providerUsageRows(
  runId: string,
  role: string,
  attempts: readonly ProviderUsageAttempt[],
  tenantId?: string,
): ProviderUsageRow[] {
  if (tenantId !== undefined) assertTenantId(tenantId);
  return attempts.map((attempt, i) => {
    const next = attempts[i + 1];
    const movedOn = attempt.outcome !== "ok" && attempt.outcome !== "failed";
    const usage = attempt.usage;
    return {
      ...(tenantId === undefined ? {} : { tenantId }),
      runId,
      providerId: attempt.providerId,
      role,
      inputTokens: usage?.inputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      costUsd: usage?.costUsd === undefined ? null : usage.costUsd.toFixed(4),
      reviewUnits: normalizeReviewUnits(attempt.reviewUnits),
      limitHit: isCooldownReason(attempt.outcome),
      fellBackTo: movedOn && next !== undefined ? next.providerId : null,
      details: {
        outcome: attempt.outcome,
        tier: attempt.tier,
        ...(attempt.model === undefined ? {} : { model: attempt.model }),
        ...usageDetails(usage),
        ...(attempt.cooledUntil === undefined
          ? {}
          : { cooledUntil: attempt.cooledUntil.toISOString() }),
        ...(attempt.error === undefined ? {} : { error: attempt.error.slice(0, ERROR_LIMIT) }),
      },
    };
  });
}

function withRowTenant(rows: readonly ProviderUsageRow[], tenantId: string): ProviderUsageRow[] {
  return rows.map((row) => {
    if (row.tenantId !== undefined && row.tenantId !== tenantId) {
      throw new Error("Provider usage row tenantId does not match active tenant.");
    }
    return {
      ...row,
      tenantId,
      ...(row.reviewUnits === undefined
        ? {}
        : { reviewUnits: normalizeReviewUnits(row.reviewUnits) }),
    };
  });
}

/** Writes usage rows. No rows, no query. */
export async function insertProviderUsage(
  db: Database,
  rows: readonly ProviderUsageRow[],
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<void> {
  assertTenantId(tenantId);
  if (rows.length === 0) return;
  const scoped = withRowTenant(rows, tenantId);
  await withTenant(db, tenantId, async (tx) => {
    await tx.insert(providerUsage).values(scoped);
  });
}

/**
 * One attempt at a review batch (NIC-1230), as `@lgtmoose/pipeline`'s `BatchAttempt` records it.
 * Declared here by shape so the database package doesn't depend on the pipeline.
 */
export interface BatchCredentialAttempt {
  position: number;
  credential:
    | {
        kind: "person";
        userId: number;
        versionId?: string | undefined;
        providerId?: string | undefined;
      }
    | {
        kind: "provider";
        providerId: string;
        isByo?: boolean | undefined;
        billingSource?: "byo" | "pool" | undefined;
      };
  outcome: "reviewed" | "fell_back" | "failed";
  reason: string;
  /** What the attempt cost, as the caller priced it (`batchUsageRows`). */
  usage?: BatchOutputUsage | undefined;
  /** Normalized review units consumed by this attempt (`NIC-1555`). Defaults to `0`. */
  reviewUnits?: number | undefined;
  at: string;
}

/**
 * What `provider_id` says for an attempt on a PR author's own token recorded before personal
 * providers (each attempt since names its own), beside its `person_id`. No personal provider may
 * be called this (`RESERVED_PROVIDER_ID`), so the dashboard reads such a row as the author's
 * credential, never as a provider.
 */
export const PERSON_USAGE_PROVIDER = RESERVED_PROVIDER_ID;

/** `details.source` on the rows the review workflow's post step writes. */
export const WORKFLOW_USAGE_SOURCE = "workflow";

/** What an attempt at a batch reported (`usage` in its `output.json`), and its cost at its tier. */
export interface BatchOutputUsage {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  costUsd?: number | undefined;
  modelCalls?: number | undefined;
  firstRequestTokens?: number | undefined;
  largestContextTokens?: number | undefined;
}

/**
 * The parts of an attempt's usage kept in `details`, each only when the harness reported it:
 * cache counts, and the figures about its requests (NIC-2612).
 */
function usageDetails(usage: BatchOutputUsage | undefined): Record<string, number> {
  const {
    cacheReadTokens,
    cacheWriteTokens,
    modelCalls,
    firstRequestTokens,
    largestContextTokens,
  } = usage ?? {};
  return {
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(modelCalls === undefined ? {} : { modelCalls }),
    ...(firstRequestTokens === undefined ? {} : { firstRequestTokens }),
    ...(largestContextTokens === undefined ? {} : { largestContextTokens }),
  };
}

/**
 * The `provider_usage` rows for a run's batch attempts (NIC-1230): one per attempt, in order. A
 * person's attempt has `person_id` set and `provider_id` its personal provider, or
 * `PERSON_USAGE_PROVIDER` (`person`) when it names none, as attempts recorded before personal
 * providers did; a shared provider's has its id and no `person_id`. An attempt that moved on
 * records the next one as `fell_back_to`, a limit or refusal as `limit_hit`, and for a person's
 * token the reason as `details.personFallback`.
 *
 * Each row's tokens and cost are the attempt's own `usage`, as the caller gives it (NIC-1467):
 * the output's usage on the attempt that wrote the batch's output, and their own on attempts that
 * fell back and whose output a later attempt replaced, such as a `shallow` answer. An attempt
 * that ran nothing, or whose usage is already on another row, carries none, so each paid attempt
 * is counted, and costed, once.
 */
export function batchUsageRows(
  runId: string,
  batches: readonly {
    index: number;
    role: string;
    attempts: readonly BatchCredentialAttempt[];
  }[],
  tenantId?: string,
): ProviderUsageRow[] {
  if (tenantId !== undefined) assertTenantId(tenantId);
  // A person's attempt names its personal provider; one recorded before them, `person`.
  const nameOf = (attempt: BatchCredentialAttempt) =>
    attempt.credential.kind === "provider"
      ? attempt.credential.providerId
      : (attempt.credential.providerId ?? PERSON_USAGE_PROVIDER);
  return batches.flatMap((batch) =>
    batch.attempts.map((attempt, i) => {
      const next = batch.attempts[i + 1];
      const person = attempt.credential.kind === "person" ? attempt.credential : undefined;
      const providerByo =
        attempt.credential.kind === "provider" &&
        (attempt.credential.isByo === true || attempt.credential.billingSource === "byo");
      const limit = isCooldownReason(attempt.reason) && attempt.outcome !== "reviewed";
      const usage = attempt.usage;
      return {
        ...(tenantId === undefined ? {} : { tenantId }),
        runId,
        providerId: nameOf(attempt),
        role: batch.role,
        personId: person?.userId ?? null,
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        costUsd: usage?.costUsd === undefined ? null : usage.costUsd.toFixed(4),
        reviewUnits: normalizeReviewUnits(attempt.reviewUnits),
        limitHit: limit,
        fellBackTo: attempt.outcome === "fell_back" && next !== undefined ? nameOf(next) : null,
        details: {
          source: WORKFLOW_USAGE_SOURCE,
          batchIndex: batch.index,
          attempt: attempt.position,
          outcome: attempt.outcome,
          reason: attempt.reason.slice(0, ERROR_LIMIT),
          at: attempt.at,
          ...(providerByo ? { isByo: true, billingSource: "byo" } : {}),
          ...usageDetails(usage),
          ...(person?.versionId === undefined ? {} : { secretVersionId: person.versionId }),
          ...(person !== undefined && limit && attempt.outcome === "fell_back"
            ? { personFallback: attempt.reason }
            : {}),
        },
      };
    }),
  );
}

/**
 * Writes a run's batch-attempt rows (`batchUsageRows`), replacing any the run's post step wrote
 * before: a retried post writes the same rows again rather than twice.
 */
export async function replaceBatchUsage(
  db: Database,
  runId: string,
  rows: readonly ProviderUsageRow[],
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<void> {
  assertTenantId(tenantId);
  const scoped = withRowTenant(rows, tenantId);
  await withTenant(db, tenantId, async (tx) => {
    await tx
      .delete(providerUsage)
      .where(
        and(
          eq(providerUsage.tenantId, tenantId),
          eq(providerUsage.runId, runId),
          sql`${providerUsage.details}->>'source' = ${WORKFLOW_USAGE_SOURCE}`,
        ),
      );
    if (scoped.length > 0) await tx.insert(providerUsage).values(scoped);
  });
}

/** Total review units recorded on `provider_usage` for `runId` (`0` when none). */
export async function runReviewUnits(
  db: Database,
  runId: string,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<number> {
  assertTenantId(tenantId);
  return withTenant(db, tenantId, async (tx) => {
    const [row] = await tx
      .select({
        reviewUnits: sql<string>`coalesce(sum(${providerUsage.reviewUnits}), 0)`,
      })
      .from(providerUsage)
      .where(and(eq(providerUsage.tenantId, tenantId), eq(providerUsage.runId, runId)));
    return normalizeReviewUnits(Number(row?.reviewUnits ?? 0));
  });
}

/** Aggregated `provider_usage` metrics for one provider or overall (`NIC-1555`). */
export interface ProviderUsageTotals {
  providerId: string;
  batches: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  reviewUnits: number;
  limitHits: number;
  fallbacks: number;
}

export interface ProviderUsageSummary {
  reviewUnits: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  batches: number;
  limitHits: number;
  fallbacks: number;
  byProvider: ProviderUsageTotals[];
}

/**
 * A row for an attempt on the tenant's own provider key or AWS role, as the credential broker's
 * lease said (`batchUsageRows`). False, never null, on a row that doesn't say.
 */
export const ON_OWN_KEY_SQL = sql`(coalesce(${providerUsage.details}->>'billingSource', 'pool') = 'byo' or coalesce(${providerUsage.details}->>'isByo', 'false') = 'true')`;

const PRODUCED_OUTPUT_SQL = sql`coalesce(${providerUsage.details}->>'outcome', 'ok') in ('reviewed', 'ok')`;

/** Aggregates `review_units`, `cost_usd`, tokens, and batch/fallback counts since `since`. */
export async function summarizeProviderUsage(
  db: Database,
  since: Date,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<ProviderUsageSummary> {
  assertTenantId(tenantId);
  return withTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select({
        providerId: providerUsage.providerId,
        batches: sql<number>`count(*) filter (where ${PRODUCED_OUTPUT_SQL})`,
        inputTokens: sql<number>`coalesce(sum(${providerUsage.inputTokens}), 0)`,
        outputTokens: sql<number>`coalesce(sum(${providerUsage.outputTokens}), 0)`,
        costUsd: sql<string>`coalesce(sum(${providerUsage.costUsd}), 0)`,
        reviewUnits: sql<string>`coalesce(sum(${providerUsage.reviewUnits}), 0)`,
        limitHits: sql<number>`count(*) filter (where ${providerUsage.limitHit})`,
        fallbacks: sql<number>`count(*) filter (where ${providerUsage.fellBackTo} is not null)`,
      })
      .from(providerUsage)
      .where(and(eq(providerUsage.tenantId, tenantId), gt(providerUsage.createdAt, since)))
      .groupBy(providerUsage.providerId)
      .orderBy(providerUsage.providerId);

    const byProvider = rows.map((row) => ({
      providerId: row.providerId,
      batches: Number(row.batches),
      inputTokens: Number(row.inputTokens),
      outputTokens: Number(row.outputTokens),
      costUsd: Number(row.costUsd),
      reviewUnits: normalizeReviewUnits(Number(row.reviewUnits)),
      limitHits: Number(row.limitHits),
      fallbacks: Number(row.fallbacks),
    }));

    return {
      reviewUnits: normalizeReviewUnits(
        byProvider.reduce((sum, entry) => sum + entry.reviewUnits, 0),
      ),
      costUsd: byProvider.reduce((sum, entry) => sum + entry.costUsd, 0),
      inputTokens: byProvider.reduce((sum, entry) => sum + entry.inputTokens, 0),
      outputTokens: byProvider.reduce((sum, entry) => sum + entry.outputTokens, 0),
      batches: byProvider.reduce((sum, entry) => sum + entry.batches, 0),
      limitHits: byProvider.reduce((sum, entry) => sum + entry.limitHits, 0),
      fallbacks: byProvider.reduce((sum, entry) => sum + entry.fallbacks, 0),
      byProvider,
    };
  });
}

export interface RunUsageRollup {
  runId: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reviewUnits: number;
  batches: number;
  byProvider: ProviderUsageTotals[];
}

/** Per-review usage rollup (`costUsd`, tokens, `reviewUnits`, per-provider breakdown) scoped by tenant. */
export async function runUsageRollup(
  db: Database,
  runId: string,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<RunUsageRollup> {
  assertTenantId(tenantId);
  return withTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select({
        providerId: providerUsage.providerId,
        batches: sql<number>`count(*) filter (where ${PRODUCED_OUTPUT_SQL})`,
        inputTokens: sql<number>`coalesce(sum(${providerUsage.inputTokens}), 0)`,
        outputTokens: sql<number>`coalesce(sum(${providerUsage.outputTokens}), 0)`,
        cacheReadTokens: sql<number>`coalesce(sum(nullif(${providerUsage.details}->>'cacheReadTokens', '')::integer), 0)`,
        cacheWriteTokens: sql<number>`coalesce(sum(nullif(${providerUsage.details}->>'cacheWriteTokens', '')::integer), 0)`,
        costUsd: sql<string>`coalesce(sum(${providerUsage.costUsd}), 0)`,
        reviewUnits: sql<string>`coalesce(sum(${providerUsage.reviewUnits}), 0)`,
        limitHits: sql<number>`count(*) filter (where ${providerUsage.limitHit})`,
        fallbacks: sql<number>`count(*) filter (where ${providerUsage.fellBackTo} is not null)`,
      })
      .from(providerUsage)
      .where(and(eq(providerUsage.tenantId, tenantId), eq(providerUsage.runId, runId)))
      .groupBy(providerUsage.providerId)
      .orderBy(providerUsage.providerId);

    const byProvider = rows.map((row) => ({
      providerId: row.providerId,
      batches: Number(row.batches),
      inputTokens: Number(row.inputTokens),
      outputTokens: Number(row.outputTokens),
      costUsd: Number(row.costUsd),
      reviewUnits: normalizeReviewUnits(Number(row.reviewUnits)),
      limitHits: Number(row.limitHits),
      fallbacks: Number(row.fallbacks),
    }));

    return {
      runId,
      costUsd: byProvider.reduce((sum, entry) => sum + entry.costUsd, 0),
      inputTokens: byProvider.reduce((sum, entry) => sum + entry.inputTokens, 0),
      outputTokens: byProvider.reduce((sum, entry) => sum + entry.outputTokens, 0),
      cacheReadTokens: rows.reduce((sum, row) => sum + Number(row.cacheReadTokens), 0),
      cacheWriteTokens: rows.reduce((sum, row) => sum + Number(row.cacheWriteTokens), 0),
      reviewUnits: normalizeReviewUnits(
        byProvider.reduce((sum, entry) => sum + entry.reviewUnits, 0),
      ),
      batches: byProvider.reduce((sum, entry) => sum + entry.batches, 0),
      byProvider,
    };
  });
}

export interface TenantWindowUsageRollup {
  window: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  reviewUnits: number;
  batches: number;
  limitHits: number;
  fallbacks: number;
  byProvider: ProviderUsageTotals[];
}

export interface TenantUsageRollups {
  tenantId: string;
  day: TenantWindowUsageRollup;
  month: TenantWindowUsageRollup;
}

async function usageWindowRollup(
  tx: Database,
  tenantId: string,
  windowLabel: string,
  start: Date,
  end: Date,
): Promise<TenantWindowUsageRollup> {
  const rows = await tx
    .select({
      providerId: providerUsage.providerId,
      batches: sql<number>`count(*) filter (where ${PRODUCED_OUTPUT_SQL})`,
      inputTokens: sql<number>`coalesce(sum(${providerUsage.inputTokens}), 0)`,
      outputTokens: sql<number>`coalesce(sum(${providerUsage.outputTokens}), 0)`,
      costUsd: sql<string>`coalesce(sum(${providerUsage.costUsd}), 0)`,
      reviewUnits: sql<string>`coalesce(sum(${providerUsage.reviewUnits}), 0)`,
      limitHits: sql<number>`count(*) filter (where ${providerUsage.limitHit})`,
      fallbacks: sql<number>`count(*) filter (where ${providerUsage.fellBackTo} is not null)`,
    })
    .from(providerUsage)
    .where(
      and(
        eq(providerUsage.tenantId, tenantId),
        sql`${providerUsage.createdAt} >= ${start.toISOString()}::timestamptz`,
        sql`${providerUsage.createdAt} < ${end.toISOString()}::timestamptz`,
      ),
    )
    .groupBy(providerUsage.providerId)
    .orderBy(providerUsage.providerId);

  const byProvider = rows.map((row) => ({
    providerId: row.providerId,
    batches: Number(row.batches),
    inputTokens: Number(row.inputTokens),
    outputTokens: Number(row.outputTokens),
    costUsd: Number(row.costUsd),
    reviewUnits: normalizeReviewUnits(Number(row.reviewUnits)),
    limitHits: Number(row.limitHits),
    fallbacks: Number(row.fallbacks),
  }));

  return {
    window: windowLabel,
    costUsd: byProvider.reduce((sum, entry) => sum + entry.costUsd, 0),
    inputTokens: byProvider.reduce((sum, entry) => sum + entry.inputTokens, 0),
    outputTokens: byProvider.reduce((sum, entry) => sum + entry.outputTokens, 0),
    reviewUnits: normalizeReviewUnits(
      byProvider.reduce((sum, entry) => sum + entry.reviewUnits, 0),
    ),
    batches: byProvider.reduce((sum, entry) => sum + entry.batches, 0),
    limitHits: byProvider.reduce((sum, entry) => sum + entry.limitHits, 0),
    fallbacks: byProvider.reduce((sum, entry) => sum + entry.fallbacks, 0),
    byProvider,
  };
}

/**
 * Computes UTC day (`YYYY-MM-DD`) and UTC month (`YYYY-MM`) rollups from `provider_usage`
 * strictly scoped to `tenantId`.
 */
export async function tenantUsageRollups(
  db: Database,
  now: Date,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<TenantUsageRollups> {
  assertTenantId(tenantId);
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const dayLabel = dayStart.toISOString().slice(0, 10);
  const monthLabel = monthStart.toISOString().slice(0, 7);

  return withTenant(db, tenantId, async (tx) => ({
    tenantId,
    day: await usageWindowRollup(tx, tenantId, dayLabel, dayStart, dayEnd),
    month: await usageWindowRollup(tx, tenantId, monthLabel, monthStart, monthEnd),
  }));
}

/**
 * Cooldowns in Postgres, shared by every run. Reviews store only people's own credentials here
 * (`person:` keys), not shared providers. It has the shape of `@lgtmoose/harness`'s
 * `CooldownStore`.
 */
export class DbCooldownStore {
  constructor(
    private readonly db: Database,
    private readonly tenantId: string = DEFAULT_TENANT_ID,
  ) {
    assertTenantId(tenantId);
  }

  async cooledUntil(providerIds: readonly string[], now: Date): Promise<Map<string, Date>> {
    if (providerIds.length === 0) return new Map();
    return withTenant(this.db, this.tenantId, async (tx) => {
      const rows = await tx
        .select({ providerId: providerCooldowns.providerId, until: providerCooldowns.until })
        .from(providerCooldowns)
        .where(
          and(
            eq(providerCooldowns.tenantId, this.tenantId),
            inArray(providerCooldowns.providerId, [...providerIds]),
            gt(providerCooldowns.until, now),
          ),
        );
      return new Map(rows.map((row) => [row.providerId, row.until]));
    });
  }

  /**
   * Stores the cooldown, keeping a later one that's already there, with its reason and when it was
   * stored. `leasedAt`: when the credential this one is for was leased, if known. One stored
   * before then was an earlier credential's, as a resting one isn't leased, so it isn't kept.
   */
  async coolDown(providerId: string, until: Date, reason: string, leasedAt?: Date): Promise<void> {
    const { until: storedUntil, reason: storedReason, updatedAt } = providerCooldowns;
    const earlier =
      leasedAt === undefined
        ? sql`false`
        : sql`${updatedAt} < ${leasedAt.toISOString()}::timestamptz`;
    const takes = sql`(excluded.until > ${storedUntil} or ${earlier})`;
    await withTenant(this.db, this.tenantId, async (tx) => {
      await tx
        .insert(providerCooldowns)
        .values({ tenantId: this.tenantId, providerId, until, reason })
        .onConflictDoUpdate({
          target: [providerCooldowns.tenantId, providerCooldowns.providerId],
          set: {
            until: sql`case when ${takes} then excluded.until else ${storedUntil} end`,
            reason: sql`case when ${takes} then excluded.reason else ${storedReason} end`,
            updatedAt: sql`case when ${takes} then now() else ${updatedAt} end`,
          },
        });
    });
  }
}

/**
 * Pool-chargeable usage rollup (`NIC-1554`): excludes BYO (`details.billingSource = 'byo'` or
 * `details.isByo = true`) and personal author credentials (`person_id is not null`) from Cloud
 * pool charges and pool throughput usage totals.
 */
export async function summarizePoolUsageRollup(
  db: Database,
  since: Date,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<ProviderUsageSummary> {
  assertTenantId(tenantId);
  return withTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select({
        providerId: providerUsage.providerId,
        batches: sql<number>`count(*) filter (where ${PRODUCED_OUTPUT_SQL})`,
        inputTokens: sql<number>`coalesce(sum(${providerUsage.inputTokens}), 0)`,
        outputTokens: sql<number>`coalesce(sum(${providerUsage.outputTokens}), 0)`,
        costUsd: sql<string>`coalesce(sum(${providerUsage.costUsd}), 0)`,
        reviewUnits: sql<string>`coalesce(sum(${providerUsage.reviewUnits}), 0)`,
        limitHits: sql<number>`count(*) filter (where ${providerUsage.limitHit})`,
        fallbacks: sql<number>`count(*) filter (where ${providerUsage.fellBackTo} is not null)`,
      })
      .from(providerUsage)
      .where(
        and(
          eq(providerUsage.tenantId, tenantId),
          gt(providerUsage.createdAt, since),
          sql`${providerUsage.personId} is null`,
          sql`not ${ON_OWN_KEY_SQL}`,
        ),
      )
      .groupBy(providerUsage.providerId)
      .orderBy(providerUsage.providerId);

    const byProvider = rows.map((row) => ({
      providerId: row.providerId,
      batches: Number(row.batches),
      inputTokens: Number(row.inputTokens),
      outputTokens: Number(row.outputTokens),
      costUsd: Number(row.costUsd),
      reviewUnits: normalizeReviewUnits(Number(row.reviewUnits)),
      limitHits: Number(row.limitHits),
      fallbacks: Number(row.fallbacks),
    }));

    return {
      reviewUnits: normalizeReviewUnits(
        byProvider.reduce((sum, entry) => sum + entry.reviewUnits, 0),
      ),
      costUsd: byProvider.reduce((sum, entry) => sum + entry.costUsd, 0),
      inputTokens: byProvider.reduce((sum, entry) => sum + entry.inputTokens, 0),
      outputTokens: byProvider.reduce((sum, entry) => sum + entry.outputTokens, 0),
      batches: byProvider.reduce((sum, entry) => sum + entry.batches, 0),
      limitHits: byProvider.reduce((sum, entry) => sum + entry.limitHits, 0),
      fallbacks: byProvider.reduce((sum, entry) => sum + entry.fallbacks, 0),
      byProvider,
    };
  });
}
