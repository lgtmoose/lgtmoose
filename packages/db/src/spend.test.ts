import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureAppRole } from "./app-role.js";
import { ensureDashboardRole } from "./dashboard-role.js";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import { DEFAULT_TENANT_ID, pullRequests, reviewRuns, spendLedger, tenants } from "./schema.js";
import {
  MIN_HISTORY_BATCHES,
  STALE_RESERVATION_MS,
  paidByDayUsd,
  postgresSpend,
  spendPeriod,
  tenantMonthsUsd,
} from "./spend.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const spend = postgresSpend(db);
const NOW = new Date("2026-11-15T13:00:00Z");
/** Ledger rows need no run (bootstraps have none), so these stand alone. */
const REVIEW_RUN = "7d1f0c3e-1a2b-4c5d-8e9f-0a1b2c3d4e5f";
const OLD_RUN = "7d1f0c3e-1a2b-4c5d-8e9f-0a1b2c3d4e60";

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

/** A PR and a run of it, for the ledger's foreign key. */
async function newRun(repo: string, number: number, headSha = "a".repeat(40)) {
  const [pull] = await db
    .insert(pullRequests)
    .values({ installationId: 1, repo, number, author: "dana", headSha, baseSha: "b".repeat(40) })
    .onConflictDoUpdate({
      target: [pullRequests.tenantId, pullRequests.repo, pullRequests.number],
      set: { headSha },
    })
    .returning({ id: pullRequests.id });
  const [run] = await db
    .insert(reviewRuns)
    .values({ pullRequestId: pull?.id ?? "", headSha, kind: "first", status: "running" })
    .returning({ id: reviewRuns.id });
  return { runId: run?.id ?? "", pullRequestId: pull?.id ?? "" };
}

describe("spendPeriod", () => {
  it("is the UTC month and day", () => {
    expect(spendPeriod(new Date("2026-11-30T23:59:59Z"))).toEqual({
      month: "2026-11",
      day: "2026-11-30",
    });
    expect(spendPeriod(new Date("2026-12-01T00:00:00Z"))).toEqual({
      month: "2026-12",
      day: "2026-12-01",
    });
  });
});

describe("postgresSpend", () => {
  it("reserves, then counts the reservation for the PR, its repo and the month", async () => {
    const target = { repo: "Acme/Web", prNumber: 1 };
    const { runId } = await newRun("acme/web", 1);
    const { snapshot } = await spend.reserve(runId, target, NOW, (seen) => {
      expect(seen.prDayRuns).toBe(0);
      return { costUsd: 1.25, batches: 3 };
    });
    expect(snapshot.monthUsd).toBe(0);
    const after = await spend.snapshot({ repo: "acme/web", prNumber: 1 }, NOW);
    expect(after).toMatchObject({
      prDayRuns: 1,
      prDayUsd: 1.25,
      repoMonthUsd: 1.25,
      monthUsd: 1.25,
    });
    // Another PR in the repo: the repo and month count it, the PR's day doesn't.
    expect(await spend.snapshot({ repo: "acme/web", prNumber: 2 }, NOW)).toMatchObject({
      prDayRuns: 0,
      prDayUsd: 0,
      repoMonthUsd: 1.25,
    });
  });

  it("counts one tenant's spend on a repository, not another's on the same one (NIC-2420)", async () => {
    const target = { repo: "acme/shared", prNumber: 0 };
    const [other] = await db
      .insert(tenants)
      .values({ login: "other", accountType: "Organization", plan: "pro", status: "active" })
      .returning({ id: tenants.id });
    const others = postgresSpend(db, other?.id ?? "");
    const reserve = () => ({ costUsd: 3, batches: 1 });
    await others.reserve("00000000-0000-4000-8000-0000000024a0", target, NOW, reserve);
    expect((await others.snapshot(target, NOW)).repoMonthUsd).toBe(3);
    expect((await spend.snapshot(target, NOW)).repoMonthUsd).toBe(0);
  });

  it("records nothing when the decision dispatches no batch, and a run once", async () => {
    const target = { repo: "acme/none", prNumber: 9 };
    const { runId } = await newRun("acme/none", 9);
    await spend.reserve(runId, target, NOW, () => ({ costUsd: 0, batches: 0 }));
    await spend.reserve(runId, target, NOW, () => undefined);
    expect((await spend.snapshot(target, NOW)).prDayRuns).toBe(0);
    await spend.reserve(runId, target, NOW, () => ({ costUsd: 2, batches: 1 }));
    await spend.reserve(runId, target, NOW, () => ({ costUsd: 5, batches: 1 }));
    expect(await spend.snapshot(target, NOW)).toMatchObject({ prDayRuns: 1, prDayUsd: 5 });
  });

  it("replaces a run's reservation only until its prepare step has finished (NIC-2475)", async () => {
    const target = { repo: "acme/retried", prNumber: 13 };
    const batches = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ index, tier: "standard" }));
    const plan = (count: number) => ({
      costUsd: count,
      batches: count,
      dispatched: batches(count),
    });
    const facts = { version: 1 as const, firstShared: 1, review: [0], authorOnly: [], leftOut: [] };
    const other = await newRun("acme/retried", 13);
    await spend.reserve(other.runId, target, NOW, () => plan(1));
    /** Reserves `count` batches. Neither look at what's spent may count the run's own row. */
    const reserve = async (runId: string, count: number) => {
      const { snapshot } = await spend.reserve(runId, target, NOW, () => plan(count));
      const spent = { prDayRuns: 1, prDayUsd: 1, dayUsd: expect.any(Number), repoMonthUsd: 1 };
      expect(snapshot).toMatchObject(spent);
      expect(await spend.snapshot(target, NOW, runId)).toEqual(snapshot);
    };
    const row = async (runId: string) =>
      (await db.select().from(spendLedger).where(eq(spendLedger.runId, runId)))[0];
    const reserved = async (runId: string) => (await row(runId))?.dispatched.length;

    const { runId } = await newRun("acme/retried", 13);
    await reserve(runId, 2);
    const before = await row(runId);
    await reserve(runId, 2);
    expect(await row(runId)).toEqual(before);
    await reserve(runId, 3);
    expect(await row(runId)).toMatchObject({ costUsd: "3.0000", batches: 3 });
    // The next UTC day's caps count a retry made then.
    const tomorrow = new Date("2026-12-01T00:00:01Z");
    await spend.reserve(runId, target, tomorrow, () => plan(1));
    expect(await row(runId)).toMatchObject({ batches: 1, month: "2026-12", day: "2026-12-01" });
    await reserve(runId, 0);
    expect(await row(runId)).toBeUndefined();
    await reserve(runId, 2);
    await spend.release(runId);
    expect(await row(runId)).toBeUndefined();

    // An overlapping try took its place, or dropped it: this one's batches mustn't run.
    await expect(spend.recordFacts(runId, batches(2), facts)).rejects.toThrow("other batches");
    await reserve(runId, 1);
    await expect(spend.recordFacts(runId, batches(2), facts)).rejects.toThrow("other batches");

    // Finished, with facts, without them as a bootstrap, or with others cleared; or settled.
    const without = await newRun("acme/retried", 13);
    const cleared = await newRun("acme/retried", 13);
    const settled = await newRun("acme/retried", 13);
    const finished: [string, () => Promise<unknown>][] = [
      [runId, () => spend.recordFacts(runId, batches(2), facts)],
      [without.runId, () => spend.recordFacts(without.runId, batches(2), undefined)],
      [
        cleared.runId,
        async () => {
          await spend.recordFacts(cleared.runId, batches(2), facts);
          await spend.recordFacts(cleared.runId, batches(1), facts);
        },
      ],
      [settled.runId, () => spend.settle(settled.runId, 2)],
    ];
    for (const [id, finish] of finished) {
      await reserve(id, 2);
      await finish();
      // The verifier's batch, on a row without facts: still finished.
      await spend.extend(id, target, NOW, () => ({
        costUsd: 1,
        batches: 1,
        dispatched: [{ index: 2, tier: "deep" }],
        settleFacts: facts,
      }));
      const count = id === settled.runId ? 2 : 3;
      for (const again of [1, 5, 0]) {
        await reserve(id, again);
        expect(await reserved(id)).toBe(count);
      }
      await spend.release(id);
      expect(await row(id)).toMatchObject({ costUsd: `${count}.0000`, batches: count });
      await db.delete(spendLedger).where(eq(spendLedger.runId, id));
    }
  });

  it("lists a run as preparing only on a row this version made, until a try finishes (NIC-2486)", async () => {
    const target = { repo: "acme/preparing", prNumber: 15 };
    const plan = (count: number) => () => ({
      costUsd: count,
      batches: count,
      dispatched: Array.from({ length: count }, (_, index) => ({ index, tier: "standard" })),
    });
    const facts = { version: 1 as const, firstShared: 1, review: [0], authorOnly: [], leftOut: [] };
    const verifier = { costUsd: 1, batches: 1, dispatched: [{ index: 9, tier: "deep" }] };
    const make = async (count = 1) => {
      const { runId } = await newRun("acme/preparing", 15);
      await spend.reserve(runId, target, NOW, plan(count));
      return runId;
    };
    const listed = async (runId: string) =>
      (await spend.unsettled(new Date(Date.now() + 60_000), 1000)).find(
        (row) => row.runId === runId,
      );

    const waiting = await make();
    expect(await listed(waiting)).toMatchObject({ preparing: true, settleFacts: null });
    await spend.reserve(waiting, target, NOW, plan(2));
    expect(await listed(waiting)).toMatchObject({ preparing: true, batches: 2 });

    const started: Record<string, (runId: string) => Promise<unknown>> = {
      facts: (runId) => spend.recordFacts(runId, plan(1)().dispatched, facts),
      "no facts": (runId) => spend.recordFacts(runId, plan(1)().dispatched, undefined),
      verifier: (runId) => spend.extend(runId, target, NOW, () => verifier),
      "verifier with facts": (runId) =>
        spend.extend(runId, target, NOW, () => ({ ...verifier, settleFacts: facts })),
    };
    for (const [how, start] of Object.entries(started)) {
      const runId = await make();
      await start(runId);
      expect((await listed(runId))?.preparing, how).toBe(false);
      await spend.release(runId);
      expect(await listed(runId), how).toBeDefined();
    }

    // As a version before this one, or before NIC-2475, left it: its batches may have started.
    const old = await make();
    await db
      .update(spendLedger)
      .set({ settleFacts: sql`null` })
      .where(eq(spendLedger.runId, old));
    expect(await listed(old)).toMatchObject({ preparing: false, settleFacts: null });
    await spend.reserve(old, target, NOW, plan(3));
    expect(await listed(old)).toMatchObject({ preparing: false, batches: 3 });
  });

  it("releases no other tenant's reservation (NIC-2475)", async () => {
    const target = { repo: "acme/released", prNumber: 14 };
    const { runId } = await newRun("acme/released", 14);
    await spend.reserve(runId, target, NOW, () => ({ costUsd: 1, batches: 1 }));
    await postgresSpend(db, "00000000-0000-4000-8000-000000002475").release(runId);
    expect((await spend.snapshot(target, NOW)).repoMonthUsd).toBe(1);
  });

  it("settles at the reported cost, and settling again writes the same", async () => {
    const target = { repo: "acme/settle", prNumber: 3 };
    const { runId } = await newRun("acme/settle", 3);
    await spend.reserve(runId, target, NOW, () => ({ costUsd: 1, batches: 2 }));
    expect(await spend.settle(runId, 0.4)).toEqual({
      repo: "acme/settle",
      month: "2026-11",
      reservedUsd: 1,
      wasSettled: false,
    });
    expect(await spend.settle(runId, 0.4)).toMatchObject({ reservedUsd: 0.4, wasSettled: true });
    expect((await spend.snapshot(target, NOW)).repoMonthUsd).toBeCloseTo(0.4);
    expect(await spend.settle("00000000-0000-4000-8000-000000000000", 1)).toBeUndefined();
  });

  it("counts a reservation post never settled, however old, until it's settled", async () => {
    const target = { repo: "acme/stale", prNumber: 4 };
    const stopped = await newRun("acme/stale", 4);
    const posted = await newRun("acme/stale", 4);
    await spend.reserve(stopped.runId, target, NOW, () => ({
      costUsd: 3,
      batches: 2,
      dispatched: [
        { index: 0, tier: "standard" },
        { index: 1, tier: "fast" },
      ],
    }));
    await spend.reserve(posted.runId, target, NOW, () => ({ costUsd: 1, batches: 1 }));
    await spend.settle(posted.runId, 1);
    // A day and more on, as a run a newer push stopped would be: it still counts.
    await db
      .update(spendLedger)
      .set({ createdAt: new Date(NOW.getTime() - 30 * 3600 * 1000) })
      .where(sql`${spendLedger.repo} = 'acme/stale'`);
    expect((await spend.snapshot(target, NOW)).repoMonthUsd).toBe(4);
    expect((await spend.monthTotals(["acme/stale"], NOW)).repos.get("acme/stale")).toBe(4);

    // Listed for the reconciler, with what it dispatched; the settled one isn't.
    const stale = await spend.unsettled(new Date(NOW.getTime() - STALE_RESERVATION_MS), 50);
    const mine = stale.filter((row) => row.runId === stopped.runId || row.runId === posted.runId);
    expect(mine).toEqual([
      {
        runId: stopped.runId,
        costUsd: 3,
        batches: 2,
        dispatched: [
          { index: 0, tier: "standard" },
          { index: 1, tier: "fast" },
        ],
        settleFacts: null,
        preparing: true,
        reservedAt: new Date(NOW.getTime() - 30 * 3600 * 1000),
      },
    ]);
    // Settled at what it really cost, the totals follow, and it's listed no more.
    await spend.settle(stopped.runId, 1.75);
    expect((await spend.snapshot(target, NOW)).repoMonthUsd).toBeCloseTo(2.75);
    expect((await spend.unsettled(NOW, 50)).some((row) => row.runId === stopped.runId)).toBe(false);
  });

  it("lists only reservations older than the cut-off, oldest first", async () => {
    const target = { repo: "acme/young", prNumber: 6 };
    const young = await newRun("acme/young", 6);
    await spend.reserve(young.runId, target, NOW, () => ({ costUsd: 1, batches: 1 }));
    const cutoff = new Date(Date.now() - STALE_RESERVATION_MS);
    expect((await spend.unsettled(cutoff, 50)).some((row) => row.runId === young.runId)).toBe(
      false,
    );
    expect((await spend.unsettled(new Date(Date.now() + 60_000), 1)).length).toBe(1);
  });

  // Its own database, so other tests' settled runs don't count: PGlite starts slowly, more so
  // while turbo runs other packages alongside.
  it("averages settled batches once there are enough of them", async () => {
    const fresh = drizzle(new PGlite({ extensions: { vector } }));
    await migrate(fresh, { migrationsFolder: MIGRATIONS_FOLDER });
    const own = postgresSpend(fresh);
    const [pull] = await fresh
      .insert(pullRequests)
      .values({
        installationId: 1,
        repo: "acme/avg",
        number: 1,
        author: "dana",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      })
      .returning({ id: pullRequests.id });
    const runOf = async () => {
      const [run] = await fresh
        .insert(reviewRuns)
        .values({ pullRequestId: pull?.id ?? "", headSha: "a".repeat(40), kind: "first" })
        .returning({ id: reviewRuns.id });
      return run?.id ?? "";
    };
    const target = { repo: "acme/avg", prNumber: 1 };
    const first = await runOf();
    await own.reserve(first, target, new Date(), () => ({
      costUsd: 1,
      batches: MIN_HISTORY_BATCHES - 1,
    }));
    await own.settle(first, 4.5, { costUsd: 4.5, batches: MIN_HISTORY_BATCHES - 1 });
    expect((await own.snapshot(target, new Date())).averageBatchUsd).toBeUndefined();
    const second = await runOf();
    await own.reserve(second, target, new Date(), () => ({ costUsd: 1, batches: 1 }));
    await own.settle(second, 0.5, { costUsd: 0.5, batches: 1 });
    expect((await own.snapshot(target, new Date())).averageBatchUsd).toBeCloseTo(5 / 10);
  }, 60_000);

  // Its own database too, for the same reason.
  it("averages review batches only, while the caps count the whole run (NIC-1672)", async () => {
    const fresh = drizzle(new PGlite({ extensions: { vector } }));
    await migrate(fresh, { migrationsFolder: MIGRATIONS_FOLDER });
    const own = postgresSpend(fresh);
    const target = { repo: "acme/review-avg", prNumber: 1 };
    // Ten review batches at $0.55 and two fast ones (a judge, a walkthrough) at $0.25.
    await own.reserve(REVIEW_RUN, target, NOW, () => ({ costUsd: 1, batches: 12 }));
    await own.settle(REVIEW_RUN, 6, { costUsd: 5.5, batches: 10 });
    const snapshot = await own.snapshot(target, NOW);
    expect(snapshot.averageBatchUsd).toBeCloseTo(0.55);
    expect(snapshot.monthUsd).toBeCloseTo(6);
    expect(snapshot.repoMonthUsd).toBeCloseTo(6);
    expect(snapshot.prDayUsd).toBeCloseTo(6);
    expect((await own.monthTotals([target.repo], NOW)).monthUsd).toBeCloseTo(6);
    // A row settled without the review share isn't in the average, only in the caps (NIC-2593).
    await own.reserve(OLD_RUN, target, NOW, () => ({ costUsd: 1, batches: 4 }));
    await own.settle(OLD_RUN, 1);
    expect((await own.snapshot(target, NOW)).averageBatchUsd).toBeCloseTo(0.55);
    expect((await own.snapshot(target, NOW)).monthUsd).toBeCloseTo(7);
  }, 60_000);

  it("adds the review columns empty, so rows from before aren't in the average (NIC-2593)", async () => {
    // Migrate to 0057, settle a row the old way, then apply the rest.
    const before = mkdtempSync(join(tmpdir(), "lgtmoose-pre0058-"));
    try {
      cpSync(MIGRATIONS_FOLDER, before, { recursive: true });
      const journalPath = join(before, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
        entries: { tag: string }[];
      };
      journal.entries = journal.entries.filter((entry) => Number(entry.tag.slice(0, 4)) <= 57);
      writeFileSync(journalPath, JSON.stringify(journal, null, 2));
      const fresh = drizzle(new PGlite({ extensions: { vector } }));
      await migrate(fresh, { migrationsFolder: before });
      await fresh.execute(sql`
        insert into spend_ledger (run_id, repo, pr_number, month, day, cost_usd, batches, settled)
        values (${OLD_RUN}, 'acme/old', 1, '2026-11', '2026-11-15', 6, 12, true)`);
      await migrate(fresh, { migrationsFolder: MIGRATIONS_FOLDER });
      const [row] = await fresh
        .select({
          review: spendLedger.reviewCostUsd,
          batches: spendLedger.reviewBatches,
          ownKey: spendLedger.ownKeyCostUsd,
        })
        .from(spendLedger)
        .where(eq(spendLedger.runId, OLD_RUN));
      expect(row).toEqual({ review: null, batches: null, ownKey: null });
      const snapshot = await postgresSpend(fresh).snapshot({ repo: "acme/old", prNumber: 1 }, NOW);
      expect(snapshot.averageBatchUsd).toBeUndefined();
      expect(snapshot).toMatchObject({ monthUsd: 6, monthOwnKeyUsd: 0 });
    } finally {
      rmSync(before, { recursive: true, force: true });
    }
  }, 60_000);

  it("marks a capped run and finds it as the head's latest posted run", async () => {
    const sha = "c".repeat(40);
    const older = await newRun("acme/capped", 5, sha);
    const newer = await newRun("acme/capped", 5, sha);
    await spend.markCapped(older.runId, "monthly");
    await db.update(reviewRuns).set({ status: "succeeded" }).where(eq(reviewRuns.id, older.runId));
    expect(await spend.lastCapped(older.pullRequestId, sha, newer.runId)).toBe("monthly");
    // Not itself, and not at another head.
    expect(await spend.lastCapped(older.pullRequestId, sha, older.runId)).toBeUndefined();
    expect(
      await spend.lastCapped(older.pullRequestId, "d".repeat(40), newer.runId),
    ).toBeUndefined();
    // A newer posted run that wasn't capped is the latest.
    await db.update(reviewRuns).set({ status: "succeeded" }).where(eq(reviewRuns.id, newer.runId));
    const third = await newRun("acme/capped", 5, sha);
    expect(await spend.lastCapped(older.pullRequestId, sha, third.runId)).toBeUndefined();
  });

  it("adds a verifier reservation onto the run, and ignores one already settled", async () => {
    const target = { repo: "acme/verify", prNumber: 11 };
    const { runId } = await newRun("acme/verify", 11);
    await spend.reserve(runId, target, NOW, () => ({
      costUsd: 1,
      batches: 1,
      dispatched: [{ index: 0, tier: "standard" }],
    }));
    const extra = { costUsd: 0.5, batches: 1, dispatched: [{ index: 4, tier: "deep" }] };
    const extended = await spend.extend(runId, target, NOW, () => extra);
    expect(extended).toMatchObject({ settled: false, added: extra });
    expect((await spend.snapshot(target, NOW)).prDayUsd).toBeCloseTo(1.5);
    // The same batches again add nothing.
    const again = await spend.extend(runId, target, NOW, (_snapshot, existing) => {
      const have = new Set((existing?.dispatched ?? []).map((batch) => batch.index));
      return have.has(4) ? undefined : extra;
    });
    expect(again).toMatchObject({
      settled: false,
      dispatched: [
        { index: 0, tier: "standard" },
        { index: 4, tier: "deep" },
      ],
    });
    expect((await spend.snapshot(target, NOW)).prDayUsd).toBeCloseTo(1.5);
    await spend.settle(runId, 1.1);
    const after = await spend.extend(runId, target, NOW, () => extra);
    expect(after.settled).toBe(true);
    expect((await spend.snapshot(target, NOW)).prDayUsd).toBeCloseTo(1.1);
  });

  it("keeps the facts a run settles by only while they describe its batches (NIC-2472)", async () => {
    const target = { repo: "acme/facts", prNumber: 12 };
    const batches = [
      { index: 0, tier: "standard" },
      { index: 1, tier: "fast" },
    ];
    const settleFacts = { version: 1, firstShared: 2, review: [0], authorOnly: [], leftOut: [1] };
    const facts = { ...settleFacts, version: 1 as const };
    const { runId } = await newRun("acme/facts", 12);
    const stored = async (id = runId) =>
      (await db.select().from(spendLedger).where(eq(spendLedger.runId, id)))[0]?.settleFacts;
    const reserve = () => ({ costUsd: 1, batches: 2, dispatched: batches });
    const extra = (index: number, authorOnly: number[]) => () => ({
      costUsd: 1,
      batches: 1,
      dispatched: [{ index, tier: "deep" }],
      settleFacts: { ...facts, authorOnly },
    });
    await spend.recordFacts(runId, [], facts);
    expect(await stored()).toBeUndefined();
    await spend.reserve(runId, target, NOW, reserve);
    await spend.recordFacts(runId, batches, undefined);
    expect(await stored()).toBeNull();
    // A verifier's batches on a row with none: still none, since prepare's aren't described.
    await spend.extend(runId, target, NOW, extra(2, [2]));
    expect(await stored()).toBeNull();

    const next = await newRun("acme/facts", 12);
    await spend.reserve(next.runId, target, NOW, reserve);
    await spend.recordFacts(next.runId, batches.toReversed(), facts);
    expect(await stored(next.runId)).toEqual(facts);
    const listed = await spend.unsettled(new Date(Date.now() + 60_000), 1000);
    expect(listed.find((row) => row.runId === next.runId)?.settleFacts).toEqual(facts);
    // An older task extends it without facts, then a new one with them.
    await spend.extend(next.runId, target, NOW, () => ({
      ...extra(2, [])(),
      settleFacts: undefined as never,
    }));
    expect(await stored(next.runId)).toEqual(facts);
    await spend.extend(next.runId, target, NOW, extra(3, [3]));
    expect(await stored(next.runId)).toEqual({ ...facts, authorOnly: [3] });
    // A retried prepare that plans other batches than the row reserves clears them.
    await spend.recordFacts(next.runId, batches.slice(0, 1), facts);
    expect(await stored(next.runId)).toBeNull();

    // No batch until the verifier's: its row starts with them.
    const only = await newRun("acme/facts", 12);
    await spend.extend(only.runId, target, NOW, extra(0, [0]));
    expect(await stored(only.runId)).toEqual({ ...facts, authorOnly: [0] });
    await spend.settle(only.runId, 1);
    await spend.recordFacts(only.runId, [], facts);
    expect(await stored(only.runId)).toEqual({ ...facts, authorOnly: [0] });
  });

  it("totals the month for the deployment and the repositories asked about", async () => {
    const totals = await spend.monthTotals(["ACME/WEB", "acme/nothing"], NOW);
    expect(totals.repos.get("acme/web")).toBe(1.25);
    expect(totals.repos.has("acme/nothing")).toBe(false);
    expect(totals.monthUsd).toBeGreaterThan(1.25);
    expect((await spend.monthTotals([], NOW)).repos.size).toBe(0);
  });

  it("reserves a verify run's runner compute against its repository's verify cap only", async () => {
    const target = { repo: "Acme/Compute", prNumber: 21 };
    const first = "11111111-0000-4000-8000-000000000001";
    const second = "11111111-0000-4000-8000-000000000002";
    const third = "11111111-0000-4000-8000-000000000003";
    expect(await spend.reserveVerify(first, target, 0.3, 0.5, NOW)).toEqual({
      reserved: true,
      repoMonthUsd: 0,
    });
    // A retried prepare keeps its reservation, past the cap or not.
    expect(await spend.reserveVerify(first, target, 0.3, 0.1, NOW)).toEqual({
      reserved: true,
      repoMonthUsd: 0.3,
    });
    // Another run would pass the cap: nothing is reserved for it.
    expect(await spend.reserveVerify(second, target, 0.3, 0.5, NOW)).toEqual({
      reserved: false,
      repoMonthUsd: 0.3,
    });
    // Settled at the task's real time, the headroom comes back.
    await spend.settle(first, 0.1);
    expect(await spend.reserveVerify(second, target, 0.3, 0.5, NOW)).toEqual({
      reserved: true,
      repoMonthUsd: 0.1,
    });
    // Another repository has a month of its own.
    expect(
      (await spend.reserveVerify(third, { repo: "acme/other", prNumber: 1 }, 0.3, 0.5, NOW))
        .reserved,
    ).toBe(true);

    // The model caps, the batch history and the reconciler never see these rows.
    expect(await spend.snapshot(target, NOW)).toMatchObject({
      prDayRuns: 0,
      prDayUsd: 0,
      repoMonthUsd: 0,
    });
    expect((await spend.monthTotals(["acme/compute"], NOW)).repos.has("acme/compute")).toBe(false);
    const stale = await spend.unsettled(new Date(Date.now() + 60_000), 1000);
    expect(stale.some((row) => [first, second, third].includes(row.runId))).toBe(false);
  });

  it("tracks UTC dayUsd and monthUsd in snapshot and dayTotals", async () => {
    const dayTwo = new Date("2026-11-16T10:00:00Z");
    const target = { repo: "acme/daily-rollup", prNumber: 8 };
    const dayOneRun = await newRun("acme/daily-rollup", 8);
    await spend.reserve(dayOneRun.runId, target, NOW, () => ({ costUsd: 1.5, batches: 1 }));
    const dayTwoRun = await newRun("acme/daily-rollup", 8);
    await spend.reserve(dayTwoRun.runId, target, dayTwo, () => ({ costUsd: 2.25, batches: 1 }));

    const snapDay2 = await spend.snapshot(target, dayTwo);
    expect(snapDay2.dayUsd).toBe(2.25);
    expect(snapDay2.monthUsd).toBeGreaterThanOrEqual(3.75);

    const totalsDay2 = await spend.dayTotals(dayTwo);
    expect(totalsDay2).toMatchObject({
      day: "2026-11-16",
      month: "2026-11",
      dayUsd: 2.25,
    });
    expect(totalsDay2.monthUsd).toBeGreaterThanOrEqual(3.75);
  });
});

describe("otherTenantsMonthUsd (NIC-2435)", () => {
  const A = "11111111-1111-4111-8111-1111111124a1";
  const B = "11111111-1111-4111-8111-1111111124b1";
  const run = (n: number) => `00000000-0000-4000-8000-0000000025${n}0`;
  const target = { repo: "acme/web", prNumber: 1 };
  const reserve = (costUsd: number) => () => ({ costUsd, batches: 1 });
  const alone = new PGlite({ extensions: { vector } });
  const fresh = drizzle(alone);

  beforeAll(async () => {
    await migrate(fresh, { migrationsFolder: MIGRATIONS_FOLDER });
    // The logins' own grants, with row-level security on: PGlite's own user is a superuser.
    const query = async (text: string, values?: unknown[]) => {
      const result = await alone.query(text, values);
      return { ...result, rowCount: result.rows.length };
    };
    const admin = { query } as unknown as Parameters<typeof ensureAppRole>[0];
    await ensureAppRole(admin, "a-password-for-this-test");
    await ensureDashboardRole(admin, "a-password-for-this-test", { reportKey: "report.json" });
    await alone.exec("set role lgtmoose_app");
  }, 60_000);

  afterAll(async () => {
    await alone.close();
  });

  it("is nothing for a deployment's only tenant", async () => {
    const only = postgresSpend(fresh);
    await only.reserve(run(1), target, NOW, reserve(2));
    expect(await only.otherTenantsMonthUsd(NOW)).toBe(0);
  });

  it("adds up the others' model spend this month, and leaves the tenant's own totals alone", async () => {
    await fresh.insert(tenants).values([
      { id: A, login: "a", accountType: "Organization", plan: "pro", status: "active" },
      { id: B, login: "b", accountType: "Organization", plan: "pro", status: "suspended" },
    ]);
    const [a, b] = [postgresSpend(fresh, A), postgresSpend(fresh, B)];
    await a.reserve(run(2), target, NOW, reserve(3));
    await b.reserve(run(3), target, NOW, reserve(4.5));
    await b.settle(run(3), 5);
    // Neither last month's spend nor runner compute counts.
    await b.reserve(run(4), target, new Date("2026-10-31T23:59:59Z"), reserve(100));
    await b.reserveVerify(run(5), target, 100, 1000, NOW);

    // The default tenant's 2, A's 3 and B's 5, less the reader's own.
    expect(await postgresSpend(fresh).otherTenantsMonthUsd(NOW)).toBe(8);
    expect(await a.otherTenantsMonthUsd(NOW)).toBe(7);
    expect(await b.otherTenantsMonthUsd(NOW)).toBe(5);
    expect(await tenantMonthsUsd(fresh, NOW)).toEqual(
      new Map([
        [DEFAULT_TENANT_ID, 2],
        [A, 3],
        [B, 5],
      ]),
    );
    expect((await a.snapshot(target, NOW)).monthUsd).toBe(3);
    expect((await a.monthTotals([], NOW)).monthUsd).toBe(3);
  });

  it("leaves out what ran on a tenant's own key, which its own totals count (NIC-2447)", async () => {
    const [a, b] = [postgresSpend(fresh, A), postgresSpend(fresh, B)];
    const [others, before] = [await a.otherTenantsMonthUsd(NOW), await b.snapshot(target, NOW)];
    const totals = async () => {
      const { monthUsd, monthOwnKeyUsd, repoMonthUsd, dayUsd } = await b.snapshot(target, NOW);
      const month = await b.monthTotals([target.repo], NOW);
      expect(month.monthUsd).toBe(monthUsd);
      expect(month.ownKeyUsd).toBe(monthOwnKeyUsd);
      expect(month.repos.get(target.repo)).toBe(repoMonthUsd);
      const added = [monthUsd - before.monthUsd, repoMonthUsd - before.repoMonthUsd];
      expect(added).toEqual([added[0], added[0]]);
      expect((dayUsd ?? 0) - (before.dayUsd ?? 0)).toBe(added[0]);
      const paid = (await a.otherTenantsMonthUsd(NOW)) - others;
      expect((await tenantMonthsUsd(fresh, NOW)).get(B)).toBe(monthUsd - (monthOwnKeyUsd ?? 0));
      return [added[0], monthOwnKeyUsd, paid];
    };
    // Reserved, it counts in full.
    await b.reserve(run(6), target, NOW, reserve(4));
    expect(await totals()).toEqual([4, 0, 4]);
    await b.settle(run(6), 10, { costUsd: 9, batches: 1 }, 7.5);
    expect(await totals()).toEqual([10, 7.5, 2.5]);
    // Settled again, by a task that knows nothing of it.
    await alone.exec("reset role");
    await alone.query("update spend_ledger set cost_usd = 6 where run_id = $1", [run(6)]);
    await alone.exec("set role lgtmoose_app");
    expect(await totals()).toEqual([6, 6, 0]);
    // With no split, the deployment paid.
    await b.settle(run(6), 10);
    expect(await totals()).toEqual([10, 0, 10]);
    await b.settle(run(6), 0);
  });

  it("gives a login no way past row-level security, and none to the dashboard's", async () => {
    // Each tenant's transaction still reads its own rows only; with no tenant, none.
    expect(await fresh.select().from(spendLedger)).toEqual([]);
    await alone.exec("reset role; set role lgtmoose_dashboard");
    try {
      const dashboard = postgresSpend(fresh, A);
      expect((await dashboard.monthTotals([], NOW)).monthUsd).toBe(3);
      await expect(dashboard.otherTenantsMonthUsd(NOW)).rejects.toMatchObject({
        cause: { code: "42501" },
      });
    } finally {
      await alone.exec("reset role; set role lgtmoose_app");
    }
  });

  it("adds up what the deployment paid per UTC day, for settled runs only (NIC-2606)", async () => {
    const [a, b] = [postgresSpend(fresh, A), postgresSpend(fresh, B)];
    const id = (n: number) => `00000000-0000-4000-8000-00000000260${n}`;
    // Across a month's end, away from the rows above.
    const now = new Date("2027-03-02T00:30:00Z");
    const spent = async (
      n: number,
      store: typeof a,
      at: string,
      usd: number,
      ownKeyUsd?: number,
    ) => {
      await store.reserve(id(n), target, new Date(at), reserve(1000));
      await store.settle(id(n), usd, undefined, ownKeyUsd);
    };
    expect(await paidByDayUsd(fresh, now, 7)).toEqual(new Map());
    await spent(1, a, "2027-02-22T23:59:59Z", 100);
    await spent(2, a, "2027-02-23T00:00:00Z", 1);
    await spent(3, a, "2027-03-02T00:10:00Z", 2);
    await spent(4, b, "2027-03-02T00:20:00Z", 5, 3);
    // All on a tenant's own key, then on people's own plans.
    await spent(5, b, "2027-03-01T12:00:00Z", 80, 80);
    await spent(6, b, "2027-03-01T12:00:00Z", 0);
    // Not settled, and runner compute.
    await a.reserve(id(7), target, now, reserve(500));
    await a.reserveVerify(id(8), target, 100, 1000, now);
    await a.settle(id(8), 100);
    expect(await paidByDayUsd(fresh, now, 7)).toEqual(
      new Map([
        ["2027-02-23", 1],
        ["2027-03-02", 4],
        ["2027-03-01", 0],
      ]),
    );
  });
});
