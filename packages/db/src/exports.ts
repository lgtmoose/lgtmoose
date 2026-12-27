import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  DEFAULT_TENANT_ID,
  activeContributors,
  feedback,
  findingEvents,
  findings,
  learningBootstraps,
  learningEvents,
  learnings,
  providerUsage,
  pullRequests,
  reviewRuns,
  settingEvents,
  tenantExports,
  tenants,
  verifyRuns,
} from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import type { TenantPlan } from "./tenants.js";
import type { Database } from "./usage.js";

/** Any Drizzle Postgres database (`node-postgres` or `PGlite`), with or without schema types. */
type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

export const EXPORT_KINDS = ["tenant_data", "audit_log"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

export const EXPORT_STATUSES = ["pending", "processing", "completed", "failed"] as const;
export type ExportStatus = (typeof EXPORT_STATUSES)[number];

export const AUDIT_LOG_PLANS = ["business", "enterprise", "self_hosted"] as const;

export type TenantExportRow = typeof tenantExports.$inferSelect;

/** Returns true when `plan` permits Business/Enterprise/self-hosted audit-log exports. */
export function canExportAuditLog(plan: TenantPlan): boolean {
  return plan === "business" || plan === "enterprise" || plan === "self_hosted";
}

/**
 * Reads a tenant's plan cleanly for export gating (`NIC-1558`).
 * Self-hosted `lgtmoose_dashboard` roles without `SELECT` on `tenants` fall back safely to
 * `self_hosted`; missing non-default tenant IDs fail closed to `"trial"`.
 */
export async function readTenantPlan<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<TenantPlan> {
  assertTenantId(tenantId);
  const client = db as unknown as AnyPgDb;
  try {
    const [row] = await client
      .select({ plan: tenants.plan })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    if (row !== undefined) return row.plan;
    return tenantId === DEFAULT_TENANT_ID ? "self_hosted" : "trial";
  } catch (error) {
    const err = error as { code?: string; cause?: { code?: string } };
    if ((err.code ?? err.cause?.code) === "42501") {
      return tenantId === DEFAULT_TENANT_ID ? "self_hosted" : "trial";
    }
    throw error;
  }
}

export async function createTenantExport<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  input: { kind: ExportKind; requestedBy: string; expiresAt?: Date },
): Promise<TenantExportRow> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [row] = await tx
      .insert(tenantExports)
      .values({
        tenantId,
        kind: input.kind,
        status: "pending",
        requestedBy: input.requestedBy,
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      })
      .returning();
    if (row === undefined) throw new Error("Failed to insert tenant export job.");
    return row;
  });
}

export async function markTenantExportProcessing<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  exportId: string,
): Promise<TenantExportRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [updated] = await tx
      .update(tenantExports)
      .set({ status: "processing", error: null })
      .where(
        and(
          eq(tenantExports.tenantId, tenantId),
          eq(tenantExports.id, exportId),
          eq(tenantExports.status, "pending"),
        ),
      )
      .returning();
    return updated;
  });
}

export async function completeTenantExport<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  exportId: string,
  input: {
    s3Key: string;
    rowCounts: Record<string, number>;
    completedAt: Date;
    expiresAt: Date;
  },
): Promise<TenantExportRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [updated] = await tx
      .update(tenantExports)
      .set({
        status: "completed",
        s3Key: input.s3Key,
        rowCounts: input.rowCounts,
        error: null,
        completedAt: input.completedAt,
        expiresAt: input.expiresAt,
      })
      .where(and(eq(tenantExports.tenantId, tenantId), eq(tenantExports.id, exportId)))
      .returning();
    return updated;
  });
}

export async function failTenantExport<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  exportId: string,
  error: string,
  completedAt: Date = new Date(),
): Promise<TenantExportRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [updated] = await tx
      .update(tenantExports)
      .set({
        status: "failed",
        error: error.slice(0, 500),
        completedAt,
      })
      .where(and(eq(tenantExports.tenantId, tenantId), eq(tenantExports.id, exportId)))
      .returning();
    return updated;
  });
}

export async function getTenantExport<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  exportId: string,
): Promise<TenantExportRow | undefined> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(tenantExports)
      .where(and(eq(tenantExports.tenantId, tenantId), eq(tenantExports.id, exportId)))
      .limit(1);
    return row;
  });
}

export async function listTenantExports<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(db: PgDatabase<TQueryResult, TSchema>, tenantId: string, limit = 50): Promise<TenantExportRow[]> {
  assertTenantId(tenantId);
  return withTenant(db as unknown as Database, tenantId, (tx) =>
    tx
      .select()
      .from(tenantExports)
      .where(eq(tenantExports.tenantId, tenantId))
      .orderBy(desc(tenantExports.createdAt))
      .limit(limit),
  );
}

export interface TenantDataExportPayload {
  version: 1;
  kind: "tenant_data";
  tenantId: string;
  exportedAt: string;
  rowCounts: {
    findings: number;
    reviewRuns: number;
    learnings: number;
    learningEvents: number;
    feedback: number;
    findingEvents: number;
    providerUsage: number;
    activeContributors: number;
  };
  findings: {
    id: string;
    pullRequestId: string;
    repo: string;
    prNumber: number;
    runId: string | null;
    fingerprint: string;
    ruleCategory: string;
    severity: string;
    path: string | null;
    line: number | null;
    side: string | null;
    title: string;
    body: string;
    raisedAtSha: string;
    source: string;
    status: string;
    fixClaimedBy: string | null;
    fixClaimedAt: string | null;
    createdAt: string;
    updatedAt: string;
  }[];
  reviewRuns: {
    id: string;
    pullRequestId: string;
    repo: string;
    prNumber: number;
    headSha: string;
    fromSha: string | null;
    kind: string;
    status: string;
    filesTotal: number | null;
    filesDone: number;
    costUsd: string | null;
    decision: string | null;
    decisionBlocking: number | null;
    decisionShouldFix: number | null;
    decisionNits: number | null;
    turnedAway: string | null;
    createdAt: string;
    finishedAt: string | null;
  }[];
  learnings: {
    id: string;
    org: string;
    repo: string | null;
    pathGlob: string | null;
    kind: string;
    category: string | null;
    text: string;
    status: string;
    sourceRepo: string | null;
    sourcePr: number | null;
    hits: number;
    createdAt: string;
    lastUsedAt: string | null;
    retiredAt: string | null;
  }[];
  learningEvents: {
    id: string;
    learningId: string;
    type: string;
    actor: string;
    actorPermission: string;
    githubCommentId: number | null;
    findingId: string | null;
    seq: number;
    createdAt: string;
  }[];
  feedback: {
    id: string;
    findingId: string;
    reaction: string;
    actor: string;
    createdAt: string;
  }[];
  findingEvents: {
    id: string;
    findingId: string;
    type: string;
    actor: string;
    actorLogin: string | null;
    counted: boolean | null;
    sha: string | null;
    reason: string | null;
    createdAt: string;
  }[];
  providerUsage: {
    id: string;
    runId: string;
    providerId: string;
    role: string;
    /** Without cache reads and writes. */
    inputTokens: number | null;
    /** From `details` (NIC-2143). Null when the harness reported no count, like the others. */
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    /** The attempt's model calls, and its first and largest request's input tokens (NIC-2612). */
    modelCalls: number | null;
    firstRequestTokens: number | null;
    largestContextTokens: number | null;
    outputTokens: number | null;
    costUsd: string | null;
    limitHit: boolean;
    fellBackTo: string | null;
    reviewUnits: number;
    createdAt: string;
  }[];
  activeContributors: {
    billingPeriod: string;
    contributorKey: string;
    githubLogin: string;
    lastRepo: string;
    sourceKind: string;
    firstSeenAt: string;
    lastSeenAt: string;
  }[];
}

/**
 * Exports all tenant-owned review findings, runs, learnings, feedback reactions/outcomes,
 * provider usage, and active contributors inside `withTenant(db, tenantId, ...)`.
 * Never exports credentials, tokens, secrets, or vector embeddings.
 */
export async function buildTenantDataExport<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  options: { exportedAt?: Date } = {},
): Promise<TenantDataExportPayload> {
  assertTenantId(tenantId);
  const exportedAt = (options.exportedAt ?? new Date()).toISOString();

  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [
      findingRows,
      runRows,
      learningRows,
      learningEventRows,
      feedbackRows,
      findingEventRows,
      usageRows,
      contributorRows,
    ] = await Promise.all([
      tx
        .select({
          id: findings.id,
          pullRequestId: findings.pullRequestId,
          repo: pullRequests.repo,
          prNumber: pullRequests.number,
          runId: findings.runId,
          fingerprint: findings.fingerprint,
          ruleCategory: findings.ruleCategory,
          severity: findings.severity,
          path: findings.path,
          line: findings.line,
          side: findings.side,
          title: findings.title,
          body: findings.body,
          raisedAtSha: findings.raisedAtSha,
          source: findings.source,
          status: findings.status,
          fixClaimedBy: findings.fixClaimedBy,
          fixClaimedAt: findings.fixClaimedAt,
          createdAt: findings.createdAt,
          updatedAt: findings.updatedAt,
        })
        .from(findings)
        .innerJoin(pullRequests, eq(findings.pullRequestId, pullRequests.id))
        .where(and(eq(findings.tenantId, tenantId), eq(pullRequests.tenantId, tenantId)))
        .orderBy(asc(findings.createdAt)),
      tx
        .select({
          id: reviewRuns.id,
          pullRequestId: reviewRuns.pullRequestId,
          repo: pullRequests.repo,
          prNumber: pullRequests.number,
          headSha: reviewRuns.headSha,
          fromSha: reviewRuns.fromSha,
          kind: reviewRuns.kind,
          status: reviewRuns.status,
          filesTotal: reviewRuns.filesTotal,
          filesDone: reviewRuns.filesDone,
          costUsd: reviewRuns.costUsd,
          decision: reviewRuns.decision,
          decisionBlocking: reviewRuns.decisionBlocking,
          decisionShouldFix: reviewRuns.decisionShouldFix,
          decisionNits: reviewRuns.decisionNits,
          turnedAway: reviewRuns.turnedAway,
          createdAt: reviewRuns.createdAt,
          finishedAt: reviewRuns.finishedAt,
        })
        .from(reviewRuns)
        .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
        .where(and(eq(reviewRuns.tenantId, tenantId), eq(pullRequests.tenantId, tenantId)))
        .orderBy(asc(reviewRuns.createdAt)),
      tx
        .select({
          id: learnings.id,
          org: learnings.org,
          repo: learnings.repo,
          pathGlob: learnings.pathGlob,
          kind: learnings.kind,
          category: learnings.category,
          text: learnings.text,
          status: learnings.status,
          sourceRepo: learnings.sourceRepo,
          sourcePr: learnings.sourcePr,
          hits: learnings.hits,
          createdAt: learnings.createdAt,
          lastUsedAt: learnings.lastUsedAt,
          retiredAt: learnings.retiredAt,
        })
        .from(learnings)
        .where(eq(learnings.tenantId, tenantId))
        .orderBy(asc(learnings.createdAt)),
      tx
        .select({
          id: learningEvents.id,
          learningId: learningEvents.learningId,
          type: learningEvents.type,
          actor: learningEvents.actor,
          actorPermission: learningEvents.actorPermission,
          githubCommentId: learningEvents.githubCommentId,
          findingId: learningEvents.findingId,
          seq: learningEvents.seq,
          createdAt: learningEvents.createdAt,
        })
        .from(learningEvents)
        .where(eq(learningEvents.tenantId, tenantId))
        .orderBy(asc(learningEvents.seq)),
      tx
        .select({
          id: feedback.id,
          findingId: feedback.findingId,
          reaction: feedback.reaction,
          actor: feedback.actor,
          createdAt: feedback.createdAt,
        })
        .from(feedback)
        .where(eq(feedback.tenantId, tenantId))
        .orderBy(asc(feedback.createdAt)),
      tx
        .select({
          id: findingEvents.id,
          findingId: findingEvents.findingId,
          type: findingEvents.type,
          actor: findingEvents.actor,
          actorLogin: findingEvents.actorLogin,
          counted: findingEvents.counted,
          sha: findingEvents.sha,
          reason: findingEvents.reason,
          createdAt: findingEvents.createdAt,
        })
        .from(findingEvents)
        .where(eq(findingEvents.tenantId, tenantId))
        .orderBy(asc(findingEvents.createdAt)),
      tx
        .select({
          id: providerUsage.id,
          runId: providerUsage.runId,
          providerId: providerUsage.providerId,
          role: providerUsage.role,
          inputTokens: providerUsage.inputTokens,
          cacheReadTokens: sql<number | null>`${providerUsage.details}->'cacheReadTokens'`,
          cacheWriteTokens: sql<number | null>`${providerUsage.details}->'cacheWriteTokens'`,
          modelCalls: sql<number | null>`${providerUsage.details}->'modelCalls'`,
          firstRequestTokens: sql<number | null>`${providerUsage.details}->'firstRequestTokens'`,
          largestContextTokens: sql<
            number | null
          >`${providerUsage.details}->'largestContextTokens'`,
          outputTokens: providerUsage.outputTokens,
          costUsd: providerUsage.costUsd,
          limitHit: providerUsage.limitHit,
          fellBackTo: providerUsage.fellBackTo,
          reviewUnits: providerUsage.reviewUnits,
          createdAt: providerUsage.createdAt,
        })
        .from(providerUsage)
        .where(eq(providerUsage.tenantId, tenantId))
        .orderBy(asc(providerUsage.createdAt)),
      tx
        .select({
          billingPeriod: activeContributors.billingPeriod,
          contributorKey: activeContributors.contributorKey,
          githubLogin: activeContributors.githubLogin,
          lastRepo: activeContributors.lastRepo,
          sourceKind: activeContributors.sourceKind,
          firstSeenAt: activeContributors.firstSeenAt,
          lastSeenAt: activeContributors.lastSeenAt,
        })
        .from(activeContributors)
        .where(eq(activeContributors.tenantId, tenantId))
        .orderBy(asc(activeContributors.billingPeriod), asc(activeContributors.contributorKey)),
    ]);

    return {
      version: 1,
      kind: "tenant_data",
      tenantId,
      exportedAt,
      rowCounts: {
        findings: findingRows.length,
        reviewRuns: runRows.length,
        learnings: learningRows.length,
        learningEvents: learningEventRows.length,
        feedback: feedbackRows.length,
        findingEvents: findingEventRows.length,
        providerUsage: usageRows.length,
        activeContributors: contributorRows.length,
      },
      findings: findingRows.map((row) => ({
        ...row,
        fixClaimedAt: row.fixClaimedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      })),
      reviewRuns: runRows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        finishedAt: row.finishedAt?.toISOString() ?? null,
      })),
      learnings: learningRows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        retiredAt: row.retiredAt?.toISOString() ?? null,
      })),
      learningEvents: learningEventRows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      })),
      feedback: feedbackRows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      })),
      findingEvents: findingEventRows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      })),
      providerUsage: usageRows.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      })),
      activeContributors: contributorRows.map((row) => ({
        ...row,
        firstSeenAt: row.firstSeenAt.toISOString(),
        lastSeenAt: row.lastSeenAt.toISOString(),
      })),
    };
  });
}

export interface AuditLogEntry {
  category:
    | "learning_event"
    | "setting_change"
    | "finding_decision"
    | "verify_command"
    | "bootstrap_request"
    | "export_job";
  action: string;
  actor: string;
  actorPermission?: string;
  source?: string;
  occurredAt: string;
  target: Record<string, unknown>;
}

export interface AuditLogExportPayload {
  version: 1;
  kind: "audit_log";
  tenantId: string;
  exportedAt: string;
  rowCounts: {
    totalEntries: number;
    learningEvents: number;
    settingChanges: number;
    findingDecisions: number;
    verifyCommands: number;
    bootstrapRequests: number;
    exportJobs: number;
  };
  entries: AuditLogEntry[];
}

/**
 * Exports chronological compliance audit-log entries (learning approvals/retirements, setting
 * changes, human finding decisions, verify/bootstrap commands, and export requests) inside
 * `withTenant(db, tenantId, ...)`.
 */
export async function buildAuditLogExport<
  TQueryResult extends PgQueryResultHKT,
  TSchema extends Record<string, unknown>,
>(
  db: PgDatabase<TQueryResult, TSchema>,
  tenantId: string,
  options: { exportedAt?: Date } = {},
): Promise<AuditLogExportPayload> {
  assertTenantId(tenantId);
  const exportedAt = (options.exportedAt ?? new Date()).toISOString();

  return withTenant(db as unknown as Database, tenantId, async (tx) => {
    const [learningRows, settingRows, decisionRows, verifyRows, bootstrapRows, exportRows] =
      await Promise.all([
        tx
          .select({
            id: learningEvents.id,
            learningId: learningEvents.learningId,
            type: learningEvents.type,
            actor: learningEvents.actor,
            actorPermission: learningEvents.actorPermission,
            org: learnings.org,
            repo: learnings.repo,
            kind: learnings.kind,
            createdAt: learningEvents.createdAt,
          })
          .from(learningEvents)
          .innerJoin(learnings, eq(learningEvents.learningId, learnings.id))
          .where(and(eq(learningEvents.tenantId, tenantId), eq(learnings.tenantId, tenantId))),
        tx
          .select({
            id: settingEvents.id,
            key: settingEvents.key,
            oldValue: settingEvents.oldValue,
            newValue: settingEvents.newValue,
            changedBy: settingEvents.changedBy,
            source: settingEvents.source,
            createdAt: settingEvents.createdAt,
          })
          .from(settingEvents)
          .where(eq(settingEvents.tenantId, tenantId)),
        tx
          .select({
            id: findingEvents.id,
            findingId: findingEvents.findingId,
            type: findingEvents.type,
            actor: findingEvents.actor,
            actorLogin: findingEvents.actorLogin,
            counted: findingEvents.counted,
            reason: findingEvents.reason,
            createdAt: findingEvents.createdAt,
          })
          .from(findingEvents)
          .where(and(eq(findingEvents.tenantId, tenantId), isNotNull(findingEvents.actorLogin))),
        tx
          .select({
            id: verifyRuns.id,
            repo: verifyRuns.repo,
            prNumber: verifyRuns.prNumber,
            environment: verifyRuns.environment,
            status: verifyRuns.status,
            requestedBy: verifyRuns.requestedBy,
            createdAt: verifyRuns.createdAt,
          })
          .from(verifyRuns)
          .where(eq(verifyRuns.tenantId, tenantId)),
        tx
          .select({
            id: learningBootstraps.id,
            repo: learningBootstraps.repo,
            status: learningBootstraps.status,
            requestedBy: learningBootstraps.requestedBy,
            createdAt: learningBootstraps.createdAt,
          })
          .from(learningBootstraps)
          .where(eq(learningBootstraps.tenantId, tenantId)),
        tx
          .select({
            id: tenantExports.id,
            kind: tenantExports.kind,
            status: tenantExports.status,
            requestedBy: tenantExports.requestedBy,
            createdAt: tenantExports.createdAt,
          })
          .from(tenantExports)
          .where(eq(tenantExports.tenantId, tenantId)),
      ]);

    const entries: AuditLogEntry[] = [
      ...learningRows.map((row): AuditLogEntry => ({
        category: "learning_event",
        action: row.type,
        actor: row.actor,
        actorPermission: row.actorPermission,
        occurredAt: row.createdAt.toISOString(),
        target: {
          eventId: row.id,
          learningId: row.learningId,
          org: row.org,
          repo: row.repo,
          kind: row.kind,
        },
      })),
      ...settingRows.map((row): AuditLogEntry => ({
        category: "setting_change",
        action: row.newValue === null ? "setting_reset" : "setting_updated",
        actor: row.changedBy,
        source: row.source,
        occurredAt: row.createdAt.toISOString(),
        target: {
          eventId: row.id,
          key: row.key,
          oldValue: row.oldValue,
          newValue: row.newValue,
        },
      })),
      ...decisionRows.map((row): AuditLogEntry => ({
        category: "finding_decision",
        action: row.type,
        actor: row.actorLogin ?? row.actor,
        occurredAt: row.createdAt.toISOString(),
        target: {
          eventId: row.id,
          findingId: row.findingId,
          counted: row.counted,
          reason: row.reason,
        },
      })),
      ...verifyRows.map((row): AuditLogEntry => ({
        category: "verify_command",
        action: "verify_requested",
        actor: row.requestedBy,
        occurredAt: row.createdAt.toISOString(),
        target: {
          verifyRunId: row.id,
          repo: row.repo,
          prNumber: row.prNumber,
          environment: row.environment,
          status: row.status,
        },
      })),
      ...bootstrapRows.map((row): AuditLogEntry => ({
        category: "bootstrap_request",
        action: "bootstrap_requested",
        actor: row.requestedBy,
        occurredAt: row.createdAt.toISOString(),
        target: {
          bootstrapId: row.id,
          repo: row.repo,
          status: row.status,
        },
      })),
      ...exportRows.map((row): AuditLogEntry => ({
        category: "export_job",
        action: "export_requested",
        actor: row.requestedBy,
        occurredAt: row.createdAt.toISOString(),
        target: {
          exportId: row.id,
          kind: row.kind,
          status: row.status,
        },
      })),
    ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

    return {
      version: 1,
      kind: "audit_log",
      tenantId,
      exportedAt,
      rowCounts: {
        totalEntries: entries.length,
        learningEvents: learningRows.length,
        settingChanges: settingRows.length,
        findingDecisions: decisionRows.length,
        verifyCommands: verifyRows.length,
        bootstrapRequests: bootstrapRows.length,
        exportJobs: exportRows.length,
      },
      entries,
    };
  });
}
