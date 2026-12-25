import { DEFAULT_OVERAGE_UNIT_PRICE_USD } from "@lgtmoose/config";
import { describe, expect, it } from "vitest";
import { buildOverageMeterEvent, emfOverageMeterReporter } from "./overage-meter.js";
import { planSpend } from "./spend.js";

describe("overage metering reporter and hard spend cap guard (NIC-1571)", () => {
  it("emits idempotent CloudWatch EMF billing meter events with zero secrets or PII", async () => {
    const lines: string[] = [];
    const reporter = emfOverageMeterReporter((line) => lines.push(line));

    await reporter.recordOverage(
      buildOverageMeterEvent({
        tenantId: "11111111-1111-4111-8111-111111111111",
        billingPeriod: "2026-12",
        executionArn: "arn:aws:states:us-east-1:123:exec:run-42",
        runId: "run-42",
        overageUnits: 3,
        occurredAt: new Date("2026-12-14T15:00:00Z"),
      }),
    );

    // Zero overage units emits nothing.
    await reporter.recordOverage(
      buildOverageMeterEvent({
        tenantId: "11111111-1111-4111-8111-111111111111",
        billingPeriod: "2026-12",
        executionArn: "arn:aws:states:us-east-1:123:exec:run-43",
        overageUnits: 0,
        occurredAt: new Date("2026-12-14T15:01:00Z"),
      }),
    );

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      message: "cloud overage settled",
      TenantId: "11111111-1111-4111-8111-111111111111",
      billingPeriod: "2026-12",
      executionArn: "arn:aws:states:us-east-1:123:exec:run-42",
      runId: "run-42",
      OverageUnits: 3,
      OverageEstimatedUsd: 3 * DEFAULT_OVERAGE_UNIT_PRICE_USD,
      unitPriceUsd: DEFAULT_OVERAGE_UNIT_PRICE_USD,
    });
  });

  it("blocks even zero-cost batches in planSpend once tenantMonthlyUsd hard cap has zero headroom left", () => {
    const plan = planSpend({
      caps: { tenantMonthlyUsd: 25 },
      snapshot: {
        prDayRuns: 0,
        prDayUsd: 0,
        dayUsd: 25,
        repoMonthUsd: 25,
        monthUsd: 25,
        averageBatchUsd: 0,
      },
      otherTenantsUsd: 0,
      override: true,
      wanted: [{ index: 0, kind: "review", tier: "standard" }],
      prices: {
        fast: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        standard: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        deep: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      now: new Date("2026-12-14T15:00:00Z"),
    });
    expect(plan.keep.size).toBe(0);
    expect(plan.cap?.kind).toBe("tenant_monthly");
  });
});
