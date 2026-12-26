import {
  DEFAULT_TENANT_ID,
  EXPORT_KINDS,
  assertTenantId,
  buildAuditLogExport,
  buildTenantDataExport,
  canExportAuditLog,
  completeTenantExport,
  createTenantExport,
  failTenantExport,
  getTenantExport,
  listTenantExports,
  markTenantExportProcessing,
  readTenantPlan,
  type ExportKind,
  type TenantExportRow,
  type TenantPlan,
} from "@lgtmoose/db";
import { withoutQueryParams } from "@lgtmoose/db/errors";
import { z } from "zod";
import type { Db } from "./database.js";
import { json, type DashboardResponse } from "./dashboard-http.js";
import type { DashboardSession } from "./dashboard-store.js";
import { DEFAULT_EXPORT_URL_EXPIRES_SECONDS, type TenantExportArtifactStore } from "./s3-store.js";

/**
 * Asynchronous tenant JSON data exports and Business/Enterprise audit-log exports (`NIC-1558`).
 * Every job is scoped strictly to the active tenant (`withTenant`) and stored under
 * `tenants/<tenantId>/exports/<exportId>.json` with SSE-KMS `tenant_id` context.
 */

export const EXPORT_PATH = "/api/exports";
export const EXPORT_ITEM_PATH =
  /^\/api\/exports\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export const DEFAULT_EXPORT_RETENTION_HOURS = 24;
export const EXPORT_LIST_LIMIT = 50;

const createExportBodySchema = z.object({
  kind: z.enum(EXPORT_KINDS),
});

export interface TenantExportService {
  getTenantPlan(): Promise<TenantPlan>;
  create(input: {
    kind: ExportKind;
    requestedBy: string;
    expiresAt: Date;
  }): Promise<TenantExportRow>;
  get(exportId: string): Promise<TenantExportRow | undefined>;
  list(limit?: number): Promise<TenantExportRow[]>;
  process(exportId: string): Promise<TenantExportRow | undefined>;
  schedule(exportId: string, onScheduled?: (task: Promise<void>) => void): Promise<void>;
  presignDownload(
    s3Key: string,
    expiresInSeconds?: number,
  ): Promise<{ url: string; expiresInSeconds: number }>;
  flushPending?(): Promise<void>;
}

/** Public view of an export job — omits internal `s3Key` storage paths. */
export function publicExportView(row: TenantExportRow) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    requestedBy: row.requestedBy,
    rowCounts: row.rowCounts ?? null,
    error: row.error ?? null,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}

/**
 * Builds the tenant-scoped async export service over Postgres (`@lgtmoose/db`) and S3
 * (`s3TenantExports`).
 */
export function drizzleTenantExportService(input: {
  db: Db;
  artifacts: TenantExportArtifactStore;
  tenantId?: string;
  now?: () => Date;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  retentionHours?: number;
}): TenantExportService {
  const tenantId = input.tenantId ?? DEFAULT_TENANT_ID;
  assertTenantId(tenantId);
  const now = input.now ?? (() => new Date());
  const retentionMs = (input.retentionHours ?? DEFAULT_EXPORT_RETENTION_HOURS) * 3_600_000;
  const inFlight = new Set<Promise<void>>();

  const process = async (exportId: string): Promise<TenantExportRow | undefined> => {
    const claimed = await markTenantExportProcessing(input.db, tenantId, exportId);
    if (claimed === undefined) return undefined;

    try {
      const generatedAt = now();
      const payload =
        claimed.kind === "audit_log"
          ? await buildAuditLogExport(input.db, tenantId, { exportedAt: generatedAt })
          : await buildTenantDataExport(input.db, tenantId, { exportedAt: generatedAt });
      const { s3Key } = await input.artifacts.putExportJson(
        exportId,
        `${JSON.stringify(payload, null, 2)}\n`,
      );
      const completedAt = now();
      const expiresAt = claimed.expiresAt ?? new Date(completedAt.getTime() + retentionMs);
      return await completeTenantExport(input.db, tenantId, exportId, {
        s3Key,
        rowCounts: payload.rowCounts,
        completedAt,
        expiresAt,
      });
    } catch (error) {
      const message = withoutQueryParams(
        error instanceof Error ? error.message : "Export build failed.",
      );
      input.log?.("tenant export failed", {
        tenantId,
        exportId,
        kind: claimed.kind,
        error: message,
      });
      return await failTenantExport(input.db, tenantId, exportId, message, now());
    }
  };

  return {
    getTenantPlan: () => readTenantPlan(input.db, tenantId),
    create: (params) => createTenantExport(input.db, tenantId, params),
    get: (exportId) => getTenantExport(input.db, tenantId, exportId),
    list: (limit = EXPORT_LIST_LIMIT) => listTenantExports(input.db, tenantId, limit),
    process,
    async schedule(exportId, onScheduled) {
      const task = process(exportId)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          inFlight.delete(task);
        });
      inFlight.add(task);
      onScheduled?.(task);
    },
    presignDownload: (s3Key, expiresInSeconds = DEFAULT_EXPORT_URL_EXPIRES_SECONDS) =>
      input.artifacts.presignDownload(s3Key, expiresInSeconds),
    async flushPending() {
      while (inFlight.size > 0) {
        await Promise.all(inFlight);
      }
    },
  };
}

export async function requestExport(
  deps: { exports?: TenantExportService; now(): Date },
  session: DashboardSession,
  body: string | undefined,
  onScheduled?: (task: Promise<void>) => void,
): Promise<DashboardResponse> {
  if (session.ownerOrgs.length === 0) return json(403, { error: "forbidden" });
  if (deps.exports === undefined) {
    return json(503, { error: "Exports require an artifact bucket." });
  }
  if (body === undefined || body.length > 4096) return json(400, { error: "bad body" });
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(body);
  } catch {
    return json(400, { error: "bad body" });
  }
  const parsed = createExportBodySchema.safeParse(parsedJson);
  if (!parsed.success) return json(400, { error: "bad body" });

  if (parsed.data.kind === "audit_log") {
    const plan = await deps.exports.getTenantPlan();
    if (!canExportAuditLog(plan)) {
      return json(403, { error: "Audit log export requires a Business or Enterprise plan." });
    }
  }

  const createdAt = deps.now();
  const expiresAt = new Date(createdAt.getTime() + DEFAULT_EXPORT_RETENTION_HOURS * 3_600_000);
  const job = await deps.exports.create({
    kind: parsed.data.kind,
    requestedBy: session.login,
    expiresAt,
  });
  await deps.exports.schedule(job.id, onScheduled);
  return json(202, { export: publicExportView(job) });
}

export async function listExportsRoute(
  deps: { exports?: TenantExportService },
  session: DashboardSession,
): Promise<DashboardResponse> {
  if (session.ownerOrgs.length === 0) return json(403, { error: "forbidden" });
  if (deps.exports === undefined) {
    return json(503, { error: "Exports require an artifact bucket." });
  }
  const rows = await deps.exports.list(EXPORT_LIST_LIMIT);
  return json(200, { exports: rows.map(publicExportView) });
}

export async function getExportRoute(
  deps: { exports?: TenantExportService; now(): Date },
  session: DashboardSession,
  exportId: string,
): Promise<DashboardResponse> {
  if (session.ownerOrgs.length === 0) return json(403, { error: "forbidden" });
  if (deps.exports === undefined) {
    return json(503, { error: "Exports require an artifact bucket." });
  }
  const row = await deps.exports.get(exportId);
  if (row === undefined) return json(404, { error: "no such export" });

  if (row.status === "completed" && row.s3Key !== null) {
    const expired = row.expiresAt !== null && row.expiresAt <= deps.now();
    if (expired) {
      return json(200, { export: publicExportView(row), expired: true });
    }
    const signed = await deps.exports.presignDownload(row.s3Key);
    return json(200, {
      export: publicExportView(row),
      downloadUrl: signed.url,
      downloadUrlExpiresInSeconds: signed.expiresInSeconds,
    });
  }
  return json(200, { export: publicExportView(row) });
}
