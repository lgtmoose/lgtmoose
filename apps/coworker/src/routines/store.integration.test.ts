import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../queue/index.js";
import { dropTestDatabase, interruptedPool } from "../testing/database.js";
import {
  createRoutineStore,
  CREATOR_DEACTIVATED_REASON,
  CREATOR_REFUSED_REASON,
  MAX_ROUTINES,
  NO_MORE_RUNS_REASON,
  pruneRoutineRequests,
  REQUEST_BODY_RETENTION_MS,
  type NewRoutine,
} from "./store.js";

/** The routine store against a real Postgres (NIC-1943). */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const routine: NewRoutine = {
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  createdBy: "U-admin",
  schedule: "weekdays at 09:00",
  timeZone: "Europe/London",
  prompt: "What changed overnight?",
  nextRunAt: new Date("2027-01-04T09:00:00.000Z"),
};

describe.skipIf(adminUrl === undefined)("the routine store on Postgres (NIC-1943)", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    pool = new pg.Pool({ connectionString: url.toString() });
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("adds, lists and deletes a workspace's routines", async () => {
    const store = createRoutineStore(pool);
    const first = await store.add(routine);
    const second = await store.add({ ...routine, channelId: "C2", prompt: "Open tickets?" });
    expect(first.ok && second.ok).toBe(true);
    await store.add({ ...routine, workspaceId: "T-other" });
    const listed = await store.list("slack", "T1");
    expect(listed.map((row) => row.channelId)).toEqual(["C1", "C2"]);
    expect(listed[0]).toMatchObject({ ...routine, pausedAt: undefined, pausedReason: undefined });
    if (!first.ok) throw new Error("not added");
    expect(await store.get("slack", "T1", first.id)).toMatchObject(routine);
    expect(await store.get("slack", "T-other", first.id)).toBeUndefined();
    // Another workspace's number deletes nothing here.
    expect(await store.remove("slack", "T-other", first.id)).toBe(false);
    expect(await store.remove("slack", "T1", first.id)).toBe(true);
    expect(await store.remove("slack", "T1", first.id)).toBe(false);
    expect((await store.list("slack", "T1")).map((row) => row.channelId)).toEqual(["C2"]);
  });

  it("claims due routines once, sets their next run, and pauses one with no runs left (NIC-1961)", async () => {
    const store = createRoutineStore(pool);
    const workspaceId = "T-due";
    // Earlier than every other test's routines, so only these are due.
    const dueAt = new Date("2020-01-06T09:00:00.000Z");
    const at = new Date("2020-01-06T09:00:30.000Z");
    const one = await store.add({ ...routine, workspaceId, nextRunAt: dueAt });
    const done = await store.add({
      ...routine,
      workspaceId,
      channelId: "C-done",
      nextRunAt: dueAt,
    });
    await store.add({
      ...routine,
      workspaceId,
      prompt: "Later",
      nextRunAt: new Date("2020-01-06T10:00:00.000Z"),
    });
    if (!one.ok || !done.ok) throw new Error("not added");
    const next = new Date("2020-01-07T09:00:00.000Z");
    const nextOf = (row: { id: number }) => (row.id === done.id ? undefined : next);
    // Another claim holds the first: this one skips it rather than waiting, and pauses the one
    // with no runs left without returning it.
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from coworker_routines where id = $1 for update", [one.id]);
      expect(await store.claimDue(at, 10, nextOf)).toEqual([]);
      await holder.query("rollback");
    } finally {
      holder.release();
    }
    const claimed = await store.claimDue(at, 10, nextOf);
    expect(claimed.map((row) => [row.id, row.dueAt, row.nextRunAt])).toEqual([
      [one.id, dueAt, next],
    ]);
    // Claimed once: the same minute claims nothing again.
    expect(await store.claimDue(at, 10, () => next)).toEqual([]);
    const listed = await store.list("slack", workspaceId);
    expect(listed.find((row) => row.id === done.id)).toMatchObject({
      pausedReason: NO_MORE_RUNS_REASON,
    });
    expect(listed.find((row) => row.id === one.id)?.nextRunAt).toEqual(next);
  });

  it("gives a due routine to one of two passes at once (NIC-2553)", async () => {
    const workspaceId = "T-twice";
    const dueAt = new Date("2018-01-08T09:00:00.000Z");
    const added = await createRoutineStore(pool).add({ ...routine, workspaceId, nextRunAt: dueAt });
    if (!added.ok) throw new Error("not added");
    const next = new Date("2030-01-07T09:00:00.000Z");
    const ids = (due: readonly { readonly id: number }[]) => due.map(({ id }) => id);
    let other: number[] | undefined;
    // The other pass looks once this one has read the routine, before it moves the next run.
    const interrupted = interruptedPool(pool, async (statement) => {
      if (!statement.includes("set next_run_at") || other !== undefined) return;
      other = ids(await createRoutineStore(pool).claimDue(dueAt, 10, () => next));
    });
    expect(ids(await createRoutineStore(interrupted).claimDue(dueAt, 10, () => next))).toEqual([
      added.id,
    ]);
    expect(other).toEqual([]);
  });

  it("keeps a routine's webhook as it was when changing it fails part-way (NIC-2553)", async () => {
    const workspaceId = "T-part";
    const store = createRoutineStore(pool);
    const added = await store.add({ ...routine, workspaceId });
    if (!added.ok) throw new Error("not added");
    const sealed = Buffer.from("first");
    await store.setWebhook("slack", workspaceId, added.id, sealed);
    const failing = interruptedPool(pool, async (statement) => {
      if (statement.startsWith("delete")) throw new Error("connection lost");
    });
    await expect(
      createRoutineStore(failing).setWebhook(
        "slack",
        workspaceId,
        added.id,
        Buffer.from("second"),
        true,
      ),
    ).rejects.toThrow("connection lost");
    expect(await store.webhook(added.id)).toEqual({ sealed, readsBody: false });
  });

  it("pauses a routine once, keeping its first reason, so a claim skips it (NIC-1962)", async () => {
    const store = createRoutineStore(pool);
    const workspaceId = "T-pause";
    const dueAt = new Date("2020-02-03T09:00:00.000Z");
    const added = await store.add({ ...routine, workspaceId, nextRunAt: dueAt });
    if (!added.ok) throw new Error("not added");
    expect(await store.pause(added.id, CREATOR_REFUSED_REASON)).toBe(true);
    expect(await store.pause(added.id, "another reason")).toBe(false);
    expect(await store.pause(-1, CREATOR_REFUSED_REASON)).toBe(false);
    expect(await store.get("slack", workspaceId, added.id)).toMatchObject({
      pausedReason: CREATOR_REFUSED_REASON,
    });
    const claimed = await store.claimDue(new Date("2020-02-03T09:00:30.000Z"), 10, () => dueAt);
    expect(claimed.map((row) => row.id)).not.toContain(added.id);
  });

  it("remembers the month a routine's creator was told of its cap (NIC-1978)", async () => {
    const store = createRoutineStore(pool);
    const workspaceId = "T-capped";
    const added = await store.add({ ...routine, workspaceId });
    if (!added.ok) throw new Error("not added");
    expect((await store.get("slack", workspaceId, added.id))?.cappedPeriod).toBeUndefined();
    await store.toldCapped(added.id, "2027-01");
    expect((await store.get("slack", workspaceId, added.id))?.cappedPeriod).toBe("2027-01");
    await store.toldCapped(added.id, undefined);
    expect((await store.get("slack", workspaceId, added.id))?.cappedPeriod).toBeUndefined();
  });

  it("pauses every routine a deactivated account created, and no one else's (NIC-1969)", async () => {
    const store = createRoutineStore(pool);
    const add = async (workspaceId: string, createdBy: string, prompt = "Any?") => {
      const added = await store.add({ ...routine, workspaceId, createdBy, prompt });
      if (!added.ok) throw new Error("not added");
      return added.id;
    };
    const first = await add("T-leaver", "U-leaver");
    const elsewhere = await add("T-leaver-2", "U-leaver");
    const already = await add("T-leaver", "U-leaver", "Another?");
    await store.pause(already, CREATOR_REFUSED_REASON);
    const other = await add("T-leaver", "U-stays");
    const pause = () => store.pauseCreatedBy("slack", "U-leaver", CREATOR_DEACTIVATED_REASON);
    expect(await pause()).toBe(2);
    const reason = async (workspaceId: string, id: number) =>
      (await store.get("slack", workspaceId, id))?.pausedReason;
    expect(await reason("T-leaver", first)).toBe(CREATOR_DEACTIVATED_REASON);
    expect(await reason("T-leaver-2", elsewhere)).toBe(CREATOR_DEACTIVATED_REASON);
    expect(await reason("T-leaver", already)).toBe(CREATOR_REFUSED_REASON);
    expect(await store.get("slack", "T-leaver", other)).toMatchObject({ pausedAt: undefined });
    // Slack may send the event again: nothing is left to pause.
    expect(await pause()).toBe(0);
  });

  it("starts a routine from its webhook once in a window, and not when it is paused (NIC-1973)", async () => {
    const store = createRoutineStore(pool);
    const workspaceId = "T-webhook";
    // Earlier than every other test's routines, so only this one is due.
    const nextRunAt = new Date("2019-03-03T09:00:00.000Z");
    const added = await store.add({ ...routine, workspaceId, nextRunAt });
    if (!added.ok) throw new Error("not added");
    const { id } = added;
    const at = (seconds: number) => new Date(Date.UTC(2019, 2, 2, 9, 0, seconds));
    const [first, second] = [Buffer.from("sealed one"), Buffer.from("sealed two")];
    expect(await store.webhook(id)).toBeUndefined();
    expect(await store.webhook(-1)).toBeUndefined();
    expect(await store.setWebhook("slack", "T-other", id, first)).toBe(false);
    expect(await store.setWebhook("slack", workspaceId, id, first)).toBe(true);
    expect(await store.webhook(id)).toEqual({ sealed: first, readsBody: false });
    expect(await store.get("slack", workspaceId, id)).toMatchObject({ webhook: true });

    const take = (signed: number, now: number, since: number, sealed = first, start = true) =>
      store.takeWebhook(id, sealed, {
        signedAt: at(signed),
        now: at(now),
        since: at(since),
        start,
      });
    const due = async () => (await store.get("slack", workspaceId, id))?.nextRunAt;
    // Another secret's request counts for nothing; one with `start` false is only recorded.
    expect(await take(8, 12, 0, second)).toBe(false);
    expect(await take(8, 12, 0, first, false)).toBe(false);
    expect(await take(8, 12, 0)).toBe(false);
    expect(await due()).toEqual(nextRunAt);

    // A burst makes it due once, for the scheduler to claim as any due run.
    const burst = await Promise.all([9, 9, 10, 11, 12, 12, 13, 14].map((s) => take(s, 12, 0)));
    expect(burst.filter(Boolean)).toHaveLength(1);
    const claimed = await store.claimDue(at(30), 10, () => nextRunAt);
    expect(claimed.map((row) => [row.id, row.dueAt])).toEqual([[id, at(12)]]);
    expect(await store.claimDue(at(30), 10, () => nextRunAt)).toEqual([]);
    expect(await take(40, 40, 11)).toBe(false);
    // One sent again counts for nothing, though the window has passed.
    expect(await take(40, 41, 12)).toBe(false);
    expect(await take(41, 41, 12)).toBe(true);
    // A run already due stays due from when it was.
    expect(await take(50, 50, 50)).toBe(true);
    expect(await due()).toEqual(at(41));

    await store.pause(id, CREATOR_REFUSED_REASON);
    expect(await take(59, 59, 59)).toBe(false);
    expect(await store.setWebhook("slack", workspaceId, id, undefined)).toBe(true);
    expect(await store.webhook(id)).toBeUndefined();
    expect(await store.get("slack", workspaceId, id)).toMatchObject({ webhook: false });
  });

  it("keeps a webhook request's body for the one run it started, for a day (NIC-1980)", async () => {
    const store = createRoutineStore(pool);
    const workspaceId = "T-body";
    const nextRunAt = new Date("2019-04-03T09:00:00.000Z");
    const added = await store.add({ ...routine, workspaceId, nextRunAt });
    if (!added.ok) throw new Error("not added");
    const { id } = added;
    const at = (seconds: number) => new Date(Date.UTC(2019, 3, 2, 9, 0, seconds));
    const sealed = Buffer.from("sealed");
    const take = (second: number, body: string, start = true) =>
      store.takeWebhook(id, sealed, {
        signedAt: at(second),
        now: at(second),
        since: at(second - 1),
        start,
        body,
      });
    const kept = async () => {
      const { rows } = await pool.query<{ body: string }>(
        "select body from coworker_routine_requests where routine_id = $1 order by id",
        [id],
      );
      return rows.map((row) => row.body);
    };
    // Off by default: the body isn't kept, whatever the caller passes.
    await store.setWebhook("slack", workspaceId, id, sealed);
    expect(await take(1, "not wanted")).toBe(true);
    expect(await kept()).toEqual([]);

    await store.setWebhook("slack", workspaceId, id, sealed, true);
    expect(await store.webhook(id)).toEqual({ sealed, readsBody: true });
    expect(await store.get("slack", workspaceId, id)).toMatchObject({ webhookReadsBody: true });
    // A request that starts nothing keeps nothing.
    expect(await take(2, "while paused", false)).toBe(false);
    expect(await take(10, "first")).toBe(true);
    expect(await kept()).toEqual(["first"]);

    // The claim takes it with the run it made due, and no later run gets it, though this one hasn't
    // started.
    const claim = async (second: number) => {
      const due = await store.claimDue(at(second), 10, () => nextRunAt);
      expect(due.map((row) => row.id)).toEqual([id]);
      return due[0]?.requestId;
    };
    const first = await claim(11);
    if (first === undefined) throw new Error("no request claimed");
    expect(await store.requestBody(id, "run-1")).toBeUndefined();
    await store.assignRequest(first, "run-1");
    expect(await store.requestBody(id, "run-1")).toBe("first");
    expect(await store.requestBody(-1, "run-1")).toBeUndefined();

    // One stamped later than the pass's own time still goes with the run it was taken for, and of
    // two for one run the later is read.
    expect(await take(40, "second")).toBe(true);
    expect(await take(41, "third")).toBe(true);
    const third = await claim(40);
    if (third === undefined) throw new Error("no request claimed");
    await store.assignRequest(third, "run-2");
    expect(await store.requestBody(id, "run-2")).toBe("third");
    // A scheduled run after it has none.
    const scheduled = await store.claimDue(new Date(nextRunAt.getTime() + 1), 10, () => nextRunAt);
    expect(scheduled.find((row) => row.id === id)).toMatchObject({ requestId: undefined });

    const day = REQUEST_BODY_RETENTION_MS;
    expect(await pruneRoutineRequests(pool, { now: new Date(at(40).getTime() + day) })).toBe(1);
    expect(await kept()).toEqual(["second", "third"]);
    // A new secret drops the bodies the old one sent (NIC-1981).
    expect(await take(60, "from the old secret")).toBe(true);
    await store.setWebhook("slack", "T-other", id, sealed, true);
    expect(await kept()).toContain("from the old secret");
    await store.setWebhook("slack", workspaceId, id, sealed, true);
    expect(await kept()).toEqual([]);
    expect(await take(70, "from the new one")).toBe(true);
    expect((await store.claimDue(at(70), 10, () => nextRunAt))[0]?.requestId).toBeDefined();
    // Turning it off ends the reading at once, and deleting the routine deletes the rows.
    await store.setWebhook("slack", workspaceId, id, sealed);
    expect(await store.requestBody(id, "run-2")).toBeUndefined();
    await store.remove("slack", workspaceId, id);
    expect(await kept()).toEqual([]);
  });

  it("holds at most MAX_ROUTINES routines in a workspace", async () => {
    const store = createRoutineStore(pool);
    const workspaceId = "T-full";
    for (let i = 0; i < MAX_ROUTINES; i += 1) {
      expect((await store.add({ ...routine, workspaceId, prompt: String(i) })).ok).toBe(true);
    }
    expect(await store.add({ ...routine, workspaceId })).toEqual({ ok: false });
    // One that is there is still found.
    expect(await store.add({ ...routine, workspaceId, prompt: "0" })).toMatchObject({ ok: true });
    expect(await store.list("slack", workspaceId)).toHaveLength(MAX_ROUTINES);
  });

  it("adds the same routine once, unless it is paused (NIC-2388)", async () => {
    const store = createRoutineStore(pool);
    const same = { ...routine, workspaceId: "T-same" };
    const first = await store.add(same);
    if (!first.ok) throw new Error("not added");
    expect(first.existed).toBe(false);
    const again = await store.add({ ...same, nextRunAt: new Date("2027-01-05T09:00:00.000Z") });
    expect(again).toEqual({ ok: true, id: first.id, existed: true });
    for (const other of [
      { channelId: "C2" },
      { createdBy: "U2" },
      { schedule: "daily at 09:00" },
      { timeZone: "UTC" },
      { prompt: "Else?" },
    ]) {
      expect(await store.add({ ...same, ...other })).toMatchObject({ ok: true, existed: false });
    }
    await store.pause(first.id, CREATOR_REFUSED_REASON);
    expect(await store.add(same)).toMatchObject({ ok: true, existed: false });
  });
});
