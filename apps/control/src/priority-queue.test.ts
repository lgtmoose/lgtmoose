import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  dispatchedExecutions,
  listQueuedPriorityEntries,
  priorityReviewQueue,
  pullRequests,
  tenantPoolAllowances,
  tenants,
  upsertTenantPoolAllowance,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import type { CheckRunInput, Poster, QueuedCheckRunInput } from "@lgtmoose/poster";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleRunStore } from "./aws.js";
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

  // NIC-1659: the full review the approval gate waits for is of a reviewed head on purpose.
  it("starts the reconciler's full review of a reviewed head, which a plain push there doesn't", async () => {
    const TENANT_C = "44444444-4444-4444-8444-444444444444";
    const now = () => new Date("2026-12-11T18:00:00Z");
    await (db as unknown as Database).insert(tenants).values({
      id: TENANT_C,
      githubInstallationId: 444,
      login: "gamma",
      accountType: "Organization",
      plan: "pro",
    });
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_C,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 5,
      maxConcurrentRuns: 4,
    });
    const { executions, started } = makeExecutions();
    const deps: DispatchDeps = {
      multiTenant: true,
      resolveTenant: async () => ({ allowed: true, tenantId: TENANT_C, status: "active" }),
      executions,
      store: drizzleDispatchStore(db, now),
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      priorityQueue: drizzlePriorityQueuePort(db, { now, log: () => undefined }),
      deadLetter: async () => undefined,
      now,
      log: () => undefined,
    };
    const head = "c".repeat(40);
    const pushed = makeJob({ prNumber: 30, installationId: 444, headSha: head, deliveryId: "p-1" });
    const first = await dispatch(deps, pushed);
    if (first.action !== "started") throw new Error("expected started");
    const runs = drizzleRunStore(db, now, TENANT_C);
    const run = await runs.startRun({
      installationId: 444,
      repo: "acme/app",
      number: 30,
      author: "alice",
      headSha: head,
      baseSha: "0".repeat(40),
      executionArn: first.executionArn,
    });
    await runs.succeedRun(run.runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha: head,
      statusLabel: undefined,
      summaryCommentId: undefined,
    });
    await executions.stop(first.executionArn);

    const later = { kind: "pr_updated", eventAt: "2026-12-11T15:00:01Z" } as const;
    expect(await dispatch(deps, { ...pushed, ...later, deliveryId: "p-2" })).toMatchObject({
      action: "duplicate",
    });
    const gated = { ...pushed, ...later, deliveryId: "gate-1", fullForApproval: true as const };
    expect(await dispatch(deps, gated)).toMatchObject({ action: "retried" });
    expect(started.at(-1)?.input).toMatchObject({ fullForApproval: true, headSha: head });
  });

  it("settles pool reservations on completion/BYO/failure/supersession without double-refunds and cancels stale same-head queue entries", async () => {
    const TENANT_B = "22222222-2222-4222-8222-222222222222";
    const TENANT_IDLE = "33333333-3333-4333-8333-333333333333";
    const now = () => new Date("2026-12-11T18:00:00Z");
    await (db as unknown as Database)
      .insert(tenants)
      .values([
        {
          id: TENANT_B,
          githubInstallationId: 888,
          login: "beta",
          accountType: "Organization",
          plan: "pro",
        },
        {
          id: TENANT_IDLE,
          githubInstallationId: 999,
          login: "idle-org",
          accountType: "Organization",
          plan: "pro",
        },
      ])
      .onConflictDoNothing();

    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 5,
      maxConcurrentRuns: 4,
    });

    const { executions, started } = makeExecutions();
    const { poster, completedCalls } = makeFakePoster();
    const dispatchStore = drizzleDispatchStore(db, now, TENANT_B);
    const runStore = drizzleRunStore(db, now, TENANT_B);
    const deps: DispatchDeps = {
      multiTenant: true,
      resolveTenant: async () => ({ allowed: true, tenantId: TENANT_B, status: "active" }),
      executions,
      store: drizzleDispatchStore(db, now),
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      priorityQueue: drizzlePriorityQueuePort(db, { now, log: () => undefined }),
      deadLetter: async () => undefined,
      now,
      log: () => undefined,
    };

    // 1. Start PR #10 (reserves 1.0 unit), record pooled usage = 0.40 units, then also call failRun & markStopped:
    //    only recordBatchCredentials settles (0.40 used, 0.60 refunded -> 4.60 burst left).
    const res1 = await dispatch(
      deps,
      makeJob({ prNumber: 10, installationId: 888, headSha: "a".repeat(40), deliveryId: "b-1" }),
    );
    expect(res1.action).toBe("started");
    if (res1.action !== "started") throw new Error("expected started");

    const runRec = await runStore.startRun({
      installationId: 888,
      repo: "acme/app",
      number: 10,
      author: "alice",
      headSha: "a".repeat(40),
      baseSha: "0".repeat(40),
      executionArn: res1.executionArn,
    });
    await runStore.recordBatchCredentials!(runRec.runId, [
      {
        index: 0,
        role: "reviewer",
        attempts: [
          {
            position: 0,
            credential: { kind: "provider", providerId: "bedrock" },
            outcome: "reviewed",
            reason: "ok",
            at: "2026-12-11T18:00:05Z",
            reviewUnits: 0.4,
          },
        ],
      },
    ]);
    await runStore.succeedRun(runRec.runId, {
      filesDone: 1,
      costUsd: 0.05,
      headSha: "a".repeat(40),
      statusLabel: "lgtmoose:clean",
      summaryCommentId: undefined,
    });
    await runStore.failRun(res1.executionArn, "late fail ignored");
    await dispatchStore.markStopped(res1.executionArn);

    const readAllowance = async () =>
      withTenant(db as unknown as Database, TENANT_B, async (tx) => {
        const [row] = await tx
          .select()
          .from(tenantPoolAllowances)
          .where(
            and(
              eq(tenantPoolAllowances.tenantId, TENANT_B),
              eq(tenantPoolAllowances.billingPeriod, "2026-12"),
            ),
          );
        return row;
      });
    const afterSettle = await readAllowance();
    expect(Number(afterSettle?.monthlyUnitsUsed)).toBeCloseTo(0.4, 4);
    expect(Number(afterSettle?.monthlyUnitsReserved)).toBeCloseTo(0, 4);
    expect(Number(afterSettle?.burstBucketAvailable)).toBeCloseTo(4.6, 4);

    // 2. Start PR #11 (reserves 1.0 unit), supersede via newer push (markStopped releases 1.0 back -> 4.6 burst).
    const res2 = await dispatch(
      deps,
      makeJob({
        prNumber: 11,
        installationId: 888,
        headSha: "b".repeat(40),
        deliveryId: "b-2",
        eventAt: "2026-12-11T18:00:00Z",
      }),
    );
    expect(res2.action).toBe("started");
    const res2Push = await dispatch(
      deps,
      makeJob({
        kind: "pr_updated",
        prNumber: 11,
        installationId: 888,
        headSha: "c".repeat(40),
        deliveryId: "b-3",
        eventAt: "2026-12-11T18:01:00Z",
      }),
    );
    expect(res2Push.action).toBe("started");
    // Superseding PR #11's old run released its 1.0 unit while PR #11's new push holds 1.0 unit reserved.
    const afterSupersede = await readAllowance();
    expect(Number(afterSupersede?.monthlyUnitsReserved)).toBeCloseTo(1, 4);
    expect(Number(afterSupersede?.burstBucketAvailable)).toBeCloseTo(3.6, 4);

    // Clean up PR #11's run via failRun (releases its 1.0 unit back -> 4.6 burst).
    if (res2Push.action === "started") {
      await runStore.failRun(res2Push.executionArn, "timeout");
      await dispatchStore.markStopped(res2Push.executionArn);
    }
    const afterFail = await readAllowance();
    expect(Number(afterFail?.monthlyUnitsReserved)).toBeCloseTo(0, 4);
    expect(Number(afterFail?.burstBucketAvailable)).toBeCloseTo(4.6, 4);

    // 3. Same-head escalation & direct admission cancellation:
    //    Drain burst to 0 on PR #12 so PR #13 queues in Lane 2 on sha13, then refill burst and
    //    send a human @lgtmoose review on the SAME sha13 -> directly starts and cancels Lane 2 row!
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 0,
      maxConcurrentRuns: 4,
    });
    const sha13 = "d".repeat(40);
    const queuedLane2 = await dispatch(
      deps,
      makeJob({ prNumber: 13, installationId: 888, headSha: sha13, deliveryId: "b-q13" }),
    );
    expect(queuedLane2).toMatchObject({ action: "queued", lane: 2 });

    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 5,
      maxConcurrentRuns: 4,
    });
    const escalatedAdmitted = await dispatch(
      deps,
      makeJob({
        kind: "pr_updated",
        requested: "review",
        prNumber: 13,
        installationId: 888,
        headSha: sha13,
        deliveryId: "b-cmd13",
        eventAt: "2026-12-11T18:02:00Z",
      }),
    );
    expect(escalatedAdmitted.action).toBe("started");
    expect(
      await listQueuedPriorityEntries(db as unknown as Database, TENANT_B, now()),
    ).toHaveLength(0);

    // 4. Failure inside executions.start during drain cleans up dispatched_executions (stoppedAt != null)
    //    and releases pool reservation; refreshAndDrainAllTenants skips TENANT_IDLE cleanly.
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 0,
      maxConcurrentRuns: 4,
    });
    const sha14 = "e".repeat(40);
    const q14 = await dispatch(
      deps,
      makeJob({ prNumber: 14, installationId: 888, headSha: sha14, deliveryId: "b-q14" }),
    );
    expect(q14).toMatchObject({ action: "queued" });

    // Simulate a canceled row with checkRunId + custom reason, and verify check-closed outside tx.
    await withTenant(db as unknown as Database, TENANT_B, async (tx) => {
      await tx.insert(priorityReviewQueue).values({
        tenantId: TENANT_B,
        lane: 4,
        status: "canceled",
        installationId: 888,
        repo: "acme/app",
        prNumber: 99,
        headSha: "f".repeat(40),
        actor: "bot[bot]",
        botActor: true,
        deliveryId: "b-canceled-99",
        jobPayload: {},
        checkRunId: 999,
        canceledReason: "pr_99_closed_by_author",
      });
    });

    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 3,
      maxConcurrentRuns: 4,
    });
    const throwingExecutions = {
      ...executions,
      async start() {
        throw new Error("SFN unavailable");
      },
    };
    const refreshResult = await refreshAndDrainAllTenants({
      db,
      executions: throwingExecutions,
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      posterForInstallation: async () => poster,
      now,
      log: () => undefined,
    });
    // TENANT_IDLE had no work so only tenants with pending work were processed;
    // canceled PR #99 closed with its own canceledReason.
    expect(
      completedCalls.some(
        (c) => c.input.existingId === 999 && c.input.summary.includes("pr_99_closed_by_author"),
      ),
    ).toBe(true);
    expect(refreshResult.errors).toBe(1);

    const exec14Rows = await withTenant(db as unknown as Database, TENANT_B, (tx) =>
      tx
        .select()
        .from(dispatchedExecutions)
        .where(
          and(eq(dispatchedExecutions.tenantId, TENANT_B), eq(dispatchedExecutions.number, 14)),
        ),
    );
    expect(exec14Rows[0]?.stoppedAt).not.toBeNull();
    expect(exec14Rows[0]?.poolSettledAt).not.toBeNull();
    // Burst started at 3 (cap 5) and PR #13 still holds 1.0 reserved:
    // throwing after record refunded q14's 1.0 EXACTLY ONCE (burst = 3, reserved = 1 — never 0!).
    const afterThrowDrain = await readAllowance();
    expect(Number(afterThrowDrain?.burstBucketAvailable)).toBeCloseTo(3, 4);
    expect(Number(afterThrowDrain?.monthlyUnitsReserved)).toBeCloseTo(1, 4);

    // 5. Same single-refund guarantee inside direct dispatch() when executions.start throws,
    //    and preserve a live RUNNING execution's row & reservation when drain hits started:false.
    await expect(
      dispatch(
        { ...deps, executions: throwingExecutions },
        makeJob({
          prNumber: 15,
          installationId: 888,
          headSha: "1".repeat(40),
          deliveryId: "b-throw-15",
          eventAt: "2026-12-11T18:03:00Z",
        }),
      ),
    ).rejects.toThrow("SFN unavailable");
    const afterThrowDispatch = await readAllowance();
    expect(Number(afterThrowDispatch?.burstBucketAvailable)).toBeCloseTo(3, 4);
    expect(Number(afterThrowDispatch?.monthlyUnitsReserved)).toBeCloseTo(1, 4);

    // Start live PR #16 (reserves 1.0 -> burst 2.0, reserved 2.0 with PR #13 + PR #16), then force
    // PR #16 again via queue while status === "RUNNING" and start() returns { started: false }:
    // live PR #16's row stays unstopped & unsettled, and the duplicate refunds ONCE -> burst 2.0, reserved 2.0!
    const liveSha16 = "2".repeat(40);
    const live16 = await dispatch(
      deps,
      makeJob({
        prNumber: 16,
        installationId: 888,
        headSha: liveSha16,
        deliveryId: "b-live-16",
        eventAt: "2026-12-11T18:04:00Z",
      }),
    );
    expect(live16.action).toBe("started");
    const liveExecName = live16.action === "started" ? live16.executionArn.split(":").at(-1)! : "";
    await withTenant(db as unknown as Database, TENANT_B, async (tx) => {
      await tx.insert(priorityReviewQueue).values({
        tenantId: TENANT_B,
        lane: 1,
        status: "queued",
        installationId: 888,
        repo: "acme/app",
        prNumber: 16,
        headSha: liveSha16,
        actor: "alice",
        deliveryId: "b-live-16-dup",
        estimatedUnits: "1.0000",
        jobPayload: {
          ...makeJob({
            prNumber: 16,
            installationId: 888,
            headSha: liveSha16,
            deliveryId: "b-live-16",
          }),
          __executionName: liveExecName,
          __eventAt: "2026-12-11T18:04:30Z",
        },
      });
    });
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_B,
      now: now(),
      monthlyUnitsLimit: 20,
      burstBucketCapacity: 5,
      burstBucketAvailable: 2,
      maxConcurrentRuns: 4,
    });
    await refreshAndDrainAllTenants(
      {
        db,
        executions,
        storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
        posterForInstallation: async () => poster,
        now,
        log: () => undefined,
      },
      TENANT_B,
    );
    const afterDupDrain = await readAllowance();
    expect(Number(afterDupDrain?.burstBucketAvailable)).toBeCloseTo(2, 4);
    expect(Number(afterDupDrain?.monthlyUnitsReserved)).toBeCloseTo(2, 4);
    const exec16Rows = await withTenant(db as unknown as Database, TENANT_B, (tx) =>
      tx
        .select()
        .from(dispatchedExecutions)
        .where(
          and(eq(dispatchedExecutions.tenantId, TENANT_B), eq(dispatchedExecutions.number, 16)),
        ),
    );
    expect(exec16Rows[0]?.stoppedAt).toBeNull();
    expect(exec16Rows[0]?.poolSettledAt).toBeNull();
    expect(started.length).toBeGreaterThan(0);
  });
});
