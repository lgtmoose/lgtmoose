import {
  DeleteAliasCommand,
  ListAliasesCommand,
  ListGrantsCommand,
  RevokeGrantCommand,
  type KMSClient,
} from "@aws-sdk/client-kms";
import { DeleteObjectsCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import {
  DeleteSecretCommand,
  ListSecretsCommand,
  type SecretListEntry,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import {
  DEFAULT_DELETION_CONFIRMATION_DELAY_DAYS,
  DEFAULT_TENANT_ID,
  assertTenantId,
  buildDeletionCompletionReceipt,
  cancelTenantDeletionRow,
  confirmTenantDeletionRow,
  getTenantDeletion,
  hasActiveExportHold,
  listActiveDeletionCandidateTenants,
  markTenantDeletionFailed,
  markTenantDeletionPurged,
  purgeTenantLearnings,
  purgeTenantRows,
  requestTenantDeletionRow,
  verifyDeletionCompletionReceipt,
  type DeletionCompletionReceipt,
  type DeletionTargetResult,
  type TenantDeletionRow,
} from "@lgtmoose/db";
import { normalizeTenantId } from "@lgtmoose/pipeline";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { z } from "zod";
import { json, type DashboardResponse } from "./dashboard-http.js";
import type { DashboardSession } from "./dashboard-store.js";

type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

/**
 * Full DSAR tenant deletion workflow, fail-closed 5-store purge runner (`rows`, `artifacts`,
 * `secrets`, `kms`, `learnings`), scheduled post-delay execution, and verifiable PII-free
 * completion receipt (`NIC-1559`).
 */

export const TENANT_SECRET_PREFIX = "lgtmoose/tenant/";
export const TENANT_KMS_ALIAS_PREFIX = "alias/lgtmoose/tenant/";

export interface DsarPurgePorts {
  purgeArtifacts(tenantId: string, now: Date): Promise<DeletionTargetResult>;
  purgeSecrets(tenantId: string, now: Date): Promise<DeletionTargetResult>;
  purgeKms(tenantId: string, now: Date): Promise<DeletionTargetResult>;
  purgeLearnings(tenantId: string, now: Date): Promise<DeletionTargetResult>;
  purgeRows(tenantId: string, now: Date): Promise<DeletionTargetResult>;
}

export interface DsarDeletionService {
  getDeletion(): Promise<TenantDeletionRow | undefined>;
  hasExportHold(): Promise<boolean>;
  requestDeletion(input: {
    requestedBy: string;
    confirmationDelayDays?: number;
  }): Promise<
    { row: TenantDeletionRow; alreadyRequested: boolean } | { conflict: "already_purged" }
  >;
  confirmDeletion(confirmedBy: string): Promise<TenantDeletionRow | undefined>;
  cancelDeletion(): Promise<
    { row: TenantDeletionRow } | { conflict: "already_purged" } | undefined
  >;
  executeIfEligible(): Promise<DsarExecutionOutcome>;
}

export type DsarExecutionOutcome =
  | {
      executed: true;
      outcome: "purged";
      row: TenantDeletionRow;
      receipt: DeletionCompletionReceipt;
    }
  | {
      executed: false;
      outcome:
        | "not_found"
        | "awaiting_confirmation"
        | "confirmation_window_pending"
        | "held_for_export"
        | "already_purged"
        | "cancelled"
        | "failed";
      row?: TenantDeletionRow;
      error?: string;
    };

/** Lists and deletes every object under `tenants/<tenantId>/` in S3 and verifies zero remain. */
export async function purgeS3TenantArtifacts(
  s3: Pick<S3Client, "send">,
  bucket: string,
  tenantId: string,
  now: Date = new Date(),
): Promise<DeletionTargetResult> {
  const normalized = normalizeTenantId(tenantId);
  if (normalized === DEFAULT_TENANT_ID) {
    throw new Error("Refusing S3 prefix purge for DEFAULT_TENANT_ID.");
  }
  const prefix = `tenants/${normalized}/`;
  let deletedCount = 0;
  let continuationToken: string | undefined;

  do {
    const listed = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        MaxKeys: 1000,
        ...(continuationToken === undefined ? {} : { ContinuationToken: continuationToken }),
      }),
    );
    const keys = (listed.Contents ?? [])
      .map((item) => item.Key)
      .filter((key): key is string => typeof key === "string" && key.startsWith(prefix));
    if (keys.length > 0) {
      const deleted = await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: false },
        }),
      );
      if ((deleted.Errors?.length ?? 0) > 0) {
        const firstErr = deleted.Errors?.[0];
        throw new Error(
          `Failed deleting S3 object ${firstErr?.Key ?? prefix}: ${firstErr?.Message ?? firstErr?.Code ?? "unknown"}`,
        );
      }
      deletedCount += keys.length;
    }
    continuationToken = listed.IsTruncated === true ? listed.NextContinuationToken : undefined;
  } while (continuationToken !== undefined);

  const verify = await s3.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 1 }),
  );
  const remainingCount = verify.Contents?.length ?? verify.KeyCount ?? 0;
  return {
    target: "artifacts",
    scope: `s3://${bucket}/${prefix}`,
    deletedCount,
    remainingCount,
    verified: remainingCount === 0,
    completedAt: now.toISOString(),
  };
}

function matchesTenantSecret(secret: SecretListEntry, normalizedTenantId: string): boolean {
  if (secret.Name?.startsWith(`${TENANT_SECRET_PREFIX}${normalizedTenantId}/`) === true) {
    return true;
  }
  return (
    secret.Tags?.some(
      (tag) => tag.Key === "tenant_id" && tag.Value?.toLowerCase() === normalizedTenantId,
    ) ?? false
  );
}

/** Deletes all Secrets Manager secrets belonging to `tenantId` and verifies zero active remain. */
export async function purgeTenantSecrets(
  secrets: Pick<SecretsManagerClient, "send">,
  tenantId: string,
  now: Date = new Date(),
): Promise<DeletionTargetResult> {
  const normalized = normalizeTenantId(tenantId);
  if (normalized === DEFAULT_TENANT_ID) {
    throw new Error("Refusing Secrets Manager purge for DEFAULT_TENANT_ID.");
  }

  const listMatching = async (): Promise<SecretListEntry[]> => {
    const out: SecretListEntry[] = [];
    let nextToken: string | undefined;
    do {
      const reply = await secrets.send(
        new ListSecretsCommand({
          MaxResults: 100,
          ...(nextToken === undefined ? {} : { NextToken: nextToken }),
        }),
      );
      for (const secret of reply.SecretList ?? []) {
        if (secret.DeletedDate !== undefined) continue;
        if (matchesTenantSecret(secret, normalized)) {
          out.push(secret);
        }
      }
      nextToken = reply.NextToken;
    } while (nextToken !== undefined);
    return out;
  };

  const toDelete = await listMatching();
  let deletedCount = 0;
  for (const secret of toDelete) {
    const secretId = secret.ARN ?? secret.Name;
    if (secretId === undefined) continue;
    await secrets.send(
      new DeleteSecretCommand({
        SecretId: secretId,
        ForceDeleteWithoutRecovery: true,
      }),
    );
    deletedCount += 1;
  }

  const remaining = await listMatching();
  return {
    target: "secrets",
    scope: `secretsmanager:${TENANT_SECRET_PREFIX}${normalized}/*`,
    deletedCount,
    remainingCount: remaining.length,
    verified: remaining.length === 0,
    completedAt: now.toISOString(),
  };
}

/** Revokes tenant KMS grants and removes tenant KMS key aliases (`alias/lgtmoose/tenant/<id>*`). */
export async function purgeTenantKms(
  kms: Pick<KMSClient, "send">,
  tenantId: string,
  kmsKeyId?: string,
  now: Date = new Date(),
): Promise<DeletionTargetResult> {
  const normalized = normalizeTenantId(tenantId);
  if (normalized === DEFAULT_TENANT_ID) {
    throw new Error("Refusing KMS purge for DEFAULT_TENANT_ID.");
  }
  const aliasPrefix = `${TENANT_KMS_ALIAS_PREFIX}${normalized}`;

  const listMatchingAliases = async (): Promise<string[]> => {
    const names: string[] = [];
    let marker: string | undefined;
    do {
      const reply = await kms.send(
        new ListAliasesCommand({
          Limit: 100,
          ...(marker === undefined ? {} : { Marker: marker }),
        }),
      );
      for (const alias of reply.Aliases ?? []) {
        if (alias.AliasName?.startsWith(aliasPrefix) === true) {
          names.push(alias.AliasName);
        }
      }
      marker = reply.Truncated === true ? reply.NextMarker : undefined;
    } while (marker !== undefined);
    return names;
  };

  const listMatchingGrants = async (): Promise<string[]> => {
    if (kmsKeyId === undefined || kmsKeyId.trim() === "") return [];
    const grantIds: string[] = [];
    let marker: string | undefined;
    do {
      const reply = await kms.send(
        new ListGrantsCommand({
          KeyId: kmsKeyId,
          Limit: 100,
          ...(marker === undefined ? {} : { Marker: marker }),
        }),
      );
      for (const grant of reply.Grants ?? []) {
        const equalsMatch =
          grant.Constraints?.EncryptionContextEquals?.tenant_id?.toLowerCase() === normalized;
        const subsetMatch =
          grant.Constraints?.EncryptionContextSubset?.tenant_id?.toLowerCase() === normalized;
        if ((equalsMatch || subsetMatch) && grant.GrantId !== undefined) {
          grantIds.push(grant.GrantId);
        }
      }
      marker = reply.Truncated === true ? reply.NextMarker : undefined;
    } while (marker !== undefined);
    return grantIds;
  };

  let deletedCount = 0;
  for (const aliasName of await listMatchingAliases()) {
    await kms.send(new DeleteAliasCommand({ AliasName: aliasName }));
    deletedCount += 1;
  }
  if (kmsKeyId !== undefined && kmsKeyId.trim() !== "") {
    for (const grantId of await listMatchingGrants()) {
      await kms.send(new RevokeGrantCommand({ KeyId: kmsKeyId, GrantId: grantId }));
      deletedCount += 1;
    }
  }

  const remainingCount = (await listMatchingAliases()).length + (await listMatchingGrants()).length;

  return {
    target: "kms",
    scope: `kms:${aliasPrefix}*`,
    deletedCount,
    remainingCount,
    verified: remainingCount === 0,
    completedAt: now.toISOString(),
  };
}

export function awsDsarPurgePorts(input: {
  db: AnyPgDb;
  s3?: Pick<S3Client, "send"> | undefined;
  artifactBucket?: string | undefined;
  secrets?: Pick<SecretsManagerClient, "send"> | undefined;
  kms?: Pick<KMSClient, "send"> | undefined;
  kmsKeyId?: string | undefined;
}): DsarPurgePorts {
  return {
    purgeArtifacts: async (tenantId, now) => {
      if (input.s3 === undefined || input.artifactBucket === undefined) {
        return {
          target: "artifacts",
          scope: "s3_disabled",
          deletedCount: 0,
          remainingCount: 0,
          verified: true,
          completedAt: now.toISOString(),
        };
      }
      return purgeS3TenantArtifacts(input.s3, input.artifactBucket, tenantId, now);
    },
    purgeSecrets: async (tenantId, now) => {
      if (input.secrets === undefined) {
        return {
          target: "secrets",
          scope: "secretsmanager_disabled",
          deletedCount: 0,
          remainingCount: 0,
          verified: true,
          completedAt: now.toISOString(),
        };
      }
      return purgeTenantSecrets(input.secrets, tenantId, now);
    },
    purgeKms: async (tenantId, now) => {
      if (input.kms === undefined) {
        return {
          target: "kms",
          scope: "kms_disabled",
          deletedCount: 0,
          remainingCount: 0,
          verified: true,
          completedAt: now.toISOString(),
        };
      }
      return purgeTenantKms(input.kms, tenantId, input.kmsKeyId, now);
    },
    purgeLearnings: (tenantId, now) => purgeTenantLearnings(input.db, tenantId, now),
    purgeRows: (tenantId, now) => purgeTenantRows(input.db, tenantId, now),
  };
}

/**
 * Executes fail-closed 5-store tenant purge for `tenantId` when confirmed, window elapsed, and
 * no export hold is active. Never marks purged if any store fails or leaves remaining resources.
 */
export async function executeTenantDeletion(input: {
  db: AnyPgDb;
  tenantId: string;
  ports: DsarPurgePorts;
  now?: () => Date;
}): Promise<DsarExecutionOutcome> {
  assertTenantId(input.tenantId);
  const now = (input.now ?? (() => new Date()))();
  const row = await getTenantDeletion(input.db, input.tenantId);
  if (row === undefined) return { executed: false, outcome: "not_found" };
  if (row.status === "purged") {
    return { executed: false, outcome: "already_purged", row };
  }
  if (row.status === "cancelled") {
    return { executed: false, outcome: "cancelled", row };
  }
  if (row.confirmedAt === null || row.status === "pending_confirmation") {
    return { executed: false, outcome: "awaiting_confirmation", row };
  }
  if (now.getTime() < row.confirmationWindowEndsAt.getTime()) {
    return { executed: false, outcome: "confirmation_window_pending", row };
  }
  if (await hasActiveExportHold(input.db, input.tenantId)) {
    return { executed: false, outcome: "held_for_export", row };
  }

  try {
    const artifacts = await input.ports.purgeArtifacts(input.tenantId, now);
    const secrets = await input.ports.purgeSecrets(input.tenantId, now);
    const kms = await input.ports.purgeKms(input.tenantId, now);
    const learnings = await input.ports.purgeLearnings(input.tenantId, now);
    for (const check of [artifacts, secrets, kms, learnings]) {
      if (!check.verified || check.remainingCount !== 0) {
        throw new Error(
          `Incomplete purge for target "${check.target}" (remaining=${String(check.remainingCount)})`,
        );
      }
    }

    const rows = await input.ports.purgeRows(input.tenantId, now);
    if (!rows.verified || rows.remainingCount !== 0) {
      throw new Error(
        `Incomplete purge for target "rows" (remaining=${String(rows.remainingCount)})`,
      );
    }

    const receipt = buildDeletionCompletionReceipt({
      tenantId: input.tenantId,
      requestedAt: row.requestedAt,
      confirmedAt: row.confirmedAt,
      purgedAt: now,
      results: { rows, artifacts, secrets, kms, learnings },
    });
    if (!verifyDeletionCompletionReceipt(receipt)) {
      throw new Error("Generated DSAR completion receipt failed verification.");
    }
    const updated = await markTenantDeletionPurged(input.db, input.tenantId, row.id, receipt, now);
    return {
      executed: true,
      outcome: "purged",
      row: updated ?? row,
      receipt,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failed = await markTenantDeletionFailed(input.db, input.tenantId, row.id, message, now);
    return {
      executed: false,
      outcome: "failed",
      ...(failed === undefined ? { row } : { row: failed }),
      error: message,
    };
  }
}

export interface DeletionSweepCounts {
  checked: number;
  purged: number;
  heldForExport: number;
  deferred: number;
  errors: number;
}

/**
 * Scheduled DSAR purge runner invoked by `reconcile-lambda.ts`. Scans non-deleted tenants
 * inside per-tenant `withTenant` RLS and executes due confirmed deletions with error isolation.
 */
export async function runDueTenantDeletions(input: {
  db: AnyPgDb;
  ports: DsarPurgePorts;
  now?: () => Date;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<DeletionSweepCounts> {
  const counts: DeletionSweepCounts = {
    checked: 0,
    purged: 0,
    heldForExport: 0,
    deferred: 0,
    errors: 0,
  };
  const candidates = await listActiveDeletionCandidateTenants(input.db);
  for (const tenantId of candidates) {
    counts.checked += 1;
    try {
      const outcome = await executeTenantDeletion({
        db: input.db,
        tenantId,
        ports: input.ports,
        ...(input.now === undefined ? {} : { now: input.now }),
      });
      if (outcome.executed) {
        counts.purged += 1;
        input.log?.("dsar tenant deletion purged", {
          tenantId,
          receiptId: outcome.receipt.receiptId,
        });
      } else if (outcome.outcome === "held_for_export") {
        counts.heldForExport += 1;
      } else if (
        outcome.outcome === "awaiting_confirmation" ||
        outcome.outcome === "confirmation_window_pending"
      ) {
        counts.deferred += 1;
      } else if (outcome.outcome === "failed") {
        counts.errors += 1;
        input.log?.("dsar tenant deletion failed", { tenantId, error: outcome.error });
      }
    } catch (error) {
      counts.errors += 1;
      input.log?.("dsar tenant deletion sweep error", {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return counts;
}

export function drizzleTenantDeletionService(input: {
  db: AnyPgDb;
  tenantId: string;
  ports: DsarPurgePorts;
  now?: () => Date;
}): DsarDeletionService {
  assertTenantId(input.tenantId);
  const now = input.now ?? (() => new Date());
  return {
    getDeletion: () => getTenantDeletion(input.db, input.tenantId),
    hasExportHold: () => hasActiveExportHold(input.db, input.tenantId),
    requestDeletion: (params) =>
      requestTenantDeletionRow(input.db, input.tenantId, {
        requestedBy: params.requestedBy,
        ...(params.confirmationDelayDays === undefined
          ? {}
          : { confirmationDelayDays: params.confirmationDelayDays }),
        now: now(),
      }),
    confirmDeletion: (confirmedBy) =>
      confirmTenantDeletionRow(input.db, input.tenantId, { confirmedBy, now: now() }),
    cancelDeletion: () => cancelTenantDeletionRow(input.db, input.tenantId, now()),
    executeIfEligible: () =>
      executeTenantDeletion({ db: input.db, tenantId: input.tenantId, ports: input.ports, now }),
  };
}

export function publicDeletionView(row: TenantDeletionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    status: row.status,
    requestedBy: row.requestedBy,
    requestedAt: row.requestedAt.toISOString(),
    confirmationDelayDays: row.confirmationDelayDays,
    confirmationWindowEndsAt: row.confirmationWindowEndsAt.toISOString(),
    confirmedBy: row.confirmedBy,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    purgedAt: row.purgedAt?.toISOString() ?? null,
    lastError: row.lastError ?? null,
  };
}

const requestDeletionBodySchema = z.object({
  confirmationDelayDays: z
    .number()
    .int()
    .min(0)
    .max(3650)
    .default(DEFAULT_DELETION_CONFIRMATION_DELAY_DAYS)
    .optional(),
});

export function isDeletionRoute(path: string): boolean {
  return (
    path === "/api/tenant/deletion" ||
    path === "/api/tenant/deletion/confirm" ||
    path === "/api/tenant/deletion/receipt" ||
    path === "/api/tenant/deletion/execute" ||
    path === "/api/deletion" ||
    path === "/api/deletion/confirm" ||
    path === "/api/deletion/receipt" ||
    path === "/api/deletion/execute"
  );
}

export async function handleDeletionRoute(
  deps: { deletions?: DsarDeletionService },
  session: DashboardSession,
  method: string,
  path: string,
  body: string | undefined,
): Promise<DashboardResponse | undefined> {
  if (!isDeletionRoute(path)) return undefined;
  if (session.ownerOrgs.length === 0) return json(403, { error: "forbidden" });
  if (deps.deletions === undefined) {
    return json(503, { error: "Tenant deletion service is unavailable." });
  }

  const normalizedPath = path.replace(/^\/api\/tenant\/deletion\b/, "/api/deletion");

  if (method === "POST" && normalizedPath === "/api/deletion") {
    let confirmationDelayDays: number | undefined;
    if (body !== undefined && body.trim() !== "") {
      if (body.length > 4096) return json(400, { error: "bad body" });
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(body);
      } catch {
        return json(400, { error: "bad body" });
      }
      const parsed = requestDeletionBodySchema.safeParse(parsedJson);
      if (!parsed.success) return json(400, { error: "bad body" });
      confirmationDelayDays = parsed.data.confirmationDelayDays;
    }
    const res = await deps.deletions.requestDeletion({
      requestedBy: session.login,
      ...(confirmationDelayDays === undefined ? {} : { confirmationDelayDays }),
    });
    if ("conflict" in res) {
      return json(409, { error: "Tenant data has already been purged." });
    }
    return json(res.alreadyRequested ? 200 : 201, {
      deletion: publicDeletionView(res.row),
      alreadyRequested: res.alreadyRequested,
    });
  }

  if (method === "POST" && normalizedPath === "/api/deletion/confirm") {
    const updated = await deps.deletions.confirmDeletion(session.login);
    if (updated === undefined) return json(404, { error: "no active deletion request" });
    return json(200, { deletion: publicDeletionView(updated) });
  }

  if (method === "DELETE" && normalizedPath === "/api/deletion") {
    const cancelled = await deps.deletions.cancelDeletion();
    if (cancelled === undefined) return json(404, { error: "no active deletion request" });
    if ("conflict" in cancelled) {
      return json(409, { error: "Tenant data has already been purged." });
    }
    return json(200, { deletion: publicDeletionView(cancelled.row) });
  }

  if (method === "GET" && normalizedPath === "/api/deletion") {
    const row = await deps.deletions.getDeletion();
    const exportHoldActive = await deps.deletions.hasExportHold();
    return json(200, {
      deletion: row === undefined ? null : publicDeletionView(row),
      exportHoldActive,
    });
  }

  if (method === "GET" && normalizedPath === "/api/deletion/receipt") {
    const row = await deps.deletions.getDeletion();
    if (row === undefined || row.receipt === null) {
      return json(404, { error: "no completion receipt" });
    }
    return json(200, {
      receipt: row.receipt,
      verified: verifyDeletionCompletionReceipt(row.receipt),
    });
  }

  if (method === "POST" && normalizedPath === "/api/deletion/execute") {
    const result = await deps.deletions.executeIfEligible();
    if (result.executed) {
      return json(200, {
        outcome: result.outcome,
        deletion: publicDeletionView(result.row),
        receipt: result.receipt,
      });
    }
    if (result.outcome === "not_found") return json(404, { error: "no deletion request" });
    if (result.outcome === "failed") {
      return json(500, { error: result.error ?? "deletion failed" });
    }
    return json(409, {
      outcome: result.outcome,
      ...(result.row === undefined ? {} : { deletion: publicDeletionView(result.row) }),
    });
  }

  return json(404, { error: "not found" });
}
