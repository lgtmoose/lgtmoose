import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { TurnJob } from "../contracts/index.js";
import { createTurnQueue, pruneTurnQueue, runMigrations, type TurnQueue } from "./index.js";
import { SCHEDULE_LOCK } from "./store.js";
import { dropTestDatabase } from "../testing/database.js";

/**
 * Runs the queue against a real Postgres. Set LGTMOOSE_TEST_DATABASE_URL to an admin connection,
 * as `@lgtmoose/db`'s integration tests do. CI's integration job always sets it.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

function turn(messageId: string, second: number, place: Partial<TurnJob> = {}): TurnJob {
  return {
    version: 1,
    kind: "turn",
    messageId,
    platform: "slack",
    workspaceId: "T1",
    channelId: "D1",
    threadId: "100.1",
    userId: "U-ana",
    receivedAt: `2026-12-11T12:00:${String(second).padStart(2, "0")}.000Z`,
    ...place,
  } as TurnJob;
}

describe.skipIf(adminUrl === undefined)("the turn queue on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;
  let queue: TurnQueue;

  const options = {
    leaseSeconds: 60,
    maxAttempts: 2,
    retryAfterSeconds: 0,
    maxRunningPerWorkspace: 2,
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    await runMigrations({ connectionString: url.toString() });
    pool = new pg.Pool({ connectionString: url.toString() });
    queue = createTurnQueue(pool, options);
  });

  it("returns a question that waits for others once, and never a routine's run or a follow-up to its asker's own turn (NIC-2355)", async () => {
    await queue.enqueue(turn("100.1", 1), "Ev1");
    expect((await queue.schedule()).nowWaiting).toEqual([]);
    const ben = turn("100.2", 2, { userId: "U-ben" });
    await queue.enqueue(ben, "Ev2");
    const routine = { kind: "routine", routineId: "7", userId: "U-cid" } as Partial<TurnJob>;
    await queue.enqueue(turn("100.3", 3, routine), "Ev3");
    await queue.enqueue(turn("100.4", 4), "Ev4");
    const looked = await queue.schedule(() => false);
    expect(looked.waiting).toHaveLength(3);
    expect(looked.nowWaiting).toEqual([ben]);
    const again = await queue.schedule(() => false);
    expect(again.waiting).toHaveLength(3);
    expect(again.nowWaiting).toEqual([]);
  });

  beforeEach(async () => {
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  /** Ends the turn's lease now, as if its worker crashed. */
  const crash = (id: string) =>
    pool.query(
      `update coworker_turn_jobs set lease_until = now() - interval '1 second' where id = $1`,
      [id],
    );

  it("ignores a duplicate event, and one DM message delivered as two events", async () => {
    expect(await queue.enqueue(turn("m1", 1), "Ev1")).toBe("queued");
    expect(await queue.enqueue(turn("m1", 1), "Ev1")).toBe("duplicate");
    expect(await queue.enqueue(turn("m1", 1), "Ev2")).toBe("duplicate");
    const { rows } = await pool.query("select count(*)::int as n from coworker_turn_jobs");
    expect(rows[0].n).toBe(1);
  });

  it("keeps no keys of a duplicate, so its other key can still be used", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    expect(await queue.enqueue(turn("m2", 2), "Ev1")).toBe("duplicate");
    expect(await queue.enqueue(turn("m2", 2), "Ev2")).toBe("queued");
  });

  it("runs two messages in one thread in order", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    const first = await queue.schedule();
    expect(first.started.map((started) => started.job.messageId)).toEqual(["m1"]);

    await queue.enqueue(turn("m2", 2), "Ev2");
    const second = await queue.schedule();
    expect(second.started.map((started) => started.job.messageId)).toEqual(["m2"]);
    const firstStart = first.started[0]!;
    expect(await queue.heartbeat(firstStart)).toEqual({
      kind: "interrupted",
      reason: "newer-message",
    });
    expect(await queue.finish(firstStart)).toBe(true);
    expect((await queue.schedule()).started).toEqual([]);
  });

  it("keeps a waiting question's place when its asker adds a line (NIC-2571)", async () => {
    const ask = async (id: string, second: number, userId: string, threadId = id) => {
      await queue.enqueue(turn(id, second, { userId, threadId }), `Ev-${id}`);
      return queue.schedule();
    };
    const [first] = (await ask("m1", 1, "U-1")).started;
    await ask("m2", 2, "U-2");
    await ask("m3", 3, "U-ana");
    await ask("m4", 4, "U-ben");
    // A new question of Ana's elsewhere, which gains nothing, and her line in her own thread.
    await ask("m6", 5, "U-ana");
    await ask("m5", 6, "U-ana", "m3");
    await queue.finish(first!);
    const next = await queue.schedule();
    expect(next.started.map(({ job }) => job.messageId)).toEqual(["m5"]);
    await queue.finish(next.started[0]!);
    expect((await queue.schedule()).started.map(({ job }) => job.messageId)).toEqual(["m4"]);
  });

  it("extends a running turn's lease at each heartbeat (NIC-2552)", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    const [running] = (await queue.schedule()).started;
    await pool.query("update coworker_turn_jobs set lease_until = now() + interval '5 seconds'");
    expect(await queue.heartbeat(running!)).toEqual({ kind: "continue" });
    const { rows } = await pool.query<{ left: number }>(
      "select extract(epoch from lease_until - now())::float as left from coworker_turn_jobs",
    );
    expect(rows[0]?.left).toBeGreaterThan(options.leaseSeconds - 10);
    expect(rows[0]?.left).toBeLessThanOrEqual(options.leaseSeconds);
  });

  it("starts another person's turn in the thread once the running one ends (NIC-2251)", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    const [first] = (await queue.schedule()).started;
    await queue.enqueue(turn("m2", 2, { userId: "U-ben" }), "Ev2");
    const { started, waiting } = await queue.schedule();
    expect(started).toEqual([]);
    expect(waiting).toHaveLength(1);
    expect(await queue.heartbeat(first!)).toEqual({ kind: "continue" });
    expect(await queue.finish(first!)).toBe(true);
    expect((await queue.schedule()).started.map(({ job }) => job.messageId)).toEqual(["m2"]);
  });

  it("starts a waiting person's turn before a crashed one's retry (NIC-2251)", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    const [first] = (await queue.schedule()).started;
    await queue.enqueue(turn("m2", 2, { userId: "U-ben" }), "Ev2");
    await crash(first?.id ?? "");
    const [ben] = (await queue.schedule()).started;
    expect(ben?.job.messageId).toBe("m2");
    expect(await queue.finish(ben!)).toBe(true);
    expect((await queue.schedule()).started).toMatchObject([{ id: first?.id, attempt: 2 }]);
  });

  it("retries a turn once after a crash, and then fails it", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    const [first] = (await queue.schedule()).started;
    expect(first?.attempt).toBe(1);
    await crash(first?.id ?? "");
    expect(await queue.heartbeat(first!)).toEqual({ kind: "lost" });
    expect(await queue.finish(first!)).toBe(false);

    const [retry] = (await queue.schedule()).started;
    expect(retry).toMatchObject({ id: first?.id, attempt: 2 });
    // The first start's worker can't end the retry.
    expect(await queue.heartbeat(first!)).toEqual({ kind: "lost" });
    expect(await queue.finish(first!)).toBe(false);
    expect(await queue.fail(first!)).toBe(false);
    expect(await queue.heartbeat(retry!)).toEqual({ kind: "continue" });
    await crash(retry?.id ?? "");
    expect((await queue.schedule()).started).toEqual([]);
    const { rows } = await pool.query("select state from coworker_turn_jobs");
    expect(rows).toEqual([{ state: "failed" }]);
  });

  it("returns a turn whose worker crashed on its last attempt, once (NIC-2186)", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
      const { started, crashed } = await queue.schedule();
      expect(crashed).toEqual([]);
      await crash(started[0]?.id ?? "");
    }
    expect((await queue.schedule()).crashed).toEqual([turn("m1", 1)]);
    expect((await queue.schedule()).crashed).toEqual([]);
  });

  it("returns a turn whose last try failed, as one that crashed (NIC-2321)", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
      const { started, crashed } = await queue.schedule();
      expect(crashed).toEqual([]);
      expect(await queue.fail(started[0]!)).toBe(true);
    }
    expect(await queue.untold()).toBe(true);
    expect(await queue.schedule()).toMatchObject({ started: [], crashed: [turn("m1", 1)] });
    expect((await queue.schedule()).crashed).toEqual([]);
    // Not when the thread already says that it stopped.
    await queue.enqueue(turn("m2", 2), "Ev2");
    for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
      const { started } = await queue.schedule();
      expect(await queue.fail(started[0]!, true)).toBe(true);
    }
    expect(await queue.schedule()).toMatchObject({ started: [], crashed: [] });
  });

  it("returns a failed turn's notice again until it's told or its asker moves on (NIC-2599)", async () => {
    const due = () =>
      pool.query("update coworker_turn_jobs set notice_due = now() where notice_due is not null");
    for (const next of [undefined, turn("m2", 2), { ...turn("m1", 2), kind: "stop" } as TurnJob]) {
      await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
      await queue.enqueue(turn("m1", 1), "Ev1");
      const [started] = (await queue.schedule()).started;
      // It called a write, so it's out of attempts after its first.
      expect(await queue.fail(started!, false, true)).toBe(true);
      const owed = [{ id: started!.id, job: turn("m1", 1) }];
      const first = await queue.schedule();
      expect(first).toMatchObject({ started: [], crashed: [turn("m1", 1)], owed });
      expect([(await queue.schedule()).owed, await queue.untold()]).toEqual([[], false]);

      await due();
      expect(await queue.untold()).toBe(true);
      expect(await queue.schedule()).toMatchObject({ crashed: [], owed, abandoned: [] });
      await due();
      if (next === undefined) {
        await queue.noticed(started!.id);
        expect((await queue.schedule()).owed).toEqual([]);
      } else {
        await queue.enqueue(next, "Ev2");
        expect(await queue.schedule()).toMatchObject({ owed: [], abandoned: [turn("m1", 1)] });
      }
      await due();
      expect(await queue.untold()).toBe(false);
    }
  });

  it("leaves a due notice to the wake-up of a retry that waits (NIC-2599)", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    await pool.query("update coworker_turn_jobs set state = 'failed', notice_due = now()");
    await queue.enqueue(turn("m2", 2, { userId: "U-ben", threadId: "t2" }), "Ev2");
    expect(await queue.untold()).toBe(true);
    await pool.query("update coworker_turn_jobs set attempts = 1 where state = 'queued'");
    expect(await queue.untold()).toBe(false);
    const look = await queue.schedule();
    expect([look.started.length, look.owed.length]).toEqual([1, 1]);
  });

  it("sends no second wake-up for a notice until a worker looked, or the first is lost (NIC-2599)", async () => {
    // More than one look returns, so some stay due after it.
    for (let n = 1; n <= 7; n += 1) {
      await queue.enqueue(turn(`m${n}`, n, { threadId: `t${n}` }), `Ev${n}`);
    }
    await pool.query("update coworker_turn_jobs set state = 'failed', notice_due = now()");
    expect(await queue.untold()).toBe(true);
    await queue.waking();
    expect(await queue.untold()).toBe(false);
    await queue.schedule();
    expect(await queue.untold()).toBe(true);
    await queue.waking();
    await pool.query("update coworker_turn_jobs set run_after = run_after - interval '35 minutes'");
    expect(await queue.untold()).toBe(true);
  });

  it("returns a few earlier notices at a time, each once (NIC-2599)", async () => {
    for (let n = 1; n <= 7; n += 1) {
      const asked = turn(`m${n}`, n, { threadId: `t${n}`, messageId: `m${n}` });
      await queue.enqueue(asked, `Ev${n}`);
      await pool.query(
        `update coworker_turn_jobs set state = 'failed', notice_due = now() - interval '1 minute'
         where state = 'queued'`,
      );
    }
    const looks = [];
    for (let look = 0; look < 3; look += 1) {
      looks.push((await queue.schedule()).owed.map(({ job }) => job.messageId));
    }
    expect(looks.map((look) => look.length)).toEqual([5, 2, 0]);
    expect(new Set(looks.flat()).size).toBe(7);
  });

  it("leaves out a crashed turn only when its asker asked again or stopped it (NIC-2186)", async () => {
    const stop = { ...turn("m1", 2), kind: "stop" } as TurnJob;
    const cases: [TurnJob, TurnJob[]][] = [
      [turn("m2", 2), []],
      [stop, []],
      [{ ...stop, userId: "U-ben" }, [turn("m1", 1)]],
      [turn("m0", 0), [turn("m1", 1)]],
      // Someone else's message waits for this one, whose asker still does too (NIC-2251).
      [turn("m2", 2, { userId: "U-ben" }), [turn("m1", 1)]],
    ];
    for (const [next, told] of cases) {
      await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
      await queue.enqueue(turn("m1", 1), "Ev1");
      for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
        await crash((await queue.schedule()).started[0]?.id ?? "");
      }
      await queue.enqueue(next, "Ev2");
      expect((await queue.schedule()).crashed).toEqual(told);
    }
  });

  it("returns a crashed turn its asker stopped or replaced, once, and no other (NIC-2321)", async () => {
    const stop = { ...turn("m1", 2), kind: "stop" } as TurnJob;
    const first = [turn("m1", 1)];
    // Before its worker crashed, before its retry, and on its last attempt.
    for (const next of [stop, turn("m2", 2)]) {
      for (const crashes of [0, 1, options.maxAttempts]) {
        await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
        await queue.enqueue(turn("m1", 1), "Ev1");
        let id = "";
        for (let start = 0; start < Math.max(crashes, 1); start += 1) {
          id = (await queue.schedule()).started[0]?.id ?? "";
          if (crashes > 0) await crash(id);
        }
        await queue.enqueue(next, "Ev2");
        const looks = [(await queue.schedule()).abandoned];
        if (crashes === 0) {
          // Asked to stop, and then its worker crashed.
          expect(looks[0]).toEqual([]);
          await crash(id);
        }
        looks.push((await queue.schedule()).abandoned, (await queue.schedule()).abandoned);
        expect(looks.flat()).toEqual(first);
      }
    }
    // Asked to stop, and then its run threw.
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
    await queue.enqueue(turn("m1", 1), "Ev1");
    const [thrown] = (await queue.schedule()).started;
    await queue.enqueue(stop, "Ev2");
    await queue.schedule();
    expect(await queue.fail(thrown!)).toBe(true);
    expect([await queue.startable(), await queue.untold()]).toEqual([1, true]);
    expect(await queue.schedule()).toMatchObject({ started: [], abandoned: first });
    // One stopped before it started left nothing.
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
    await queue.enqueue(turn("m1", 1), "Ev1");
    await queue.enqueue(stop, "Ev2");
    expect((await queue.schedule()).abandoned).toEqual([]);
  });

  it("leaves a turn whose lease ran out to recovery when its worker fails it", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    const [first] = (await queue.schedule()).started;
    await crash(first?.id ?? "");
    expect(await queue.fail(first!)).toBe(false);
    const { rows } = await pool.query("select state, attempts from coworker_turn_jobs");
    expect(rows).toEqual([{ state: "running", attempts: 1 }]);
    const [retry] = (await queue.schedule()).started;
    expect(retry).toMatchObject({ id: first?.id, attempt: 2 });
  });

  it("waits out the retry delay before starting a failed turn again", async () => {
    const slow = createTurnQueue(pool, { ...options, retryAfterSeconds: 3600 });
    await slow.enqueue(turn("m1", 1), "Ev1");
    const [first] = (await slow.schedule()).started;
    expect(await slow.fail(first!)).toBe(true);
    expect((await slow.schedule()).started).toEqual([]);
  });

  it("starts another thread's turn while failed ones wait out their retry (NIC-2207)", async () => {
    const slow = createTurnQueue(pool, { ...options, retryAfterSeconds: 3600 });
    for (const thread of ["1", "2"]) {
      await slow.enqueue(turn(`m${thread}`, 1, { threadId: thread }), `Ev${thread}`);
    }
    for (const failed of (await slow.schedule()).started)
      expect(await slow.fail(failed)).toBe(true);
    await slow.enqueue(turn("m3", 3, { threadId: "3" }), "Ev3");
    const { started } = await slow.schedule();
    expect(started.map(({ job }) => job.messageId)).toEqual(["m3"]);
  });

  it("starts a crashed turn again at once, without the retry delay", async () => {
    const slow = createTurnQueue(pool, { ...options, retryAfterSeconds: 3600 });
    await slow.enqueue(turn("m1", 1), "Ev1");
    const [first] = (await slow.schedule()).started;
    await crash(first?.id ?? "");
    const [retry] = (await slow.schedule()).started;
    expect(retry).toMatchObject({ id: first?.id, attempt: 2 });
  });

  it("stops a running turn when its stop is pressed", async () => {
    await queue.enqueue(turn("m1", 1), "Ev1");
    const [running] = (await queue.schedule()).started;
    await queue.enqueue({ ...turn("m1", 2), kind: "stop" }, "click:1");
    await queue.schedule();
    expect(await queue.heartbeat(running!)).toEqual({
      kind: "interrupted",
      reason: "stop-pressed",
    });
  });

  it("never starts more than the cap, even when schedulers race", async () => {
    for (const [index, thread] of ["1", "2", "3"].entries()) {
      await queue.enqueue(turn(`m${thread}`, index, { threadId: thread }), `Ev${thread}`);
    }
    const results = await Promise.all([queue.schedule(), queue.schedule(), queue.schedule()]);
    expect(results.flatMap((result) => result.started)).toHaveLength(2);
    expect(results.flatMap((result) => result.waiting).length).toBeGreaterThan(0);
  });

  it("counts the turns waiting to start and how long the oldest has waited (NIC-1669)", async () => {
    expect(await queue.depth()).toEqual({ due: 0, oldestSeconds: 0 });
    for (const [index, thread] of ["1", "2", "3"].entries()) {
      await queue.enqueue(turn(`m${thread}`, index, { threadId: thread }), `Ev${thread}`);
    }
    // A stop isn't a turn, and a turn waiting out its retry delay isn't due yet.
    await queue.enqueue({ ...turn("m1", 9), kind: "stop" }, "click:1");
    await pool.query(
      `update coworker_turn_jobs set enqueued_at = now() - interval '90 seconds'
       where message_id = 'm1' and kind = 'turn'`,
    );
    await pool.query(
      `update coworker_turn_jobs set run_after = now() + interval '1 hour' where message_id = 'm3'`,
    );
    const before = await queue.depth();
    expect(before.due).toBe(2);
    expect(before.oldestSeconds).toBeGreaterThanOrEqual(90);
    expect(before.oldestSeconds).toBeLessThan(120);

    // The cap starts two; nothing due is left waiting.
    expect((await queue.schedule()).started).toHaveLength(2);
    expect(await queue.depth()).toEqual({ due: 0, oldestSeconds: 0 });
  });

  it("counts a turn left waiting at the workspace's cap (NIC-1669)", async () => {
    for (const [index, thread] of ["1", "2", "3"].entries()) {
      await queue.enqueue(turn(`m${thread}`, index, { threadId: thread }), `Ev${thread}`);
    }
    await pool.query(
      `update coworker_turn_jobs set enqueued_at = enqueued_at - interval '90 seconds'`,
    );
    expect((await queue.schedule()).started).toHaveLength(2);
    const waiting = await queue.depth();
    expect(waiting.due).toBe(1);
    expect(waiting.oldestSeconds).toBeGreaterThanOrEqual(90);
  });

  it("counts the turns a look for turns could act on: due, or crashed with an expired lease (NIC-1680)", async () => {
    expect(await queue.startable()).toBe(0);
    for (const [index, thread] of ["1", "2", "3"].entries()) {
      await queue.enqueue(turn(`m${thread}`, index, { threadId: thread }), `Ev${thread}`);
    }
    await queue.enqueue({ ...turn("m1", 9), kind: "stop" }, "click:1");
    // Not due: waiting out a retry's backoff.
    await pool.query(
      `update coworker_turn_jobs set run_after = now() + interval '1 hour' where message_id = 'm3'`,
    );
    expect(await queue.startable()).toBe(2);
    // Both start; with live leases nothing is left to act on.
    expect((await queue.schedule()).started).toHaveLength(2);
    expect(await queue.startable()).toBe(0);
    // One's worker crashed: its lease runs out, so the next look would recover it.
    await pool.query(
      `update coworker_turn_jobs set lease_until = now() - interval '1 second'
       where message_id = 'm1' and kind = 'turn'`,
    );
    expect(await queue.startable()).toBe(1);
  });

  it("says when a turn's worker crashed on its last attempt, until a look returns it (NIC-2248)", async () => {
    await queue.enqueue(turn("m1", 0), "Ev1");
    const crash = async () => {
      expect((await queue.schedule()).started).toHaveLength(1);
      expect(await queue.untold()).toBe(false);
      await pool.query("update coworker_turn_jobs set lease_until = now() - interval '1 second'");
    };
    for (let attempt = 1; attempt < options.maxAttempts; attempt += 1) {
      await crash();
      expect(await queue.untold()).toBe(false);
    }
    await crash();
    expect(await queue.untold()).toBe(true);
    expect((await queue.schedule()).crashed).toHaveLength(1);
    expect(await queue.untold()).toBe(false);
  });

  it("says when a turn's wake-up was lost, but not while a turn runs (NIC-2385)", async () => {
    const wait = () =>
      pool.query("update coworker_turn_jobs set run_after = now() - interval '61 seconds'");
    await queue.enqueue(turn("m1", 1), "Ev1");
    expect(await queue.unwoken()).toBe(false);
    await wait();
    expect(await queue.unwoken()).toBe(true);
    const { started } = await queue.schedule();
    // In the same thread, so it waits for the first.
    await queue.enqueue(turn("m2", 2, { userId: "U-ben" }), "Ev2");
    await wait();
    expect(await queue.unwoken()).toBe(false);
    // One that failed is retried by its own wake-up.
    expect(await queue.fail(started[0]!)).toBe(true);
    await pool.query("delete from coworker_turn_jobs where state = 'queued' and attempts = 0");
    await wait();
    expect(await queue.unwoken()).toBe(false);
  });

  it("says when a retry's wake-up was lost, but not while it may still come (NIC-2595)", async () => {
    const age = (column: "run_after" | "lease_until", minutes: number) =>
      pool.query(
        `update coworker_turn_jobs set ${column} = now() - make_interval(mins => $1::integer)`,
        [minutes],
      );
    await queue.enqueue(turn("m1", 1), "Ev1");
    // Its worker crashed.
    expect((await queue.schedule()).started).toHaveLength(1);
    await age("lease_until", 34);
    expect(await queue.unwoken()).toBe(false);
    await age("lease_until", 36);
    expect(await queue.unwoken()).toBe(true);
    // When none could be sent, the next pass sends one (NIC-2632).
    await queue.notWoken(await queue.waking());
    expect(await queue.unwoken()).toBe(true);
    // Once one is sent, the next one waits as long again, and the turn can still start.
    const woken = await queue.waking();
    expect([await queue.unwoken(), await queue.startable()]).toEqual([false, 1]);
    // The worker it wakes starts it again, also when the send seemed to fail.
    expect((await queue.schedule()).started).toHaveLength(1);
    await queue.notWoken(woken);
    expect(await queue.unwoken()).toBe(false);
    // Nor when that try failed at once: it keeps its wait.
    await pool.query(
      "update coworker_turn_jobs set state = 'queued', lease_until = null, run_after = now()",
    );
    await queue.notWoken(woken);
    expect(await queue.unwoken()).toBe(false);
    // The first attempt of another one fails.
    await pool.query("delete from coworker_turn_jobs");
    await queue.enqueue(turn("m3", 3), "Ev3");
    const { started } = await queue.schedule();
    expect(await queue.fail(started[0]!)).toBe(true);
    await age("run_after", 34);
    expect(await queue.unwoken()).toBe(false);
    await age("run_after", 36);
    await queue.notWoken(await queue.waking());
    expect(await queue.unwoken()).toBe(true);
    // Another turn was started meanwhile, and its own wake-up may still come: not while it runs,
    // nor once it crashed, nor once it failed.
    await queue.enqueue(turn("m4", 4, { userId: "U-ben", threadId: "m4" }), "Ev4");
    const ben = (set: string) =>
      pool.query(`update coworker_turn_jobs set ${set} where message_id = 'm4'`);
    await ben("state = 'running', attempts = 1, lease_until = now() + interval '1 minute'");
    expect(await queue.unwoken()).toBe(false);
    await ben("lease_until = now() - interval '1 second'");
    expect(await queue.unwoken()).toBe(false);
    await ben("state = 'queued', lease_until = null, run_after = now() - interval '34 minutes'");
    expect(await queue.unwoken()).toBe(false);
    await ben("run_after = now() - interval '36 minutes'");
    expect(await queue.unwoken()).toBe(true);
    await queue.waking();
    expect([await queue.unwoken(), await queue.startable()]).toEqual([false, 2]);
  });

  it("counts, starts and shows a routine's run as it does a turn (NIC-1959)", async () => {
    const run = {
      ...turn("h1", 1, { threadId: "h1" }),
      kind: "routine",
      routineId: "7",
    } as TurnJob;
    await queue.enqueue(run, "routine:7:1");
    expect(await queue.startable()).toBe(1);
    expect((await queue.depth()).due).toBe(1);
    const { started } = await queue.schedule();
    expect(started.map((s) => s.job)).toEqual([run]);
  });

  it("serializes schedulers: one waits while another holds the schedule lock", async () => {
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock($1)", [SCHEDULE_LOCK]);
      let done = false;
      const pending = queue.schedule().then(() => {
        done = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(done).toBe(false);
      await holder.query("commit");
      await pending;
      expect(done).toBe(true);
    } finally {
      holder.release();
    }
  });

  it("refuses a job that doesn't match the turn job contract", async () => {
    await expect(
      queue.enqueue({ ...turn("m1", 1), text: "hi" } as unknown as TurnJob, "Ev1"),
    ).rejects.toThrow();
  });

  it("prunes finished jobs after a week and dedupe keys after two days, and nothing open", async () => {
    // One job in each state, in its own thread; all but `new-done` were queued 8 days ago.
    const states = ["done", "dropped", "failed", "queued", "running", "interrupted"];
    for (const [index, state] of states.entries()) {
      await queue.enqueue(
        turn(`old-${state}`, index, { threadId: `${index}00.1` }),
        `Ev-old-${state}`,
      );
    }
    await queue.enqueue(turn("new-done", 9, { threadId: "900.1" }), "Ev-new-done");
    await pool.query(
      `update coworker_turn_jobs set state = substring(message_id from 5),
         enqueued_at = now() - interval '8 days'
       where message_id like 'old-%'`,
    );
    await pool.query(`update coworker_turn_jobs set state = 'done' where message_id = 'new-done'`);
    await pool.query(
      `update coworker_turn_job_keys set created_at = now() - interval '3 days'
       where key like '%old-%'`,
    );
    const result = await pruneTurnQueue(pool, { now: new Date(), batchSize: 1 });
    const jobs = await pool.query<{ message_id: string }>(
      "select message_id from coworker_turn_jobs order by message_id",
    );
    expect(jobs.rows.map((row) => row.message_id)).toEqual([
      "new-done",
      "old-interrupted",
      "old-queued",
      "old-running",
    ]);
    expect(result).toEqual({ jobs: 3, keys: 12 });
    // An old event's retry is queued again once its key is gone; a new one's is still dropped.
    expect(await queue.enqueue(turn("old-done", 0, { threadId: "000.1" }), "Ev-old-done")).toBe(
      "queued",
    );
    expect(await queue.enqueue(turn("new-done", 9, { threadId: "900.1" }), "Ev-new-done")).toBe(
      "duplicate",
    );
  });
});
