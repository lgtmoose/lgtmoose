import { and, asc, desc, eq, gt, gte, inArray, isNotNull, lt, lte, ne, sql } from "drizzle-orm";
import { DEFAULT_TENANT_ID, reviewRuns, spendLedger, tenants, type SettleFacts } from "./schema.js";
import { assertTenantId, withTenant } from "./tenant.js";
import type { Database } from "./usage.js";

/**
 * The spend ledger (NIC-1079): one row per review run that dispatched batches, reserved at its
 * estimate before they run and settled at what they reported after. Caps are checked and a
 * reservation made under one transaction-scoped advisory lock, so two runs prepared at once
 * can't both see the same headroom: the second sees the first's reservation.
 *
 * Every row counts, settled or not: a reservation is made only just before its batches are
 * dispatched, so it stands for spend that happened (or is happening) even when the run never
 * gets to post, such as one a newer push stopped. The post step settles a run; the reconciler
 * settles those post never reached (`unsettled`), at what their batches reported.
 *
 * A prepare step that failed after it reserved is retried, and may plan other batches: the retry
 * replaces its run's reservation (NIC-2475), and its caps never count the earlier one. That's
 * safe only while no try of the run has finished, since batches start only after one has. So a row
 * is made with `PREPARING` in `settle_facts`, and each try's last write (`recordFacts`) replaces
 * it, with a JSON null when it has no facts. While it's there, the run has started nothing, and
 * the reconciler drops the row (NIC-2486). A row an older version made has SQL null there instead.
 * It's `replaceable` too, but its prepare step may have finished without facts, so it's settled.
 *
 * The lock is one tenant's, and so is every total but `otherTenantsMonthUsd` and
 * `tenantMonthsUsd`, which the deployment's monthly cap adds to the tenant's own (NIC-2435). It's
 * read before the lock is taken, so runs of different tenants prepared at the same moment don't
 * see each other's reservations: together they can pass that cap by at most what those runs
 * reserved. That's accepted, rather than have every tenant wait on one lock.
 *
 * A verify run's runner task (NIC-1381) has rows of its own kind (`VERIFY_COMPUTE`), which only
 * the verify cap counts: every read for the model caps, the history and the reconciler takes
 * `MODEL` rows only.
 */

/** A row's `kind`: a run's model time, or a verify run's runner task. */
export const MODEL = "model";
export const VERIFY_COMPUTE = "verify_compute";

/**
 * How old an unsettled reservation is before the reconciler settles it: longer than a run's
 * batches take (each has a 20-minute limit and a few retries), so it doesn't settle a run that
 * is still going. If it does, post settles it again at the same cost.
 */
export const STALE_RESERVATION_MS = 6 * 3600 * 1000;
/** How far back the average batch cost is taken from. */
const HISTORY_MS = 30 * 24 * 3600 * 1000;
/** Fewer settled batches than this, and the deployment has no average of its own yet. */
export const MIN_HISTORY_BATCHES = 10;

/** One advisory lock for every reservation: they're short, and rare next to model calls. */
const LOCK_KEY = "lgtmoose:spend";

/** UTC calendar month and day of `at`: `2026-11` and `2026-11-15`. */
export function spendPeriod(at: Date): { month: string; day: string } {
  const day = at.toISOString().slice(0, 10);
  return { month: day.slice(0, 7), day };
}

/** What's been spent where a run is about to be prepared. Costs in USD. */
export interface SpendSnapshot {
  /** The PR's runs today that dispatched batches, reserved or settled. */
  prDayRuns: number;
  prDayUsd: number;
  /** Total model cost spent by this tenant during the current UTC day. */
  dayUsd?: number;
  repoMonthUsd: number;
  /** This tenant's month, not the deployment's (`otherTenantsMonthUsd`). */
  monthUsd: number;
  /** The part of `monthUsd` that ran on the tenant's own key: the deployment didn't pay for it. */
  monthOwnKeyUsd?: number;
  /**
   * The deployment's average settled cost per review batch over 30 days, once it has enough. Only
   * rows settled with their review batches' cost (`SettledReview`) are in it.
   */
  averageBatchUsd: number | undefined;
}

export interface SpendTarget {
  /** owner/name; compared in lower case. */
  repo: string;
  prNumber: number;
}

/** A batch a run dispatched: its index, and its tier, which prices its tokens. */
export interface DispatchedBatchRow {
  index: number;
  tier: string;
}

/** A run's reservation, from the decision made on a snapshot. */
export interface SpendReservation {
  costUsd: number;
  batches: number;
  /** The batches it dispatches, for settling the run where post never did. */
  dispatched?: readonly DispatchedBatchRow[];
  /** For `extend`: the run's facts with these batches in them. `reserve` has none yet. */
  settleFacts?: SettleFacts;
}

/** What a run's review batches that reported usage cost, and how many did (NIC-1672, NIC-2593). */
export interface SettledReview {
  costUsd: number;
  batches: number;
}

/** An unsettled reservation, for the reconciler to settle. */
export interface UnsettledRun {
  runId: string;
  costUsd: number;
  batches: number;
  dispatched: DispatchedBatchRow[];
  /** The row's `settle_facts`, unchecked; null when it has none. */
  settleFacts: unknown;
  /** No try of its prepare step has finished, so none of its batches has started (`PREPARING`). */
  preparing: boolean;
  /** When the row was made: what `unsettled` compares with its cut-off. */
  reservedAt: Date;
}

const batchKeys = (batches: readonly DispatchedBatchRow[]) =>
  batches
    .map(({ index, tier }) => `${index}:${tier}`)
    .sort()
    .join();

/**
 * `settle_facts` of a row no try of its run's prepare step has finished on, so none of its batches
 * has started (NIC-2486). Only a new row gets it, never one that has something else there.
 */
const PREPARING = sql`'"preparing"'::jsonb`;

/** Whether the row has `PREPARING`: never on one an older version made. */
const preparing = sql<boolean>`coalesce(${spendLedger.settleFacts} = ${PREPARING}, false)`;

/**
 * A row a retry may replace or drop: one that's `preparing`, or that an older version made and
 * `recordFacts` didn't write to. On a row from before NIC-2475, a try may have finished all the
 * same. False once it's settled.
 */
const replaceable = sql<boolean>`(not ${spendLedger.settled} and (${spendLedger.settleFacts} is null or ${preparing}))`;

/** `settle_facts` of a finished prepare step with no facts. Reads as null, but isn't SQL null. */
const NO_FACTS = sql`'null'::jsonb`;

const money = (value: unknown) => Number(value ?? 0);

/**
 * The part of a row's cost the deployment didn't pay for (NIC-2447). Never more than the cost: a
 * task from before the column settles a row again without changing it.
 */
const ownKeyCost = sql`least(coalesce(${spendLedger.ownKeyCostUsd}, 0), ${spendLedger.costUsd})`;

/**
 * What the deployment paid for one tenant's model time in a month, so without what ran on its own
 * key (NIC-2447), read in that tenant's own transaction.
 */
async function paidMonthUsd(db: Database, tenantId: string, month: string): Promise<number> {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({ cost: sql<string>`coalesce(sum(${spendLedger.costUsd} - ${ownKeyCost}), 0)` })
      .from(spendLedger)
      .where(
        and(
          eq(spendLedger.tenantId, tenantId),
          eq(spendLedger.month, month),
          eq(spendLedger.kind, MODEL),
        ),
      ),
  );
  return money(row?.cost);
}

/**
 * What the deployment paid for each tenant this month, by tenant id: what `otherTenantsMonthUsd`
 * adds up, read once for a whole reconciler sweep (NIC-2445). Only for the reconciler's alerts:
 * it's never shown to a tenant, and a cap check reads a fresh total. Call it outside a tenant
 * transaction.
 */
export async function tenantMonthsUsd(db: Database, now: Date): Promise<Map<string, number>> {
  const { month } = spendPeriod(now);
  const months = new Map<string, number>();
  for (const { id } of await db.select({ id: tenants.id }).from(tenants)) {
    months.set(id, await paidMonthUsd(db, id, month));
  }
  return months;
}

/**
 * What the deployment paid for all its tenants' settled runs, for each UTC day from `days` days
 * ago to today (NIC-2606); a day with none isn't in it. A run counts on the day it was prepared.
 * What ran on a tenant's own key is left out, as in the deployment's monthly cap. Unlike in the
 * cap, a run that isn't settled is too: until then nothing says whether a person's plan pays for
 * it. Only for the reconciler: it's never shown to a tenant. Call it outside a tenant transaction.
 */
export async function paidByDayUsd(
  db: Database,
  now: Date,
  days: number,
): Promise<Map<string, number>> {
  const first = spendPeriod(new Date(now.getTime() - days * 24 * 3600 * 1000));
  const today = spendPeriod(now);
  const byDay = new Map<string, number>();
  for (const { id } of await db.select({ id: tenants.id }).from(tenants)) {
    const rows = await withTenant(db, id, (tx) =>
      tx
        .select({
          day: spendLedger.day,
          cost: sql<string>`sum(${spendLedger.costUsd} - ${ownKeyCost})`,
        })
        .from(spendLedger)
        .where(
          and(
            eq(spendLedger.tenantId, id),
            // The index has the month, not the day.
            gte(spendLedger.month, first.month),
            gte(spendLedger.day, first.day),
            lte(spendLedger.day, today.day),
            eq(spendLedger.kind, MODEL),
            eq(spendLedger.settled, true),
          ),
        )
        .groupBy(spendLedger.day),
    );
    for (const { day, cost } of rows) byDay.set(day, (byDay.get(day) ?? 0) + money(cost));
  }
  return byDay;
}

async function snapshotOf(
  db: Database,
  tenantId: string,
  target: SpendTarget,
  now: Date,
  /** A run whose own row isn't counted: the one being prepared, whose row an earlier try made. */
  exceptRunId?: string,
): Promise<SpendSnapshot> {
  const repo = target.repo.toLowerCase();
  const { month, day } = spendPeriod(now);
  const [totals] = await db
    .select({
      monthUsd: sql<string>`coalesce(sum(${spendLedger.costUsd}), 0)`,
      monthOwnKeyUsd: sql<string>`coalesce(sum(${ownKeyCost}), 0)`,
      dayUsd: sql<string>`coalesce(sum(${spendLedger.costUsd}) filter (where ${spendLedger.day} = ${day}), 0)`,
      repoMonthUsd: sql<string>`coalesce(sum(${spendLedger.costUsd}) filter (where ${spendLedger.repo} = ${repo}), 0)`,
      prDayUsd: sql<string>`coalesce(sum(${spendLedger.costUsd}) filter (where ${spendLedger.repo} = ${repo} and ${spendLedger.prNumber} = ${target.prNumber} and ${spendLedger.day} = ${day}), 0)`,
      prDayRuns: sql<number>`count(*) filter (where ${spendLedger.repo} = ${repo} and ${spendLedger.prNumber} = ${target.prNumber} and ${spendLedger.day} = ${day})`,
    })
    .from(spendLedger)
    .where(
      and(
        eq(spendLedger.tenantId, tenantId),
        eq(spendLedger.month, month),
        eq(spendLedger.kind, MODEL),
        exceptRunId === undefined ? undefined : ne(spendLedger.runId, exceptRunId),
      ),
    );
  // Only rows settled with their review batches' cost (NIC-1672). One without it doesn't say what
  // a review batch costs (NIC-2593): it's a bootstrap, its batches may be cheap fast-tier ones, or
  // it's from before the share was kept, at $0 for all its batches when the author's plan paid.
  const [history] = await db
    .select({
      cost: sql<string>`coalesce(sum(${spendLedger.reviewCostUsd}), 0)`,
      batches: sql<number>`coalesce(sum(${spendLedger.reviewBatches}), 0)`,
    })
    .from(spendLedger)
    .where(
      and(
        eq(spendLedger.tenantId, tenantId),
        eq(spendLedger.kind, MODEL),
        eq(spendLedger.settled, true),
        isNotNull(spendLedger.reviewBatches),
        gt(spendLedger.createdAt, new Date(now.getTime() - HISTORY_MS)),
      ),
    );
  const batches = Number(history?.batches ?? 0);
  return {
    prDayRuns: Number(totals?.prDayRuns ?? 0),
    prDayUsd: money(totals?.prDayUsd),
    dayUsd: money(totals?.dayUsd),
    repoMonthUsd: money(totals?.repoMonthUsd),
    monthUsd: money(totals?.monthUsd),
    monthOwnKeyUsd: money(totals?.monthOwnKeyUsd),
    averageBatchUsd: batches >= MIN_HISTORY_BATCHES ? money(history?.cost) / batches : undefined,
  };
}

export function postgresSpend(db: Database, tenantId: string = DEFAULT_TENANT_ID) {
  assertTenantId(tenantId);
  const lockKey = `${LOCK_KEY}:${tenantId}`;
  return {
    /**
     * What's spent now, without reserving: for a check before the clone. Leaves out what an
     * earlier try of `runId`, the run being prepared, reserved.
     */
    snapshot: (target: SpendTarget, now: Date, runId?: string) =>
      withTenant(db, tenantId, (tx) => snapshotOf(tx, tenantId, target, now, runId)),
    /**
     * Reads what's spent and, if `decide` returns a reservation, records it for `runId`, all
     * under the spend lock: another run's reservation is either seen or waits for this one.
     * Returns the snapshot `decide` saw, which leaves out the run's own row. A second reservation
     * for the same run replaces the first while the row is `replaceable` (NIC-2475), or drops it
     * when it has no batch. Otherwise, or when both are the same, the row stays as it is.
     */
    async reserve<T extends SpendReservation | undefined>(
      runId: string,
      target: SpendTarget,
      now: Date,
      decide: (snapshot: SpendSnapshot) => T,
    ): Promise<{ snapshot: SpendSnapshot; decision: T }> {
      return withTenant(db, tenantId, async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        const snapshot = await snapshotOf(tx, tenantId, target, now, runId);
        const decision = decide(snapshot);
        const mine = and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, runId));
        const [earlier] = await tx
          .select({
            costUsd: spendLedger.costUsd,
            batches: spendLedger.batches,
            dispatched: spendLedger.dispatched,
            replaceable,
          })
          .from(spendLedger)
          .where(mine)
          .for("update");
        if (earlier?.replaceable === false) return { snapshot, decision };
        if (decision === undefined || decision.batches <= 0) {
          if (earlier !== undefined) await tx.delete(spendLedger).where(mine);
          return { snapshot, decision };
        }
        const { month, day } = spendPeriod(now);
        const values = {
          repo: target.repo.toLowerCase(),
          prNumber: target.prNumber,
          month,
          day,
          costUsd: decision.costUsd.toFixed(4),
          batches: decision.batches,
          dispatched: [...(decision.dispatched ?? [])],
        };
        if (earlier === undefined) {
          await tx
            .insert(spendLedger)
            .values({ tenantId, runId, ...values, settleFacts: PREPARING })
            .onConflictDoNothing({ target: spendLedger.runId });
        } else if (
          money(earlier.costUsd) !== money(values.costUsd) ||
          earlier.batches !== values.batches ||
          batchKeys(earlier.dispatched) !== batchKeys(values.dispatched)
        ) {
          await tx
            .update(spendLedger)
            .set({ ...values, createdAt: sql`now()`, updatedAt: sql`now()` })
            .where(mine);
        }
        return { snapshot, decision };
      });
    },
    /**
     * Drops what an earlier try of the run reserved (NIC-2475), for a retry that dispatches
     * nothing. Only while the row is `replaceable`; a run with no row is left without.
     */
    async release(runId: string): Promise<void> {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .delete(spendLedger)
          .where(
            and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, runId), replaceable),
          );
      });
    },
    /**
     * Records what settling the run without post needs (`SettleFacts`, NIC-2472), once prepare has
     * decided which batches run. A bootstrap has none. It's the step's last write before its
     * batches may start: from then on, the row isn't `replaceable`. A prepare retried after that
     * replaces the facts, or, when the row reserves other batches than `dispatched`, clears them:
     * facts never describe another plan's batches. Before that, a row that isn't this try's own
     * reservation is an overlapping try's: it throws, so no batch runs that isn't reserved.
     */
    async recordFacts(
      runId: string,
      dispatched: readonly DispatchedBatchRow[],
      facts: SettleFacts | undefined,
    ): Promise<void> {
      await withTenant(db, tenantId, async (tx) => {
        const mine = and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, runId));
        const [row] = await tx
          .select({
            dispatched: spendLedger.dispatched,
            settled: spendLedger.settled,
            replaceable,
          })
          .from(spendLedger)
          .where(mine)
          .for("update");
        if (row?.settled === true) return;
        const same = batchKeys(row?.dispatched ?? []) === batchKeys(dispatched);
        if (!same && row?.replaceable !== false) {
          throw new Error(`Another try of run ${runId} reserved other batches than this one.`);
        }
        if (row === undefined) return;
        await tx
          .update(spendLedger)
          .set({ settleFacts: (same ? facts : undefined) ?? NO_FACTS, updatedAt: sql`now()` })
          .where(mine);
      });
    },
    /**
     * Adds a later reservation onto a run's row (NIC-1239): the verifier is planned after the
     * review batches, when their findings exist, so its cost can't be in the first reservation.
     * `decide` sees the snapshot, which already counts this run's row, and the row. What it
     * returns is added; `undefined` changes nothing. A settled row is left as post wrote it. Its
     * `settleFacts` replace the row's, but a row that has none keeps none.
     */
    async extend(
      runId: string,
      target: SpendTarget,
      now: Date,
      decide: (
        snapshot: SpendSnapshot,
        existing:
          | {
              costUsd: number;
              batches: number;
              dispatched: DispatchedBatchRow[];
              settled: boolean;
              /** UTC day the row was reserved, `YYYY-MM-DD`. */
              day: string;
            }
          | undefined,
      ) => SpendReservation | undefined,
    ): Promise<{ settled: boolean; dispatched: DispatchedBatchRow[]; added?: SpendReservation }> {
      return withTenant(db, tenantId, async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        const snapshot = await snapshotOf(tx, tenantId, target, now);
        const [before] = await tx
          .select({
            costUsd: spendLedger.costUsd,
            batches: spendLedger.batches,
            dispatched: spendLedger.dispatched,
            settled: spendLedger.settled,
            day: spendLedger.day,
            settleFacts: spendLedger.settleFacts,
            preparing,
          })
          .from(spendLedger)
          .where(and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, runId)))
          .for("update");
        const existing =
          before === undefined
            ? undefined
            : {
                costUsd: money(before.costUsd),
                batches: before.batches,
                dispatched: [...before.dispatched],
                settled: before.settled,
                day: before.day,
              };
        if (existing?.settled === true) return { settled: true, dispatched: existing.dispatched };
        const added = decide(snapshot, existing);
        if (added === undefined || added.batches <= 0) {
          return { settled: false, dispatched: existing?.dispatched ?? [] };
        }
        const dispatched = [...(existing?.dispatched ?? []), ...(added.dispatched ?? [])];
        if (before === undefined) {
          const { month, day } = spendPeriod(now);
          await tx.insert(spendLedger).values({
            tenantId,
            runId,
            repo: target.repo.toLowerCase(),
            prNumber: target.prNumber,
            month,
            day,
            costUsd: added.costUsd.toFixed(4),
            batches: added.batches,
            dispatched,
            settleFacts: added.settleFacts ?? NO_FACTS,
          });
        } else {
          let settleFacts: { settleFacts?: SettleFacts | typeof NO_FACTS } = {};
          if (before.preparing) {
            // These batches start, whatever prepare left, and facts would describe only them.
            settleFacts = { settleFacts: NO_FACTS };
          } else if (before.settleFacts !== null && added.settleFacts !== undefined) {
            settleFacts = { settleFacts: added.settleFacts };
          }
          await tx
            .update(spendLedger)
            .set({
              costUsd: (money(before.costUsd) + added.costUsd).toFixed(4),
              batches: before.batches + added.batches,
              dispatched,
              // Left as it is without either: SQL and JSON null both read as null here.
              ...settleFacts,
              updatedAt: sql`now()`,
            })
            .where(and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, runId)));
        }
        return { settled: false, dispatched, added };
      });
    },
    /**
     * Reserves a verify run's runner task (NIC-1381) at `costUsd`, if the repository's verify
     * compute this month stays within `capUsd` with it, under the spend lock. A run that already
     * has its reservation (a retried prepare) keeps it, whatever the cap. `repoMonthUsd` is the
     * repository's verify compute this month before this call.
     */
    async reserveVerify(
      runId: string,
      target: SpendTarget,
      costUsd: number,
      capUsd: number,
      now: Date,
    ): Promise<{ reserved: boolean; repoMonthUsd: number }> {
      return withTenant(db, tenantId, async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        const repo = target.repo.toLowerCase();
        const { month, day } = spendPeriod(now);
        const [totals] = await tx
          .select({ repoMonthUsd: sql<string>`coalesce(sum(${spendLedger.costUsd}), 0)` })
          .from(spendLedger)
          .where(
            and(
              eq(spendLedger.tenantId, tenantId),
              eq(spendLedger.kind, VERIFY_COMPUTE),
              eq(spendLedger.repo, repo),
              eq(spendLedger.month, month),
            ),
          );
        const repoMonthUsd = money(totals?.repoMonthUsd);
        const [mine] = await tx
          .select({ runId: spendLedger.runId })
          .from(spendLedger)
          .where(and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, runId)));
        if (mine !== undefined) return { reserved: true, repoMonthUsd };
        if (repoMonthUsd + costUsd > capUsd) return { reserved: false, repoMonthUsd };
        await tx
          .insert(spendLedger)
          .values({
            tenantId,
            runId,
            repo,
            prNumber: target.prNumber,
            month,
            day,
            costUsd: costUsd.toFixed(4),
            batches: 0,
            kind: VERIFY_COMPUTE,
          })
          .onConflictDoNothing({ target: spendLedger.runId });
        return { reserved: true, repoMonthUsd };
      });
    },
    /**
     * Settles a run at what its batches reported, or a verify run at its runner task's time.
     * Repeating it (a retried post) writes the same cost again. Returns the run's reserved estimate and its row, or undefined without one.
     * `review` is what its review batches cost, for the average (NIC-1672); `costUsd` stays the
     * total the caps count. Without it the row keeps none, and isn't in the average.
     * `ownKeyUsd` is the part of `costUsd` that ran on the tenant's own key (NIC-2447): only the
     * deployment's monthly cap leaves it out. Without it, the deployment paid for all of it.
     */
    async settle(
      runId: string,
      costUsd: number,
      review?: SettledReview,
      ownKeyUsd?: number,
    ): Promise<
      { repo: string; month: string; reservedUsd: number; wasSettled: boolean } | undefined
    > {
      return withTenant(db, tenantId, async (tx) => {
        const [before] = await tx
          .select({
            repo: spendLedger.repo,
            month: spendLedger.month,
            costUsd: spendLedger.costUsd,
            settled: spendLedger.settled,
          })
          .from(spendLedger)
          .where(and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, runId)))
          .for("update");
        if (before === undefined) return undefined;
        await tx
          .update(spendLedger)
          .set({
            costUsd: costUsd.toFixed(4),
            reviewCostUsd: review === undefined ? null : review.costUsd.toFixed(4),
            reviewBatches: review === undefined ? null : review.batches,
            ownKeyCostUsd: ownKeyUsd === undefined ? null : ownKeyUsd.toFixed(4),
            settled: true,
            updatedAt: sql`now()`,
          })
          .where(and(eq(spendLedger.tenantId, tenantId), eq(spendLedger.runId, runId)));
        return {
          repo: before.repo,
          month: before.month,
          reservedUsd: money(before.costUsd),
          wasSettled: before.settled,
        };
      });
    },
    /**
     * Reservations made before `before` that no post settled, oldest first, at most `limit`:
     * runs a newer push stopped, or that failed after their batches ran. Only `runIds`, when
     * given.
     */
    async unsettled(
      before: Date,
      limit: number,
      runIds?: readonly string[],
    ): Promise<UnsettledRun[]> {
      return withTenant(db, tenantId, async (tx) => {
        const rows = await tx
          .select({
            runId: spendLedger.runId,
            costUsd: spendLedger.costUsd,
            batches: spendLedger.batches,
            dispatched: spendLedger.dispatched,
            settleFacts: spendLedger.settleFacts,
            preparing,
            reservedAt: spendLedger.createdAt,
          })
          .from(spendLedger)
          .where(
            and(
              eq(spendLedger.tenantId, tenantId),
              eq(spendLedger.kind, MODEL),
              eq(spendLedger.settled, false),
              lt(spendLedger.createdAt, before),
              runIds === undefined ? undefined : inArray(spendLedger.runId, [...runIds]),
            ),
          )
          .orderBy(asc(spendLedger.createdAt))
          .limit(limit);
        return rows.map((row) => ({
          runId: row.runId,
          costUsd: money(row.costUsd),
          batches: row.batches,
          dispatched: row.dispatched,
          settleFacts: row.preparing ? null : row.settleFacts,
          preparing: row.preparing,
          reservedAt: row.reservedAt,
        }));
      });
    },
    /** Records the cap that kept batches of the run from running. */
    async markCapped(runId: string, kind: string): Promise<void> {
      await withTenant(db, tenantId, async (tx) => {
        await tx
          .update(reviewRuns)
          .set({ spendCap: kind })
          .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, runId)));
      });
    },
    /**
     * The cap on the PR's latest posted run at `headSha` other than `exceptRunId`, if that run
     * was capped: then a run that would be capped the same way has nothing new to say.
     */
    async lastCapped(
      pullRequestId: string,
      headSha: string,
      exceptRunId: string,
    ): Promise<string | undefined> {
      return withTenant(db, tenantId, async (tx) => {
        const [latest] = await tx
          .select({ spendCap: reviewRuns.spendCap })
          .from(reviewRuns)
          .where(
            and(
              eq(reviewRuns.tenantId, tenantId),
              eq(reviewRuns.pullRequestId, pullRequestId),
              eq(reviewRuns.headSha, headSha),
              ne(reviewRuns.id, exceptRunId),
              eq(reviewRuns.status, "succeeded"),
            ),
          )
          .orderBy(desc(reviewRuns.createdAt))
          .limit(1);
        return latest?.spendCap ?? undefined;
      });
    },
    /**
     * What the deployment paid for every other tenant this month, as one total, so without what
     * ran on their own keys (NIC-2447): with this tenant's own `monthUsd` less `monthOwnKeyUsd`,
     * what the deployment's monthly cap counts (NIC-2435). It names no
     * tenant, and neither it nor the sum may be shown to one. The ledger's row-level security
     * lets a transaction read one tenant, so each is read in its own, as `countGlobalActiveRuns`
     * does; one at a time, to leave a small pool its other connections. Call it outside a tenant
     * transaction. Tenants of any status count: a suspended one's spend was still paid for.
     */
    async otherTenantsMonthUsd(now: Date): Promise<number> {
      const { month } = spendPeriod(now);
      const others = await db
        .select({ id: tenants.id })
        .from(tenants)
        .where(ne(tenants.id, tenantId));
      let total = 0;
      for (const { id } of others) total += await paidMonthUsd(db, id, month);
      return total;
    },
    /**
     * This month's spend for this tenant, the part of it that ran on its own key, and its spend
     * for each of `repos` (lower-cased keys).
     */
    async monthTotals(
      repos: readonly string[],
      now: Date,
    ): Promise<{ monthUsd: number; ownKeyUsd: number; repos: Map<string, number> }> {
      return withTenant(db, tenantId, async (tx) => {
        const { month } = spendPeriod(now);
        const [all] = await tx
          .select({
            cost: sql<string>`coalesce(sum(${spendLedger.costUsd}), 0)`,
            ownKey: sql<string>`coalesce(sum(${ownKeyCost}), 0)`,
          })
          .from(spendLedger)
          .where(
            and(
              eq(spendLedger.tenantId, tenantId),
              eq(spendLedger.month, month),
              eq(spendLedger.kind, MODEL),
            ),
          );
        const lowered = [...new Set(repos.map((repo) => repo.toLowerCase()))];
        const rows =
          lowered.length === 0
            ? []
            : await tx
                .select({
                  repo: spendLedger.repo,
                  cost: sql<string>`coalesce(sum(${spendLedger.costUsd}), 0)`,
                })
                .from(spendLedger)
                .where(
                  and(
                    eq(spendLedger.tenantId, tenantId),
                    eq(spendLedger.month, month),
                    eq(spendLedger.kind, MODEL),
                    inArray(spendLedger.repo, lowered),
                  ),
                )
                .groupBy(spendLedger.repo);
        return {
          monthUsd: money(all?.cost),
          ownKeyUsd: money(all?.ownKey),
          repos: new Map(rows.map((row) => [row.repo, money(row.cost)])),
        };
      });
    },
    /** UTC day and UTC month model spend totals for this tenant (`NIC-1552`). */
    async dayTotals(now: Date): Promise<{
      day: string;
      month: string;
      dayUsd: number;
      monthUsd: number;
      dayRuns: number;
      monthRuns: number;
    }> {
      return withTenant(db, tenantId, async (tx) => {
        const { month, day } = spendPeriod(now);
        const [row] = await tx
          .select({
            monthUsd: sql<string>`coalesce(sum(${spendLedger.costUsd}), 0)`,
            dayUsd: sql<string>`coalesce(sum(${spendLedger.costUsd}) filter (where ${spendLedger.day} = ${day}), 0)`,
            monthRuns: sql<number>`count(*)`,
            dayRuns: sql<number>`count(*) filter (where ${spendLedger.day} = ${day})`,
          })
          .from(spendLedger)
          .where(
            and(
              eq(spendLedger.tenantId, tenantId),
              eq(spendLedger.month, month),
              eq(spendLedger.kind, MODEL),
            ),
          );
        return {
          day,
          month,
          dayUsd: money(row?.dayUsd),
          monthUsd: money(row?.monthUsd),
          dayRuns: Number(row?.dayRuns ?? 0),
          monthRuns: Number(row?.monthRuns ?? 0),
        };
      });
    },
  };
}

export type PostgresSpend = ReturnType<typeof postgresSpend>;
