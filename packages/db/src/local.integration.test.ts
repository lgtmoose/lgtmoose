import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { onDroppedConnection } from "./errors.js";
import { ensureGatewayRole } from "./gateway-role.js";
import {
  localExecutionArn,
  PostgresQueue,
  postgresArtifactStore,
  postgresExecutions,
} from "./local.js";
import { postgresRunners, retryExclusive, runExclusive } from "./runners.js";
import { pullRequests, reviewRuns, tenants } from "./schema.js";
import { postgresSpend } from "./spend.js";
import { TENANT_SETTING, withTenant } from "./tenant.js";
import { MIGRATIONS_FOLDER, runMigrations } from "./migrate.js";

/**
 * The docker compose stand-ins (NIC-843) under real concurrency: several connections at once,
 * which PGlite (one connection) can't show. Set LGTMOOSE_TEST_DATABASE_URL as for
 * migrate.integration.test.ts; CI's integration job sets it.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

/**
 * A pool or client's `error` listener. The teardown drops the database `with (force)`, which
 * terminates any connection still open (57P01, admin_shutdown); that's expected there and
 * ignored. Anything else is thrown, so the test fails on it rather than the process.
 */
function onError(error: Error & { code?: string }): void {
  if (error.code === "57P01") return;
  throw error;
}

describe.skipIf(adminUrl === undefined)("local stand-ins on Postgres", () => {
  const database = `lgtmoose_local_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;
  /** This run's database, as the owner. */
  const databaseUrl = () => {
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    return url.toString();
  };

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
    await runMigrations({
      connectionString: parsed.toString(),
      migrationsFolder: MIGRATIONS_FOLDER,
    });
    pool = new pg.Pool({ connectionString: parsed.toString(), max: 16 });
    // Idle clients the server terminates at teardown emit here, not as an unhandled error.
    pool.on("error", onError);
  }, 60_000);

  afterAll(async () => {
    // Every client is released by then; end waits for them all to close.
    await pool.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    admin.on("error", onError);
    await admin.connect();
    try {
      await admin.query(`drop database if exists ${database} with (force)`);
    } finally {
      await admin.end();
    }
  });

  it("never hands one message, or two of one group, to concurrent receivers", async () => {
    const db = drizzle({ client: pool });
    const queue = new PostgresQueue(db, "concurrent");
    for (let group = 0; group < 20; group += 1) {
      for (let n = 0; n < 3; n += 1) {
        await queue.send({ groupId: `pr-${group}`, dedupeId: `${group}-${n}`, body: `${n}` });
      }
    }
    // Eight receivers at once, each on its own connection.
    const taken = (
      await Promise.all(Array.from({ length: 8 }, () => queue.receive(10, 60_000)))
    ).flat();
    const ids = taken.map((message) => message.id);
    expect(new Set(ids).size).toBe(ids.length);
    const groups = taken.map((message) => message.groupId);
    expect(new Set(groups).size).toBe(groups.length);
    // Each group's first message, never a later one.
    expect(taken.every((message) => message.body === "0")).toBe(true);
    expect(taken).toHaveLength(20);
  });

  it("lets exactly one of many concurrent writers create or replace an object", async () => {
    const store = postgresArtifactStore(drizzle({ client: pool }));
    const created = await Promise.all(
      Array.from({ length: 12 }, (_, i) => store.createText("claims/run", `attempt-${i}`)),
    );
    expect(created.filter((etag) => etag !== undefined)).toHaveLength(1);

    const current = await store.getTagged("claims/run");
    const replaced = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        store.replaceText("claims/run", `takeover-${i}`, current?.etag ?? ""),
      ),
    );
    expect(replaced.filter((etag) => etag !== undefined)).toHaveLength(1);
  });

  it("hands each execution to one of many concurrent runners", async () => {
    const executions = postgresExecutions(drizzle({ client: pool }));
    for (let n = 0; n < 10; n += 1) await executions.start(`pr-${n}-abc`, { n });
    const claims = await Promise.all(
      Array.from({ length: 5 }, (_, i) => executions.claim(`runner-${i}`, 10)),
    );
    const arns = claims.flat().map((execution) => execution.arn);
    expect(new Set(arns).size).toBe(arns.length);
    expect(arns).toHaveLength(10);
  });

  it("gives two runners distinct executions", async () => {
    const db = drizzle({ client: pool });
    const executions = postgresExecutions(db);
    const runners = postgresRunners(db);
    await runners.register("pair-a", "host-a");
    await runners.register("pair-b", "host-b");
    for (let n = 0; n < 6; n += 1) await executions.start(`pair-${n}-abc`, { n });
    const [a, b] = await Promise.all([
      executions.claim("pair-a", 3),
      executions.claim("pair-b", 3),
    ]);
    const arnsA = (a ?? []).map((execution) => execution.arn);
    const arnsB = (b ?? []).map((execution) => execution.arn);
    expect(arnsA.filter((arn) => arnsB.includes(arn))).toEqual([]);
    expect(new Set([...arnsA, ...arnsB]).size).toBe(arnsA.length + arnsB.length);
    for (const execution of a ?? []) expect(execution.owner).toBe("pair-a");
    for (const execution of b ?? []) expect(execution.owner).toBe("pair-b");
  });

  it("recovers a killed runner's executions only once its heartbeat is stale", async () => {
    const db = drizzle({ client: pool });
    const executions = postgresExecutions(db);
    const runners = postgresRunners(db);
    const staleMs = 60_000;
    await runners.register("killed", "host-a");
    await runners.register("survivor-1", "host-b");
    await runners.register("survivor-2", "host-c");
    for (let n = 0; n < 4; n += 1) await executions.start(`killed-${n}-abc`, { n });
    const mine = (await executions.claim("killed", 10)).map((execution) => execution.arn);
    expect(mine.length).toBeGreaterThanOrEqual(4);

    // Its heartbeat is recent: nobody takes its runs.
    const early = await Promise.all([
      executions.takeOrphans("survivor-1", staleMs),
      executions.takeOrphans("survivor-2", staleMs),
    ]);
    expect(early.flat().filter((orphan) => mine.includes(orphan.arn))).toEqual([]);
    expect((await runners.live(staleMs)).has("killed")).toBe(true);

    // It's killed: no more beats, and a minute later its heartbeat is stale.
    await pool.query(
      "update local_runners set last_seen = now() - interval '2 minutes' where id = 'killed'",
    );
    expect((await runners.live(staleMs)).has("killed")).toBe(false);
    // Its runs still count: it isn't pruned while it owns one.
    await runners.pruneStale(staleMs);
    expect((await pool.query("select 1 from local_runners where id = 'killed'")).rowCount).toBe(1);

    // Two survivors recover at once: each run is taken by one of them.
    const late = await Promise.all([
      executions.takeOrphans("survivor-1", staleMs),
      executions.takeOrphans("survivor-2", staleMs),
    ]);
    const taken = late.flat().filter((orphan) => mine.includes(orphan.arn));
    expect(taken.map((orphan) => orphan.arn).sort()).toEqual([...mine].sort());
    expect(taken.every((orphan) => orphan.previousOwner === "killed")).toBe(true);
    for (const orphan of taken) await executions.finish(orphan.arn, "FAILED", "runner stopped");
    // A survivor's own runs are never taken by the other.
    await executions.start("survivor-own-abc", {});
    await executions.claim("survivor-1", 10);
    expect(
      (await executions.takeOrphans("survivor-2", staleMs)).map((orphan) => orphan.arn),
    ).not.toContain(localExecutionArn("survivor-own-abc"));

    // Now it owns nothing: the stale row goes.
    expect(await runners.pruneStale(staleMs)).toBeGreaterThanOrEqual(1);
    expect((await pool.query("select 1 from local_runners where id = 'killed'")).rowCount).toBe(0);
  });

  it("hands each execution stopped before its runner was to one survivor (NIC-2492)", async () => {
    const executions = postgresExecutions(drizzle({ client: pool }));
    for (let n = 0; n < 20; n += 1) await executions.start(`aborted-${n}-abc`, { n });
    const mine = (await executions.claim("gone", 20)).map((execution) => execution.arn);
    await Promise.all(mine.map((arn) => executions.stop(arn, "a newer push")));
    const taken = await Promise.all(
      Array.from({ length: 5 }, (_, i) => executions.takeOrphans(`taker-${i}`, 60_000, "ABORTED")),
    );
    const arns = taken.flat().map((execution) => execution.arn);
    expect(arns.filter((arn) => mine.includes(arn)).sort()).toEqual([...mine].sort());
  });

  it("runs an advisory-locked job once across two runners", async () => {
    // Each runner has its own pool, as each process does.
    const second = new pg.Pool({ connectionString: databaseUrl(), max: 4 });
    second.on("error", onError);
    try {
      let runs = 0;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const task = async () => {
        runs += 1;
        await held;
      };
      // Both runners' timers fire at once: one runs it, the other finds the lock taken.
      const first = runExclusive(pool, "reconcile-test", 60_000, task);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await runExclusive(second, "reconcile-test", 60_000, task)).toBe(false);
      release();
      expect(await first).toBe(true);
      // Just after: it ran less than half an interval ago, so the other runner skips it.
      expect(await runExclusive(second, "reconcile-test", 60_000, task)).toBe(false);
      expect(runs).toBe(1);
      // A different job isn't held up by it.
      expect(await runExclusive(second, "sweep-test", 60_000, async () => undefined)).toBe(true);
      // Once the gap has passed it runs again, on whichever runner gets there.
      expect(await runExclusive(second, "reconcile-test", 0, task)).toBe(true);
      expect(runs).toBe(2);
      // The lock was released each time: nothing is still held.
      const locks = await pool.query(
        "select count(*)::int as n from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())",
      );
      expect(locks.rows[0]?.n).toBe(0);
    } finally {
      await second.end();
    }
  });

  it("runs a failing job's lock free again", async () => {
    await expect(
      runExclusive(pool, "failing-test", 0, async () => {
        throw new Error("the job failed");
      }),
    ).rejects.toThrow("the job failed");
    expect(await runExclusive(pool, "failing-test", 0, async () => undefined)).toBe(true);
  });

  describe("a daily job that fails (NIC-2529)", () => {
    const DAY = 24 * 3_600_000;
    const MINUTE = 60_000;
    let jobs = 0;

    /** One job, whose clock is moved by moving its rows back. */
    function daily() {
      const name = `daily-${(jobs += 1)}`;
      let runs = 0;
      let fails = true;
      const task = async () => {
        runs += 1;
        if (fails) throw new Error("the job failed");
      };
      const ran = (run: Promise<boolean>) =>
        run.catch((error: unknown) => {
          if (error instanceof Error && error.message === "the job failed") return true;
          throw error;
        });
      return {
        name,
        runs: () => runs,
        works: () => void (fails = false),
        /** The runner's own timer, each interval. */
        timer: () => ran(runExclusive(pool, name, DAY / 2, task)),
        /** The look for a failed run, every few minutes. */
        look: (on: pg.Pool = pool) => ran(retryExclusive(on, name, DAY, 5 * MINUTE, task)),
        pass: async (ms: number) => {
          await pool.query(
            "update local_schedules set last_run_at = last_run_at - make_interval(secs => $2) where starts_with(name, $1)",
            [name, ms / 1000],
          );
        },
      };
    }

    it("runs again after five minutes, then not until its next turn once it worked", async () => {
      const t = daily();
      expect(await t.timer()).toBe(true);
      await t.pass(4 * MINUTE);
      expect([await t.look(), await t.timer()]).toEqual([false, false]);
      await t.pass(MINUTE);
      t.works();
      expect(await t.look()).toBe(true);
      await t.pass(12 * 60 * MINUTE - MINUTE);
      expect([await t.look(), await t.timer()]).toEqual([false, false]);
      await t.pass(MINUTE);
      expect([await t.look(), await t.timer()]).toEqual([false, true]);
      expect(t.runs()).toBe(3);
    });

    it("waits twice as long each time while it keeps failing, up to about a day", async () => {
      const t = daily();
      await t.timer();
      const waits: number[] = [];
      let failedFor = 0;
      while (failedFor < 4 * DAY) {
        // Never longer than a turn missed by five minutes.
        const wait = Math.min(Math.max(5 * MINUTE, failedFor), DAY + 5 * MINUTE);
        await t.pass(wait - MINUTE);
        expect([wait, await t.look()]).toEqual([wait, false]);
        // A second's room, for the time the test itself takes.
        await t.pass(MINUTE + 1_000);
        expect([wait, await t.look()]).toEqual([wait, true]);
        failedFor += wait + 1_000;
        waits.push(Math.round(wait / MINUTE));
      }
      // Ten in the first two days, of 5, 5, 10, 20, 40… minutes, then one about every day.
      expect(waits).toHaveLength(13);
      expect(waits.slice(10)).toEqual([1445, 1445, 1445]);
    });

    it("runs again after its runner was killed in the middle", async () => {
      const t = daily();
      const killed = new pg.Client({ connectionString: databaseUrl() });
      killed.on("error", () => undefined);
      await killed.connect();
      const { rows } = await killed.query<{ pid: number }>("select pg_backend_pid() as pid");
      let started = () => undefined as void;
      const running = new Promise<void>((resolve) => (started = resolve));
      void runExclusive(
        { connect: async () => Object.assign(killed, { release: () => undefined }) },
        t.name,
        DAY / 2,
        async () => {
          started();
          await new Promise(() => undefined);
        },
      );
      await running;
      await t.pass(5 * MINUTE);
      // Its lock still says that it runs.
      expect(await t.look()).toBe(false);
      await pool.query("select pg_terminate_backend($1, 5000)", [rows[0]?.pid]);
      t.works();
      expect([await t.look(), await t.look()]).toEqual([true, false]);
      expect(t.runs()).toBe(1);
    });

    it("runs again on one runner only", async () => {
      const second = new pg.Pool({ connectionString: databaseUrl(), max: 4 });
      second.on("error", onError);
      try {
        for (let round = 0; round < 10; round += 1) {
          const t = daily();
          await t.timer();
          await t.pass(5 * MINUTE);
          t.works();
          const ran = await Promise.all([t.look(), t.look(second), t.timer(), t.look(second)]);
          expect(ran.filter(Boolean).length).toBeLessThanOrEqual(1);
          // None ran it when the timer, not due, had the lock while the others looked.
          await t.look();
          expect(t.runs()).toBe(2);
        }
      } finally {
        await second.end();
      }
    });

    it("runs once its turn is missed, as when the database was away then", async () => {
      const t = daily();
      t.works();
      // Never run: its first turn is still to come.
      expect(await t.look()).toBe(false);
      await t.timer();
      await t.pass(DAY + 4 * MINUTE);
      expect(await t.look()).toBe(false);
      await t.pass(MINUTE);
      expect([await t.look(), await t.look()]).toEqual([true, false]);
    });
  });

  describe("a database connection that drops (NIC-2548)", () => {
    let own: pg.Pool;
    let dropped: string[];
    /** The next drop reported. */
    let next: () => Promise<void>;

    beforeEach(() => {
      dropped = [];
      let tell = () => undefined as void;
      next = () => new Promise<void>((resolve) => (tell = resolve));
      own = new pg.Pool({ connectionString: databaseUrl(), max: 2 });
      onDroppedConnection(own, (error) => {
        dropped.push(error.message);
        tell();
      });
    });
    afterEach(() => own.end());

    const pidOf = async (client: { query: pg.Pool["query"] }) =>
      (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
    /** Ends a connection from the server's side, as a database that stops does. */
    const end = (pid: number | undefined) =>
      pool.query("select pg_terminate_backend($1, 5000)", [pid]);
    const ENDED = "terminating connection due to administrator command";

    it("is reported once when idle, and the pool goes on", async () => {
      const pid = await pidOf(own);
      const reported = next();
      await end(pid);
      await reported;
      expect(await pidOf(own)).not.toBe(pid);
      expect(dropped).toEqual([ENDED]);
    });

    it("is reported once between two queries of a transaction, whose next query fails", async () => {
      const client = await own.connect();
      await client.query("begin");
      const pid = await pidOf(client);
      const reported = next();
      await end(pid);
      await reported;
      await expect(client.query("select 1")).rejects.toThrow("not queryable");
      client.release();
      expect(await pidOf(own)).not.toBe(pid);
      expect(dropped).toEqual([ENDED]);
    });

    it("fails the query that was running, as before", async () => {
      const client = await own.connect();
      const pid = await pidOf(client);
      const reported = next();
      const running = expect(client.query("select pg_sleep(600)")).rejects.toThrow(ENDED);
      await end(pid);
      await running;
      await reported;
      client.release();
      expect(dropped).toEqual(["Connection terminated unexpectedly"]);
    });

    it("fails the job whose lock it held, which then runs again once", async () => {
      const name = "dropped-lock";
      const day = 24 * 3_600_000;
      let runs = 0;
      const first = runExclusive(own, name, day / 2, async () => {
        runs += 1;
        const { rows } = await pool.query<{ pid: number }>(
          "select pid from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())",
        );
        expect(rows).toHaveLength(1);
        const reported = next();
        await end(rows[0]?.pid);
        await reported;
      });
      await expect(first).rejects.toThrow("not queryable");
      expect(dropped).toEqual([ENDED]);
      const look = () => retryExclusive(own, name, day, 300_000, async () => void (runs += 1));
      expect(await look()).toBe(false);
      await pool.query(
        "update local_schedules set last_run_at = last_run_at - interval '5 minutes' where starts_with(name, $1)",
        [name],
      );
      expect([await look(), await look()]).toEqual([true, false]);
      expect(runs).toBe(2);
    });
  });

  it("never lets runs prepared at once both reserve the same spend headroom", async () => {
    const db = drizzle({ client: pool });
    const [pull] = await db
      .insert(pullRequests)
      .values({
        installationId: 1,
        repo: "acme/spend",
        number: 1,
        author: "dana",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      })
      .returning({ id: pullRequests.id });
    const runs = await db
      .insert(reviewRuns)
      .values(
        Array.from({ length: 8 }, () => ({
          pullRequestId: pull?.id ?? "",
          headSha: "a".repeat(40),
          kind: "first" as const,
        })),
      )
      .returning({ id: reviewRuns.id });
    const now = new Date();
    // Eight runs on their own connections, each costing $1, under a $3 monthly cap.
    const reserved = await Promise.all(
      runs.map(async (run) => {
        const own = postgresSpend(drizzle({ client: pool }));
        const { decision } = await own.reserve(
          run.id,
          { repo: "acme/spend", prNumber: 1 },
          now,
          (snapshot) => (snapshot.monthUsd + 1 <= 3 ? { costUsd: 1, batches: 1 } : undefined),
        );
        return decision !== undefined;
      }),
    );
    expect(reserved.filter(Boolean)).toHaveLength(3);
    const snapshot = await postgresSpend(db).snapshot({ repo: "acme/spend", prNumber: 1 }, now);
    expect(snapshot).toMatchObject({ monthUsd: 3, prDayRuns: 3 });
  });

  it("lets the gateway's login add jobs and nothing else", async () => {
    // Roles are cluster-wide: one of this run's own.
    const role = `lgtmoose_gateway_test_${randomBytes(4).toString("hex")}`;
    const password = randomBytes(18).toString("hex");
    const owner = await pool.connect();
    try {
      await ensureGatewayRole(owner, password, role);
      // Again, as every runner start does: the password is set again, the grants stay.
      await ensureGatewayRole(owner, password, role);
    } finally {
      owner.release();
    }
    await postgresArtifactStore(drizzle({ client: pool })).putText("runs/secret.json", "{}");

    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    url.username = role;
    url.password = password;
    const gateway = new pg.Pool({ connectionString: url.toString(), max: 2 });
    gateway.on("error", onError);
    try {
      const queue = new PostgresQueue(drizzle({ client: gateway }), "jobs");
      expect(await queue.send({ groupId: "acme/shop#1", dedupeId: "d-1", body: "{}" })).toBe(true);
      // A redelivery is dropped, not an error.
      expect(await queue.send({ groupId: "acme/shop#1", dedupeId: "d-1", body: "{}" })).toBe(false);
      for (const sql of [
        "select body from job_queue",
        "update job_queue set body = 'x'",
        "delete from job_queue",
        "select * from artifacts",
        "select * from findings",
        "select * from local_executions",
        "insert into artifacts (key, body, etag) values ('k', 'x', 'e')",
      ]) {
        await expect(gateway.query(sql), sql).rejects.toThrow(/permission denied/);
      }
    } finally {
      await gateway.end();
      const admin = await pool.connect();
      try {
        await admin.query(`drop owned by ${role}`);
        await admin.query(`drop role ${role}`);
      } finally {
        admin.release();
      }
    }
  });

  it("sets app.tenant_id inside withTenant and resets it on the pooled connection after commit and rollback", async () => {
    const singlePool = new pg.Pool({ connectionString: databaseUrl(), max: 1 });
    singlePool.on("error", onError);
    try {
      const db = drizzle({ client: singlePool });
      const tenantA = "11111111-1111-4111-8111-111111111111";
      const tenantB = "22222222-2222-4222-8222-222222222222";
      const readSetting = async (executor: { execute: typeof db.execute }) => {
        const res = (await executor.execute(
          sql`select pg_backend_pid() as pid, current_setting(${TENANT_SETTING}, true) as val`,
        )) as unknown as { rows: { pid: number; val: string | null }[] };
        return res.rows[0];
      };

      const before = await readSetting(db);
      expect(before?.val === null || before?.val === "").toBe(true);

      const inside = await withTenant(db, tenantA, async (tx) => readSetting(tx));
      expect(inside?.pid).toBe(before?.pid);
      expect(inside?.val).toBe(tenantA);

      const afterCommit = await readSetting(db);
      expect(afterCommit?.pid).toBe(before?.pid);
      expect(afterCommit?.val === null || afterCommit?.val === "").toBe(true);

      await expect(
        withTenant(db, tenantB, async (tx) => {
          const row = await readSetting(tx);
          expect(row?.pid).toBe(before?.pid);
          expect(row?.val).toBe(tenantB);
          throw new Error("rollback test");
        }),
      ).rejects.toThrow("rollback test");

      const afterRollback = await readSetting(db);
      expect(afterRollback?.pid).toBe(before?.pid);
      expect(afterRollback?.val === null || afterRollback?.val === "").toBe(true);
    } finally {
      await singlePool.end();
    }
  });

  it("isolates concurrent postgresExecutions and PostgresQueue operations across two tenants", async () => {
    const db = drizzle({ client: pool });
    const tenantA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const tenantB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await db
      .insert(tenants)
      .values([
        {
          id: tenantA,
          githubInstallationId: 2001,
          login: "conc-a",
          accountType: "Organization",
          plan: "pro",
        },
        {
          id: tenantB,
          githubInstallationId: 2002,
          login: "conc-b",
          accountType: "Organization",
          plan: "pro",
        },
      ])
      .onConflictDoNothing();

    const execA = postgresExecutions(db, tenantA);
    const execB = postgresExecutions(db, tenantB);
    const queueA = new PostgresQueue(db, "conc-mt", tenantA);
    const queueB = new PostgresQueue(db, "conc-mt", tenantB);

    const [startA, startB] = await Promise.all([
      Promise.all(
        Array.from({ length: 5 }, (_, i) => execA.start(`shared-${i}`, { tenant: "a", i })),
      ),
      Promise.all(
        Array.from({ length: 5 }, (_, i) => execB.start(`shared-${i}`, { tenant: "b", i })),
      ),
    ]);
    expect(startA.every((r) => r.started)).toBe(true);
    expect(startB.every((r) => r.started)).toBe(true);

    const [claimsA, claimsB] = await Promise.all([
      execA.claim("runner-a", 10),
      execB.claim("runner-b", 10),
    ]);
    expect(claimsA).toHaveLength(5);
    expect(claimsB).toHaveLength(5);
    expect(claimsA.every((e) => e.arn.startsWith(`local:execution:${tenantA}:`))).toBe(true);
    expect(claimsB.every((e) => e.arn.startsWith(`local:execution:${tenantB}:`))).toBe(true);

    const sendSeq = async (queue: PostgresQueue, prefix: string) => {
      for (let i = 0; i < 4; i += 1) {
        await queue.send({ groupId: "org/repo#1", dedupeId: `d-${i}`, body: `${prefix}-${i}` });
      }
    };
    await Promise.all([sendSeq(queueA, "a"), sendSeq(queueB, "b")]);
    const [recvA, recvB] = await Promise.all([
      queueA.receive(10, 60_000),
      queueB.receive(10, 60_000),
    ]);
    expect(recvA.map((m) => m.body)).toEqual(["a-0"]);
    expect(recvB.map((m) => m.body)).toEqual(["b-0"]);
  });
});
