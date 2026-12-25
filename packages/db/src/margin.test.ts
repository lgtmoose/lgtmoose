import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_MARGIN_TARGET_PCT,
  computePlanMarginStats,
  costPerReviewMarginReport,
  percentile,
} from "./margin.js";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import { DEFAULT_TENANT_ID, pullRequests, reviewRuns, tenants } from "./schema.js";
import {
  DEFAULT_TENANT_PLAN_BUDGETS,
  getTenantBudgetConfig,
  resolveTenantBudgets,
} from "./tenants.js";
import { batchUsageRows, replaceBatchUsage, runUsageRollup, tenantUsageRollups } from "./usage.js";

describe("percentile and computePlanMarginStats (NIC-1552)", () => {
  it("computes linear-interpolated p50 and p95 percentiles cleanly", () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(percentile([0.12], 0.5)).toBe(0.12);
    expect(percentile([0.12], 0.95)).toBe(0.12);
    const values = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 1.0];
    expect(percentile(values, 0.5)).toBe(0.275);
    expect(percentile(values, 0.95)).toBe(0.7525);
    expect(() => percentile(values, -0.1)).toThrow(RangeError);
    expect(() => percentile(values, 1.1)).toThrow(RangeError);
  });

  it("evaluates observed, p50, and p95 gross margin against the >= 70% target", () => {
    const healthy = computePlanMarginStats("pro", [
      { tenantId: "t1", costUsd: 0.04, reviewUnits: 0.5 },
      { tenantId: "t1", costUsd: 0.06, reviewUnits: 1.0 },
      { tenantId: "t1", costUsd: 0.08, reviewUnits: 1.2 },
    ]);
    expect(healthy).toMatchObject({
      plan: "pro",
      sampleCount: 3,
      tenantCount: 1,
      totalCostUsd: 0.18,
      avgCostUsd: 0.06,
      p50CostUsd: 0.06,
      p95CostUsd: 0.078,
      planMonthlyPriceUsd: 29,
      includedReviewsPerMonth: 100,
      impliedRevenuePerReviewUsd: 0.29,
      observedGrossMarginPct: 99.38,
      p50GrossMarginPct: 79.31,
      p95GrossMarginPct: 73.1,
      meetsMarginTarget: true,
    });

    const thin = computePlanMarginStats(
      "pro",
      [
        { tenantId: "t2", costUsd: 0.05, reviewUnits: 1.0 },
        { tenantId: "t2", costUsd: 0.25, reviewUnits: 3.0 },
      ],
      { targetMarginPct: DEFAULT_MARGIN_TARGET_PCT },
    );
    expect(thin.p95CostUsd).toBe(0.24);
    expect(thin.p95GrossMarginPct).toBe(17.24);
    expect(thin.meetsMarginTarget).toBe(false);
  });
});

describe("tenant usage rollups, budget configs, and margin report under RLS", () => {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client);
  const AT_DAY_1 = new Date("2026-12-10T15:00:00Z");
  const AT_DAY_2 = new Date("2026-12-11T09:00:00Z");
  const AT_NEXT_MONTH = new Date("2027-01-02T00:00:00Z");

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  it("isolates per-review and UTC daily/monthly rollups per tenant and ignores failed/non-code runs in margin report", async () => {
    const [proTenant] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 5001,
        login: "acme-pro",
        accountType: "Organization",
        plan: "pro",
        status: "active",
        limits: { dailyUsd: 12.5, monthlyReviewUnits: 500 },
      })
      .returning();
    const [bizTenant] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 5002,
        login: "acme-biz",
        accountType: "Organization",
        plan: "business",
        status: "active",
      })
      .returning();
    if (!proTenant || !bizTenant) throw new Error("tenant seed failed");

    const addRun = async (
      tenantId: string,
      repo: string,
      number: number,
      at: Date,
      options: {
        status?: "succeeded" | "failed";
        reviewsCode?: boolean;
        batches: {
          providerId: string;
          costUsd: number;
          reviewUnits: number;
          inputTokens: number;
        }[];
      },
    ) => {
      const [pr] = await db
        .insert(pullRequests)
        .values({
          tenantId,
          installationId: tenantId === proTenant.id ? 5001 : 5002,
          repo,
          number,
          author: "alice",
          headSha: `${number}`.padEnd(40, "a"),
          baseSha: "0".repeat(40),
        })
        .onConflictDoUpdate({
          target: [pullRequests.tenantId, pullRequests.repo, pullRequests.number],
          set: { headSha: `${number}`.padEnd(40, "a") },
        })
        .returning();
      const [run] = await db
        .insert(reviewRuns)
        .values({
          tenantId,
          pullRequestId: pr?.id ?? "",
          headSha: `${number}`.padEnd(40, "a"),
          kind: "first",
          status: options.status ?? "succeeded",
          reviewsCode: options.reviewsCode ?? true,
          createdAt: at,
        })
        .returning();
      const runId = run?.id ?? "";
      const rows = batchUsageRows(
        runId,
        options.batches.map((batch, index) => ({
          index,
          role: "reviewer",
          attempts: [
            {
              position: 0,
              credential: { kind: "provider", providerId: batch.providerId },
              outcome: "reviewed",
              reason: "reviewed",
              usage: { inputTokens: batch.inputTokens, outputTokens: 100, costUsd: batch.costUsd },
              reviewUnits: batch.reviewUnits,
              at: at.toISOString(),
            },
          ],
        })),
        tenantId,
      ).map((row) => ({ ...row, createdAt: at }));
      await replaceBatchUsage(db, runId, rows, tenantId);
      return runId;
    };

    const runProDay1 = await addRun(proTenant.id, "acme/pro", 1, AT_DAY_1, {
      batches: [
        { providerId: "claude", costUsd: 0.02, reviewUnits: 0.6, inputTokens: 1000 },
        { providerId: "bedrock", costUsd: 0.03, reviewUnits: 0.4, inputTokens: 1500 },
      ],
    });
    await addRun(proTenant.id, "acme/pro", 2, AT_DAY_2, {
      batches: [{ providerId: "claude", costUsd: 0.06, reviewUnits: 0.5, inputTokens: 900 }],
    });
    // Non-code & failed runs must not distort cost-per-review code-review margin stats.
    await addRun(proTenant.id, "acme/pro", 3, AT_DAY_2, {
      status: "failed",
      batches: [{ providerId: "claude", costUsd: 0.8, reviewUnits: 0, inputTokens: 5000 }],
    });
    await addRun(proTenant.id, "acme/pro", 4, AT_DAY_2, {
      reviewsCode: false,
      batches: [{ providerId: "claude", costUsd: 0.01, reviewUnits: 0.1, inputTokens: 200 }],
    });
    await addRun(bizTenant.id, "acme/biz", 1, AT_DAY_2, {
      batches: [{ providerId: "bedrock", costUsd: 0.2, reviewUnits: 2.0, inputTokens: 4000 }],
    });

    // Per-review rollup is tenant-scoped.
    const perReview = await runUsageRollup(db, runProDay1, proTenant.id);
    expect(perReview).toMatchObject({
      runId: runProDay1,
      costUsd: 0.05,
      inputTokens: 2500,
      outputTokens: 200,
      reviewUnits: 1,
      batches: 2,
    });
    expect((await runUsageRollup(db, runProDay1, bizTenant.id)).costUsd).toBe(0);

    // UTC daily vs UTC monthly rollups isolated between tenants and across day boundaries.
    const proRollup = await tenantUsageRollups(db, AT_DAY_2, proTenant.id);
    expect(proRollup.day).toMatchObject({
      window: "2026-12-11",
      costUsd: 0.87,
      reviewUnits: 0.6,
      batches: 3,
    });
    expect(proRollup.month).toMatchObject({
      window: "2026-12",
      costUsd: 0.92,
      reviewUnits: 1.6,
      batches: 5,
    });
    expect((await tenantUsageRollups(db, AT_NEXT_MONTH, proTenant.id)).month.costUsd).toBe(0);

    const bizRollup = await tenantUsageRollups(db, AT_DAY_2, bizTenant.id);
    expect(bizRollup.day).toMatchObject({ costUsd: 0.2, reviewUnits: 2 });

    // Tenant budget config merges plan defaults + tenants.limits + deploy bounds cleanly.
    expect(await getTenantBudgetConfig(db, proTenant.id, { monthlyUsd: 100 })).toEqual({
      tenantId: proTenant.id,
      plan: "pro",
      dailyUsd: 12.5,
      monthlyUsd: 100,
      monthlyReviewUnits: 500,
    });
    expect(await getTenantBudgetConfig(db, DEFAULT_TENANT_ID, { monthlyUsd: 50 })).toEqual({
      tenantId: DEFAULT_TENANT_ID,
      plan: "self_hosted",
    });
    expect(
      resolveTenantBudgets({
        plan: "self_hosted",
        deployBudgets: { dailyUsd: 10, monthlyUsd: 50 },
      }),
    ).toEqual({});
    // A tenant's cap on itself is its budget when it has no other, and never raises one.
    for (const [plan, ownMonthlyUsd, monthlyUsd] of [
      ["enterprise", 40, 40],
      ["pro", 40, 40],
      ["pro", 400, 150],
    ] as const) {
      expect(resolveTenantBudgets({ plan, deployBudgets: { ownMonthlyUsd } })).toEqual({
        ...DEFAULT_TENANT_PLAN_BUDGETS[plan],
        monthlyUsd,
      });
    }
    expect(resolveTenantBudgets({ plan: "trial" })).toEqual(DEFAULT_TENANT_PLAN_BUDGETS.trial);

    // Cost-per-review margin report computes p50/p95/avg strictly for succeeded code reviews under RLS.
    const report = await costPerReviewMarginReport(db, {
      since: new Date("2026-12-01T00:00:00Z"),
      until: new Date("2027-01-01T00:00:00Z"),
      plans: ["pro", "business"],
    });
    expect(report.plans).toEqual([
      expect.objectContaining({
        plan: "business",
        sampleCount: 1,
        tenantCount: 1,
        avgCostUsd: 0.2,
        p50CostUsd: 0.2,
        p95CostUsd: 0.2,
        p95GrossMarginPct: 19.19,
        meetsMarginTarget: false,
      }),
      expect.objectContaining({
        plan: "pro",
        sampleCount: 2,
        tenantCount: 1,
        avgCostUsd: 0.055,
        p50CostUsd: 0.055,
        p95CostUsd: 0.0595,
        p95GrossMarginPct: 79.48,
        meetsMarginTarget: true,
      }),
    ]);

    // Self-hosted default tenant has zero rows (strict tenant isolation).
    const defaultRollup = await tenantUsageRollups(db, AT_DAY_2, DEFAULT_TENANT_ID);
    expect(defaultRollup.month).toMatchObject({ costUsd: 0, reviewUnits: 0, batches: 0 });
  });
});
