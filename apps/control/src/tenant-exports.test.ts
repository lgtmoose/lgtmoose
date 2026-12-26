import type { S3Client } from "@aws-sdk/client-s3";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  findings,
  pullRequests,
  settingEvents,
  tenants,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { memoryLearningStore } from "@lgtmoose/learnings";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";
import { handleDashboardRequest, type DashboardDeps } from "./dashboard.js";
import type { DashboardGitHub } from "./dashboard-github.js";
import { SESSION_COOKIE, TENANT_COOKIE, sha256Hex, sign } from "./dashboard-http.js";
import type { DashboardSession, DashboardStore } from "./dashboard-store.js";
import { DEFAULT_EXPORT_URL_EXPIRES_SECONDS, s3TenantExports } from "./s3-store.js";
import { drizzleTenantExportService } from "./tenant-exports.js";

const ORIGIN = "https://dashboard.test";
const KEY = Buffer.from("k".repeat(64));
const TENANT_BIZ = "11111111-1111-4111-8111-111111111111";
const TENANT_PRO = "22222222-2222-4222-8222-222222222222";

describe("s3TenantExports and async tenant export routes (NIC-1558)", () => {
  it("writes KMS-encrypted exports under tenants/<id>/exports/<id>.json and generates bounded presigned URLs", async () => {
    const sent: {
      Bucket?: string;
      Key?: string;
      Body?: string;
      ServerSideEncryption?: string;
      SSEKMSKeyId?: string;
      SSEKMSEncryptionContext?: string;
    }[] = [];
    const s3 = {
      send: async (cmd: { input: Record<string, unknown> }) => {
        sent.push(cmd.input);
        return {};
      },
    } as unknown as S3Client;

    const store = s3TenantExports(s3, "exports-bucket", {
      tenantId: TENANT_BIZ,
      kmsKeyId: "arn:aws:kms:us-east-1:123:key/abc",
      signUrl: async (_client, command, opts) =>
        `https://s3.example/${(command as { input: { Key: string } }).input.Key}?exp=${opts?.expiresIn ?? 0}`,
    });

    const { s3Key } = await store.putExportJson(
      "aaaaaaaa-0000-4000-8000-000000000001",
      '{"ok":true}',
    );
    expect(s3Key).toBe(`tenants/${TENANT_BIZ}/exports/aaaaaaaa-0000-4000-8000-000000000001.json`);
    expect(sent[0]).toMatchObject({
      Bucket: "exports-bucket",
      Key: s3Key,
      ServerSideEncryption: "aws:kms",
      SSEKMSKeyId: "arn:aws:kms:us-east-1:123:key/abc",
    });
    expect(
      JSON.parse(Buffer.from(sent[0]?.SSEKMSEncryptionContext ?? "", "base64").toString("utf8")),
    ).toEqual({ tenant_id: TENANT_BIZ });

    const signedDefault = await store.presignDownload(s3Key);
    expect(signedDefault).toEqual({
      url: `https://s3.example/${s3Key}?exp=${DEFAULT_EXPORT_URL_EXPIRES_SECONDS}`,
      expiresInSeconds: DEFAULT_EXPORT_URL_EXPIRES_SECONDS,
    });
    expect((await store.presignDownload(s3Key, 10)).expiresInSeconds).toBe(60);
    expect((await store.presignDownload(s3Key, 99_999)).expiresInSeconds).toBe(3600);
    expect((await store.presignDownload(s3Key, Number.NaN)).expiresInSeconds).toBe(
      DEFAULT_EXPORT_URL_EXPIRES_SECONDS,
    );
    expect((await store.presignDownload(s3Key, Number.POSITIVE_INFINITY)).expiresInSeconds).toBe(
      DEFAULT_EXPORT_URL_EXPIRES_SECONDS,
    );
    expect(() => store.exportKey("../escape")).toThrow(/Invalid export ID/);
    await expect(
      store.presignDownload(
        `tenants/${TENANT_PRO}/exports/aaaaaaaa-0000-4000-8000-000000000001.json`,
      ),
    ).rejects.toThrow(/another tenant/);
  });

  it("enforces owner role, audit_log Business/Enterprise plan gate, async S3 delivery, expiry, and cross-tenant 404", async () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

    await db.insert(tenants).values([
      {
        id: TENANT_BIZ,
        githubInstallationId: 101,
        login: "acme-biz",
        accountType: "Organization",
        plan: "business",
        status: "active",
      },
      {
        id: TENANT_PRO,
        githubInstallationId: 102,
        login: "beta-pro",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      },
    ]);

    await withTenant(db as unknown as Database, TENANT_BIZ, async (tx) => {
      const [pr] = await tx
        .insert(pullRequests)
        .values({
          tenantId: TENANT_BIZ,
          installationId: 101,
          repo: "acme-biz/web",
          number: 7,
          author: "alice",
          headSha: "a".repeat(40),
          baseSha: "0".repeat(40),
        })
        .returning({ id: pullRequests.id });
      await tx.insert(findings).values({
        tenantId: TENANT_BIZ,
        pullRequestId: pr!.id,
        fingerprint: "fp-biz",
        ruleCategory: "security",
        severity: "blocking",
        title: "Biz finding",
        body: "Secret check",
        raisedAtSha: "a".repeat(40),
      });
      await tx.insert(settingEvents).values({
        tenantId: TENANT_BIZ,
        key: "shadow",
        oldValue: true,
        newValue: false,
        changedBy: "owner-alice",
        source: "session",
      });
    });

    const objects = new Map<string, string>();
    const mockS3 = {
      send: async (cmd: { input: { Key: string; Body?: string } }) => {
        if (cmd.input.Body !== undefined) objects.set(cmd.input.Key, cmd.input.Body);
        return {};
      },
    } as unknown as S3Client;

    let clock = new Date("2026-12-12T01:00:00Z");
    const makeExportSvc = (tenantId: string) =>
      drizzleTenantExportService({
        db: db as unknown as Parameters<typeof drizzleTenantExportService>[0]["db"],
        tenantId,
        now: () => clock,
        artifacts: s3TenantExports(mockS3, "bucket", {
          tenantId,
          kmsKeyId: "arn:aws:kms:us-east-1:123:key/abc",
          signUrl: async (_c, cmd, o) =>
            `https://download.example/${(cmd as { input: { Key: string } }).input.Key}?expiresIn=${o?.expiresIn ?? 0}`,
        }),
      });

    const token = "sess-tok-123";
    const hash = sha256Hex(token);
    const session: DashboardSession = {
      login: "Alice",
      userId: 1,
      orgs: ["acme-biz", "beta-pro"],
      repos: ["acme-biz/web", "beta-pro/app"],
      writeRepos: ["acme-biz/web", "beta-pro/app"],
      ownerOrgs: ["acme-biz", "beta-pro"],
      expiresAt: new Date("2026-12-12T10:00:00Z"),
    };

    const tenantCookieBizOwner = sign(KEY, {
      s: hash.slice(0, 16),
      a: TENANT_BIZ,
      t: [
        { id: TENANT_BIZ, l: "acme-biz", r: "owner" },
        { id: TENANT_PRO, l: "beta-pro", r: "owner" },
      ],
    });
    const tenantCookieBizMember = sign(KEY, {
      s: hash.slice(0, 16),
      a: TENANT_BIZ,
      t: [{ id: TENANT_BIZ, l: "acme-biz", r: "member" }],
    });
    const tenantCookieProOwner = sign(KEY, {
      s: hash.slice(0, 16),
      a: TENANT_PRO,
      t: [{ id: TENANT_PRO, l: "beta-pro", r: "owner" }],
    });

    const bizSvc = makeExportSvc(TENANT_BIZ);
    const proSvc = makeExportSvc(TENANT_PRO);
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
      tenantDeps: (tid) => ({ exports: tid === TENANT_BIZ ? bizSvc : proSvc }),
      now: () => clock,
      log: () => undefined,
    };

    const postHeaders = { origin: ORIGIN, "sec-fetch-site": "same-origin" };

    // 1. Member cannot trigger or list exports (403).
    const memberCreate = await handleDashboardRequest(deps, {
      method: "POST",
      path: "/api/exports",
      query: {},
      headers: postHeaders,
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookieBizMember },
      body: JSON.stringify({ kind: "tenant_data" }),
    });
    expect(memberCreate.status).toBe(403);
    const memberList = await handleDashboardRequest(deps, {
      method: "GET",
      path: "/api/exports",
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookieBizMember },
    });
    expect(memberList.status).toBe(403);

    // 2. Pro plan cannot request audit_log export (403), while Business can (202).
    const proAudit = await handleDashboardRequest(deps, {
      method: "POST",
      path: "/api/exports",
      query: {},
      headers: postHeaders,
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookieProOwner },
      body: JSON.stringify({ kind: "audit_log" }),
    });
    expect(proAudit.status).toBe(403);

    const bizData = await handleDashboardRequest(deps, {
      method: "POST",
      path: "/api/exports",
      query: {},
      headers: postHeaders,
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookieBizOwner },
      body: JSON.stringify({ kind: "tenant_data" }),
    });
    expect(bizData.status).toBe(202);
    const createdId = (JSON.parse(bizData.body) as { export: { id: string; status: string } })
      .export.id;
    expect(
      (JSON.parse(bizData.body) as { export: Record<string, unknown> }).export,
    ).not.toHaveProperty("s3Key");

    const bizAudit = await handleDashboardRequest(deps, {
      method: "POST",
      path: "/api/exports",
      query: {},
      headers: postHeaders,
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookieBizOwner },
      body: JSON.stringify({ kind: "audit_log" }),
    });
    expect(bizAudit.status).toBe(202);
    const auditId = (JSON.parse(bizAudit.body) as { export: { id: string } }).export.id;

    // Wait for async export builds to finish uploading to S3.
    await bizSvc.flushPending?.();

    const s3KeyData = `tenants/${TENANT_BIZ}/exports/${createdId}.json`;
    const s3KeyAudit = `tenants/${TENANT_BIZ}/exports/${auditId}.json`;
    expect(JSON.parse(objects.get(s3KeyData) ?? "{}")).toMatchObject({
      kind: "tenant_data",
      tenantId: TENANT_BIZ,
      rowCounts: { findings: 1 },
    });
    expect(JSON.parse(objects.get(s3KeyAudit) ?? "{}")).toMatchObject({
      kind: "audit_log",
      tenantId: TENANT_BIZ,
      rowCounts: { settingChanges: 1 },
    });

    // 3. GET /api/exports lists jobs cleanly without exposing s3Key; GET /:id returns expiring presigned URL.
    const listed = await handleDashboardRequest(deps, {
      method: "GET",
      path: "/api/exports",
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookieBizOwner },
    });
    expect(listed.status).toBe(200);
    const listedBody = JSON.parse(listed.body) as { exports: Record<string, unknown>[] };
    expect(listedBody.exports).toHaveLength(2);
    expect(listedBody.exports[0]).not.toHaveProperty("s3Key");

    const fetched = await handleDashboardRequest(deps, {
      method: "GET",
      path: `/api/exports/${createdId}`,
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookieBizOwner },
    });
    expect(fetched.status).toBe(200);
    expect(JSON.parse(fetched.body)).toMatchObject({
      export: { id: createdId, status: "completed", kind: "tenant_data" },
      downloadUrl: `https://download.example/${s3KeyData}?expiresIn=${DEFAULT_EXPORT_URL_EXPIRES_SECONDS}`,
      downloadUrlExpiresInSeconds: DEFAULT_EXPORT_URL_EXPIRES_SECONDS,
    });

    // 4. Cross-tenant GET /api/exports/:id returns 404.
    const crossTenant = await handleDashboardRequest(deps, {
      method: "GET",
      path: `/api/exports/${createdId}`,
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookieProOwner },
    });
    expect(crossTenant.status).toBe(404);

    // 5. Expired export omits downloadUrl and sets expired: true.
    clock = new Date("2026-12-14T00:00:00Z");
    const expiredRes = await handleDashboardRequest(deps, {
      method: "GET",
      path: `/api/exports/${createdId}`,
      query: {},
      headers: {},
      cookies: { [SESSION_COOKIE]: token, [TENANT_COOKIE]: tenantCookieBizOwner },
    });
    expect(expiredRes.status).toBe(200);
    const expiredBody = JSON.parse(expiredRes.body) as Record<string, unknown>;
    expect(expiredBody.expired).toBe(true);
    expect(expiredBody.downloadUrl).toBeUndefined();

    // 6. A failed export's stored error holds no query parameters (NIC-2504).
    const failing = drizzleTenantExportService({
      db: db as unknown as Parameters<typeof drizzleTenantExportService>[0]["db"],
      tenantId: TENANT_BIZ,
      now: () => clock,
      artifacts: {
        putExportJson: async () => {
          throw new Error("Failed query: select 1\nparams: FAKE-VALUE");
        },
      } as unknown as Parameters<typeof drizzleTenantExportService>[0]["artifacts"],
    });
    const job = await failing.create({
      kind: "tenant_data",
      requestedBy: "alice",
      expiresAt: new Date("2026-12-15T00:00:00Z"),
    });
    expect((await failing.process(job.id))?.error).toBe("Failed query: select 1");

    await client.close();
  }, 60_000);
});
