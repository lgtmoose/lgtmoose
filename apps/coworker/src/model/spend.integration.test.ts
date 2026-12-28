import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";

import { runMigrations } from "../queue/index.js";
import {
  createSpendBudget,
  forgetOldSpendAskers,
  readRoutinesSpend,
  readMonthSpend,
  readRoutineSpend,
} from "./spend.js";
import { dropTestDatabase } from "../testing/database.js";

/** Runs the spend budget against a real Postgres, as the queue's integration test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const general = { workspaceId: "T1", channelId: "C-general" };
const random = { workspaceId: "T1", channelId: "C-random" };

describe.skipIf(adminUrl === undefined)("the spend budget on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;
  let databaseUrl: string;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    databaseUrl = url.toString();
    pool = new pg.Pool({ connectionString: databaseUrl });
  });

  beforeEach(async () => {
    await pool.query("truncate coworker_spend, coworker_spend_alerts");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("declines a turn whose reservation would pass the cap, counting open reservations in full", async () => {
    const budget = createSpendBudget(pool, { capUsd: 1 });
    expect(await readMonthSpend(pool)).toBe(0);
    const first = await budget.reserve(general, 0.6);
    expect(first.ok).toBe(true);
    expect(await readMonthSpend(pool)).toBe(0.6);
    expect(await budget.reserve(random, 0.5)).toEqual({
      ok: false,
      spentUsd: 0.6,
      capUsd: 1,
      alerts: [],
    });
    expect((await budget.reserve(random, 0.4)).ok).toBe(true);
  });

  it("reads a month from its first moment by the index on created_at (NIC-2360)", async () => {
    await pool.query(
      `insert into coworker_spend (period, workspace_id, channel_id, reserved_usd, created_at)
       select to_char(moment, 'YYYY-MM'), 'T1', 'C-general', 0.5, moment at time zone 'UTC'
       from (select date_trunc('month', now() at time zone 'UTC') + shift as moment
             from unnest(array[interval '0', interval '-1 microsecond']) as shift) as moments`,
    );
    expect(await readMonthSpend(pool)).toBe(0.5);
    const budget = createSpendBudget(pool, { capUsd: 1 });
    expect(await budget.reserve(general, 0.6)).toMatchObject({ ok: false, spentUsd: 0.5 });

    const client = await pool.connect();
    const plans: string[] = [];
    const month = await budget.report();
    try {
      // The table is tiny here, so Postgres would read all of it.
      await client.query("set enable_seqscan = off");
      const explained = {
        query: async (text: string, values?: unknown[]) => {
          const { rows } = await client.query(`explain ${text}`, values);
          plans.push(JSON.stringify(rows));
          return {
            rows: [{ ...month, turns: "0", channels: [], people: [] }],
          };
        },
      } as unknown as pg.Pool;
      await readMonthSpend(explained);
      await readRoutineSpend(explained, 1);
      await readRoutinesSpend(explained);
      const reads = createSpendBudget(explained, { capUsd: 1 });
      await reads.byChannel();
      await reads.report();
      await reads.report(5, "previous");
      await reads.daily();
      await reads.turns();
      await reads.turns(month.period);
    } finally {
      client.release(true);
    }
    // Every read of a month, not only the cap check's (NIC-2561).
    expect(plans).toHaveLength(9);
    for (const plan of plans) expect(plan).toMatch(/Index Cond: \((s\.)?created_at >= /);
  });

  it("counts a settled turn at what it cost, freeing the rest of its reservation", async () => {
    const budget = createSpendBudget(pool, { capUsd: 1 });
    const first = await budget.reserve(general, 0.8);
    if (!first.ok) throw new Error("expected a reservation");
    await budget.settle(first.id, 0.1);
    expect((await budget.reserve(random, 0.8)).ok).toBe(true);
  });

  it("sums one routine's finished runs this month, and no running one, person's turns or other routine's (NIC-1978)", async () => {
    const budget = createSpendBudget(pool, { capUsd: 100 });
    const run = await budget.reserve({ ...general, userId: "U1", routineId: 7 }, 1);
    await budget.reserve({ ...general, userId: "U1", routineId: 7 }, 2);
    await budget.reserve({ ...general, userId: "U1", routineId: 8 }, 4);
    await budget.reserve({ ...general, userId: "U1" }, 8);
    if (!run.ok) throw new Error("expected a reservation");
    await budget.settle(run.id, 0.25);
    const { period } = await budget.report();
    expect(await readRoutineSpend(pool, 7)).toEqual({ period, spentUsd: 0.25 });
    expect(await readRoutineSpend(pool, 9)).toEqual({ period, spentUsd: 0 });
    expect(await readRoutinesSpend(pool)).toEqual(
      new Map([
        [7, 0.25],
        [8, 0],
      ]),
    );
    await pool.query("update coworker_spend set period = '2020-01'");
    expect(await readRoutinesSpend(pool)).toEqual(new Map());
    expect(await readRoutineSpend(pool, 7)).toEqual({ period, spentUsd: 0 });
    // The routine's own row names its creator, so the routine goes when the asker does.
    await pool.query("update coworker_spend set created_at = '2020-01-01'");
    expect(await forgetOldSpendAskers(pool, { now: new Date("2027-01-01") })).toBe(4);
    const { rows } = await pool.query("select 1 from coworker_spend where routine_id is not null");
    expect(rows).toEqual([]);
  });

  it("lets turns reserving at once pass the cap together never", async () => {
    const budget = createSpendBudget(pool, { capUsd: 1 });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => budget.reserve(general, 0.25)),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(4);
  });

  it("alerts at 75% and 90% once a month each, and settling twice changes nothing", async () => {
    const budget = createSpendBudget(pool, { capUsd: 10 });
    const ids: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const reservation = await budget.reserve(general, 1);
      if (!reservation.ok) throw new Error("expected a reservation");
      ids.push(reservation.id);
    }
    // Alerts follow settled spend only: four dollars reserved is not four dollars spent.
    expect(await budget.settle(ids[0]!, 1)).toEqual({ alerts: [] });
    expect(await budget.settle(ids[1]!, 7)).toEqual({ alerts: [75] });
    // Again, as when the first answer never arrived (NIC-2416): the same alerts, at the same cost.
    expect(await budget.settle(ids[1]!, 9)).toEqual({ alerts: [75] });
    expect(await budget.settle(ids[0]!, 9)).toEqual({ alerts: [] });
    expect(await readMonthSpend(pool)).toBe(10);
    expect(await budget.settle(ids[2]!, 1.5)).toEqual({ alerts: [90] });
    expect(await budget.settle(ids[3]!, 0)).toEqual({ alerts: [] });
  });

  it("sends no alert for a month that has ended (NIC-2400)", async () => {
    const budget = createSpendBudget(pool, { capUsd: 10 });
    const reservation = await budget.reserve(general, 1);
    if (!reservation.ok) throw new Error("expected a reservation");
    await pool.query(
      `update coworker_spend set period = '2020-01', created_at = '2020-01-31T23:59:30Z'`,
    );
    expect(await budget.settle(reservation.id, 9.5)).toEqual({ alerts: [] });
  });

  it("returns an alert again once it couldn't be sent (NIC-2627)", async () => {
    const budget = createSpendBudget(pool, { capUsd: 10 });
    const settle = async (costUsd: number) => {
      const reservation = await budget.reserve(general, 0);
      if (!reservation.ok) throw new Error("refused");
      return (await budget.settle(reservation.id, costUsd)).alerts;
    };
    expect(await settle(9)).toEqual([75, 90]);
    // Another cap's alerts are its own.
    await createSpendBudget(pool, { capUsd: 20 }).offerAgain([75, 90]);
    expect(await settle(0)).toEqual([]);
    // 90% was returned meanwhile, and its message covers 75%.
    await budget.offerAgain([75]);
    expect(await settle(0)).toEqual([]);
    await budget.offerAgain([75, 90]);
    expect(await settle(0)).toEqual([75, 90]);
    await budget.offerAgain([90]);
    expect(await settle(0)).toEqual([90]);
    expect(await settle(0)).toEqual([]);
  });

  it("alerts again under a raised cap, once each (NIC-2136)", async () => {
    const spend = async (capUsd: number, costUsd: number) => {
      const budget = createSpendBudget(pool, { capUsd });
      const reservation = await budget.reserve(general, 1);
      if (!reservation.ok) throw new Error("expected a reservation");
      return (await budget.settle(reservation.id, costUsd)).alerts;
    };
    expect(await spend(100, 92)).toEqual([75, 90]);
    expect(await spend(200, 10)).toEqual([]);
    expect(await spend(200, 50)).toEqual([75]);
    expect(await spend(200, 1)).toEqual([]);
    expect(await spend(200, 30)).toEqual([90]);
    expect(await spend(200, 1)).toEqual([]);
  });

  it("alerts when a cap lowered below the month's spend refuses a turn, once (NIC-2530)", async () => {
    const before = createSpendBudget(pool, { capUsd: 100 });
    const reservation = await before.reserve(general, 1);
    if (!reservation.ok) throw new Error("expected a reservation");
    expect(await before.settle(reservation.id, 60)).toEqual({ alerts: [] });
    const lowered = createSpendBudget(pool, { capUsd: 50 });
    expect(await lowered.reserve(general, 1)).toMatchObject({ ok: false, alerts: [75, 90] });
    expect(await lowered.reserve(general, 1)).toMatchObject({ ok: false, alerts: [] });
  });

  it("still returns a refusal, and its alerts, when recording them or the commit's answer fails (NIC-2530)", async () => {
    const before = createSpendBudget(pool, { capUsd: 100 });
    const reservation = await before.reserve(general, 1);
    if (!reservation.ok) throw new Error("expected a reservation");
    await before.settle(reservation.id, 60);
    const failing = (failAt: RegExp) =>
      ({
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (text: string, values?: unknown[]) => {
              const result = await client.query(text, values);
              if (failAt.test(text)) throw new Error("Connection terminated unexpectedly");
              return result;
            },
            release: () => client.release(),
          };
        },
      }) as unknown as pg.Pool;
    const unrecorded = createSpendBudget(failing(/insert into coworker_spend_alerts/), {
      capUsd: 50,
    });
    expect(await unrecorded.reserve(general, 1)).toMatchObject({ ok: false, alerts: [] });
    // Rolled back, so the next refusal offers them.
    const lossy = failing(/^commit$/);
    const refused = await createSpendBudget(lossy, { capUsd: 50 }).reserve(general, 1);
    expect(refused).toMatchObject({ ok: false, alerts: [75, 90] });
    // A turn that would have started isn't: its reservation may not be recorded.
    await expect(createSpendBudget(lossy, { capUsd: 500 }).reserve(general, 1)).rejects.toThrow(
      "terminated",
    );
  });

  it("doesn't alert on open reservations, so a later real crossing still alerts", async () => {
    const budget = createSpendBudget(pool, { capUsd: 100 });
    const ids: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      const reservation = await budget.reserve(general, 8);
      if (!reservation.ok) throw new Error("expected a reservation");
      ids.push(reservation.id);
    }
    expect(await budget.settle(ids[0]!, 0.5)).toEqual({ alerts: [] });
    expect(await budget.settle(ids[1]!, 80)).toEqual({ alerts: [75] });
  });

  it("reports the month's spend per channel, most first", async () => {
    const budget = createSpendBudget(pool, { capUsd: 10 });
    const a = await budget.reserve(general, 1);
    const b = await budget.reserve(random, 2);
    await budget.reserve(random, 0.5);
    if (!a.ok || !b.ok) throw new Error("expected reservations");
    await budget.settle(a.id, 0.25);
    await budget.settle(b.id, 0.5);
    expect(await budget.byChannel()).toEqual([
      { ...random, costUsd: 1 },
      { ...general, costUsd: 0.25 },
    ]);
  });

  it("starts each calendar month afresh", async () => {
    const budget = createSpendBudget(pool, { capUsd: 1 });
    await pool.query(
      `insert into coworker_spend (period, workspace_id, channel_id, reserved_usd, cost_usd)
       values ('2000-01', 'T1', 'C-general', 5, 5)`,
    );
    expect((await budget.reserve(general, 1)).ok).toBe(true);
    expect(await budget.byChannel()).toEqual([{ ...general, costUsd: 1 }]);
  });

  it("reports the month so far: settled, open, turns, and top channels and people (NIC-1633)", async () => {
    const budget = createSpendBudget(pool, { capUsd: 10 });
    await pool.query(
      `insert into coworker_spend (period, workspace_id, channel_id, reserved_usd, cost_usd)
       values ('2000-01', 'T1', 'C-general', 5, 5),
              (to_char(now() at time zone 'UTC', 'YYYY-MM'), 'T1', 'C-general', 1, 0.1)`,
    );
    const a = await budget.reserve({ ...general, userId: "U-ana" }, 1);
    const b = await budget.reserve({ ...random, userId: "U-ben" }, 2);
    await budget.reserve({ ...random, userId: "U-ana" }, 0.5);
    if (!a.ok || !b.ok) throw new Error("expected reservations");
    await budget.settle(a.id, 0.25);
    await budget.settle(b.id, 0.5);

    const report = await budget.report(1);
    expect(report.period).toMatch(/^\d{4}-\d{2}$/);
    expect(report.asOf).toBeInstanceOf(Date);
    expect(report.settledUsd).toBeCloseTo(0.85);
    expect(report.openUsd).toBe(0.5);
    expect(report.turns).toBe(4);
    expect(report.topChannels).toEqual([{ ...random, costUsd: 1 }]);
    expect(report.topPeople).toEqual([{ workspaceId: "T1", userId: "U-ana", costUsd: 0.75 }]);
    expect((await budget.report()).topPeople).toEqual([
      { workspaceId: "T1", userId: "U-ana", costUsd: 0.75 },
      { workspaceId: "T1", userId: "U-ben", costUsd: 0.5 },
    ]);
  });

  it("reports the month before, and only it, when asked (NIC-1645)", async () => {
    const budget = createSpendBudget(pool, { capUsd: 10 });
    const today = new Date();
    const previous = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
    const period = previous.toISOString().slice(0, 7);
    const before = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 2, 1));
    await pool.query(
      `insert into coworker_spend (period, workspace_id, channel_id, user_id, reserved_usd, cost_usd)
       values ($1, 'T1', 'C-general', 'U-ana', 2, 1.5),
              ($1, 'T1', 'C-random', null, 0.5, null),
              ($2, 'T1', 'C-general', 'U-ana', 9, 9),
              (to_char(now() at time zone 'UTC', 'YYYY-MM'), 'T1', 'C-general', 'U-ana', 4, 4)`,
      [period, before.toISOString().slice(0, 7)],
    );
    const report = await budget.report(5, "previous");
    expect(report).toMatchObject({
      period,
      settledUsd: 1.5,
      openUsd: 0.5,
      turns: 2,
      topChannels: [
        { ...general, costUsd: 1.5 },
        { ...random, costUsd: 0.5 },
      ],
      topPeople: [{ workspaceId: "T1", userId: "U-ana", costUsd: 1.5 }],
    });
    expect((await budget.report()).settledUsd).toBe(4);
  });

  it("adds up DMs instead of listing them as channels (NIC-2265)", async () => {
    const budget = createSpendBudget(pool, { capUsd: 10 });
    await budget.reserve(general, 0.25);
    const dm = await budget.reserve({ workspaceId: "T1", channelId: "D0ANA" }, 3);
    if (!dm.ok) throw new Error("expected a reservation");
    await budget.settle(dm.id, 2);
    await budget.reserve({ workspaceId: "T1", channelId: "D0BEN" }, 1);
    const report = await budget.report(1);
    expect(report.topChannels).toEqual([{ ...general, costUsd: 0.25 }]);
    expect(report.dmUsd).toBe(3);
  });

  it("reports an empty month as nothing spent", async () => {
    const report = await createSpendBudget(pool, { capUsd: 10 }).report();
    expect(report).toMatchObject({
      settledUsd: 0,
      openUsd: 0,
      turns: 0,
      dmUsd: 0,
      topChannels: [],
      topPeople: [],
    });
  });

  it("lists the month's turns, oldest first, with who asked and what each cost (NIC-1635)", async () => {
    const budget = createSpendBudget(pool, { capUsd: 10 });
    await pool.query(
      `insert into coworker_spend (period, workspace_id, channel_id, reserved_usd, cost_usd)
       values ('2000-01', 'T1', 'C-general', 5, 5)`,
    );
    const a = await budget.reserve({ ...general, userId: "U-ana" }, 1);
    await budget.reserve(random, 2);
    if (!a.ok) throw new Error("expected a reservation");
    await budget.settle(a.id, 0.25);
    const { period, turns } = await budget.turns();
    expect(period).toMatch(/^\d{4}-\d{2}$/);
    expect(turns.map(({ createdAt: _createdAt, ...rest }) => rest)).toEqual([
      { ...general, userId: "U-ana", reservedUsd: 1, costUsd: 0.25 },
      { ...random, userId: null, reservedUsd: 2, costUsd: null },
    ]);
    expect(turns[0]?.createdAt).toBeInstanceOf(Date);
  });

  it("lists the turns of the month asked for, not this one (NIC-1931)", async () => {
    await pool.query(
      `insert into coworker_spend (period, workspace_id, channel_id, reserved_usd, cost_usd)
       values ('1999-12', 'T1', 'C-old', 3, 2)`,
    );
    await createSpendBudget(pool, { capUsd: 10 }).reserve(general, 1);
    const { period, turns } = await createSpendBudget(pool, { capUsd: 10 }).turns("1999-12");
    expect(period).toBe("1999-12");
    expect(turns.map((turn) => turn.channelId)).toEqual(["C-old"]);
  });

  it("lists no turns for a month that has none, and still names the month", async () => {
    const { period, turns } = await createSpendBudget(pool, { capUsd: 10 }).turns();
    expect(period).toMatch(/^\d{4}-\d{2}$/);
    expect(turns).toEqual([]);
  });

  it("sums each UTC day of the month, a running turn at its reservation (NIC-1636)", async () => {
    // A session in another time zone, so 23:59 UTC on the 1st is still the 1st only by UTC days.
    const eastern = new pg.Pool({
      connectionString: databaseUrl,
      options: "-c timezone=America/New_York",
    });
    onTestFinished(() => eastern.end());
    const budget = createSpendBudget(eastern, { capUsd: 10 });
    const month = `to_char(now() at time zone 'UTC', 'YYYY-MM')`;
    await pool.query(
      `insert into coworker_spend
         (period, workspace_id, channel_id, reserved_usd, cost_usd, created_at)
       values
         (${month}, 'T1', 'C1', 1, 0.5, (${month} || '-01T23:59:00Z')::timestamptz),
         (${month}, 'T1', 'C1', 1, null, (${month} || '-02T00:00:00Z')::timestamptz),
         (${month}, 'T1', 'C2', 2, 0.25, (${month} || '-02T12:00:00Z')::timestamptz),
         ('2000-01', 'T1', 'C1', 5, 5, '2000-01-02T12:00:00Z')`,
    );
    const days = await budget.daily();
    const period = (await budget.report()).period;
    expect(days).toEqual([
      { day: `${period}-01`, costUsd: 0.5, turns: 1 },
      { day: `${period}-02`, costUsd: 1.25, turns: 2 },
    ]);
  });

  it("has no days for a month without turns", async () => {
    expect(await createSpendBudget(pool, { capUsd: 10 }).daily()).toEqual([]);
  });

  it("blanks the asker on rows older than 13 calendar months, in batches, and keeps the rest (NIC-1696)", async () => {
    // 31 March less 13 months is 28 February: Postgres keeps the day within the month.
    const now = new Date("2027-03-31T12:00:00.000Z");
    const rows: [string, string | null][] = [
      ["2026-01-15T00:00:00.000Z", "U-old"],
      ["2026-02-28T11:59:59.000Z", "U-just-past"],
      ["2026-02-28T12:00:01.000Z", "U-just-within"],
      ["2026-12-01T00:00:00.000Z", "U-recent"],
      ["2025-06-01T00:00:00.000Z", null],
    ];
    for (const [createdAt, userId] of rows) {
      await pool.query(
        `insert into coworker_spend
           (period, workspace_id, channel_id, user_id, reserved_usd, cost_usd, created_at, settled_at)
         values (to_char($1::timestamptz at time zone 'UTC', 'YYYY-MM'), 'T1', 'C-general', $2, 1, 0.5, $1, $1)`,
        [createdAt, userId],
      );
    }
    expect(await forgetOldSpendAskers(pool, { now, batchSize: 1 })).toBe(2);
    const left = await pool.query<{ created_at: Date; user_id: string | null; cost_usd: number }>(
      "select created_at, user_id, cost_usd from coworker_spend order by created_at",
    );
    expect(left.rows.map((row) => row.user_id)).toEqual([
      null,
      null,
      null,
      "U-just-within",
      "U-recent",
    ]);
    expect(left.rows.every((row) => row.cost_usd === 0.5)).toBe(true);
    expect(await forgetOldSpendAskers(pool, { now })).toBe(0);
  });

  it("counts the 13 months in UTC in a session in another time zone (NIC-1696)", async () => {
    // New York is on daylight time on 31 March and on standard time on 28 February, an hour apart.
    const eastern = new pg.Pool({
      connectionString: databaseUrl,
      options: "-c timezone=America/New_York",
    });
    onTestFinished(() => eastern.end());
    for (const [createdAt, userId] of [
      ["2026-02-28T11:59:59.000Z", "U-just-past"],
      ["2026-02-28T12:00:01.000Z", "U-just-within"],
    ]) {
      await pool.query(
        `insert into coworker_spend (period, workspace_id, channel_id, user_id, reserved_usd, created_at)
         values ('2026-02', 'T1', 'C-general', $2, 1, $1)`,
        [createdAt, userId],
      );
    }
    const now = new Date("2027-03-31T12:00:00.000Z");
    expect(await forgetOldSpendAskers(eastern, { now })).toBe(1);
    const left = await pool.query<{ user_id: string | null }>(
      "select user_id from coworker_spend order by created_at",
    );
    expect(left.rows.map((row) => row.user_id)).toEqual([null, "U-just-within"]);
  });
});
