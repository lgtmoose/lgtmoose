import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";
import {
  RETENTION_METRIC_NAMESPACE,
  RETENTION_METRIC_SCOPE,
  RETENTION_SWEEP_COMPLETED_METRIC,
  runTenantRetentionSweep,
} from "./retention-sweep.js";

const TENANT_ENT = "11111111-1111-4111-8111-111111111111";
const TENANT_PRO = "22222222-2222-4222-8222-222222222222";
const TENANT_TRIAL = "33333333-3333-4333-8333-333333333333";

describe("runTenantRetentionSweep (NIC-1070)", () => {
  it("enforces 24h/48h/72h plan cutoffs across paginated S3 listings, preserves feedback/exports, and emits redacted EMF proof", async () => {
    const now = new Date("2026-12-12T12:00:00Z");
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600 * 1000);

    const store = new Map<string, Date>([
      // Enterprise (24h): >24h code-bearing deleted; 12h kept; feedback & exports preserved even at 96h.
      [`tenants/${TENANT_ENT}/runs/r1/checkout.tar.gz`, hoursAgo(25)],
      [`tenants/${TENANT_ENT}/runs/r1/batches/0/input.json`, hoursAgo(26)],
      [`tenants/${TENANT_ENT}/runs/r1/batches/0/transcripts/claude/1.jsonl`, hoursAgo(25)],
      [`tenants/${TENANT_ENT}/credentials/handoffs/r1/0-codex`, hoursAgo(30)],
      [`tenants/${TENANT_ENT}/verify/v1/snapshot.tar.gz`, hoursAgo(25)],
      [`tenants/${TENANT_ENT}/runs/r2/prepared.json`, hoursAgo(12)],
      [`tenants/${TENANT_ENT}/feedback/report.json`, hoursAgo(96)],
      [`tenants/${TENANT_ENT}/reports/feedback/latest.json`, hoursAgo(96)],
      [`tenants/${TENANT_ENT}/exports/exp-1.json`, hoursAgo(96)],
      // Pro (48h): 36h kept, 50h deleted.
      [`tenants/${TENANT_PRO}/runs/p1/batches/0/output.json`, hoursAgo(36)],
      [`tenants/${TENANT_PRO}/checkouts/sha.tar.gz`, hoursAgo(50)],
      // Trial (72h): 60h kept, 73h deleted.
      [`tenants/${TENANT_TRIAL}/batches/0/input.json`, hoursAgo(60)],
      [`tenants/${TENANT_TRIAL}/handoffs/h1`, hoursAgo(73)],
    ]);

    const deletedBatches: string[][] = [];
    const s3 = {
      send: vi.fn(async (command: unknown) => {
        if (command instanceof ListObjectsV2Command) {
          const prefix = command.input.Prefix ?? "";
          const afterKey = command.input.ContinuationToken;
          const matching = [...store.entries()]
            .filter(([key]) => key.startsWith(prefix) && (afterKey === undefined || key > afterKey))
            .sort(([a], [b]) => a.localeCompare(b));
          // Simulate S3 keyset pagination (page size 3) when prefix is ENT.
          const pageSize = prefix.includes(TENANT_ENT) ? 3 : 1000;
          const slice = matching.slice(0, pageSize);
          const hasMore = matching.length > pageSize;
          const next = hasMore ? slice.at(-1)?.[0] : undefined;
          return {
            Contents: slice.map(([Key, LastModified]) => ({ Key, LastModified })),
            IsTruncated: hasMore,
            NextContinuationToken: next,
          };
        }
        if (command instanceof DeleteObjectsCommand) {
          const keys = (command.input.Delete?.Objects ?? [])
            .map((o) => o.Key)
            .filter((k): k is string => typeof k === "string");
          deletedBatches.push(keys);
          for (const key of keys) store.delete(key);
          return { Deleted: keys.map((Key) => ({ Key })), Errors: [] };
        }
        throw new Error("Unexpected S3 command");
      }),
    };

    const logs: { message: string; fields?: Record<string, unknown> | undefined }[] = [];
    const metrics: Record<string, unknown>[] = [];
    const counts = await runTenantRetentionSweep({
      db: {} as never,
      s3,
      bucket: "test-artifacts-bucket",
      now: () => now,
      log: (message, fields) => logs.push({ message, fields }),
      emitMetric: (payload) => metrics.push(payload),
      listTenants: async () => [
        { tenantId: TENANT_ENT, plan: "enterprise", limits: {} },
        { tenantId: TENANT_PRO, plan: "pro", limits: {} },
        { tenantId: TENANT_TRIAL, plan: "trial", limits: {} },
      ],
    });

    expect(counts).toEqual({
      tenantsSwept: 3,
      objectsDeleted: 7,
      objectsSkippedPreserved: 6,
      errors: 0,
    });

    // Preserved keys and unexpired code-bearing keys remain untouched.
    expect([...store.keys()].sort()).toEqual([
      `tenants/${TENANT_ENT}/exports/exp-1.json`,
      `tenants/${TENANT_ENT}/feedback/report.json`,
      `tenants/${TENANT_ENT}/reports/feedback/latest.json`,
      `tenants/${TENANT_ENT}/runs/r2/prepared.json`,
      `tenants/${TENANT_PRO}/runs/p1/batches/0/output.json`,
      `tenants/${TENANT_TRIAL}/batches/0/input.json`,
    ]);

    // Logs hold zero object keys, source code, or secrets.
    expect(JSON.stringify(logs)).not.toContain("checkout.tar.gz");
    expect(JSON.stringify(logs)).not.toContain("input.json");

    // CloudWatch EMF proof metric emitted cleanly.
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({
      Scope: RETENTION_METRIC_SCOPE,
      [RETENTION_SWEEP_COMPLETED_METRIC]: 1,
      RetentionObjectsDeleted: 7,
      RetentionTenantsSwept: 3,
      RetentionSweepErrors: 0,
      _aws: {
        CloudWatchMetrics: [
          {
            Namespace: RETENTION_METRIC_NAMESPACE,
            Dimensions: [["Scope"]],
          },
        ],
      },
    });
  });

  it("emits RetentionSweepCompleted = 0 when an S3 delete error or tenant sweep error occurs", async () => {
    const now = new Date("2026-12-12T12:00:00Z");
    const s3 = {
      send: vi.fn(async (command: unknown) => {
        if (command instanceof ListObjectsV2Command) {
          return {
            Contents: [
              {
                Key: `tenants/${TENANT_ENT}/runs/r1/input.json`,
                LastModified: new Date("2026-12-01T00:00:00Z"),
              },
            ],
            IsTruncated: false,
          };
        }
        if (command instanceof DeleteObjectsCommand) {
          return {
            Deleted: [],
            Errors: [{ Key: `tenants/${TENANT_ENT}/runs/r1/input.json`, Code: "AccessDenied" }],
          };
        }
        throw new Error("Unexpected S3 command");
      }),
    };
    const metrics: Record<string, unknown>[] = [];
    const counts = await runTenantRetentionSweep({
      db: {} as never,
      s3,
      bucket: "test-bucket",
      now: () => now,
      log: () => undefined,
      emitMetric: (payload) => metrics.push(payload),
      listTenants: async () => [{ tenantId: TENANT_ENT, plan: "enterprise", limits: {} }],
    });

    expect(counts).toEqual({
      tenantsSwept: 1,
      objectsDeleted: 0,
      objectsSkippedPreserved: 0,
      errors: 1,
    });
    expect(metrics[0]).toMatchObject({
      [RETENTION_SWEEP_COMPLETED_METRIC]: 0,
      RetentionSweepErrors: 1,
    });
  });

  it("excludes DEFAULT_TENANT_ID / self_hosted and pending tenants while sweeping active, trial, suspended, and deleted Cloud tenants", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const { vector } = await import("@electric-sql/pglite-pgvector");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    const { DEFAULT_TENANT_ID, tenants } = await import("@lgtmoose/db");
    const { MIGRATIONS_FOLDER } = await import("@lgtmoose/db/migrate");
    const { listSweepTenants } = await import("./retention-sweep.js");

    const pg = new PGlite({ extensions: { vector } });
    const db = drizzle({ client: pg });
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

    const pendingId = "44444444-4444-4444-8444-444444444444";
    const suspendedId = "55555555-5555-4555-8555-555555555555";
    const deletedId = "66666666-6666-4666-8666-666666666666";
    const selfHostedOtherId = "77777777-7777-4777-8777-777777777777";
    await db
      .insert(tenants)
      .values([
        {
          id: TENANT_ENT,
          login: "acme-ent",
          accountType: "Organization",
          plan: "enterprise",
          status: "active",
        },
        {
          id: TENANT_TRIAL,
          login: "acme-trial",
          accountType: "Organization",
          plan: "trial",
          status: "trial",
        },
        {
          id: suspendedId,
          login: "acme-suspended",
          accountType: "Organization",
          plan: "pro",
          status: "suspended",
        },
        {
          id: deletedId,
          login: "acme-deleted",
          accountType: "Organization",
          plan: "business",
          status: "deleted",
        },
        {
          id: pendingId,
          login: "acme-pending",
          accountType: "Organization",
          plan: "pro",
          status: "pending",
        },
        {
          id: selfHostedOtherId,
          login: "acme-self",
          accountType: "Organization",
          plan: "self_hosted",
          status: "active",
        },
      ])
      .onConflictDoNothing();

    const rows = await listSweepTenants(db);
    await pg.close();

    const ids = rows.map((r) => r.tenantId).sort();
    expect(ids).not.toContain(DEFAULT_TENANT_ID);
    expect(ids).not.toContain(pendingId);
    expect(ids).not.toContain(selfHostedOtherId);
    expect(ids).toEqual([TENANT_ENT, TENANT_TRIAL, suspendedId, deletedId].sort());
  }, 60_000);
});
