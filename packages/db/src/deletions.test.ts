import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";
import {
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
} from "./deletions.js";
import { createTenantExport, completeTenantExport } from "./exports.js";
import {
  activeContributors,
  findings,
  learningBootstrapItems,
  learningBootstraps,
  learningEvents,
  learnings,
  pullRequests,
  reviewRuns,
  tenants,
} from "./schema.js";
import { withTenant } from "./tenant.js";
import type { Database } from "./usage.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe("tenant DSAR deletions (NIC-1559)", () => {
  it("enforces lifecycle, export hold, 5-store DB purge leaving Tenant B intact, and SHA-256 receipt verification", async () => {
    const client = new PGlite({ extensions: { vector } });
    const db = drizzle(client);
    await migrate(db, { migrationsFolder: new URL("../migrations", import.meta.url).pathname });

    await db.insert(tenants).values([
      {
        id: TENANT_A,
        githubInstallationId: 1001,
        githubAccountId: 5001,
        login: "acme-to-delete",
        accountType: "Organization",
        plan: "business",
        status: "active",
      },
      {
        id: TENANT_B,
        githubInstallationId: 1002,
        githubAccountId: 5002,
        login: "beta-keep",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      },
    ]);

    // Seed operational rows and learnings (including FK-restricted learning_bootstrap_items & learning_events) for both tenants.
    for (const [tid, installId, repo, login] of [
      [TENANT_A, 1001, "acme-to-delete/app", "alice"],
      [TENANT_B, 1002, "beta-keep/app", "bob"],
    ] as const) {
      await withTenant(db as unknown as Database, tid, async (tx) => {
        const [pr] = await tx
          .insert(pullRequests)
          .values({
            tenantId: tid,
            installationId: installId,
            repo,
            number: 1,
            author: login,
            headSha: "a".repeat(40),
            baseSha: "0".repeat(40),
          })
          .returning({ id: pullRequests.id });
        const [run] = await tx
          .insert(reviewRuns)
          .values({
            tenantId: tid,
            pullRequestId: pr!.id,
            headSha: "a".repeat(40),
            kind: "first",
            status: "succeeded",
          })
          .returning({ id: reviewRuns.id });
        await tx.insert(findings).values({
          tenantId: tid,
          pullRequestId: pr!.id,
          runId: run!.id,
          fingerprint: `fp-${tid}`,
          ruleCategory: "security",
          severity: "blocking",
          title: `Finding for ${login}`,
          body: "Check auth.",
          raisedAtSha: "a".repeat(40),
        });
        const [learning] = await tx
          .insert(learnings)
          .values({
            tenantId: tid,
            org: repo.split("/")[0] ?? "org",
            repo,
            kind: "convention",
            text: `Rule for ${login}`,
            status: "active",
            author: login,
            authorPermission: "admin",
          })
          .returning({ id: learnings.id });
        await tx.insert(learningEvents).values({
          tenantId: tid,
          learningId: learning!.id,
          type: "approved",
          actor: login,
          actorPermission: "admin",
        });
        const [bootstrap] = await tx
          .insert(learningBootstraps)
          .values({
            tenantId: tid,
            repo,
            requestedBy: login,
            status: "done",
            maxPrs: 10,
            maxCostUsd: "1.0000",
          })
          .returning({ id: learningBootstraps.id });
        await tx.insert(learningBootstrapItems).values({
          learningId: learning!.id,
          tenantId: tid,
          bootstrapId: bootstrap!.id,
          sources: [{ file: "README.md" }],
        });
        await tx.insert(activeContributors).values({
          tenantId: tid,
          billingPeriod: "2026-12",
          contributorKey: `id:${installId}`,
          githubLogin: login,
          lastRepo: repo,
          sourceKind: "pr_opened",
        });
      });
    }

    const t0 = new Date("2026-12-01T00:00:00Z");
    const t1 = new Date("2026-12-02T00:00:00Z");
    const tPurge = new Date("2026-12-09T00:00:00Z");

    // Request -> cancel -> re-request lifecycle.
    const first = await requestTenantDeletionRow(db, TENANT_A, { requestedBy: "alice", now: t0 });
    expect("conflict" in first).toBe(false);
    if (!("conflict" in first)) {
      expect(first.alreadyRequested).toBe(false);
      expect(first.row.status).toBe("pending_confirmation");
      expect(first.row.confirmationDelayDays).toBe(7);
      expect(first.row.confirmationWindowEndsAt.toISOString()).toBe("2026-12-08T00:00:00.000Z");
    }
    const cancelled = await cancelTenantDeletionRow(db, TENANT_A, t1);
    expect(cancelled && !("conflict" in cancelled) && cancelled.row.status).toBe("cancelled");

    const second = await requestTenantDeletionRow(db, TENANT_A, {
      requestedBy: "alice",
      confirmationDelayDays: 7,
      now: t0,
    });
    expect("conflict" in second).toBe(false);
    const confirmed = await confirmTenantDeletionRow(db, TENANT_A, {
      confirmedBy: "alice",
      now: t1,
    });
    expect(confirmed?.status).toBe("confirmed");

    // Export hold detection.
    const pendingExport = await createTenantExport(db, TENANT_A, {
      kind: "tenant_data",
      requestedBy: "alice",
    });
    expect(await hasActiveExportHold(db, TENANT_A)).toBe(true);
    await completeTenantExport(db, TENANT_A, pendingExport.id, {
      s3Key: `tenants/${TENANT_A}/exports/${pendingExport.id}.json`,
      rowCounts: { findings: 1 },
      completedAt: t1,
      expiresAt: tPurge,
    });
    expect(await hasActiveExportHold(db, TENANT_A)).toBe(false);
    expect(await listActiveDeletionCandidateTenants(db)).toEqual([TENANT_A, TENANT_B]);

    // Simulated mid-purge failure records lastError without marking purged.
    await markTenantDeletionFailed(db, TENANT_A, confirmed!.id, "S3 temporary outage", tPurge);
    expect((await getTenantDeletion(db, TENANT_A))?.status).toBe("failed");

    // Execute learnings + rows purge on TENANT_A.
    const learningsRes = await purgeTenantLearnings(db, TENANT_A, tPurge);
    expect(learningsRes).toMatchObject({ target: "learnings", remainingCount: 0, verified: true });
    expect(learningsRes.deletedCount).toBe(4);

    const rowsRes = await purgeTenantRows(db, TENANT_A, tPurge);
    expect(rowsRes).toMatchObject({ target: "rows", remainingCount: 0, verified: true });
    expect(rowsRes.deletedCount).toBeGreaterThanOrEqual(5);
    // Interrupted-receipt recovery: tenant remains non-deleted and discoverable until markTenantDeletionPurged commits.
    expect(await listActiveDeletionCandidateTenants(db)).toEqual([TENANT_A, TENANT_B]);

    const receipt = buildDeletionCompletionReceipt({
      tenantId: TENANT_A,
      requestedAt: t0,
      confirmedAt: t1,
      purgedAt: tPurge,
      results: {
        rows: rowsRes,
        artifacts: {
          target: "artifacts",
          scope: "s3_tenant_prefix",
          deletedCount: 3,
          remainingCount: 0,
          verified: true,
          completedAt: tPurge.toISOString(),
        },
        secrets: {
          target: "secrets",
          scope: "secrets_manager",
          deletedCount: 1,
          remainingCount: 0,
          verified: true,
          completedAt: tPurge.toISOString(),
        },
        kms: {
          target: "kms",
          scope: "kms_grants_and_aliases",
          deletedCount: 1,
          remainingCount: 0,
          verified: true,
          completedAt: tPurge.toISOString(),
        },
        learnings: learningsRes,
      },
    });
    expect(verifyDeletionCompletionReceipt(receipt)).toBe(true);
    expect(
      verifyDeletionCompletionReceipt({
        ...receipt,
        sha256Digest: "0".repeat(64),
      }),
    ).toBe(false);
    expect(JSON.stringify(receipt)).not.toContain("alice");

    const purgedRow = await markTenantDeletionPurged(db, TENANT_A, confirmed!.id, receipt, tPurge);
    expect(purgedRow?.status).toBe("purged");
    expect(purgedRow?.requestedBy).toBe("redacted");
    expect(purgedRow?.confirmedBy).toBe("redacted");

    // Tenant A tombstone is anonymized and marked deleted; cannot cancel or re-request.
    const [tenantA] = await db.select().from(tenants).where(eq(tenants.id, TENANT_A));
    expect(tenantA?.status).toBe("deleted");
    expect(tenantA?.login).toBe(`deleted-${TENANT_A.slice(0, 8)}`);
    expect(tenantA?.githubInstallationId).toBeNull();
    expect(await requestTenantDeletionRow(db, TENANT_A, { requestedBy: "alice" })).toEqual({
      conflict: "already_purged",
    });
    expect(await cancelTenantDeletionRow(db, TENANT_A)).toEqual({ conflict: "already_purged" });

    // Tenant B remains 100% untouched.
    await withTenant(db as unknown as Database, TENANT_B, async (tx) => {
      expect(await tx.select().from(findings)).toHaveLength(1);
      expect(await tx.select().from(learnings)).toHaveLength(1);
    });
    expect(await listActiveDeletionCandidateTenants(db)).toEqual([TENANT_B]);

    await client.close();
  }, 60_000);
});
