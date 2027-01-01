import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_FOLDER, runMigrations } from "./migrate.js";
import { updateTenantSpendLimits } from "./org-settings.js";
import {
  cancelQueuedReviewsForPr,
  classifyPriorityLane,
  countGlobalActiveRuns,
  drainPriorityQueue,
  enqueuePriorityReview,
  hasPendingPriorityQueueWork,
  isWorkingDayUtc,
  listQueuedForPr,
  listQueuedPriorityEntries,
  releasePoolUnits,
  settleExecutionPoolReservation,
  settleExecutionPoolReservationDetailedInTx,
  settlePoolUnits,
  tryAcquirePoolDispatchSlot,
  upsertTenantPoolAllowance,
} from "./pooled-queue.js";
import {
  dispatchedExecutions,
  priorityReviewQueue,
  pullRequests,
  reviewRuns,
  tenantByoCredentials,
  tenantPoolAllowances,
  tenants,
} from "./schema.js";
import { withTenant } from "./tenant.js";
import type { Database } from "./usage.js";

const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

function onError(error: Error & { code?: string }): void {
  if (error.code === "57P01") return;
  throw error;
}

describe.skipIf(adminUrl === undefined)(
  "Pooled allowance, working-day burst bucket, and 4-lane priority queue (NIC-1565)",
  () => {
    const suffix = randomBytes(4).toString("hex");
    const database = `lgtmoose_pool_${suffix}`;
    let adminPool: pg.Pool;
    let pool: pg.Pool;
    let db: Database;

    const TENANT_1 = "11111111-1111-4111-8111-111111111111";
    const TENANT_2 = "22222222-2222-4222-8222-222222222222";
    const TENANT_3 = "33333333-3333-4333-8333-333333333333";

    beforeAll(async () => {
      const admin = new pg.Client({ connectionString: adminUrl });
      admin.on("error", onError);
      await admin.connect();
      try {
        await admin.query(`create database ${database}`);
      } finally {
        await admin.end();
      }
      const parsed = new URL(adminUrl ?? "");
      parsed.pathname = `/${database}`;
      const dbUrl = parsed.toString();

      adminPool = new pg.Pool({ connectionString: dbUrl, max: 4 });
      adminPool.on("error", onError);
      await adminPool.query("create extension if not exists vector");
      await runMigrations({ connectionString: dbUrl, migrationsFolder: MIGRATIONS_FOLDER });

      pool = new pg.Pool({ connectionString: dbUrl, max: 16 });
      pool.on("error", onError);
      db = drizzle({ client: pool }) as unknown as Database;

      await db.insert(tenants).values([
        {
          id: TENANT_1,
          githubInstallationId: 1001,
          login: "acme-race",
          accountType: "Organization",
          plan: "pro",
        },
        {
          id: TENANT_2,
          githubInstallationId: 1002,
          login: "acme-burst",
          accountType: "Organization",
          plan: "pro",
        },
        {
          id: TENANT_3,
          githubInstallationId: 1003,
          login: "acme-queue",
          accountType: "Organization",
          plan: "pro",
        },
      ]);
    }, 60_000);

    afterAll(async () => {
      await Promise.all([pool?.end(), adminPool?.end()]);
      const admin = new pg.Client({ connectionString: adminUrl });
      admin.on("error", onError);
      await admin.connect();
      try {
        await admin.query(`drop database if exists ${database} with (force)`);
      } finally {
        await admin.end();
      }
    });

    it("never overspends or races when 12 concurrent dispatchers contend for a burst cap of 4", async () => {
      // Friday 2026-12-11T14:00:00Z (working day)
      const now = new Date("2026-12-11T14:00:00Z");
      await upsertTenantPoolAllowance(db, {
        tenantId: TENANT_1,
        now,
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 4,
        burstBucketAvailable: 4,
        maxConcurrentRuns: 12,
      });

      const results = await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          tryAcquirePoolDispatchSlot(db, {
            tenantId: TENANT_1,
            repo: "acme/app",
            actor: `dev-${idx}`,
            units: 1,
            now,
          }),
        ),
      );

      const granted = results.filter((r) => r.acquired);
      const deferred = results.filter((r) => !r.acquired);
      expect(granted).toHaveLength(4);
      expect(deferred).toHaveLength(8);
      for (const d of deferred) {
        expect(d.acquired).toBe(false);
        if (!d.acquired) expect(d.reason).toBe("burst_exhausted");
      }

      const [row] = await withTenant(db, TENANT_1, (tx) =>
        tx
          .select()
          .from(tenantPoolAllowances)
          .where(
            and(
              eq(tenantPoolAllowances.tenantId, TENANT_1),
              eq(tenantPoolAllowances.billingPeriod, "2026-12"),
            ),
          ),
      );
      expect(Number(row?.monthlyUnitsReserved)).toBe(4);
      expect(Number(row?.burstBucketAvailable)).toBe(0);

      // Settling 1 run with actualUnits = 0.25 refunds 0.75 burst units cleanly, and releasing 1 refunds 1.0.
      await settlePoolUnits(db, { tenantId: TENANT_1, reservedUnits: 1, actualUnits: 0.25, now });
      await releasePoolUnits(db, { tenantId: TENANT_1, reservedUnits: 1, now });

      const retry = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_1,
        repo: "acme/app",
        actor: "dev-retry",
        units: 1.5,
        now,
      });
      expect(retry.acquired).toBe(true);
    });

    it("gives a month's new pool row the limits an owner saves at the same moment (NIC-2724)", async () => {
      const now = new Date("2027-03-01T09:00:00Z");
      const acquire = () =>
        tryAcquirePoolDispatchSlot(db, {
          tenantId: TENANT_1,
          repo: "acme/app",
          actor: "dev",
          units: 1,
          now,
        });
      await updateTenantSpendLimits(db, TENANT_1, { overageEnabled: true, overageCapUsd: 20 }, now);
      // The save has written its limits, but not committed them yet.
      const save = await adminPool.connect();
      try {
        await save.query("begin");
        await save.query(
          `update tenants set limits = limits || '{"overageEnabled": false, "overageCapUsd": 5}' where id = $1`,
          [TENANT_1],
        );
        let done = false;
        const first = acquire().finally(() => (done = true));
        // The month's first review waits for it, or has gone on without it.
        await vi.waitFor(async () => {
          const { rows } = await adminPool.query(
            "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
          );
          expect(done || rows.length > 0).toBe(true);
        });
        await save.query("commit");
        const result = await first;
        expect(result.snapshot).toMatchObject({ overageEnabled: false, overageUnitsCap: 20 });
      } finally {
        save.release();
      }

      // One review's locks don't hold up the next one's read of the limits.
      const reader = await adminPool.connect();
      try {
        await reader.query("begin");
        await reader.query("select 1 from tenants where id = $1 for share", [TENANT_1]);
        expect((await acquire()).acquired).toBe(true);
      } finally {
        await reader.query("rollback");
        reader.release();
      }
    });

    it("refills burst capacity only on working days (Mon-Fri UTC) and enforces fair per-repo/per-person daily sub-limits", async () => {
      const friday = new Date("2026-12-11T16:00:00Z"); // Friday
      const saturday = new Date("2026-12-12T16:00:00Z"); // Saturday
      const monday = new Date("2026-12-14T09:00:00Z"); // Monday
      expect(isWorkingDayUtc(friday)).toBe(true);
      expect(isWorkingDayUtc(saturday)).toBe(false);
      expect(isWorkingDayUtc(monday)).toBe(true);

      await upsertTenantPoolAllowance(db, {
        tenantId: TENANT_2,
        now: friday,
        monthlyUnitsLimit: 20,
        burstBucketCapacity: 5,
        burstBucketAvailable: 3,
        maxConcurrentRuns: 4,
        perRepoDailyLimit: 2,
        perPersonDailyLimit: 1.5,
      });

      // Alice uses 1.5 on acme/repo-a -> reaches Alice's 1.5 daily limit; next from Alice hits person_daily_limit.
      const r1 = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_2,
        repo: "acme/repo-a",
        actor: "alice",
        units: 1.5,
        now: friday,
      });
      expect(r1.acquired).toBe(true);

      const rAliceCap = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_2,
        repo: "acme/repo-b",
        actor: "alice",
        units: 1,
        now: friday,
      });
      expect(rAliceCap).toMatchObject({ acquired: false, reason: "person_daily_limit" });

      // Bob on acme/repo-a takes 0.5 (repo-a now 2.0/2.0), then Carol on acme/repo-a hits repo_daily_limit.
      const rBob = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_2,
        repo: "acme/repo-a",
        actor: "bob",
        units: 0.5,
        now: friday,
      });
      expect(rBob.acquired).toBe(true);

      const rRepoCap = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_2,
        repo: "acme/repo-a",
        actor: "carol",
        units: 1,
        now: friday,
      });
      expect(rRepoCap).toMatchObject({ acquired: false, reason: "repo_daily_limit" });

      // Carol takes the remaining 1.0 burst unit on acme/repo-b -> burst is now 0.
      const rCarol = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_2,
        repo: "acme/repo-b",
        actor: "carol",
        units: 1,
        now: friday,
      });
      expect(rCarol.acquired).toBe(true);

      // Saturday: burst bucket stays 0 (no weekend refill!).
      const satBlocked = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_2,
        repo: "acme/repo-c",
        actor: "dave",
        units: 1,
        now: saturday,
      });
      expect(satBlocked).toMatchObject({ acquired: false, reason: "burst_exhausted" });

      // Monday: working-day refill restores burstBucketAvailable up to burstBucketCapacity (5).
      const monRefilled = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_2,
        repo: "acme/repo-c",
        actor: "dave",
        units: 1,
        now: monday,
      });
      expect(monRefilled.acquired).toBe(true);
      if (monRefilled.acquired) {
        expect(monRefilled.snapshot.burstBucketAvailable).toBe(4);
      }
    });

    it("enqueues across 4 strict lanes, computes positions/ETAs, drains lane-FIFO fairly, and cancels superseded heads", async () => {
      const now = new Date("2026-12-11T15:00:00Z");
      await upsertTenantPoolAllowance(db, {
        tenantId: TENANT_3,
        now,
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 0, // force into queue first
        burstBucketAvailable: 0,
        maxConcurrentRuns: 2,
        perRepoDailyLimit: 5,
      });

      expect(
        classifyPriorityLane({
          kind: "pr_updated",
          requested: "review",
          actor: "human",
          hasInitialReview: true,
        }),
      ).toBe(1);
      expect(
        classifyPriorityLane({ kind: "pr_opened", actor: "human", hasInitialReview: false }),
      ).toBe(2);
      expect(
        classifyPriorityLane({ kind: "pr_updated", actor: "human", hasInitialReview: true }),
      ).toBe(3);
      expect(
        classifyPriorityLane({
          kind: "pr_opened",
          requested: "review",
          actor: "dependabot[bot]",
          botActor: true,
          hasInitialReview: false,
        }),
      ).toBe(4);
      // A listed bot's push (NIC-2117), alone and carrying a person's command.
      const push = { kind: "pr_updated", botActor: true, hasInitialReview: true };
      expect(classifyPriorityLane({ ...push, actor: "some-app" })).toBe(4);
      expect(classifyPriorityLane({ ...push, actor: "human", requested: "review" })).toBe(1);

      // Enqueue out of priority order: Lane 4 bot -> Lane 3 re-review -> Lane 2 first #1 -> Lane 2 first #2 -> Lane 1 command.
      await enqueuePriorityReview(db, {
        tenantId: TENANT_3,
        installationId: 1003,
        repo: "acme/app",
        prNumber: 10,
        headSha: "1".repeat(40),
        actor: "dependabot[bot]",
        botActor: true,
        deliveryId: "d-bot",
        lane: 4,
        estimatedUnits: 1,
        jobPayload: { deliveryId: "d-bot" },
        reason: "burst_exhausted",
        now,
      });
      await enqueuePriorityReview(db, {
        tenantId: TENANT_3,
        installationId: 1003,
        repo: "acme/app",
        prNumber: 11,
        headSha: "2".repeat(40),
        actor: "alice",
        deliveryId: "d-rereview",
        lane: 3,
        estimatedUnits: 1,
        jobPayload: { deliveryId: "d-rereview" },
        reason: "burst_exhausted",
        now: new Date(now.getTime() + 1000),
      });
      await enqueuePriorityReview(db, {
        tenantId: TENANT_3,
        installationId: 1003,
        repo: "acme/app",
        prNumber: 12,
        headSha: "3".repeat(40),
        actor: "bob",
        deliveryId: "d-first-1",
        lane: 2,
        estimatedUnits: 1,
        jobPayload: { deliveryId: "d-first-1" },
        reason: "burst_exhausted",
        now: new Date(now.getTime() + 2000),
      });
      await enqueuePriorityReview(db, {
        tenantId: TENANT_3,
        installationId: 1003,
        repo: "acme/app",
        prNumber: 13,
        headSha: "4".repeat(40),
        actor: "carol",
        deliveryId: "d-first-2",
        lane: 2,
        estimatedUnits: 1,
        jobPayload: { deliveryId: "d-first-2" },
        reason: "burst_exhausted",
        now: new Date(now.getTime() + 3000),
      });
      const cmdQueued = await enqueuePriorityReview(db, {
        tenantId: TENANT_3,
        installationId: 1003,
        repo: "acme/app",
        prNumber: 14,
        headSha: "5".repeat(40),
        actor: "lead",
        deliveryId: "d-cmd",
        lane: 1,
        estimatedUnits: 0.1,
        jobPayload: { deliveryId: "d-cmd" },
        reason: "burst_exhausted",
        now: new Date(now.getTime() + 4000),
      });
      expect(cmdQueued.queued.position).toBe(1);
      expect(cmdQueued.queued.queueLength).toBe(5);

      // Newer push on PR #11 supersedes older headSha in queue.
      const pushed = await enqueuePriorityReview(db, {
        tenantId: TENANT_3,
        installationId: 1003,
        repo: "acme/app",
        prNumber: 11,
        headSha: "6".repeat(40),
        actor: "alice",
        deliveryId: "d-rereview-2",
        lane: 3,
        estimatedUnits: 1,
        jobPayload: { deliveryId: "d-rereview-2" },
        now: new Date(now.getTime() + 5000),
      });
      expect(pushed.superseded.map((s) => s.deliveryId)).toEqual(["d-rereview"]);

      const listed = await listQueuedPriorityEntries(db, TENANT_3, now);
      expect(listed.map((i) => `${i.position}:${i.entry.lane}:${i.entry.deliveryId}`)).toEqual([
        "1:1:d-cmd",
        "2:2:d-first-1",
        "3:2:d-first-2",
        "4:3:d-rereview-2",
        "5:4:d-bot",
      ]);

      // Refill burst and drain 3 items -> strict order Lane 1 -> Lane 2 #1 -> Lane 2 #2.
      await upsertTenantPoolAllowance(db, {
        tenantId: TENANT_3,
        now,
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 10,
        burstBucketAvailable: 10,
        maxConcurrentRuns: 4,
      });
      const drained = await drainPriorityQueue(db, { tenantId: TENANT_3, limit: 3, now });
      expect(drained.dispatched.map((d) => d.entry.deliveryId)).toEqual([
        "d-cmd",
        "d-first-1",
        "d-first-2",
      ]);
      expect(drained.remaining.map((r) => r.entry.deliveryId)).toEqual(["d-rereview-2", "d-bot"]);

      // Closing PR #10 cancels its queued bot entry cleanly.
      const canceled = await cancelQueuedReviewsForPr(db, {
        tenantId: TENANT_3,
        repo: "acme/app",
        prNumber: 10,
        reason: "pull_request_closed",
        now,
      });
      expect(canceled.map((c) => c.deliveryId)).toEqual(["d-bot"]);
    });

    it("settles execution pool reservations idempotently under concurrency and cancels stale lower-lane same-head queue rows on escalation", async () => {
      const now = new Date("2026-12-11T17:00:00Z");
      await upsertTenantPoolAllowance(db, {
        tenantId: TENANT_1,
        now,
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 10,
        burstBucketAvailable: 10,
        maxConcurrentRuns: 4,
      });
      // Reset TENANT_1 used/reserved baseline by reading exact before values after acquiring 1 slot.
      const slot = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_1,
        repo: "acme/settle",
        actor: "alice",
        units: 1,
        now,
      });
      expect(slot.acquired).toBe(true);
      const beforeReserved = slot.acquired ? slot.snapshot.monthlyUnitsReserved : 0;
      const beforeUsed = slot.acquired ? slot.snapshot.monthlyUnitsUsed : 0;
      const beforeBurst = slot.acquired ? slot.snapshot.burstBucketAvailable : 0;

      const execArn = "arn:aws:states:us-east-1:123:execution:review:idempotent-1";
      await withTenant(db, TENANT_1, async (tx) => {
        await tx.insert(dispatchedExecutions).values({
          tenantId: TENANT_1,
          executionArn: execArn,
          repo: "acme/settle",
          number: 77,
          headSha: "7".repeat(40),
          eventAt: now,
          poolReservedUnits: "1.0000",
          poolBillingPeriod: "2026-12",
        });
      });

      // Simulate concurrent post retries settling 0.35 actual units: ONLY ONE succeeds, settling 0.35 & refunding 0.65.
      const settled = await Promise.all([
        settleExecutionPoolReservation(db, {
          tenantId: TENANT_1,
          executionArn: execArn,
          actualUnits: 0.35,
          now,
        }),
        settleExecutionPoolReservation(db, {
          tenantId: TENANT_1,
          executionArn: execArn,
          actualUnits: 0.35,
          now,
        }),
        settleExecutionPoolReservation(db, {
          tenantId: TENANT_1,
          executionArn: execArn,
          actualUnits: 0.35,
          now,
        }),
      ]);
      expect(settled.filter(Boolean)).toHaveLength(1);
      expect(
        await settleExecutionPoolReservation(db, {
          tenantId: TENANT_1,
          executionArn: execArn,
          actualUnits: 0,
          now,
        }),
      ).toBe(false);

      const [allowanceRow] = await withTenant(db, TENANT_1, (tx) =>
        tx
          .select()
          .from(tenantPoolAllowances)
          .where(
            and(
              eq(tenantPoolAllowances.tenantId, TENANT_1),
              eq(tenantPoolAllowances.billingPeriod, "2026-12"),
            ),
          ),
      );
      expect(Number(allowanceRow?.monthlyUnitsReserved)).toBeCloseTo(beforeReserved - 1, 4);
      expect(Number(allowanceRow?.monthlyUnitsUsed)).toBeCloseTo(beforeUsed + 0.35, 4);
      expect(Number(allowanceRow?.burstBucketAvailable)).toBeCloseTo(beforeBurst + 0.65, 4);

      // Same-head escalation: Lane 2 queued for S1 -> Lane 1 command arrives for same S1 -> Lane 2 row canceled cleanly.
      const sameSha = "8".repeat(40);
      await enqueuePriorityReview(db, {
        tenantId: TENANT_1,
        installationId: 1001,
        repo: "acme/settle",
        prNumber: 88,
        headSha: sameSha,
        actor: "alice",
        deliveryId: "d-lane2",
        lane: 2,
        estimatedUnits: 1,
        jobPayload: { deliveryId: "d-lane2" },
        now,
      });
      const escalated = await enqueuePriorityReview(db, {
        tenantId: TENANT_1,
        installationId: 1001,
        repo: "acme/settle",
        prNumber: 88,
        headSha: sameSha,
        actor: "alice",
        deliveryId: "d-lane1",
        lane: 1,
        estimatedUnits: 1,
        jobPayload: { deliveryId: "d-lane1" },
        now: new Date(now.getTime() + 1000),
      });
      expect(escalated.superseded.map((s) => `${s.lane}:${s.deliveryId}`)).toEqual(["2:d-lane2"]);
      expect(await hasPendingPriorityQueueWork(db, TENANT_1)).toBe(true);
      const queuedList = await listQueuedPriorityEntries(db, TENANT_1, now);
      expect(queuedList.map((q) => `${q.entry.lane}:${q.entry.deliveryId}`)).toEqual(["1:d-lane1"]);
    });

    it("frees the slot of an execution that settled without a run, once, and counts a run that starts after (NIC-2092)", async () => {
      const now = new Date("2026-12-11T17:30:00Z");
      const limits = {
        now,
        monthlyUnitsLimit: 50,
        burstBucketCapacity: 10,
        burstBucketAvailable: 10,
        maxConcurrentRuns: 1,
      };
      const tenantIds = [
        "44444444-4444-4444-8444-444444444444",
        "55555555-5555-4555-8555-555555555555",
      ];
      const [mine, other] = tenantIds as [string, string];
      await db.insert(tenants).values(
        tenantIds.map((id, i) => ({
          id,
          githubInstallationId: 1010 + i,
          login: `acme-early-${i}`,
          accountType: "Organization" as const,
          plan: "pro" as const,
        })),
      );
      const take = (tenantId: string) =>
        tryAcquirePoolDispatchSlot(db, { tenantId, repo: "acme/a", actor: "alice", units: 1, now });
      for (const tenantId of tenantIds) {
        await upsertTenantPoolAllowance(db, { tenantId, ...limits });
        expect((await take(tenantId)).acquired).toBe(true);
        await withTenant(db, tenantId, (tx) =>
          tx.insert(dispatchedExecutions).values({
            tenantId,
            executionArn: `arn:early:${tenantId}`,
            repo: "acme/a",
            number: 1,
            headSha: "1".repeat(40),
            eventAt: now,
            createdAt: now,
            poolReservedUnits: "1.0000",
            poolBillingPeriod: "2026-12",
          }),
        );
        expect(await take(tenantId)).toMatchObject({ reason: "concurrency_full" });
      }

      const executionArn = `arn:early:${mine}`;
      const settled = await Promise.all(
        Array.from({ length: 8 }, () =>
          settleExecutionPoolReservation(db, { tenantId: mine, executionArn, actualUnits: 0, now }),
        ),
      );
      expect(settled.filter(Boolean)).toHaveLength(1);
      expect(await countGlobalActiveRuns(db, now, [mine])).toBe(0);
      expect(await countGlobalActiveRuns(db, now, [other])).toBe(1);
      expect(await take(mine)).toMatchObject({
        acquired: true,
        snapshot: { monthlyUnitsReserved: 1, burstBucketAvailable: 9 },
      });
      expect(await take(other)).toMatchObject({ reason: "concurrency_full" });

      // A run recorded after all counts by its status.
      await withTenant(db, mine, async (tx) => {
        const [pull] = await tx
          .insert(pullRequests)
          .values({
            tenantId: mine,
            installationId: 1010,
            repo: "acme/a",
            number: 1,
            author: "alice",
            headSha: "1".repeat(40),
            baseSha: "0".repeat(40),
          })
          .returning({ id: pullRequests.id });
        await tx.insert(reviewRuns).values({
          tenantId: mine,
          pullRequestId: pull!.id,
          headSha: "1".repeat(40),
          kind: "first",
          status: "running",
          executionArn,
        });
      });
      expect(await countGlobalActiveRuns(db, now, [mine])).toBe(1);
    });

    it("enforces opt-in overage metering with hard monthly caps under concurrency, refunds once, and bypasses pool limits for active BYO tenants (NIC-1571, NIC-1083)", async () => {
      const now = new Date("2027-01-11T14:00:00Z"); // Monday in 2027-01

      // Default overageEnabled = false -> burst/monthly exhaustion queues without charging overage.
      await upsertTenantPoolAllowance(db, {
        tenantId: TENANT_2,
        billingPeriod: "2027-01",
        now,
        monthlyUnitsLimit: 2,
        burstBucketCapacity: 2,
        burstBucketAvailable: 2,
        maxConcurrentRuns: 10,
      });
      const firstOff = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_2,
        repo: "acme/off",
        actor: "alice",
        units: 2,
        now,
      });
      expect(firstOff).toMatchObject({
        acquired: true,
        reservedUnits: 2,
        overageReservedUnits: 0,
      });
      const refusedOff = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_2,
        repo: "acme/off",
        actor: "alice",
        units: 1,
        now,
      });
      expect(refusedOff).toMatchObject({ acquired: false, reason: "monthly_exhausted" });

      // Opt-in overageEnabled = true with hard cap $1.50 (= 6.0 units at $0.25/unit) + 2 remaining included units.
      // 12 concurrent requests for 1 unit each => strictly 2 included + 6 overage = 8 granted; 4 stopped at overage_cap_reached!
      await upsertTenantPoolAllowance(db, {
        tenantId: TENANT_1,
        billingPeriod: "2027-01",
        now,
        monthlyUnitsLimit: 2,
        burstBucketCapacity: 2,
        burstBucketAvailable: 2,
        maxConcurrentRuns: 15,
        overageEnabled: true,
        overageCapUsd: 1.5,
      });
      const concurrent = await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          tryAcquirePoolDispatchSlot(db, {
            tenantId: TENANT_1,
            repo: "acme/overage",
            actor: `dev-${idx}`,
            units: 1,
            now,
          }),
        ),
      );
      const granted = concurrent.filter((r) => r.acquired);
      const deferred = concurrent.filter((r) => !r.acquired);
      expect(granted).toHaveLength(8);
      expect(deferred).toHaveLength(4);
      for (const item of deferred) {
        if (!item.acquired) expect(item.reason).toBe("overage_cap_reached");
      }

      const [beforeSettle] = await withTenant(db, TENANT_1, (tx) =>
        tx
          .select()
          .from(tenantPoolAllowances)
          .where(
            and(
              eq(tenantPoolAllowances.tenantId, TENANT_1),
              eq(tenantPoolAllowances.billingPeriod, "2027-01"),
            ),
          ),
      );
      expect(Number(beforeSettle?.monthlyUnitsReserved)).toBe(2);
      expect(Number(beforeSettle?.overageUnitsReserved)).toBe(6);

      // Pure overage execution settlement (poolReservedUnits = 0, poolOverageUnits = 1) is single-claim & refunds unused overage.
      const ovArn = "arn:aws:states:us-east-1:123:exec:overage-once";
      await withTenant(db, TENANT_1, async (tx) => {
        await tx.insert(dispatchedExecutions).values({
          tenantId: TENANT_1,
          executionArn: ovArn,
          repo: "acme/overage",
          number: 101,
          headSha: "e".repeat(40),
          eventAt: now,
          poolReservedUnits: "0.0000",
          poolOverageUnits: "1.0000",
          poolBillingPeriod: "2027-01",
        });
      });

      const settleCalls = await Promise.all([
        withTenant(db, TENANT_1, (tx) =>
          settleExecutionPoolReservationDetailedInTx(tx, {
            tenantId: TENANT_1,
            executionArn: ovArn,
            actualUnits: 0.4,
            now,
          }),
        ),
        withTenant(db, TENANT_1, (tx) =>
          settleExecutionPoolReservationDetailedInTx(tx, {
            tenantId: TENANT_1,
            executionArn: ovArn,
            actualUnits: 0.4,
            now,
          }),
        ),
      ]);
      expect(settleCalls.filter((r) => r.settled)).toEqual([
        {
          settled: true,
          executionArn: ovArn,
          billingPeriod: "2027-01",
          poolUnits: 0,
          overageUnits: 0.4,
        },
      ]);

      const [afterSettle] = await withTenant(db, TENANT_1, (tx) =>
        tx
          .select()
          .from(tenantPoolAllowances)
          .where(
            and(
              eq(tenantPoolAllowances.tenantId, TENANT_1),
              eq(tenantPoolAllowances.billingPeriod, "2027-01"),
            ),
          ),
      );
      expect(Number(afterSettle?.overageUnitsUsed)).toBeCloseTo(0.4, 4);
      expect(Number(afterSettle?.overageUnitsReserved)).toBeCloseTo(5, 4);

      // Active BYO credential bypasses exhausted monthly/burst/overage limits while still enforcing concurrency.
      await upsertTenantPoolAllowance(db, {
        tenantId: TENANT_3,
        billingPeriod: "2027-01",
        now,
        monthlyUnitsLimit: 0,
        burstBucketCapacity: 0,
        burstBucketAvailable: 0,
        maxConcurrentRuns: 2,
        overageEnabled: false,
      });
      await withTenant(db, TENANT_3, async (tx) => {
        await tx.insert(tenantByoCredentials).values({
          tenantId: TENANT_3,
          kind: "anthropic_api_key",
          secretName: `lgtmoose/tenant/${TENANT_3}/byo/key`,
          fingerprint: "sk-ant-...byo1",
          status: "active",
        });
      });

      const byoAdmitted = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_3,
        repo: "acme/byo",
        actor: "alice",
        units: 1,
        now,
        activeRunsOverride: 1,
      });
      expect(byoAdmitted).toMatchObject({
        acquired: true,
        reservedUnits: 0,
        overageReservedUnits: 0,
        byoBypass: true,
      });

      const byoConcurrencyFull = await tryAcquirePoolDispatchSlot(db, {
        tenantId: TENANT_3,
        repo: "acme/byo",
        actor: "alice",
        units: 1,
        now,
        activeRunsOverride: 2,
      });
      expect(byoConcurrencyFull).toMatchObject({
        acquired: false,
        reason: "concurrency_full",
      });
    });

    describe("a queued command and a job that carries none (NIC-2122)", () => {
      const now = new Date("2026-12-11T19:00:00Z");
      const headSha = "9".repeat(40);
      const full = { requested: "full_review" };
      const verify = { requested: "review", claimsOnly: true, verifySettled: true };
      const again = { requested: "review", claimsOnly: true };
      const override = { ...again, overrideDecision: true };
      let prNumber = 500;
      beforeEach(() => {
        prNumber += 1;
      });

      const enqueue = (deliveryId: string, payload: Record<string, unknown>, more = {}) =>
        enqueuePriorityReview(db, {
          tenantId: TENANT_2,
          installationId: 1002,
          repo: "Acme/App",
          prNumber,
          headSha,
          actor: "alice",
          deliveryId,
          lane: 1,
          estimatedUnits: 1,
          jobPayload: { ...payload, deliveryId },
          now,
          ...more,
        });
      const queued = async () =>
        (await listQueuedPriorityEntries(db, TENANT_2, now))
          .filter(({ entry }) => entry.prNumber === prNumber)
          .map(({ entry }) => [entry.deliveryId, entry.jobPayload.deliveryId]);

      it.each([
        ["a verify result", verify],
        ["an override", override],
        ["a review that only decides again", again],
        ["replies", { requested: "replies" }],
        ["replies beside a run", { requested: "replies", conversationOnly: true }],
      ])("keeps the full review when %s arrives", async (_, payload) => {
        const first = await enqueue("full", full);
        const second = await enqueue("later", payload, {
          conversationOnly: "conversationOnly" in payload,
        });
        expect(second.queued.entry.id).toBe(first.queued.entry.id);
        expect(second.superseded).toEqual([]);
        expect(await queued()).toEqual([["full", "full"]]);
      });

      it("still lets a command replace a decision, a decision another, and a new head a command", async () => {
        await enqueue("verify", verify);
        await enqueue("again", again);
        expect(await queued()).toEqual([["again", "again"]]);
        await enqueue("full", full);
        expect(await queued()).toEqual([["full", "full"]]);
        await enqueue("full-2", full);
        expect(await queued()).toEqual([["full-2", "full-2"]]);
        await enqueue("push", {}, { headSha: "a".repeat(40), lane: 3 });
        expect(await queued()).toEqual([["push", "push"]]);
      });

      // What does least first (NIC-2124).
      const ranked = [
        ["replies", { requested: "replies" }],
        ["override", override],
        ["decision", verify],
        ["review", { requested: "review" }],
        ["full", full],
      ] as const;
      it("keeps a full review over one that may read only what an earlier one missed (NIC-2568)", async () => {
        const rest = { ...full, restOnly: true };
        await enqueue("full", full);
        await enqueue("rest", rest);
        expect(await queued()).toEqual([["full", "full"]]);
        prNumber += 1;
        await enqueue("rest", rest);
        await enqueue("decision", verify);
        expect(await queued()).toEqual([["rest", "rest"]]);
        await enqueue("full", full);
        expect(await queued()).toEqual([["full", "full"]]);
        prNumber += 1;
        await enqueue("gate", { ...rest, fullForApproval: true });
        await enqueue("rest", rest);
        expect(await queued()).toEqual([["gate", "gate"]]);
      });

      it("keeps the entry that does more, and replaces one that does less, actor and all", async () => {
        for (const [index, [stronger, payload]] of ranked.entries()) {
          for (const [weaker, less] of ranked.slice(0, index)) {
            prNumber += 1;
            await enqueue(stronger, payload);
            await enqueue(weaker, less);
            expect(await queued()).toEqual([[stronger, stronger]]);
            prNumber += 1;
            await enqueue(weaker, less, { actor: "some[bot]", botActor: true });
            const { queued: last } = await enqueue(stronger, payload, { actor: "bob" });
            expect(last.entry).toMatchObject({
              actor: "bob",
              botActor: false,
              deliveryId: stronger,
            });
          }
        }
      });

      it("leaves a decision in a lower lane, a bot's PR's say, when replies arrive", async () => {
        await enqueue("decision", verify, { lane: 4, actor: "some[bot]" });
        await enqueue("replies", { requested: "replies" });
        expect(await queued()).toEqual([
          ["replies", "replies"],
          ["decision", "decision"],
        ]);
      });

      it("lists one PR's queued entries, in its tenant only", async () => {
        const at = { repo: "ACME/app", prNumber };
        await enqueue("full", full);
        const other = await listQueuedForPr(db, { tenantId: TENANT_1, ...at });
        expect(other).toEqual([]);
        const mine = await listQueuedForPr(db, { tenantId: TENANT_2, ...at });
        expect(mine.map((row) => row.deliveryId)).toEqual(["full"]);
        await cancelQueuedReviewsForPr(db, { tenantId: TENANT_2, ...at, reason: "closed", now });
        expect(await listQueuedForPr(db, { tenantId: TENANT_2, ...at })).toEqual([]);
      });

      it("lists entries taken since, for the head asked about only", async () => {
        const at = { tenantId: TENANT_2, repo: "ACME/app", prNumber };
        const { queued: entry } = await enqueue("full", full);
        await withTenant(db, TENANT_2, (tx) =>
          tx
            .update(priorityReviewQueue)
            .set({ status: "dispatched", dispatchedAt: now })
            .where(eq(priorityReviewQueue.id, entry.entry.id)),
        );
        const listed = async (taken?: { headSha: string; since: Date }) =>
          (await listQueuedForPr(db, { ...at, taken })).map((row) => row.deliveryId);
        expect(await listed()).toEqual([]);
        expect(await listed({ headSha, since: now })).toEqual(["full"]);
        expect(await listed({ headSha, since: new Date(now.getTime() + 1) })).toEqual([]);
        expect(await listed({ headSha: "a".repeat(40), since: now })).toEqual([]);
      });

      it("keeps a review that only decides again when a verify result starts, not when one is queued (NIC-2354)", async () => {
        const start = (job: Record<string, unknown>) =>
          cancelQueuedReviewsForPr(db, {
            tenantId: TENANT_2,
            repo: "acme/app",
            prNumber,
            reason: "superseded",
            keepStronger: { headSha, job },
            now,
          });
        await enqueue("again", again);
        expect(await start(verify)).toEqual([]);
        await enqueue("verify", verify);
        expect(await queued()).toEqual([["verify", "verify"]]);
        // Another decision nobody asked for, or a base change, still takes an entry's place.
        expect(await start(verify)).toHaveLength(1);
        await enqueue("again", again);
        expect(await start({ ...verify, baseChanged: true })).toHaveLength(1);
      });

      it("cancels all but what does more for the head with keepStronger", async () => {
        const cancel = (head: string) =>
          cancelQueuedReviewsForPr(db, {
            tenantId: TENANT_2,
            repo: "acme/app",
            prNumber,
            reason: "superseded",
            keepStronger: { headSha: head, job: override },
            now,
          });
        await enqueue("override", override);
        expect((await cancel(headSha)).map((row) => row.deliveryId)).toEqual(["override"]);
        await enqueue("again", again);
        expect(await cancel(headSha)).toEqual([]);
        await enqueue("full", full);
        expect(await cancel(headSha)).toEqual([]);
        expect((await cancel("a".repeat(40))).map((row) => row.deliveryId)).toEqual(["full"]);
      });
    });
  },
);
