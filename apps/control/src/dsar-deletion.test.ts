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
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  completeTenantExport,
  createTenantExport,
  findings,
  learnings,
  pullRequests,
  tenantDeletions,
  tenants,
  verifyDeletionCompletionReceipt,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { memoryLearningStore } from "@lgtmoose/learnings";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import type { DashboardGitHub } from "./dashboard-github.js";
import { SESSION_COOKIE, TENANT_COOKIE, sha256Hex, sign } from "./dashboard-http.js";
import type { DashboardSession, DashboardStore } from "./dashboard-store.js";
import {
  awsDsarPurgePorts,
  drizzleTenantDeletionService,
  purgeS3TenantArtifacts,
  purgeTenantKms,
  purgeTenantSecrets,
  runDueTenantDeletions,
} from "./dsar-deletion.js";

const ORIGIN = "https://dashboard.test";
const KEY = Buffer.from("k".repeat(64));
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe("5-store DSAR purge, API routes, scheduled runner, and receipt (NIC-1559)", () => {
  it("purges S3 tenant prefix, Secrets Manager tenant secrets, and KMS aliases/grants and verifies 0 remaining", async () => {
    const s3Keys = new Set([
      `tenants/${TENANT_A}/exports/exp-1.json`,
      `tenants/${TENANT_A}/runs/r1/prepared.json`,
      `tenants/${TENANT_B}/exports/exp-2.json`,
    ]);
    const mockS3 = {
      send: async (cmd: unknown) => {
        if (cmd instanceof ListObjectsV2Command) {
          const prefix = cmd.input.Prefix ?? "";
          const Contents = [...s3Keys].filter((k) => k.startsWith(prefix)).map((Key) => ({ Key }));
          return { Contents, KeyCount: Contents.length, IsTruncated: false };
        }
        if (cmd instanceof DeleteObjectsCommand) {
          for (const obj of cmd.input.Delete?.Objects ?? []) {
            if (obj.Key !== undefined) s3Keys.delete(obj.Key);
          }
          return { Errors: [] };
        }
        return {};
      },
    } as unknown as Pick<S3Client, "send">;

    const s3Res = await purgeS3TenantArtifacts(mockS3, "bucket", TENANT_A);
    expect(s3Res).toMatchObject({
      target: "artifacts",
      deletedCount: 2,
      remainingCount: 0,
      verified: true,
    });
    expect([...s3Keys]).toEqual([`tenants/${TENANT_B}/exports/exp-2.json`]);

    const secretsMap = new Map<
      string,
      { ARN: string; Name: string; Tags?: { Key: string; Value: string }[] }
    >([
      [
        "sec-a-1",
        {
          ARN: "arn:aws:secretsmanager:us-east-1:123:secret:sec-a-1",
          Name: `lgtmoose/tenant/${TENANT_A}/api`,
        },
      ],
      [
        "sec-a-tag",
        {
          ARN: "arn:aws:secretsmanager:us-east-1:123:secret:sec-a-tag",
          Name: "custom/tagged",
          Tags: [{ Key: "tenant_id", Value: TENANT_A }],
        },
      ],
      [
        "sec-b",
        {
          ARN: "arn:aws:secretsmanager:us-east-1:123:secret:sec-b",
          Name: `lgtmoose/tenant/${TENANT_B}/api`,
        },
      ],
    ]);
    const mockSecrets = {
      send: async (cmd: unknown) => {
        if (cmd instanceof ListSecretsCommand) {
          return { SecretList: [...secretsMap.values()] };
        }
        if (cmd instanceof DeleteSecretCommand) {
          for (const [k, v] of secretsMap.entries()) {
            if (v.ARN === cmd.input.SecretId || v.Name === cmd.input.SecretId) secretsMap.delete(k);
          }
          return {};
        }
        return {};
      },
    } as unknown as Pick<SecretsManagerClient, "send">;

    const secRes = await purgeTenantSecrets(mockSecrets, TENANT_A);
    expect(secRes).toMatchObject({
      target: "secrets",
      deletedCount: 2,
      remainingCount: 0,
      verified: true,
    });
    expect(secretsMap.has("sec-b")).toBe(true);

    const aliases = new Set([
      `alias/lgtmoose/tenant/${TENANT_A}-key`,
      `alias/lgtmoose/tenant/${TENANT_B}-key`,
    ]);
    const grants = new Map<
      string,
      { GrantId: string; Constraints?: { EncryptionContextEquals?: Record<string, string> } }
    >([
      [
        "grant-a",
        { GrantId: "grant-a", Constraints: { EncryptionContextEquals: { tenant_id: TENANT_A } } },
      ],
      [
        "grant-b",
        { GrantId: "grant-b", Constraints: { EncryptionContextEquals: { tenant_id: TENANT_B } } },
      ],
    ]);
    const mockKms = {
      send: async (cmd: unknown) => {
        if (cmd instanceof ListAliasesCommand) {
          return { Aliases: [...aliases].map((AliasName) => ({ AliasName })), Truncated: false };
        }
        if (cmd instanceof DeleteAliasCommand) {
          aliases.delete(cmd.input.AliasName ?? "");
          return {};
        }
        if (cmd instanceof ListGrantsCommand) {
          return { Grants: [...grants.values()], Truncated: false };
        }
        if (cmd instanceof RevokeGrantCommand) {
          grants.delete(cmd.input.GrantId ?? "");
          return {};
        }
        return {};
      },
    } as unknown as Pick<KMSClient, "send">;

    const kmsRes = await purgeTenantKms(mockKms, TENANT_A, "kms-key-1");
    expect(kmsRes).toMatchObject({
      target: "kms",
      deletedCount: 2,
      remainingCount: 0,
      verified: true,
    });
    expect([...aliases]).toEqual([`alias/lgtmoose/tenant/${TENANT_B}-key`]);
    expect([...grants.keys()]).toEqual(["grant-b"]);
  });

  it("enforces owner gate, CSRF, confirmation delay, export hold, fail-closed error, scheduled sweep, and receipt endpoint", async () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

    await db.insert(tenants).values([
      {
        id: TENANT_A,
        githubInstallationId: 101,
        login: "acme-del",
        accountType: "Organization",
        plan: "business",
        status: "active",
      },
      {
        id: TENANT_B,
        githubInstallationId: 102,
        login: "beta-keep",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      },
    ]);

    for (const [tid, installId, repo, title] of [
      [TENANT_A, 101, "acme-del/app", "Finding A"],
      [TENANT_B, 102, "beta-keep/app", "Finding B"],
    ] as const) {
      await withTenant(db as unknown as Database, tid, async (tx) => {
        const [pr] = await tx
          .insert(pullRequests)
          .values({
            tenantId: tid,
            installationId: installId,
            repo,
            number: 1,
            author: "alice",
            headSha: "a".repeat(40),
            baseSha: "0".repeat(40),
          })
          .returning({ id: pullRequests.id });
        await tx.insert(findings).values({
          tenantId: tid,
          pullRequestId: pr!.id,
          fingerprint: `fp-${tid}`,
          ruleCategory: "correctness",
          severity: "should_fix",
          title,
          body: "Check.",
          raisedAtSha: "a".repeat(40),
        });
        await tx.insert(learnings).values({
          tenantId: tid,
          org: repo.split("/")[0] ?? "org",
          repo,
          kind: "convention",
          text: `Convention for ${repo}`,
          status: "active",
          author: "alice",
          authorPermission: "admin",
        });
      });
    }

    let failArtifacts = false;
    const s3Keys = new Set([
      `tenants/${TENANT_A}/exports/e1.json`,
      `tenants/${TENANT_B}/exports/e2.json`,
    ]);
    const mockS3 = {
      send: async (cmd: unknown) => {
        if (cmd instanceof ListObjectsV2Command) {
          const prefix = cmd.input.Prefix ?? "";
          const Contents = [...s3Keys].filter((k) => k.startsWith(prefix)).map((Key) => ({ Key }));
          return { Contents, KeyCount: Contents.length, IsTruncated: false };
        }
        if (cmd instanceof DeleteObjectsCommand) {
          if (failArtifacts) throw new Error("Failed query: delete from t\nparams: FAKE-VALUE");
          for (const obj of cmd.input.Delete?.Objects ?? []) {
            if (obj.Key !== undefined) s3Keys.delete(obj.Key);
          }
          return { Errors: [] };
        }
        return {};
      },
    } as unknown as Pick<S3Client, "send">;

    let clock = new Date("2026-12-01T00:00:00Z");
    const dbTyped = db as unknown as Parameters<typeof awsDsarPurgePorts>[0]["db"];
    const ports = awsDsarPurgePorts({ db: dbTyped, s3: mockS3, artifactBucket: "bucket" });

    const token = "dsar-sess-123";
    const hash = sha256Hex(token);
    const session: DashboardSession = {
      login: "Alice",
      userId: 1,
      orgs: ["acme-del"],
      repos: ["acme-del/app"],
      writeRepos: ["acme-del/app"],
      ownerOrgs: ["acme-del"],
      expiresAt: new Date("2026-12-30T00:00:00Z"),
    };
    const ownerCookie = sign(KEY, {
      s: hash.slice(0, 16),
      a: TENANT_A,
      t: [{ id: TENANT_A, l: "acme-del", r: "owner" }],
    });
    const memberCookie = sign(KEY, {
      s: hash.slice(0, 16),
      a: TENANT_A,
      t: [{ id: TENANT_A, l: "acme-del", r: "member" }],
    });

    let inactiveTenants = new Set<string>();
    const deps: DashboardDeps = {
      store: {
        session: async (h: string) => (h === hash ? session : undefined),
      } as unknown as DashboardStore,
      learnings: memoryLearningStore(),
      feedbackReport: async () => undefined,
      github: {} as DashboardGitHub,
      oauthClient: async () => undefined,
      signingKey: async () => KEY,
      origin: async () => ORIGIN,
      allowedOrgs: [],
      multiTenant: true,
      multiTenantAuth: {
        listActiveTenants: async () => [],
        isTenantActive: async (tid) => !inactiveTenants.has(tid),
      },
      tenantDeps: (tid) => ({
        deletions: drizzleTenantDeletionService({
          db: dbTyped,
          tenantId: tid,
          now: () => clock,
        }),
      }),
      now: () => clock,
      log: () => undefined,
    };

    const postHeaders = { origin: ORIGIN, "sec-fetch-site": "same-origin" };

    // Member gets 403; cross-origin POST gets 403.
    expect(
      (
        await handleDashboardRequest(deps, {
          method: "POST",
          path: "/api/tenant/deletion",
          query: {},
          headers: postHeaders,
          cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: memberCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await handleDashboardRequest(deps, {
          method: "POST",
          path: "/api/tenant/deletion",
          query: {},
          headers: {},
          cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: ownerCookie },
        })
      ).status,
    ).toBe(403);

    // Owner initiates deletion with default 7-day confirmation window, then confirms.
    const reqRes = await handleDashboardRequest(deps, {
      method: "POST",
      path: "/api/tenant/deletion",
      query: {},
      headers: postHeaders,
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: ownerCookie },
      body: JSON.stringify({ confirmationDelayDays: 7 }),
    });
    expect(reqRes.status).toBe(201);
    const confRes = await handleDashboardRequest(deps, {
      method: "POST",
      path: "/api/tenant/deletion/confirm",
      query: {},
      headers: postHeaders,
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: ownerCookie },
    });
    expect(confRes.status).toBe(200);

    // Suspended (non-purged) inactive tenant STILL receives 403 even on GET /api/tenant/deletion.
    inactiveTenants = new Set([TENANT_A]);
    expect(
      (
        await handleDashboardRequest(deps, {
          method: "GET",
          path: "/api/tenant/deletion",
          query: {},
          headers: {},
          cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: ownerCookie },
        })
      ).status,
    ).toBe(403);
    inactiveTenants = new Set();

    // Scheduled sweep inside 7-day confirmation window defers cleanly.
    const earlySweep = await runDueTenantDeletions({ db: dbTyped, ports, now: () => clock });
    expect(earlySweep).toMatchObject({ purged: 0, deferred: 1, errors: 0 });

    // Advance past 7-day window, but block with active export hold.
    clock = new Date("2026-12-09T00:00:00Z");
    const pendingExp = await createTenantExport(db, TENANT_A, {
      kind: "tenant_data",
      requestedBy: "Alice",
    });
    const heldSweep = await runDueTenantDeletions({ db: dbTyped, ports, now: () => clock });
    expect(heldSweep).toMatchObject({ purged: 0, heldForExport: 1, errors: 0 });

    await completeTenantExport(db, TENANT_A, pendingExp.id, {
      s3Key: `tenants/${TENANT_A}/exports/${pendingExp.id}.json`,
      rowCounts: { findings: 1 },
      completedAt: clock,
      expiresAt: new Date("2026-12-10T00:00:00Z"),
    });

    // Fail-closed mid-purge error keeps Postgres rows intact and does NOT mark purged.
    failArtifacts = true;
    const failedSweep = await runDueTenantDeletions({ db: dbTyped, ports, now: () => clock });
    expect(failedSweep).toMatchObject({ purged: 0, errors: 1 });
    // The stored error holds no query parameters (NIC-2504).
    const [request] = await db.select().from(tenantDeletions);
    expect(request?.lastError).toBe("Failed query: delete from t");
    await withTenant(db as unknown as Database, TENANT_A, async (tx) => {
      expect(await tx.select().from(findings).where(eq(findings.tenantId, TENANT_A))).toHaveLength(
        1,
      );
    });

    // Simulate interruption right after rows purge (before receipt commits): tenant stays discoverable and retry completes receipt.
    failArtifacts = false;
    const interruptedPorts = {
      ...ports,
      purgeRows: async (tid: string, now: Date) => {
        await ports.purgeRows(tid, now);
        throw new Error("Simulated crash after rows purge");
      },
    };
    const crashedSweep = await runDueTenantDeletions({
      db: dbTyped,
      ports: interruptedPorts,
      now: () => clock,
    });
    expect(crashedSweep).toMatchObject({ purged: 0, errors: 1 });

    // Retry with healthy ports finishes finalizing the receipt and marks tenant deleted atomically.
    const okSweep = await runDueTenantDeletions({ db: dbTyped, ports, now: () => clock });
    expect(okSweep).toMatchObject({ purged: 1, errors: 0 });

    // Even once isTenantActive returns false for the purged tenant, owner can still read status + receipt (other routes return 403).
    inactiveTenants = new Set([TENANT_A]);
    expect(
      (
        await handleDashboardRequest(deps, {
          method: "GET",
          path: "/api/me",
          query: {},
          headers: {},
          cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: ownerCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await handleDashboardRequest(deps, {
          method: "GET",
          path: "/api/tenant/deletion",
          query: {},
          headers: {},
          cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: ownerCookie },
        })
      ).status,
    ).toBe(200);

    const receiptRes = await handleDashboardRequest(deps, {
      method: "GET",
      path: "/api/tenant/deletion/receipt",
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: ownerCookie },
    });
    expect(receiptRes.status).toBe(200);
    const receiptBody = JSON.parse(receiptRes.body) as {
      receipt: Parameters<typeof verifyDeletionCompletionReceipt>[0];
      verified: boolean;
    };
    expect(receiptBody.verified).toBe(true);
    expect(verifyDeletionCompletionReceipt(receiptBody.receipt)).toBe(true);
    // crashedSweep already deleted the S3 object and learning before simulating crash; okSweep re-verified 0 remaining.
    expect(receiptBody.receipt.targets.artifacts).toMatchObject({
      deletedCount: 0,
      remainingCount: 0,
      verified: true,
    });
    expect(receiptBody.receipt.targets.learnings).toMatchObject({
      deletedCount: 0,
      remainingCount: 0,
      verified: true,
    });
    expect(JSON.stringify(receiptBody.receipt)).not.toContain("Alice");
    expect(JSON.stringify(receiptBody.receipt)).not.toContain("acme-del");

    // Tenant B untouched in both S3 and Postgres.
    expect([...s3Keys]).toEqual([`tenants/${TENANT_B}/exports/e2.json`]);
    await withTenant(db as unknown as Database, TENANT_B, async (tx) => {
      expect(await tx.select().from(findings)).toHaveLength(1);
      expect(await tx.select().from(learnings)).toHaveLength(1);
    });

    await client.close();
  }, 60_000);
});
