import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  DEFAULT_POOL_ALLOWANCES,
  countGlobalActiveRuns,
  dispatchedExecutions,
  listQueuedPriorityEntries,
  resolvePoolAllowanceConfig,
  tenantByoCredentials,
  tenants,
  upsertTenantPoolAllowance,
  withTenant,
  type Database,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import type { Poster, QueuedCheckRunInput, CheckRunInput } from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "./database.js";
import { drizzleDispatchStore } from "./dispatch-aws.js";
import { dispatch, type DispatchDeps, type DispatchJob } from "./dispatch.js";
import { resolveTenantBatchConcurrency } from "./prepare.js";
import {
  drizzlePriorityQueuePort,
  refreshAndDrainAllTenants,
  runTieredRoundRobinAllocation,
} from "./priority-queue.js";
import {
  emitQueueWaitMetric,
  emitRunTimingMetrics,
  emitSchedulerTickMetrics,
} from "./scheduler-metrics.js";

function makeExecutions() {
  const started: { tenantOrRepo: string; name: string; input: unknown }[] = [];
  const running = new Set<string>();
  const arnOf = (name: string) => `arn:aws:states:us-east-1:123:execution:review:${name}`;
  return {
    started,
    executions: {
      arnOf,
      async start(name: string, input: unknown) {
        if (running.has(arnOf(name))) return { started: false };
        running.add(arnOf(name));
        started.push({
          tenantOrRepo: (input as { repo?: string }).repo ?? "",
          name,
          input,
        });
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
  let nextCheckRunId = 500;
  const queuedCalls: { pull: unknown; input: QueuedCheckRunInput }[] = [];
  const completedCalls: { pull: unknown; input: CheckRunInput }[] = [];
  const poster: Pick<Poster, "upsertQueuedCheckRun" | "completeCheckRun" | "closeCheckRun"> = {
    async closeCheckRun() {
      return undefined;
    },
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
    installationId: 888,
    repo: "acme/app",
    prNumber,
    headSha: `${String(prNumber).padStart(40, "a")}`,
    actor: "alice",
    receivedAt: "2026-12-11T15:00:00Z",
    eventAt: "2026-12-11T15:00:00Z",
    ...overrides,
  };
}

describe("Fair scheduling unit & telemetry checks (NIC-1060)", () => {
  it("rotates round-robin per tier, enforces Business/Enterprise 40% priority reserve, and spills idle slots bidirectionally", async () => {
    const order: string[] = [];
    const queues = new Map<string, number>([
      ["biz-1", 4],
      ["ent-1", 2],
      ["pro-1", 8],
      ["pro-2", 8],
    ]);

    const res = await runTieredRoundRobinAllocation({
      priorityTenants: ["biz-1", "ent-1"],
      standardTenants: ["pro-1", "pro-2"],
      maxSlots: 10,
      priorityShare: 0.4,
      async tryDispatchOne(tenantId) {
        const left = queues.get(tenantId) ?? 0;
        if (left <= 0) return { dispatched: false };
        queues.set(tenantId, left - 1);
        order.push(tenantId);
        return { dispatched: true };
      },
    });

    // Priority share = ceil(10 * 0.4) = 4 slots rotated between biz-1 and ent-1;
    // Standard receives the remaining 6 slots rotated evenly between pro-1 and pro-2.
    expect(res).toEqual({
      totalDispatched: 10,
      priorityDispatched: 4,
      standardDispatched: 6,
      globalStopped: false,
    });
    expect(order).toEqual([
      "biz-1",
      "ent-1",
      "biz-1",
      "ent-1",
      "pro-1",
      "pro-2",
      "pro-1",
      "pro-2",
      "pro-1",
      "pro-2",
    ]);

    // Bidirectional spillover: if priority only uses 1 of 4 reserved slots, standard takes 9;
    // if standard only has 2 queued items, leftover capacity spills back to priority!
    const fewStandard = new Map<string, number>([
      ["biz-1", 10],
      ["pro-1", 2],
    ]);
    const spilledBack = await runTieredRoundRobinAllocation({
      priorityTenants: ["biz-1"],
      standardTenants: ["pro-1"],
      maxSlots: 10,
      priorityShare: 0.4,
      async tryDispatchOne(tenantId) {
        const left = fewStandard.get(tenantId) ?? 0;
        if (left <= 0) return { dispatched: false };
        fewStandard.set(tenantId, left - 1);
        return { dispatched: true };
      },
    });
    expect(spilledBack).toEqual({
      totalDispatched: 10,
      priorityDispatched: 8,
      standardDispatched: 2,
      globalStopped: false,
    });

    // Duplicate/already-started head entry (`retryNext: true`) yields turn cleanly and advances to next valid PR in the same tick.
    const eventsByTenant = new Map<string, ("skip" | "ok")[]>([
      ["pro-1", ["skip", "ok"]],
      ["pro-2", ["ok"]],
    ]);
    const retryDispatched: string[] = [];
    const retryRes = await runTieredRoundRobinAllocation({
      priorityTenants: [],
      standardTenants: ["pro-1", "pro-2"],
      maxSlots: 3,
      async tryDispatchOne(tenantId) {
        const next = eventsByTenant.get(tenantId)?.shift();
        if (next === undefined) return { dispatched: false };
        if (next === "skip") return { dispatched: false, retryNext: true };
        retryDispatched.push(tenantId);
        return { dispatched: true };
      },
    });
    expect(retryRes.totalDispatched).toBe(2);
    expect(retryDispatched).toEqual(["pro-2", "pro-1"]);
  });

  it("caps per-tenant batch concurrency by plan and limits override without exceeding deploy cap", () => {
    expect(DEFAULT_POOL_ALLOWANCES.trial.maxConcurrentBatches).toBe(2);
    expect(DEFAULT_POOL_ALLOWANCES.pro.maxConcurrentBatches).toBe(4);
    expect(DEFAULT_POOL_ALLOWANCES.business.maxConcurrentBatches).toBe(6);
    expect(DEFAULT_POOL_ALLOWANCES.enterprise.maxConcurrentBatches).toBe(8);

    const custom = resolvePoolAllowanceConfig("pro", { maxConcurrentBatches: 3 });
    expect(custom.maxConcurrentBatches).toBe(3);

    expect(resolveTenantBatchConcurrency({ tenantBatchLimit: 8, deployMaxConcurrency: 5 })).toBe(5);
    expect(resolveTenantBatchConcurrency({ tenantBatchLimit: 2, deployMaxConcurrency: 10 })).toBe(
      2,
    );
    expect(resolveTenantBatchConcurrency({ tenantBatchLimit: 0, deployMaxConcurrency: 5 })).toBe(1);
  });

  it("emits cardinality-safe LGTMoose EMF metrics for TenantQueueWaitMs, TenantRunDurationMs, TimeToFirstCommentMs, GlobalConcurrencyInUse, and QueueDepth", () => {
    const emitted: { msg: string; fields: Record<string, unknown> }[] = [];
    const emit = (msg: string, fields: Record<string, unknown> = {}) =>
      emitted.push({ msg, fields });
    const now = new Date("2026-12-12T12:00:00Z");

    emitQueueWaitMetric(emit, {
      tenantId: "t-1",
      repo: "acme/app",
      prNumber: 7,
      lane: 2,
      waitMs: 12_340,
      now,
    });
    emitSchedulerTickMetrics(emit, {
      globalConcurrencyInUse: 42,
      queueDepth: 9,
      drainedCount: 6,
      priorityDispatched: 3,
      standardDispatched: 3,
      now,
    });
    emitRunTimingMetrics(emit, {
      tenantId: "t-1",
      runId: "run-99",
      runDurationMs: 48_000,
      timeToFirstCommentMs: 65_000,
      now,
    });

    expect(emitted).toHaveLength(3);
    expect(emitted[0]?.fields).toMatchObject({
      Scope: "fair_scheduler",
      TenantQueueWaitMs: 12_340,
      _aws: {
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [["Scope"]],
            Metrics: [{ Name: "TenantQueueWaitMs", Unit: "Milliseconds" }],
          },
        ],
      },
    });
    expect(emitted[1]?.fields).toMatchObject({
      Scope: "fair_scheduler",
      GlobalConcurrencyInUse: 42,
      QueueDepth: 9,
      _aws: {
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [["Scope"]],
            Metrics: [
              { Name: "GlobalConcurrencyInUse", Unit: "Count" },
              { Name: "QueueDepth", Unit: "Count" },
            ],
          },
        ],
      },
    });
    expect(emitted[2]?.fields).toMatchObject({
      Scope: "fair_scheduler",
      TenantRunDurationMs: 48_000,
      TimeToFirstCommentMs: 65_000,
      _aws: {
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [["Scope"]],
            Metrics: [
              { Name: "TenantRunDurationMs", Unit: "Milliseconds" },
              { Name: "TimeToFirstCommentMs", Unit: "Milliseconds" },
            ],
          },
        ],
      },
    });
  });
});

describe("Cross-tenant round-robin scheduler, global cap overflow, and BYO global concurrency on Postgres (NIC-1060)", () => {
  let pg: PGlite;
  let db: Db;

  const TENANT_BIZ = "11111111-1111-4111-8111-111111111111";
  const TENANT_PRO_1 = "22222222-2222-4222-8222-222222222222";
  const TENANT_PRO_2 = "33333333-3333-4333-8333-333333333333";
  const TENANT_BYO = "44444444-4444-4444-8444-444444444444";

  beforeAll(async () => {
    pg = new PGlite({ extensions: { vector } });
    const pgliteDb = drizzle({ client: pg });
    await migrate(pgliteDb, { migrationsFolder: MIGRATIONS_FOLDER });
    db = pgliteDb as unknown as Db;

    await (db as unknown as Database).insert(tenants).values([
      {
        id: TENANT_BIZ,
        githubInstallationId: 8001,
        login: "acme-biz",
        accountType: "Organization",
        plan: "business",
      },
      {
        id: TENANT_PRO_1,
        githubInstallationId: 8002,
        login: "acme-pro-1",
        accountType: "Organization",
        plan: "pro",
      },
      {
        id: TENANT_PRO_2,
        githubInstallationId: 8003,
        login: "acme-pro-2",
        accountType: "Organization",
        plan: "pro",
      },
      {
        id: TENANT_BYO,
        githubInstallationId: 8004,
        login: "acme-byo",
        accountType: "Organization",
        plan: "pro",
      },
    ]);

    await withTenant(db as unknown as Database, TENANT_BYO, async (tx) => {
      await tx.insert(tenantByoCredentials).values({
        tenantId: TENANT_BYO,
        kind: "anthropic_api_key",
        secretName: `lgtmoose/tenant/${TENANT_BYO}/byo/key`,
        fingerprint: "sk-ant-...byo9",
        status: "active",
      });
    });
  }, 60_000);

  afterAll(async () => {
    await pg.close();
  });

  it("enforces global concurrency cap with graceful global_capacity queuing, Business priority share, FIFO order, and BYO concurrency fairness", async () => {
    let clockMs = Date.parse("2026-12-11T15:00:00Z"); // Friday (working day, <= real wall-clock)
    const now = () => new Date(clockMs);
    const { executions, started } = makeExecutions();
    const { poster, queuedCalls } = makeFakePoster();
    const logs: { msg: string; fields: Record<string, unknown> }[] = [];

    // Seed exhausted burst on TENANT_BIZ, TENANT_PRO_1, TENANT_PRO_2 so inbound PRs queue first.
    for (const [tenantId, installationId] of [
      [TENANT_BIZ, 8001],
      [TENANT_PRO_1, 8002],
      [TENANT_PRO_2, 8003],
    ] as const) {
      await upsertTenantPoolAllowance(db as unknown as Database, {
        tenantId,
        now: now(),
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 10,
        burstBucketAvailable: 0,
        maxConcurrentRuns: 10,
      });
      const pq = drizzlePriorityQueuePort(db, {
        now,
        maxGlobalConcurrentRuns: 5,
        onQueued: async (event) => {
          await poster.upsertQueuedCheckRun(
            { owner: "acme", repo: event.repo.split("/")[1]!, pull: event.prNumber },
            {
              headSha: event.headSha,
              status: "queued",
              title: `Queued #${event.position}`,
              summary: event.reason,
            },
          );
        },
        log: (msg, fields = {}) => logs.push({ msg, fields }),
      });

      const depsFor = (): DispatchDeps => ({
        multiTenant: true,
        resolveTenant: async () => ({ allowed: true, tenantId, status: "active" }),
        executions,
        store: drizzleDispatchStore(db, now, tenantId),
        storeForTenant: (tid) => drizzleDispatchStore(db, now, tid),
        deadLetter: async () => undefined,
        log: () => undefined,
        now,
        priorityQueue: pq,
      });

      for (const pr of [1, 2, 3, 4]) {
        clockMs += 1000;
        const job = makeJob({
          installationId,
          tenantId,
          repo: `acme/${tenantId.slice(0, 4)}`,
          prNumber: pr,
          headSha: `${String(pr).padStart(40, "c")}`,
        });
        const res = await dispatch(depsFor(), job);
        expect(res.action).toBe("queued");
      }
    }

    // Refill burst across all three and drain under global cap = 5:
    // Priority (TENANT_BIZ) gets ceil(5 * 0.4) = 2 slots first; Standard (PRO_1 & PRO_2) share 3 slots round-robin (PRO_1, PRO_2, PRO_1)!
    for (const tenantId of [TENANT_BIZ, TENANT_PRO_1, TENANT_PRO_2]) {
      await upsertTenantPoolAllowance(db as unknown as Database, {
        tenantId,
        now: now(),
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 10,
        burstBucketAvailable: 10,
        maxConcurrentRuns: 10,
      });
    }

    clockMs += 30_000;
    const drained = await refreshAndDrainAllTenants({
      db,
      executions,
      storeForTenant: (tenantId) => drizzleDispatchStore(db, now, tenantId),
      posterForInstallation: async () => poster,
      now,
      maxGlobalConcurrentRuns: 5,
      log: (msg, fields = {}) => logs.push({ msg, fields }),
    });

    expect(drained).toMatchObject({
      tenantsChecked: 3,
      drained: 5,
      priorityDispatched: 2,
      standardDispatched: 3,
      globalConcurrencyInUse: 5,
      queueDepth: 7,
      errors: 0,
    });

    // Verify exact FIFO order within each tenant AND cross-tenant round-robin between PRO_1 and PRO_2!
    const sequence = started.map(
      (s) => `${s.tenantOrRepo}#${(s.input as { prNumber: number }).prNumber}`,
    );
    expect(sequence).toEqual([
      "acme/1111#1",
      "acme/1111#2",
      "acme/2222#1",
      "acme/3333#1",
      "acme/2222#2",
    ]);

    // Verify TenantQueueWaitMs + GlobalConcurrencyInUse + QueueDepth EMF metrics were emitted cleanly.
    expect(
      logs.filter(
        (l) => l.msg === "scheduler queue wait metric" && l.fields.TenantQueueWaitMs !== undefined,
      ),
    ).toHaveLength(5);
    expect(logs.find((l) => l.msg === "scheduler tick metrics")?.fields).toMatchObject({
      Scope: "fair_scheduler",
      GlobalConcurrencyInUse: 5,
      QueueDepth: 7,
    });

    // Remaining queued entries on TENANT_BIZ / PRO_1 / PRO_2 were refreshed cleanly with global_capacity notice (never errored).
    expect(
      queuedCalls.some((c) =>
        c.input.summary.includes("Cloud shared runner pool is temporarily at global capacity"),
      ),
    ).toBe(true);

    // Active BYO tenant respects global capacity (globalActive = 5 >= cap 5 => queues gracefully as global_capacity!).
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_BYO,
      now: now(),
      monthlyUnitsLimit: 0,
      burstBucketCapacity: 0,
      burstBucketAvailable: 0,
      maxConcurrentRuns: 4,
    });
    const byoPq = drizzlePriorityQueuePort(db, {
      now,
      maxGlobalConcurrentRuns: 5,
      log: (msg, fields = {}) => logs.push({ msg, fields }),
    });
    const byoDeferred = await dispatch(
      {
        multiTenant: true,
        resolveTenant: async () => ({ allowed: true, tenantId: TENANT_BYO, status: "active" }),
        executions,
        store: drizzleDispatchStore(db, now, TENANT_BYO),
        storeForTenant: (tid) => drizzleDispatchStore(db, now, tid),
        deadLetter: async () => undefined,
        log: () => undefined,
        now,
        priorityQueue: byoPq,
      },
      makeJob({
        installationId: 8004,
        tenantId: TENANT_BYO,
        repo: "acme/byo",
        prNumber: 91,
      }),
    );
    expect(byoDeferred.action).toBe("queued");

    const byoEntries = await listQueuedPriorityEntries(
      db as unknown as Database,
      TENANT_BYO,
      now(),
    );
    expect(byoEntries).toHaveLength(1);
    expect(byoEntries[0]?.entry.prNumber).toBe(91);

    // Once global cap rises above 5, BYO admits immediately without debiting commercial units (and emits 0ms TenantQueueWaitMs).
    const byoPqHigher = drizzlePriorityQueuePort(db, {
      now,
      maxGlobalConcurrentRuns: 10,
      log: (msg, fields = {}) => logs.push({ msg, fields }),
    });
    const byoAdmitted = await dispatch(
      {
        multiTenant: true,
        resolveTenant: async () => ({ allowed: true, tenantId: TENANT_BYO, status: "active" }),
        executions,
        store: drizzleDispatchStore(db, now, TENANT_BYO),
        storeForTenant: (tid) => drizzleDispatchStore(db, now, tid),
        deadLetter: async () => undefined,
        log: () => undefined,
        now,
        priorityQueue: byoPqHigher,
      },
      makeJob({
        installationId: 8004,
        tenantId: TENANT_BYO,
        repo: "acme/byo",
        prNumber: 92,
      }),
    );
    expect(byoAdmitted.action).toBe("started");

    // 1. All ACTIVE_TENANT_STATUSES ("active" + "trial") tenants count toward countGlobalActiveRuns,
    //    even if a tenant has no githubInstallationId and wouldn't be returned by listActiveInstallationTenants.
    const TENANT_TRIAL_NO_INSTALL = "55555555-5555-4555-8555-555555555555";
    await (db as unknown as Database).insert(tenants).values({
      id: TENANT_TRIAL_NO_INSTALL,
      login: "acme-trial-no-install",
      accountType: "Organization",
      plan: "trial",
      status: "trial",
    });
    const beforeTrial = await countGlobalActiveRuns(db as unknown as Database, now());
    await withTenant(db as unknown as Database, TENANT_TRIAL_NO_INSTALL, async (tx) => {
      await tx.insert(dispatchedExecutions).values({
        tenantId: TENANT_TRIAL_NO_INSTALL,
        executionArn: "arn:aws:states:us-east-1:123:exec:trial-1",
        repo: "acme/trial",
        number: 1,
        headSha: "f".repeat(40),
        eventAt: now(),
      });
    });
    expect(await countGlobalActiveRuns(db as unknown as Database, now())).toBe(beforeTrial + 1);

    // 2. When a tenant's head queued entry returns started: false (already running in SFN),
    //    refreshAndDrainAllTenants skips that duplicate and still dispatches its next queued PR in the same tick.
    const TENANT_DUP = "66666666-6666-4666-8666-666666666666";
    await (db as unknown as Database).insert(tenants).values({
      id: TENANT_DUP,
      githubInstallationId: 8006,
      login: "acme-dup",
      accountType: "Organization",
      plan: "pro",
      status: "active",
    });
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_DUP,
      now: now(),
      monthlyUnitsLimit: 50,
      burstBucketCapacity: 10,
      burstBucketAvailable: 0,
      maxConcurrentRuns: 5,
    });
    const dupPq = drizzlePriorityQueuePort(db, {
      now,
      maxGlobalConcurrentRuns: 50,
    });
    const dupDeps: DispatchDeps = {
      multiTenant: true,
      resolveTenant: async () => ({ allowed: true, tenantId: TENANT_DUP, status: "active" }),
      executions,
      store: drizzleDispatchStore(db, now, TENANT_DUP),
      storeForTenant: (tid) => drizzleDispatchStore(db, now, tid),
      deadLetter: async () => undefined,
      log: () => undefined,
      now,
      priorityQueue: dupPq,
    };
    const dupHeadJob = makeJob({
      installationId: 8006,
      tenantId: TENANT_DUP,
      repo: "acme/dup",
      prNumber: 201,
      headSha: "1".repeat(40),
      deliveryId: "del-dup-201",
    });
    const validNextJob = makeJob({
      installationId: 8006,
      tenantId: TENANT_DUP,
      repo: "acme/dup",
      prNumber: 202,
      headSha: "2".repeat(40),
      deliveryId: "del-dup-202",
    });
    expect((await dispatch(dupDeps, dupHeadJob)).action).toBe("queued");
    clockMs += 1000;
    expect((await dispatch(dupDeps, validNextJob)).action).toBe("queued");

    // Force executions.start to return { started: false } specifically for pr #201 (already running).
    const dupExecutions = {
      ...executions,
      async start(name: string, input: unknown) {
        if ((input as { prNumber?: number }).prNumber === 201) {
          return { started: false };
        }
        return executions.start(name, input);
      },
      async status(arn: string) {
        if (arn.includes("-201-")) return "RUNNING";
        return executions.status(arn);
      },
    };
    await upsertTenantPoolAllowance(db as unknown as Database, {
      tenantId: TENANT_DUP,
      now: now(),
      monthlyUnitsLimit: 50,
      burstBucketCapacity: 10,
      burstBucketAvailable: 10,
      maxConcurrentRuns: 5,
    });
    const dupDrained = await refreshAndDrainAllTenants(
      {
        db,
        executions: dupExecutions,
        storeForTenant: (tid) => drizzleDispatchStore(db, now, tid),
        posterForInstallation: async () => poster,
        now,
        maxGlobalConcurrentRuns: 50,
        log: () => undefined,
      },
      TENANT_DUP,
    );
    expect(dupDrained).toMatchObject({ drained: 1, errors: 0, queueDepth: 0 });
    expect(
      started.some(
        (s) => s.tenantOrRepo === "acme/dup" && (s.input as { prNumber: number }).prNumber === 202,
      ),
    ).toBe(true);
  });
});
