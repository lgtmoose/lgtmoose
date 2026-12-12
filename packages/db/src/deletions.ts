import { createHash, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  DEFAULT_TENANT_ID,
  activeContributors,
  artifacts,
  dashboardSessions,
  dispatchedExecutions,
  feedback,
  filesReviewed,
  findingEvents,
  findings,
  jobQueue,
  learningBootstrapItems,
  learningBootstraps,
  learningEvents,
  learningSyncChecks,
  learningSyncs,
  learnings,
  localExecutions,
  namedCheckDecisions,
  namedCheckOverrides,
  pendingReplies,
  priorityReviewQueue,
  providerCooldowns,
  providerUsage,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  settingEvents,
  settings,
  spendLedger,
  tenantByoCredentials,
  tenantDeletions,
  tenantExports,
  tenantMembers,
  tenantPoolAllowances,
  tenantPoolSubUsage,
  tenantRepositories,
  tenantTicketCredentials,
  tenants,
  verifyRuns,
  type DeletionCompletionReceipt,
  type DeletionReceiptTargetSummary,
} from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import type { Database } from "./usage.js";

export type { DeletionCompletionReceipt, DeletionReceiptTargetSummary };

type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_DELETION_CONFIRMATION_DELAY_DAYS = 7;

export const DELETION_TARGET_KEYS = ["rows", "artifacts", "secrets", "kms", "learnings"] as const;
export type DeletionTargetKey = (typeof DELETION_TARGET_KEYS)[number];

export const TENANT_DELETION_STATUSES = [
  "pending_confirmation",
  "confirmed",
  "purged",
  "failed",
  "cancelled",
] as const;
export type TenantDeletionStatus = (typeof TENANT_DELETION_STATUSES)[number];

export interface DeletionTargetResult {
  readonly target: DeletionTargetKey;
  readonly scope: string;
  readonly deletedCount: number;
  readonly remainingCount: number;
  readonly verified: boolean;
  readonly completedAt: string;
}

export type TenantDeletionRow = typeof tenantDeletions.$inferSelect;

function canonicalTargetSummary(
  summary: DeletionReceiptTargetSummary,
): DeletionReceiptTargetSummary {
  return {
    scope: summary.scope,
    deletedCount: summary.deletedCount,
    remainingCount: 0,
    verified: true,
    completedAt: summary.completedAt,
  };
}

export function computeDeletionReceiptDigest(
  payload: Omit<DeletionCompletionReceipt, "sha256Digest">,
): string {
  const canonical = JSON.stringify({
    receiptVersion: payload.receiptVersion,
    receiptId: payload.receiptId,
    tenantId: payload.tenantId,
    requestedAt: payload.requestedAt,
    confirmedAt: payload.confirmedAt,
    purgedAt: payload.purgedAt,
    targets: {
      rows: canonicalTargetSummary(payload.targets.rows),
      artifacts: canonicalTargetSummary(payload.targets.artifacts),
      secrets: canonicalTargetSummary(payload.targets.secrets),
      kms: canonicalTargetSummary(payload.targets.kms),
      learnings: canonicalTargetSummary(payload.targets.learnings),
    },
    piiFree: payload.piiFree,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function deterministicReceiptId(input: {
  tenantId: string;
  requestedAt: string;
  confirmedAt: string;
  purgedAt: string;
}): string {
  const digest = createHash("sha256")
    .update(
      `dsar-rcpt:v1|${input.tenantId}|${input.requestedAt}|${input.confirmedAt}|${input.purgedAt}`,
    )
    .digest("hex")
    .slice(0, 24);
  return `dsar-rcpt-${digest}`;
}

function verifiedTargetSummary(
  expected: DeletionTargetKey,
  result: DeletionTargetResult,
): DeletionReceiptTargetSummary {
  if (
    result.target !== expected ||
    !result.verified ||
    !Number.isInteger(result.deletedCount) ||
    result.deletedCount < 0 ||
    result.remainingCount !== 0 ||
    result.scope.trim() === ""
  ) {
    throw new Error(
      `Deletion target "${expected}" failed verification (remaining=${String(result.remainingCount)}).`,
    );
  }
  return {
    scope: result.scope.trim(),
    deletedCount: result.deletedCount,
    remainingCount: 0,
    verified: true,
    completedAt: new Date(result.completedAt).toISOString(),
  };
}

/** Builds and signs a PII-free DSAR `DeletionCompletionReceipt` across all 5 stores. */
export function buildDeletionCompletionReceipt(input: {
  tenantId: string;
  requestedAt: Date | string;
  confirmedAt: Date | string;
  purgedAt: Date | string;
  results: Record<DeletionTargetKey, DeletionTargetResult>;
}): DeletionCompletionReceipt {
  assertTenantId(input.tenantId);
  const requestedAt = new Date(input.requestedAt).toISOString();
  const confirmedAt = new Date(input.confirmedAt).toISOString();
  const purgedAt = new Date(input.purgedAt).toISOString();
  const receiptId = deterministicReceiptId({
    tenantId: input.tenantId,
    requestedAt,
    confirmedAt,
    purgedAt,
  });
  const base: Omit<DeletionCompletionReceipt, "sha256Digest"> = {
    receiptVersion: 1,
    receiptId,
    tenantId: input.tenantId,
    requestedAt,
    confirmedAt,
    purgedAt,
    targets: {
      rows: verifiedTargetSummary("rows", input.results.rows),
      artifacts: verifiedTargetSummary("artifacts", input.results.artifacts),
      secrets: verifiedTargetSummary("secrets", input.results.secrets),
      kms: verifiedTargetSummary("kms", input.results.kms),
      learnings: verifiedTargetSummary("learnings", input.results.learnings),
    },
    piiFree: true,
  };
  return {
    ...base,
    sha256Digest: computeDeletionReceiptDigest(base),
  };
}

/** Verifies a DSAR `DeletionCompletionReceipt` digest using constant-time `timingSafeEqual`. */
export function verifyDeletionCompletionReceipt(receipt: DeletionCompletionReceipt): boolean {
  if (receipt.receiptVersion !== 1 || receipt.piiFree !== true) return false;
  if (
    receipt.targets.rows.remainingCount !== 0 ||
    receipt.targets.artifacts.remainingCount !== 0 ||
    receipt.targets.secrets.remainingCount !== 0 ||
    receipt.targets.kms.remainingCount !== 0 ||
    receipt.targets.learnings.remainingCount !== 0 ||
    !receipt.targets.rows.verified ||
    !receipt.targets.artifacts.verified ||
    !receipt.targets.secrets.verified ||
    !receipt.targets.kms.verified ||
    !receipt.targets.learnings.verified
  ) {
    return false;
  }
  const { sha256Digest, ...rest } = receipt;
  if (!/^[a-f0-9]{64}$/i.test(sha256Digest)) return false;
  const expected = computeDeletionReceiptDigest(rest).toLowerCase();
  const actual = sha256Digest.toLowerCase();
  return timingSafeEqual(Buffer.from(actual, "utf8"), Buffer.from(expected, "utf8"));
}

/** Reads the latest deletion request row for `tenantId` inside `withTenant`. */
export async function getTenantDeletion<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>, tenantId: string): Promise<TenantDeletionRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [active] = await tx
      .select()
      .from(tenantDeletions)
      .where(and(eq(tenantDeletions.tenantId, tenantId), ne(tenantDeletions.status, "cancelled")))
      .limit(1);
    if (active !== undefined) return active;
    const [row] = await tx
      .select()
      .from(tenantDeletions)
      .where(eq(tenantDeletions.tenantId, tenantId))
      .orderBy(desc(tenantDeletions.createdAt))
      .limit(1);
    return row;
  });
}

/** Checks if `tenantId` has any `pending` or `processing` export job blocking deletion. */
export async function hasActiveExportHold<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>, tenantId: string): Promise<boolean> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [active] = await tx
      .select({ id: tenantExports.id })
      .from(tenantExports)
      .where(
        and(
          eq(tenantExports.tenantId, tenantId),
          inArray(tenantExports.status, ["pending", "processing"]),
        ),
      )
      .limit(1);
    return active !== undefined;
  });
}

/**
 * Creates or returns an active tenant deletion request (`pending_confirmation`).
 * Rejects with `{ conflict: "already_purged" }` when already purged.
 */
export async function requestTenantDeletionRow<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  input: {
    requestedBy: string;
    confirmationDelayDays?: number;
    now?: Date;
  },
): Promise<{ row: TenantDeletionRow; alreadyRequested: boolean } | { conflict: "already_purged" }> {
  assertTenantId(tenantId);
  const delayDays = input.confirmationDelayDays ?? DEFAULT_DELETION_CONFIRMATION_DELAY_DAYS;
  if (!Number.isInteger(delayDays) || delayDays < 0 || delayDays > 3650) {
    throw new Error("confirmationDelayDays must be an integer between 0 and 3650.");
  }
  const now = input.now ?? new Date();
  const windowEndsAt = new Date(now.getTime() + delayDays * DAY_MS);

  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(tenantDeletions)
      .where(and(eq(tenantDeletions.tenantId, tenantId), ne(tenantDeletions.status, "cancelled")))
      .orderBy(desc(tenantDeletions.createdAt))
      .limit(1);
    if (existing !== undefined) {
      if (existing.status === "purged") return { conflict: "already_purged" };
      return { row: existing, alreadyRequested: true };
    }
    const [created] = await tx
      .insert(tenantDeletions)
      .values({
        tenantId,
        status: "pending_confirmation",
        requestedBy: input.requestedBy,
        requestedAt: now,
        confirmationDelayDays: delayDays,
        confirmationWindowEndsAt: windowEndsAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (created === undefined) throw new Error("Failed to insert tenant deletion request.");
    return { row: created, alreadyRequested: false };
  });
}

/** Explicitly confirms an active `pending_confirmation` deletion request. */
export async function confirmTenantDeletionRow<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  input: { confirmedBy: string; now?: Date },
): Promise<TenantDeletionRow | undefined> {
  assertTenantId(tenantId);
  const now = input.now ?? new Date();
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(tenantDeletions)
      .where(and(eq(tenantDeletions.tenantId, tenantId), ne(tenantDeletions.status, "cancelled")))
      .orderBy(desc(tenantDeletions.createdAt))
      .limit(1);
    if (existing === undefined) return undefined;
    if (existing.status === "confirmed" || existing.status === "purged") return existing;
    if (existing.status !== "pending_confirmation" && existing.status !== "failed") return existing;
    const [updated] = await tx
      .update(tenantDeletions)
      .set({
        status: "confirmed",
        confirmedBy: input.confirmedBy,
        confirmedAt: now,
        lastError: null,
        updatedAt: now,
      })
      .where(eq(tenantDeletions.id, existing.id))
      .returning();
    return updated;
  });
}

/** Cancels a `pending_confirmation`, `confirmed`, or `failed` deletion request. */
export async function cancelTenantDeletionRow<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  now: Date = new Date(),
): Promise<{ row: TenantDeletionRow } | { conflict: "already_purged" } | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(tenantDeletions)
      .where(and(eq(tenantDeletions.tenantId, tenantId), ne(tenantDeletions.status, "cancelled")))
      .orderBy(desc(tenantDeletions.createdAt))
      .limit(1);
    if (existing === undefined) return undefined;
    if (existing.status === "purged") return { conflict: "already_purged" };
    const [updated] = await tx
      .update(tenantDeletions)
      .set({ status: "cancelled", cancelledAt: now, updatedAt: now })
      .where(eq(tenantDeletions.id, existing.id))
      .returning();
    return updated === undefined ? undefined : { row: updated };
  });
}

/** Lists non-deleted tenant IDs for RLS-safe deletion due-check scanning. */
export async function listActiveDeletionCandidateTenants<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>): Promise<string[]> {
  const client = db as unknown as AnyPgDb;
  const rows = await client
    .select({ id: tenants.id })
    .from(tenants)
    .where(and(ne(tenants.status, "deleted"), ne(tenants.id, DEFAULT_TENANT_ID)));
  return rows.map((row) => row.id);
}

/**
 * Purges all tenant learnings, learning events, bootstraps, and learning sync records inside
 * `withTenant(db, tenantId, ...)` in FK-safe order, returning verified zero remaining rows.
 */
export async function purgeTenantLearnings<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  now: Date = new Date(),
): Promise<DeletionTargetResult> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [bItems, bootstraps, lEvents, syncs, syncChecks, deletedLearnings] = [
      await tx
        .delete(learningBootstrapItems)
        .where(eq(learningBootstrapItems.tenantId, tenantId))
        .returning({ id: learningBootstrapItems.learningId }),
      await tx
        .delete(learningBootstraps)
        .where(eq(learningBootstraps.tenantId, tenantId))
        .returning({ id: learningBootstraps.id }),
      await tx
        .delete(learningEvents)
        .where(eq(learningEvents.tenantId, tenantId))
        .returning({ id: learningEvents.id }),
      await tx
        .delete(learningSyncs)
        .where(eq(learningSyncs.tenantId, tenantId))
        .returning({ id: learningSyncs.id }),
      await tx
        .delete(learningSyncChecks)
        .where(eq(learningSyncChecks.tenantId, tenantId))
        .returning({ repo: learningSyncChecks.repo }),
      await tx
        .delete(learnings)
        .where(eq(learnings.tenantId, tenantId))
        .returning({ id: learnings.id }),
    ];

    const remainingChecks = await Promise.all([
      tx
        .select({ id: learningBootstrapItems.learningId })
        .from(learningBootstrapItems)
        .where(eq(learningBootstrapItems.tenantId, tenantId))
        .limit(1),
      tx
        .select({ id: learningBootstraps.id })
        .from(learningBootstraps)
        .where(eq(learningBootstraps.tenantId, tenantId))
        .limit(1),
      tx
        .select({ id: learningEvents.id })
        .from(learningEvents)
        .where(eq(learningEvents.tenantId, tenantId))
        .limit(1),
      tx
        .select({ id: learningSyncs.id })
        .from(learningSyncs)
        .where(eq(learningSyncs.tenantId, tenantId))
        .limit(1),
      tx
        .select({ repo: learningSyncChecks.repo })
        .from(learningSyncChecks)
        .where(eq(learningSyncChecks.tenantId, tenantId))
        .limit(1),
      tx
        .select({ id: learnings.id })
        .from(learnings)
        .where(eq(learnings.tenantId, tenantId))
        .limit(1),
    ]);
    const remainingCount = remainingChecks.reduce((sum, rows) => sum + rows.length, 0);
    const deletedCount =
      bItems.length +
      bootstraps.length +
      lEvents.length +
      syncs.length +
      syncChecks.length +
      deletedLearnings.length;
    return {
      target: "learnings",
      scope: "tenant_learnings",
      deletedCount,
      remainingCount,
      verified: remainingCount === 0,
      completedAt: now.toISOString(),
    };
  });
}

/**
 * Purges all remaining operational tenant rows across Postgres in FK-safe order inside
 * `withTenant(db, tenantId, ...)` and anonymizes the `tenants` row tombstone.
 * Note: leaves `tenant_deletions` tombstone row intact (anonymized when marked purged).
 */
export async function purgeTenantRows<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  now: Date = new Date(),
): Promise<DeletionTargetResult> {
  assertTenantId(tenantId);
  if (tenantId === DEFAULT_TENANT_ID) {
    throw new Error("Cannot purge rows of DEFAULT_TENANT_ID.");
  }
  let deletedCount = 0;
  const remainingCount = await withTenant(db as unknown as Database, tenantId, async (tx) => {
    const deleteTable = async (
      table: Parameters<typeof tx.delete>[0],
      col: Parameters<typeof eq>[0],
    ): Promise<number> => {
      const rows = (await tx
        .delete(table)
        .where(eq(col, tenantId))
        .returning({ _: sql`1` })) as unknown[];
      return rows.length;
    };

    const counts = [
      await deleteTable(feedback, feedback.tenantId),
      await deleteTable(findingEvents, findingEvents.tenantId),
      await deleteTable(pendingReplies, pendingReplies.tenantId),
      await deleteTable(namedCheckDecisions, namedCheckDecisions.tenantId),
      await deleteTable(namedCheckOverrides, namedCheckOverrides.tenantId),
      await deleteTable(providerUsage, providerUsage.tenantId),
      await deleteTable(filesReviewed, filesReviewed.tenantId),
      await deleteTable(findings, findings.tenantId),
      await deleteTable(reviewRuns, reviewRuns.tenantId),
      await deleteTable(verifyRuns, verifyRuns.tenantId),
      await deleteTable(pullRequestDispatches, pullRequestDispatches.tenantId),
      await deleteTable(pullRequests, pullRequests.tenantId),
      await deleteTable(dispatchedExecutions, dispatchedExecutions.tenantId),
      await deleteTable(localExecutions, localExecutions.tenantId),
      await deleteTable(jobQueue, jobQueue.tenantId),
      await deleteTable(artifacts, artifacts.tenantId),
      await deleteTable(spendLedger, spendLedger.tenantId),
      await deleteTable(providerCooldowns, providerCooldowns.tenantId),
      await deleteTable(settings, settings.tenantId),
      await deleteTable(settingEvents, settingEvents.tenantId),
      await deleteTable(activeContributors, activeContributors.tenantId),
      await deleteTable(tenantRepositories, tenantRepositories.tenantId),
      await deleteTable(dashboardSessions, dashboardSessions.tenantId),
      await deleteTable(tenantExports, tenantExports.tenantId),
      await deleteTable(tenantByoCredentials, tenantByoCredentials.tenantId),
      await deleteTable(tenantTicketCredentials, tenantTicketCredentials.tenantId),
      await deleteTable(tenantMembers, tenantMembers.tenantId),
      await deleteTable(priorityReviewQueue, priorityReviewQueue.tenantId),
      await deleteTable(tenantPoolSubUsage, tenantPoolSubUsage.tenantId),
      await deleteTable(tenantPoolAllowances, tenantPoolAllowances.tenantId),
    ];
    deletedCount = counts.reduce((sum, n) => sum + n, 0);

    const remainingChecks = await Promise.all([
      tx
        .select({ _: sql`1` })
        .from(feedback)
        .where(eq(feedback.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(findingEvents)
        .where(eq(findingEvents.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(pendingReplies)
        .where(eq(pendingReplies.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(namedCheckDecisions)
        .where(eq(namedCheckDecisions.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(namedCheckOverrides)
        .where(eq(namedCheckOverrides.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(providerUsage)
        .where(eq(providerUsage.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(filesReviewed)
        .where(eq(filesReviewed.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(findings)
        .where(eq(findings.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(reviewRuns)
        .where(eq(reviewRuns.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(verifyRuns)
        .where(eq(verifyRuns.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(pullRequestDispatches)
        .where(eq(pullRequestDispatches.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(pullRequests)
        .where(eq(pullRequests.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(dispatchedExecutions)
        .where(eq(dispatchedExecutions.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(localExecutions)
        .where(eq(localExecutions.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(jobQueue)
        .where(eq(jobQueue.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(artifacts)
        .where(eq(artifacts.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(spendLedger)
        .where(eq(spendLedger.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(providerCooldowns)
        .where(eq(providerCooldowns.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(settings)
        .where(eq(settings.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(settingEvents)
        .where(eq(settingEvents.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(activeContributors)
        .where(eq(activeContributors.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(tenantRepositories)
        .where(eq(tenantRepositories.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(dashboardSessions)
        .where(eq(dashboardSessions.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(tenantExports)
        .where(eq(tenantExports.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(tenantByoCredentials)
        .where(eq(tenantByoCredentials.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(tenantTicketCredentials)
        .where(eq(tenantTicketCredentials.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(tenantMembers)
        .where(eq(tenantMembers.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(priorityReviewQueue)
        .where(eq(priorityReviewQueue.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(tenantPoolSubUsage)
        .where(eq(tenantPoolSubUsage.tenantId, tenantId))
        .limit(1),
      tx
        .select({ _: sql`1` })
        .from(tenantPoolAllowances)
        .where(eq(tenantPoolAllowances.tenantId, tenantId))
        .limit(1),
    ]);
    return remainingChecks.reduce((sum, rows) => sum + rows.length, 0);
  });

  return {
    target: "rows",
    scope: "postgres_tenant_rows",
    deletedCount,
    remainingCount,
    verified: remainingCount === 0,
    completedAt: now.toISOString(),
  };
}

/**
 * Records a PII-free completion receipt, marks `tenant_deletions` purged + redacted, and
 * atomically anonymizes the `tenants` row tombstone (`status = "deleted"`) in one transaction.
 */
export async function markTenantDeletionPurged<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  deletionId: string,
  receipt: DeletionCompletionReceipt,
  purgedAt: Date,
): Promise<TenantDeletionRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [existing] = await tx
      .select({ confirmedBy: tenantDeletions.confirmedBy })
      .from(tenantDeletions)
      .where(and(eq(tenantDeletions.tenantId, tenantId), eq(tenantDeletions.id, deletionId)))
      .limit(1);
    const [updated] = await tx
      .update(tenantDeletions)
      .set({
        status: "purged",
        requestedBy: "redacted",
        confirmedBy: existing?.confirmedBy ? "redacted" : null,
        purgedAt,
        lastError: null,
        receipt,
        updatedAt: purgedAt,
      })
      .where(and(eq(tenantDeletions.tenantId, tenantId), eq(tenantDeletions.id, deletionId)))
      .returning();
    await tx
      .update(tenants)
      .set({
        status: "deleted",
        login: `deleted-${tenantId.slice(0, 8)}`,
        githubInstallationId: null,
        githubAccountId: null,
        limits: {},
        updatedAt: purgedAt,
      })
      .where(eq(tenants.id, tenantId));
    return updated;
  });
}

/** Records a fail-closed purge error on `tenant_deletions` without marking purged. */
export async function markTenantDeletionFailed<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  deletionId: string,
  error: string,
  now: Date = new Date(),
): Promise<TenantDeletionRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [updated] = await tx
      .update(tenantDeletions)
      .set({
        status: "failed",
        lastError: error.slice(0, 500),
        updatedAt: now,
      })
      .where(and(eq(tenantDeletions.tenantId, tenantId), eq(tenantDeletions.id, deletionId)))
      .returning();
    return updated;
  });
}
