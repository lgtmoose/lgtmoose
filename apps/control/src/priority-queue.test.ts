import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  pullRequests,
  tenants,
  upsertTenantPoolAllowance,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import type { CheckRunInput, Poster, QueuedCheckRunInput } from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleDispatchStore } from "./dispatch-aws.js";
import { dispatch, type DispatchDeps, type DispatchJob } from "./dispatch.js";
import {
  drizzlePriorityQueuePort,
  formatQueueCheckRun,
  refreshAndDrainAllTenants,
  refreshAndDrainTenantQueue,
} from "./priority-queue.js";
import type { Db } from "./database.js";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";

function makeExecutions() {
  const started: { name: string; input: unknown }[] = [];
  const running = new Set<string>();
  const arnOf = (name: string) => `arn:aws:states:us-east-1:123:execution:review:${name}`;
  return {
    started,
    executions: {
      arnOf,
      async start(name: string, input: unknown) {
        if (running.has(arnOf(name))) return { started: false };
        running.add(arnOf(name));
        started.push({ name, input });
        return { started: true };
      },
      async status(arn: string) {
        return running.has(arn) ? "RUNNING" : undefined;
      },
      async deliveryOf() {
        return undefined;
      },
      async stop(arn: string) {
        running.delete(arn);
      },
    },
  };
}

function makeFakePoster() {
  let nextCheckRunId = 100;
  const queuedCalls: { pull: unknown; input: QueuedCheckRunInput }[] = [];
  const completedCalls: { pull: unknown; input: CheckRunInput }[] = [];
  const poster: Pick<Poster, "upsertQueuedCheckRun" | "completeCheckRun"> = {
    async upsertQueuedCheckRun(pull, input) {
      queuedCalls.push({ pull, input });
      return input.existingId ?? ++nextCheckRunId;
    },
    async completeCheckRun(pull, input) {
      completedCalls.push({ pull, input });
      return input.existingId ?? ++nextCheckRunId;
    },
  };
  return { poster, queuedCalls, completedCalls };
}

function makeJob(overrides: Partial<DispatchJob> = {}): DispatchJob {
  const prNumber = overrides.prNumber ?? 1;
  return {
    kind: "pr_opened",
    deliveryId: `del-${prNumber}-${Math.random().toString(16).slice(2, 8)}`,
    installationId: 777,
    repo: "acme/app",
    prNumber,
    headSha: `${String(prNumber).padStart(40, "a")}`,
    actor: "alice",
    receivedAt: "2026-12-11T15:00:00Z",
    eventAt: "2026-12-11T15:00:00Z",
    ...overrides,
  };
}

describe("Cloud 4-lane priority queue and live check-run ETAs (NIC-1565)", () => {
  let pg: PGlite;
  let db: Db;

  beforeAll(async () => {
    pg = new PGlite({ extensions: { vector } });
    const pgliteDb = drizzle({ client: pg });
    await migrate(pgliteDb, { migrationsFolder: MIGRATIONS_FOLDER });
    db = pgliteDb as unknown as Db;

    await (db as unknown as Database).insert(tenants).values({
      id: TENANT_ID,
      githubInstallationId: 777,
      login: "acme",
      accountType: "Organization",
      plan: "pro",
    });

    // Seed PR #3 as already reviewed once so incremental pushes enter Lane 3 instead of Lane 2.
    await withTenant(db as unknown as Database, TENANT_ID, async (tx) => {
      await tx.insert(pullRequests).values({
        tenantId: TENANT_ID,
        installationId: 777,
        repo: "acme/app",
        number: 3,
        author: "alice",
        headSha: "0".repeat(40),
        baseSha: "1".repeat(40),
        lastReviewedSha: "0".repeat(40),
      });
    });
  }, 60_000);

  afterAll(async () => {
    await pg.close();
  });

  it("formats readable check-run title and summary with lane, position, and ETA", () => {
    const now = new Date("2026-12-11T15:00:00Z");
    const eta = new Date("2026-12-11T15:03:00Z");
    const formatted = formatQueueCheckRun({
      lane: 2,
      position: 3,
      queueLength: 5,
      estimatedStartAt: eta,
      reason: "burst_exhausted",
      now,
    });
    expect(formatted.title).toContain("Queued — Lane 2 (First PR review)");
    expect(formatted.title).toContain("#3 of 5");
    expect(formatted.title).toContain("~3m (15:03 UTC)");
    expect(formatted.summary).toContain("Lane 2 (First PR review)");
    expect(formatted.summary).toContain("#3 of 5");
    expect(formatted.summary).toContain("Daily working-day burst capacity");
  });

  it("queues excess work across 4 strict lanes instead of dropping, refreshes ETAs every minute, drains in priority order, and cancels closed PRs", async () => {
    let nowMs = Date.parse("2026-12-11T15:00:00Z");
    const now = () => new Date(nowMs);
    const { executions, started } = makeExecutions();
    const { poster, queuedCalls, completedCalls } = makeFakePoster();

    // Burst capacity starts at 1.0 -> first job admits immediately, excess jobs enter the 4-lane queue.
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_ID,
      now: now(),
      monthlyUnitsLimit: 50,
      burstBucketCapacity: 1,
      burstBucketAvailable: 1,
      maxConcurrentRuns: 2,
    });

    const priorityQueue = drizzlePriorityQueuePort(db, {
      now,
      log: () => undefined,
      onQueued: async (event) => {
        await refreshAndDrainTenantQueue(
          {
            db,
            executions,
            storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
            posterForInstallation: async () => poster,
            now,
            log: () => undefined,
          },
          event.tenantId,
        );
      },
    });

    const deps: DispatchDeps = {
      multiTenant: true,
      resolveTenant: async () => ({ allowed: true, tenantId: TENANT_ID, status: "active" }),
      executions,
      store: drizzleDispatchStore(db, now),
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      priorityQueue,
      deadLetter: async () => undefined,
      now,
      log: () => undefined,
    };

    // 1. Immediate job consumes the 1.0 burst unit and starts right away.
    const admitted = await dispatch(deps, makeJob({ prNumber: 1 }));
    expect(admitted).toMatchObject({ action: "started" });
    expect(started).toHaveLength(1);

    // 2. Excess work is queued (NOT dropped or paused) across all 4 lanes:
    //    PR #4 (Lane 4 bot), PR #3 (Lane 3 re-review), PR #2 (Lane 2 first PR), PR #5 (Lane 1 human command).
    const qBot = await dispatch(
      deps,
      makeJob({ prNumber: 4, actor: "dependabot[bot]", botActor: true, deliveryId: "del-bot" }),
    );
    expect(qBot).toMatchObject({ action: "queued", lane: 4, position: 1, queueLength: 1 });

    const qReReview = await dispatch(
      deps,
      makeJob({
        kind: "pr_updated",
        prNumber: 3,
        actor: "alice",
        deliveryId: "del-rereview",
      }),
    );
    expect(qReReview).toMatchObject({ action: "queued", lane: 3, position: 1, queueLength: 2 });

    const qFirst = await dispatch(
      deps,
      makeJob({ kind: "pr_opened", prNumber: 2, actor: "bob", deliveryId: "del-first" }),
    );
    expect(qFirst).toMatchObject({ action: "queued", lane: 2, position: 1, queueLength: 3 });

    const qCommand = await dispatch(
      deps,
      makeJob({
        kind: "pr_updated",
        prNumber: 5,
        requested: "review",
        actor: "lead",
        deliveryId: "del-cmd",
      }),
    );
    expect(qCommand).toMatchObject({ action: "queued", lane: 1, position: 1, queueLength: 4 });

    // Live GitHub check runs were created in "queued" status showing live lane, position, and ETA.
    expect(
      queuedCalls.some((c) => c.input.status === "queued" && c.input.title.includes("Lane 1")),
    ).toBe(true);
    expect(
      queuedCalls.some((c) => c.input.status === "queued" && c.input.title.includes("Lane 2")),
    ).toBe(true);

    // 3. Advancing 61 seconds runs the 1-minute ETA refresh and updates queued check runs in place.
    const callsBeforeRefresh = queuedCalls.length;
    nowMs += 61_000;
    const refreshCounts = await refreshAndDrainAllTenants(
      {
        db,
        executions,
        storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
        posterForInstallation: async () => poster,
        now,
        log: () => undefined,
      },
      TENANT_ID,
    );
    expect(refreshCounts.checkRunsRefreshed).toBe(4);
    expect(queuedCalls.length).toBeGreaterThan(callsBeforeRefresh);
    expect(
      queuedCalls.slice(callsBeforeRefresh).every((c) => c.input.existingId !== undefined),
    ).toBe(true);

    // 4. Closing PR #4 cancels its queued bot entry and completes its check run as cancelled.
    const closed = await dispatch(
      deps,
      makeJob({
        kind: "pr_closed",
        prNumber: 4,
        actor: "dependabot[bot]",
        deliveryId: "del-close-4",
      }),
    );
    expect(closed).toMatchObject({ action: "stopped" });

    // 5. Refilling burst capacity + running refresher drains strictly Lane 1 -> Lane 2 -> Lane 3
    //    and transitions dequeued check runs to `in_progress`, while completing canceled PR #4 as `cancelled`.
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_ID,
      now: now(),
      monthlyUnitsLimit: 50,
      burstBucketCapacity: 10,
      burstBucketAvailable: 10,
      maxConcurrentRuns: 10,
    });
    const drained = await refreshAndDrainAllTenants(
      {
        db,
        executions,
        storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
        posterForInstallation: async () => poster,
        now,
        log: () => undefined,
      },
      TENANT_ID,
    );
    expect(drained.drained).toBe(3);
    expect(completedCalls.some((c) => c.input.conclusion === "skipped")).toBe(true);

    // Verify exact priority execution dispatch sequence: PR #1 (initial) -> PR #5 (Lane 1) -> PR #2 (Lane 2) -> PR #3 (Lane 3).
    const dispatchedPrs = started.map((s) => (s.input as { prNumber: number }).prNumber);
    expect(dispatchedPrs).toEqual([1, 5, 2, 3]);
    expect(
      queuedCalls.filter((c) => c.input.status === "in_progress").length,
    ).toBeGreaterThanOrEqual(3);
  });
});
