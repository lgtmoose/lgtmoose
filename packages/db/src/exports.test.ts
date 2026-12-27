import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";
import {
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
  tenants,
  verifyRuns,
} from "./schema.js";
import {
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
} from "./exports.js";
import { withTenant } from "./tenant.js";
import type { Database } from "./usage.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe("tenant exports (NIC-1558)", () => {
  it("gates audit_log export plans and isolates tenant_data / audit_log JSON exports per tenant", async () => {
    expect(canExportAuditLog("business")).toBe(true);
    expect(canExportAuditLog("enterprise")).toBe(true);
    expect(canExportAuditLog("self_hosted")).toBe(true);
    expect(canExportAuditLog("pro")).toBe(false);
    expect(canExportAuditLog("trial")).toBe(false);
    expect(canExportAuditLog("open_source")).toBe(false);

    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: new URL("../migrations", import.meta.url).pathname });

    await db.insert(tenants).values([
      {
        id: TENANT_A,
        githubInstallationId: 1001,
        login: "acme-biz",
        accountType: "Organization",
        plan: "business",
        status: "active",
      },
      {
        id: TENANT_B,
        githubInstallationId: 1002,
        login: "beta-pro",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      },
    ]);

    expect(await readTenantPlan(db, TENANT_A)).toBe("business");
    expect(await readTenantPlan(db, TENANT_B)).toBe("pro");
    expect(await readTenantPlan(db, "99999999-9999-4999-8999-999999999999")).toBe("trial");

    // Seed tenant A and tenant B records across every exported table.
    await withTenant(db as unknown as Database, TENANT_A, async (tx) => {
      const [pr] = await tx
        .insert(pullRequests)
        .values({
          tenantId: TENANT_A,
          installationId: 1001,
          repo: "acme-biz/app",
          number: 12,
          author: "alice",
          headSha: "a".repeat(40),
          baseSha: "0".repeat(40),
        })
        .returning({ id: pullRequests.id });
      const [run] = await tx
        .insert(reviewRuns)
        .values({
          tenantId: TENANT_A,
          pullRequestId: pr!.id,
          headSha: "a".repeat(40),
          kind: "first",
          status: "succeeded",
        })
        .returning({ id: reviewRuns.id });
      const [finding] = await tx
        .insert(findings)
        .values({
          tenantId: TENANT_A,
          pullRequestId: pr!.id,
          runId: run!.id,
          fingerprint: "fp-a",
          ruleCategory: "security",
          severity: "blocking",
          title: "Missing auth check",
          body: "Verify session.",
          raisedAtSha: "a".repeat(40),
        })
        .returning({ id: findings.id });
      await tx.insert(findingEvents).values({
        tenantId: TENANT_A,
        findingId: finding!.id,
        type: "declined",
        actor: "alice",
        actorLogin: "alice",
        reason: "Internal endpoint",
      });
      await tx.insert(feedback).values({
        tenantId: TENANT_A,
        findingId: finding!.id,
        reaction: "+1",
        actor: "bob",
      });
      const [learning] = await tx
        .insert(learnings)
        .values({
          tenantId: TENANT_A,
          org: "acme-biz",
          repo: "acme-biz/app",
          kind: "convention",
          text: "Use explicit Zod schemas.",
          status: "active",
          author: "owner-a",
          authorPermission: "admin",
          sourceRepo: "acme-biz/app",
          sourcePr: 12,
        })
        .returning({ id: learnings.id });
      await tx.insert(learningEvents).values({
        tenantId: TENANT_A,
        learningId: learning!.id,
        type: "approved",
        actor: "owner-a",
        actorPermission: "admin",
      });
      const usage = { tenantId: TENANT_A, runId: run!.id, providerId: "bedrock" };
      await tx.insert(providerUsage).values([
        {
          ...usage,
          role: "reviewer",
          inputTokens: 1200,
          outputTokens: 300,
          costUsd: "0.0210",
          details: {
            outcome: "ok",
            cacheReadTokens: 40_000,
            cacheWriteTokens: 0,
            modelCalls: 6,
            firstRequestTokens: 20_000,
            largestContextTokens: 31_000,
          },
        },
        // Reported no cache counts, and a row with no details at all.
        { ...usage, role: "verifier", inputTokens: 7, details: { outcome: "ok" } },
        { ...usage, role: "summary" },
      ]);
      await tx.insert(activeContributors).values({
        tenantId: TENANT_A,
        billingPeriod: "2026-12",
        contributorKey: "id:101",
        githubLogin: "alice",
        githubUserId: 101,
        lastRepo: "acme-biz/app",
        sourceKind: "pr_opened",
      });
      await tx.insert(settingEvents).values({
        tenantId: TENANT_A,
        key: "shadow",
        oldValue: true,
        newValue: false,
        changedBy: "owner-a",
        source: "session",
      });
      await tx.insert(verifyRuns).values({
        tenantId: TENANT_A,
        repo: "acme-biz/app",
        prNumber: 12,
        headSha: "a".repeat(40),
        baseRef: "main",
        configSha: "0".repeat(40),
        requestedBy: "alice",
        requestKey: "cmd-1",
        environment: "staging",
        setup: {},
        blocking: true,
        status: "passed",
      });
      await tx.insert(learningBootstraps).values({
        tenantId: TENANT_A,
        repo: "acme-biz/app",
        requestedBy: "owner-a",
        status: "done",
        maxPrs: 50,
        maxCostUsd: "5.0000",
      });
    });

    await withTenant(db as unknown as Database, TENANT_B, async (tx) => {
      const [prB] = await tx
        .insert(pullRequests)
        .values({
          tenantId: TENANT_B,
          installationId: 1002,
          repo: "beta-pro/secret",
          number: 99,
          author: "bob",
          headSha: "b".repeat(40),
          baseSha: "0".repeat(40),
        })
        .returning({ id: pullRequests.id });
      await tx.insert(findings).values({
        tenantId: TENANT_B,
        pullRequestId: prB!.id,
        fingerprint: "fp-b",
        ruleCategory: "correctness",
        severity: "nit",
        title: "Tenant B Secret Finding",
        body: "Should never leak to Tenant A.",
        raisedAtSha: "b".repeat(40),
      });
    });

    // Job lifecycle transitions: pending -> processing -> completed (and failed).
    const job = await createTenantExport(db, TENANT_A, {
      kind: "tenant_data",
      requestedBy: "owner-a",
    });
    expect(job.status).toBe("pending");
    const processing = await markTenantExportProcessing(db, TENANT_A, job.id);
    expect(processing?.status).toBe("processing");
    // Second claim while processing fails atomically.
    expect(await markTenantExportProcessing(db, TENANT_A, job.id)).toBeUndefined();

    const dataExport = await buildTenantDataExport(db, TENANT_A, {
      exportedAt: new Date("2026-12-12T01:00:00Z"),
    });
    expect(dataExport.rowCounts).toEqual({
      findings: 1,
      reviewRuns: 1,
      learnings: 1,
      learningEvents: 1,
      feedback: 1,
      findingEvents: 1,
      providerUsage: 3,
      activeContributors: 1,
    });
    // Each count as its row has it, never added together; null where none was reported (NIC-2143).
    const tokensByRole = dataExport.providerUsage.map((row) => [
      row.role,
      [row.inputTokens, row.cacheReadTokens, row.cacheWriteTokens],
    ]);
    expect(Object.fromEntries(tokensByRole)).toEqual({
      reviewer: [1200, 40_000, 0],
      verifier: [7, null, null],
      summary: [null, null, null],
    });
    // The same for the figures about requests, which older rows don't have (NIC-2612).
    const requestsByRole = dataExport.providerUsage.map((row) => [
      row.role,
      [row.modelCalls, row.firstRequestTokens, row.largestContextTokens],
    ]);
    expect(Object.fromEntries(requestsByRole)).toEqual({
      reviewer: [6, 20_000, 31_000],
      verifier: [null, null, null],
      summary: [null, null, null],
    });
    expect(dataExport.findings[0]?.title).toBe("Missing auth check");
    expect(JSON.stringify(dataExport)).not.toContain("Tenant B Secret Finding");
    expect(JSON.stringify(dataExport)).not.toContain("embedding");

    const auditExport = await buildAuditLogExport(db, TENANT_A, {
      exportedAt: new Date("2026-12-12T01:00:00Z"),
    });
    expect(auditExport.rowCounts).toEqual({
      totalEntries: 6,
      learningEvents: 1,
      settingChanges: 1,
      findingDecisions: 1,
      verifyCommands: 1,
      bootstrapRequests: 1,
      exportJobs: 1,
    });

    const completedAt = new Date("2026-12-12T01:01:00Z");
    const expiresAt = new Date("2026-12-12T01:16:00Z");
    const completed = await completeTenantExport(db, TENANT_A, job.id, {
      s3Key: `tenants/${TENANT_A}/exports/${job.id}.json`,
      rowCounts: dataExport.rowCounts,
      completedAt,
      expiresAt,
    });
    expect(completed?.status).toBe("completed");
    expect(await getTenantExport(db, TENANT_B, job.id)).toBeUndefined();
    expect(await listTenantExports(db, TENANT_A)).toHaveLength(1);

    const jobFail = await createTenantExport(db, TENANT_A, {
      kind: "audit_log",
      requestedBy: "owner-a",
    });
    const failed = await failTenantExport(db, TENANT_A, jobFail.id, "S3 unavailable", completedAt);
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toBe("S3 unavailable");

    await client.close();
  }, 60_000);
});
