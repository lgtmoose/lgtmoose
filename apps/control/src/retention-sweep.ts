import { DeleteObjectsCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { codeArtifactCutoffDate, codeArtifactRetentionHours } from "@lgtmoose/config";
import { DEFAULT_TENANT_ID, tenants, type TenantPlan, type TenantStatus } from "@lgtmoose/db";
import { isCodeBearingArtifactKey } from "@lgtmoose/pipeline";
import { and, inArray, ne } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

/**
 * Multi-tenant Cloud S3 artifact retention sweep and redacted CloudWatch EMF proof emitter (`NIC-1070`).
 *
 * Deletes code-bearing objects under `tenants/<tenantId>/` whose `LastModified` precedes the
 * tenant's plan-based cutoff (`24–72h`), while preserving feedback reports (`feedback/`, `reports/`),
 * DSAR exports (`exports/`), credential refreshes/leases, and PostgreSQL tables (`findings`,
 * `review_runs`, `learnings`, `provider_usage`, `spend_ledger`, `active_contributors`).
 */

export const RETENTION_METRIC_NAMESPACE = "LGTMoose";
export const RETENTION_METRIC_SCOPE = "retention_sweep";
export const RETENTION_SWEEP_COMPLETED_METRIC = "RetentionSweepCompleted";
export const RETENTION_OBJECTS_DELETED_METRIC = "RetentionObjectsDeleted";
export const RETENTION_TENANTS_SWEPT_METRIC = "RetentionTenantsSwept";
export const RETENTION_SWEEP_ERRORS_METRIC = "RetentionSweepErrors";

const SWEEP_TENANT_STATUSES: readonly TenantStatus[] = ["active", "trial", "suspended", "deleted"];
const MAX_DELETE_BATCH = 1000;

export interface RetentionSweepTenant {
  tenantId: string;
  plan: TenantPlan;
  limits: Record<string, unknown>;
}

export interface RetentionSweepCounts {
  tenantsSwept: number;
  objectsDeleted: number;
  objectsSkippedPreserved: number;
  errors: number;
}

export interface RetentionSweepDeps {
  db: AnyPgDb;
  s3: Pick<S3Client, "send">;
  bucket: string | undefined;
  now?: () => Date;
  log: (message: string, fields?: Record<string, unknown>) => void;
  emitMetric?: (payload: Record<string, unknown>) => void;
  listTenants?: () => Promise<RetentionSweepTenant[]>;
}

/** Builds a CloudWatch Embedded Metric Format payload with zero source code or secret material. */
export function buildRetentionSweepEmfPayload(
  counts: RetentionSweepCounts,
  now: Date = new Date(),
): Record<string, unknown> {
  const timestamp = Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
  return {
    _aws: {
      Timestamp: timestamp,
      CloudWatchMetrics: [
        {
          Namespace: RETENTION_METRIC_NAMESPACE,
          Dimensions: [["Scope"]],
          Metrics: [
            { Name: RETENTION_SWEEP_COMPLETED_METRIC, Unit: "Count" },
            { Name: RETENTION_OBJECTS_DELETED_METRIC, Unit: "Count" },
            { Name: RETENTION_TENANTS_SWEPT_METRIC, Unit: "Count" },
            { Name: RETENTION_SWEEP_ERRORS_METRIC, Unit: "Count" },
          ],
        },
      ],
    },
    Scope: RETENTION_METRIC_SCOPE,
    [RETENTION_SWEEP_COMPLETED_METRIC]: counts.errors === 0 ? 1 : 0,
    [RETENTION_OBJECTS_DELETED_METRIC]: counts.objectsDeleted,
    [RETENTION_TENANTS_SWEPT_METRIC]: counts.tenantsSwept,
    [RETENTION_SWEEP_ERRORS_METRIC]: counts.errors,
  };
}

/** Emits the EMF line confirming each retention sweep run completed cleanly (`RetentionSweepCompleted`). */
export function emitRetentionSweepMetrics(
  counts: RetentionSweepCounts,
  now: Date = new Date(),
  emitMetric: (payload: Record<string, unknown>) => void = (payload) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  },
): void {
  emitMetric(buildRetentionSweepEmfPayload(counts, now));
}

/** Lists Cloud tenants eligible for S3 code-artifact retention sweeping (`NIC-1070`). */
export async function listSweepTenants(db: AnyPgDb): Promise<RetentionSweepTenant[]> {
  const rows = await db
    .select({
      id: tenants.id,
      plan: tenants.plan,
      limits: tenants.limits,
    })
    .from(tenants)
    .where(
      and(
        ne(tenants.id, DEFAULT_TENANT_ID),
        ne(tenants.plan, "self_hosted"),
        inArray(tenants.status, [...SWEEP_TENANT_STATUSES]),
      ),
    );
  return rows.map((row) => ({
    tenantId: row.id.toLowerCase(),
    plan: row.plan,
    limits: row.limits,
  }));
}

/** Sweeps expired code-bearing S3 artifacts for one tenant without touching preserved keys. */
export async function sweepTenantCodeArtifacts(input: {
  s3: Pick<S3Client, "send">;
  bucket: string;
  tenant: RetentionSweepTenant;
  now: Date;
}): Promise<{ deleted: number; skippedPreserved: number; errors: number }> {
  const prefix = `tenants/${input.tenant.tenantId}/`;
  const cutoffMs = codeArtifactCutoffDate(
    input.tenant.plan,
    input.now,
    input.tenant.limits,
  ).getTime();

  let deleted = 0;
  let skippedPreserved = 0;
  let errors = 0;
  let continuationToken: string | undefined;

  do {
    const listed = await input.s3.send(
      new ListObjectsV2Command({
        Bucket: input.bucket,
        Prefix: prefix,
        MaxKeys: MAX_DELETE_BATCH,
        ...(continuationToken === undefined ? {} : { ContinuationToken: continuationToken }),
      }),
    );

    const expiredKeys: string[] = [];
    for (const item of listed.Contents ?? []) {
      const key = item.Key;
      if (typeof key !== "string" || !key.startsWith(prefix)) continue;
      if (!isCodeBearingArtifactKey(key)) {
        skippedPreserved += 1;
        continue;
      }
      const modifiedMs = item.LastModified?.getTime();
      if (modifiedMs !== undefined && modifiedMs <= cutoffMs) {
        expiredKeys.push(key);
      } else {
        skippedPreserved += 1;
      }
    }

    for (let offset = 0; offset < expiredKeys.length; offset += MAX_DELETE_BATCH) {
      const chunk = expiredKeys.slice(offset, offset + MAX_DELETE_BATCH);
      const res = await input.s3.send(
        new DeleteObjectsCommand({
          Bucket: input.bucket,
          Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: false },
        }),
      );
      const errCount = res.Errors?.length ?? 0;
      errors += errCount;
      deleted += Math.max(0, chunk.length - errCount);
    }

    continuationToken = listed.IsTruncated === true ? listed.NextContinuationToken : undefined;
  } while (continuationToken !== undefined);

  return { deleted, skippedPreserved, errors };
}

/**
 * Runs the multi-tenant S3 code-bearing artifact retention sweep across all active/trial/suspended
 * Cloud tenants, logging only redacted aggregate counts and emitting `RetentionSweepCompleted` EMF.
 */
export async function runTenantRetentionSweep(
  deps: RetentionSweepDeps,
): Promise<RetentionSweepCounts> {
  const now = (deps.now ?? (() => new Date()))();
  const counts: RetentionSweepCounts = {
    tenantsSwept: 0,
    objectsDeleted: 0,
    objectsSkippedPreserved: 0,
    errors: 0,
  };

  if (deps.bucket === undefined) {
    emitRetentionSweepMetrics(counts, now, deps.emitMetric);
    return counts;
  }

  let sweepTenants: RetentionSweepTenant[];
  try {
    sweepTenants = await (deps.listTenants ?? (() => listSweepTenants(deps.db)))();
  } catch (error) {
    counts.errors += 1;
    deps.log("retention sweep failed listing tenants", {
      error: error instanceof Error ? error.message : String(error),
    });
    emitRetentionSweepMetrics(counts, now, deps.emitMetric);
    return counts;
  }

  for (const tenant of sweepTenants) {
    try {
      const res = await sweepTenantCodeArtifacts({
        s3: deps.s3,
        bucket: deps.bucket,
        tenant,
        now,
      });
      counts.tenantsSwept += 1;
      counts.objectsDeleted += res.deleted;
      counts.objectsSkippedPreserved += res.skippedPreserved;
      counts.errors += res.errors;
      if (res.deleted > 0 || res.errors > 0) {
        deps.log("retention sweep tenant completed", {
          tenantId: tenant.tenantId,
          plan: tenant.plan,
          retentionHours: codeArtifactRetentionHours(tenant.plan, tenant.limits),
          objectsDeleted: res.deleted,
          objectsSkippedPreserved: res.skippedPreserved,
          errors: res.errors,
        });
      }
    } catch (error) {
      counts.errors += 1;
      deps.log("retention sweep tenant failed", {
        tenantId: tenant.tenantId,
        plan: tenant.plan,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  emitRetentionSweepMetrics(counts, now, deps.emitMetric);
  return counts;
}
