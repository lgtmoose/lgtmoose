import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMMERCIAL_POOL_EXHAUSTED_METRIC,
  COMMERCIAL_POOL_FAILOVER_METRIC,
  COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC,
  COMMERCIAL_POOL_SPEND_WARNING_METRIC,
  emitCommercialPoolMetric,
} from "./commercial-pool.js";
import { reportModel, reportPersonProblem, reportProblem } from "./credentials-aws.js";
import { logTenantGateDrop, logUnlinkedFindingThread } from "./log.js";
import { buildOnboardingFunnelLogFields } from "./onboarding-telemetry.js";
import { emfOverageMeterReporter } from "./overage-meter.js";
import { buildFreeTierSizeBlockedEmf } from "./prepare.js";
import { metricsLine } from "./reconcile.js";
import { buildRetentionSweepEmfPayload } from "./retention-sweep.js";
import {
  emitQueueWaitMetric,
  emitRunTimingMetrics,
  emitSchedulerTickMetrics,
} from "./scheduler-metrics.js";
import { reportSpendRise, spendAlerts } from "./spend.js";

/**
 * CloudWatch publishes a metric from an embedded-metric-format (EMF) log line only when the line
 * has a numeric field named after it. These lines are written by hand, so this test builds each
 * one and checks every metric it declares has its value, and every dimension a string (NIC-1868).
 */

const NOW = new Date("2026-12-01T10:00:00.000Z");

/** What stops CloudWatch publishing a line's metrics; empty when it publishes them all. */
function unpublished(line: Record<string, unknown>): string[] {
  const aws = line._aws as { CloudWatchMetrics?: unknown } | undefined;
  const directives = aws?.CloudWatchMetrics;
  if (!Array.isArray(directives) || directives.length === 0) return ["no CloudWatchMetrics"];
  const problems: string[] = [];
  for (const directive of directives as {
    Dimensions?: string[][];
    Metrics?: { Name: string }[];
  }[]) {
    for (const { Name } of directive.Metrics ?? []) {
      const value = line[Name];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        problems.push(`metric ${Name} has no numeric value`);
      }
    }
    for (const key of (directive.Dimensions ?? []).flat()) {
      if (typeof line[key] !== "string") problems.push(`dimension ${key} is not a string`);
    }
  }
  return problems;
}

/** The fields of each `emit(message, fields)` call. */
function emitted() {
  const lines: Record<string, unknown>[] = [];
  const emit = (_message: string, fields?: Record<string, unknown>) => {
    lines.push(fields ?? {});
  };
  return { lines, emit };
}

/** The JSON lines written to stdout while `run` runs. */
async function stdoutLines(run: () => unknown): Promise<Record<string, unknown>[]> {
  const written: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return written.map((text) => JSON.parse(text) as Record<string, unknown>);
}

interface Builder {
  /** The source file, under src/, that holds the hand-written EMF block. */
  file: string;
  name: string;
  /** Representative lines from the block, with every optional metric set. */
  lines: () => Promise<Record<string, unknown>[]>;
}

/** One entry per `CloudWatchMetrics` block in control's source. */
const BUILDERS: Builder[] = [
  {
    file: "overage-meter.ts",
    name: "emfOverageMeterReporter",
    lines: async () => {
      const written: string[] = [];
      await emfOverageMeterReporter((line) => written.push(line)).recordOverage({
        tenantId: "tenant-1",
        billingPeriod: "2026-12",
        executionArn: "arn:example:execution",
        runId: "run-1",
        overageUnits: 2.5,
        unitPriceUsd: 0.1,
        estimatedUsd: 0.25,
        occurredAt: NOW.toISOString(),
      });
      return written.map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  },
  {
    file: "scheduler-metrics.ts",
    name: "scheduler metrics (buildEmfPayload)",
    lines: async () => {
      const { lines, emit } = emitted();
      emitQueueWaitMetric(emit, {
        tenantId: "tenant-1",
        repo: "acme/web",
        prNumber: 7,
        lane: 0,
        waitMs: 1200,
        now: NOW,
      });
      emitSchedulerTickMetrics(emit, {
        globalConcurrencyInUse: 3,
        queueDepth: 4,
        drainedCount: 1,
        priorityDispatched: 1,
        standardDispatched: 2,
        now: NOW,
      });
      emitRunTimingMetrics(emit, {
        tenantId: "tenant-1",
        runId: "run-1",
        runDurationMs: 60_000,
        timeToFirstCommentMs: 90_000,
        now: NOW,
      });
      return lines;
    },
  },
  {
    file: "commercial-pool.ts",
    name: "emitCommercialPoolMetric",
    lines: async () => {
      const { lines, emit } = emitted();
      for (const metric of [
        COMMERCIAL_POOL_FAILOVER_METRIC,
        COMMERCIAL_POOL_KEY_EXHAUSTED_METRIC,
        COMMERCIAL_POOL_EXHAUSTED_METRIC,
        COMMERCIAL_POOL_SPEND_WARNING_METRIC,
      ] as const) {
        emitCommercialPoolMetric(emit, metric, { keyId: "key-1" });
      }
      return lines;
    },
  },
  {
    file: "prepare.ts",
    name: "buildFreeTierSizeBlockedEmf",
    lines: async () => [
      buildFreeTierSizeBlockedEmf({
        runId: "run-1",
        plan: "free",
        violation: { kind: "changed_files", actual: 400, limit: 300 },
        now: NOW,
      }),
    ],
  },
  {
    file: "log.ts",
    name: "logTenantGateDrop",
    lines: async () => {
      const { lines, emit } = emitted();
      logTenantGateDrop(emit, {
        component: "control",
        reason: "inactive",
        installationId: 42,
        timestamp: NOW.getTime(),
      });
      return lines;
    },
  },
  {
    file: "log.ts",
    name: "logUnlinkedFindingThread",
    lines: async () => {
      const { lines, emit } = emitted();
      logUnlinkedFindingThread(emit, {
        repo: "acme/web",
        prNumber: 7,
        commentId: 11,
        threadRootId: 10,
        timestamp: NOW.getTime(),
      });
      return lines;
    },
  },
  {
    file: "credentials-aws.ts",
    name: "reportProblem",
    lines: () =>
      stdoutLines(() => {
        reportProblem("anthropic", 1, "refused");
        reportProblem("anthropic", 0);
      }),
  },
  {
    file: "credentials-aws.ts",
    name: "reportPersonProblem",
    lines: () => stdoutLines(() => reportPersonProblem(1234, "anthropic", "expiring")),
  },
  {
    file: "credentials-aws.ts",
    name: "reportModel",
    lines: () =>
      stdoutLines(() => {
        reportModel("anthropic", 1, ["model-a"]);
        reportModel("anthropic", 0);
      }),
  },
  {
    file: "onboarding-telemetry.ts",
    name: "buildOnboardingFunnelLogFields",
    lines: async () => [
      buildOnboardingFunnelLogFields({
        tenantId: "tenant-1",
        stage: "first_review",
        eventId: "event-1",
        source: "control",
        occurredAt: NOW,
        timeToFirstReviewMs: 3_600_000,
      }),
    ],
  },
  {
    file: "reconcile.ts",
    name: "metricsLine",
    lines: async () => [
      JSON.parse(
        metricsLine(
          {
            openPullRequests: 3,
            missedHeads: 1,
            missedLabels: 6,
            missedComments: 0,
            checksRechecked: 0,
            pendingReplies: 0,
            credentialsAdded: 2,
            credentialsRepliesQueued: 1,
            fullReviewsQueued: 3,
            missedBases: 2,
            labelsResynced: 2,
            statesResynced: 0,
            unreviewed: 1,
            skippedStale: 4,
            learningsRetired: 5,
            feedbackCommentsRead: 7,
            categoriesFlagged: 2,
            bootstrapsStarted: 1,
            errors: 0,
          },
          NOW,
        ),
      ) as Record<string, unknown>,
    ],
  },
  {
    file: "retention-sweep.ts",
    name: "buildRetentionSweepEmfPayload",
    lines: async () => [
      buildRetentionSweepEmfPayload(
        { tenantsSwept: 2, objectsDeleted: 10, objectsSkippedPreserved: 1, errors: 0 },
        NOW,
      ),
    ],
  },
  {
    file: "spend.ts",
    name: "spendAlerts BudgetUsed",
    lines: async () => {
      const { lines, emit } = emitted();
      await spendAlerts(
        {
          monthTotals: async () => ({ monthUsd: 82, repos: new Map([["acme/web", 55]]) }),
          otherTenantsMonthUsd: async () => 0,
        },
        { repo: "acme/web", addedUsd: 1 },
        { monthlyUsd: 100 },
        NOW,
        emit,
      );
      return lines.filter((line) => "_aws" in line);
    },
  },
  {
    file: "spend.ts",
    name: "reportSpendRise DailySpendRise",
    lines: async () => {
      const { lines, emit } = emitted();
      await reportSpendRise(async () => new Map([["2026-12-01", 60]]), NOW, emit);
      return lines;
    },
  },
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("embedded-metric-format lines", () => {
  it.each(BUILDERS)("$name declares only metrics it carries a value for", async (builder) => {
    const lines = await builder.lines();
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(unpublished(line)).toEqual([]);
  });

  it("covers every CloudWatchMetrics block in control's source", () => {
    const src = new URL(".", import.meta.url);
    const blocks = new Map<string, number>();
    for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
      if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
      const count = readFileSync(new URL(file, src), "utf8").split("CloudWatchMetrics:").length - 1;
      if (count > 0) blocks.set(file, count);
    }
    const covered = new Map<string, number>();
    for (const { file } of BUILDERS) covered.set(file, (covered.get(file) ?? 0) + 1);
    expect(Object.fromEntries(covered)).toEqual(Object.fromEntries(blocks));
  });
});
