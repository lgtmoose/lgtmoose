import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import {
  buildLinearTicketSecretName,
  getActiveTenantTicketCredential,
  getTenantUsageHeadroomSnapshot,
  listTenantMembers,
  normalizeLinearTeamKeys,
  removeTenantTicketCredential,
  updateTenantMemberDashboardRole,
  updateTenantSpendLimits,
  upsertTenantMemberOnLogin,
  upsertTenantTicketCredential,
  validateLinearApiKeyLast4,
} from "./org-settings.js";
import { enqueuePriorityReview } from "./pooled-queue.js";
import { dispatchedExecutions, tenants } from "./schema.js";
import { withTenant } from "./tenant.js";
import { getTenantBudgetConfig } from "./tenants.js";
import type { Database } from "./usage.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe("org settings, members, ticket creds, and usage headroom snapshot (NIC-1566)", () => {
  let client: PGlite;
  let db: Database;

  beforeAll(async () => {
    client = new PGlite({ extensions: { vector } });
    db = drizzle(client) as unknown as Database;
    await migrate(db as unknown as Parameters<typeof migrate>[0], {
      migrationsFolder: MIGRATIONS_FOLDER,
    });
    await db
      .insert(tenants)
      .values([
        {
          id: TENANT_A,
          githubInstallationId: 9001,
          login: "acme",
          accountType: "Organization",
          plan: "pro",
          status: "active",
        },
        {
          id: TENANT_B,
          githubInstallationId: 9002,
          login: "beta",
          accountType: "Organization",
          plan: "trial",
          status: "trial",
        },
      ])
      .onConflictDoNothing();
  }, 60_000);

  afterAll(async () => {
    await client?.close();
  });

  it("validates, stores, isolates, and removes Linear ticket credentials cleanly", async () => {
    expect(() => validateLinearApiKeyLast4("bad-key")).toThrow(/lin_api_/);
    expect(validateLinearApiKeyLast4("lin_api_test_12345678wxyz")).toBe("wxyz");
    expect(normalizeLinearTeamKeys(["eng", "OPS", "eng", ""])).toEqual(["ENG", "OPS"]);
    expect(() => normalizeLinearTeamKeys(["bad-key!"])).toThrow(/Invalid Linear team key/);
    expect(buildLinearTicketSecretName(TENANT_A)).toBe(
      `lgtmoose/cloud/tenants/${TENANT_A}/tickets/linear`,
    );

    const saved = await upsertTenantTicketCredential(db, TENANT_A, {
      secretArn: "arn:aws:secretsmanager:us-east-1:123:secret:linear-a",
      keyLast4: "wxyz",
      teamKeys: ["eng", "platform"],
      updatedBy: "alice",
    });
    expect(saved.status).toBe("active");
    expect(saved.teamKeys).toEqual(["ENG", "PLATFORM"]);
    expect((await getActiveTenantTicketCredential(db, TENANT_A))?.keyLast4).toBe("wxyz");
    expect(await getActiveTenantTicketCredential(db, TENANT_B)).toBeUndefined();

    const removed = await removeTenantTicketCredential(db, TENANT_A, { updatedBy: "alice" });
    expect(removed?.status).toBe("removed");
    expect(await getActiveTenantTicketCredential(db, TENANT_A)).toBeUndefined();
  });

  it("syncs org members on login, preserves dashboardRole overrides, and prevents demoting the sole owner", async () => {
    const alice = await upsertTenantMemberOnLogin(db, TENANT_A, {
      githubUserId: 101,
      login: "Alice",
      githubRole: "owner",
    });
    expect(alice.dashboardRole).toBe("owner");

    // Sole owner cannot be demoted.
    expect(
      await updateTenantMemberDashboardRole(db, TENANT_A, {
        memberId: alice.id,
        dashboardRole: "member",
        updatedBy: "alice",
      }),
    ).toEqual({ ok: false, reason: "sole_owner" });

    // Add Bob as GitHub member, promote to dashboard owner, verify login refresh preserves dashboardRole.
    const bob = await upsertTenantMemberOnLogin(db, TENANT_A, {
      githubUserId: 102,
      login: "bob",
      githubRole: "member",
    });
    expect(bob.dashboardRole).toBe("member");

    const promoted = await updateTenantMemberDashboardRole(db, TENANT_A, {
      githubUserId: 102,
      dashboardRole: "owner",
      updatedBy: "alice",
    });
    expect(promoted).toMatchObject({ ok: true, member: { dashboardRole: "owner" } });

    const bobRelogin = await upsertTenantMemberOnLogin(db, TENANT_A, {
      githubUserId: 102,
      login: "bob-renamed",
      githubRole: "member",
    });
    expect(bobRelogin.login).toBe("bob-renamed");
    expect(bobRelogin.dashboardRole).toBe("owner");

    // Now Alice can be demoted since Bob is also an owner, then Bob becomes sole owner.
    const demotedAlice = await updateTenantMemberDashboardRole(db, TENANT_A, {
      login: "alice",
      dashboardRole: "member",
      updatedBy: "bob-renamed",
    });
    expect(demotedAlice).toMatchObject({ ok: true, member: { dashboardRole: "member" } });
    expect(
      await updateTenantMemberDashboardRole(db, TENANT_A, {
        memberId: bob.id,
        dashboardRole: "member",
        updatedBy: "bob-renamed",
      }),
    ).toEqual({ ok: false, reason: "sole_owner" });

    expect((await listTenantMembers(db, TENANT_A)).map((m) => m.login)).toEqual([
      "alice",
      "bob-renamed",
    ]);
    expect(await listTenantMembers(db, TENANT_B)).toEqual([]);
  });

  it("updates tenants.limits and computes live allowance, burst, concurrency, and queue ETA snapshot", async () => {
    const updated = await updateTenantSpendLimits(db, TENANT_A, {
      monthlyUsd: 250,
      perRepoMonthlyUsd: 60,
      overageCapUsd: 100,
    });
    expect(updated?.limits).toMatchObject({
      monthlyUsd: 250,
      perRepoMonthlyUsd: 60,
      overageCapUsd: 100,
    });
    expect(await getTenantBudgetConfig(db, TENANT_A)).toMatchObject({
      monthlyUsd: 250,
      perRepoMonthlyUsd: 60,
      overageCapUsd: 100,
    });
    // At the same instant, each save keeps the other's.
    await Promise.all([
      updateTenantSpendLimits(db, TENANT_A, { monthlyUsd: 275.005 }),
      updateTenantSpendLimits(db, TENANT_A, { perRepoMonthlyUsd: null, overageEnabled: false }),
      updateTenantSpendLimits(db, TENANT_A, { overageCapUsd: 110 }),
    ]);
    const [{ limits } = {}] = await db.select().from(tenants).where(eq(tenants.id, TENANT_A));
    expect(limits).toEqual({ monthlyUsd: 275.01, overageCapUsd: 110, overageEnabled: false });
    await updateTenantSpendLimits(db, TENANT_A, {
      monthlyUsd: 250,
      perRepoMonthlyUsd: 60,
      overageCapUsd: 100,
    });

    const now = new Date("2026-12-14T15:00:00Z"); // Monday (working day)
    await withTenant(db, TENANT_A, async (tx) => {
      const execution = {
        executionArn: "arn:aws:states:us-east-1:123:exec:run-1",
        tenantId: TENANT_A,
        repo: "acme/api",
        number: 1,
        headSha: "a".repeat(40),
        eventAt: now,
        createdAt: now,
      };
      await tx.insert(dispatchedExecutions).values([
        execution,
        // Failed before it had a run, its reservation released (NIC-2092): not active.
        {
          ...execution,
          executionArn: "arn:aws:states:us-east-1:123:exec:run-2",
          poolReservedUnits: "1.0000",
          poolSettledAt: now,
        },
      ]);
    });
    await enqueuePriorityReview(db, {
      tenantId: TENANT_A,
      lane: 2,
      installationId: 9001,
      repo: "acme/api",
      prNumber: 7,
      headSha: "b".repeat(40),
      actor: "alice",
      deliveryId: "del-q-1",
      estimatedUnits: 1,
      jobPayload: { kind: "pr_opened" },
      now,
    });

    const snap = await getTenantUsageHeadroomSnapshot(db, TENANT_A, now);
    expect(snap.plan).toBe("pro");
    expect(snap.allowance.monthlyUnitsLimit).toBe(500);
    expect(snap.burst).toMatchObject({ capacity: 100, isWorkingDay: true });
    expect(snap.concurrency).toEqual({ active: 1, limit: 4 });
    expect(snap.queue).toHaveLength(1);
    expect(snap.queue[0]).toMatchObject({
      repo: "acme/api",
      prNumber: 7,
      lane: 2,
      laneLabel: "First PR review",
      position: 1,
      status: "queued",
      actor: "alice",
    });

    // When monthly remaining < burst bucket capacity, burst.remaining clamps to monthlyRemaining;
    // when monthlyRemaining == 0, ETAs move to next billing period start; when burst == 0, next working day.
    const { nextBillingPeriodStartUtc, nextWorkingDayStartUtc, upsertTenantPoolAllowance } =
      await import("./pooled-queue.js");
    const { tenantPoolAllowances } = await import("./schema.js");
    await upsertTenantPoolAllowance(db, {
      tenantId: TENANT_A,
      billingPeriod: "2026-12",
      monthlyUnitsLimit: 500,
      burstBucketCapacity: 100,
      burstBucketAvailable: 100,
      now,
    });
    const setAllowance = (fields: {
      monthlyUnitsUsed: string;
      burstBucketAvailable: string;
      burstDay: string;
    }) =>
      withTenant(db, TENANT_A, (tx) =>
        tx
          .update(tenantPoolAllowances)
          .set(fields)
          .where(eq(tenantPoolAllowances.tenantId, TENANT_A)),
      );

    await setAllowance({
      monthlyUnitsUsed: "495.0000",
      burstBucketAvailable: "0.0000",
      burstDay: "2026-12-11",
    });
    const clampedSnap = await getTenantUsageHeadroomSnapshot(db, TENANT_A, now);
    expect(clampedSnap.allowance.monthlyUnitsRemaining).toBe(5);
    expect(clampedSnap.burst.remaining).toBe(5);

    await setAllowance({
      monthlyUnitsUsed: "480.0000",
      burstBucketAvailable: "0.0000",
      burstDay: "2026-12-14",
    });
    const burstExhaustedSnap = await getTenantUsageHeadroomSnapshot(db, TENANT_A, now);
    expect(burstExhaustedSnap.burst.remaining).toBe(0);
    expect(
      new Date(burstExhaustedSnap.queue[0]!.estimatedStartAt).getTime(),
    ).toBeGreaterThanOrEqual(nextWorkingDayStartUtc(now).getTime());

    await setAllowance({
      monthlyUnitsUsed: "500.0000",
      burstBucketAvailable: "100.0000",
      burstDay: "2026-12-14",
    });
    const monthExhaustedSnap = await getTenantUsageHeadroomSnapshot(db, TENANT_A, now);
    expect(monthExhaustedSnap.allowance.monthlyUnitsRemaining).toBe(0);
    expect(monthExhaustedSnap.burst.remaining).toBe(0);
    expect(
      new Date(monthExhaustedSnap.queue[0]!.estimatedStartAt).getTime(),
    ).toBeGreaterThanOrEqual(nextBillingPeriodStartUtc(now).getTime());
  });
});
