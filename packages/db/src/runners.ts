import { eq, sql } from "drizzle-orm";
import { localRunners } from "./schema.js";
import type { Database } from "./usage.js";

/**
 * Several docker compose runners at once (NIC-1056). Each runner process registers in
 * `local_runners` at start and beats every few seconds; one whose heartbeat is stale has stopped,
 * and only then are its executions and sandboxes another runner's to clean up. Times are the
 * database's, so the hosts' clocks don't matter. Unused on AWS.
 */

/** Rows from a raw query, from node-postgres and PGlite alike. */
async function rows<T>(db: Database, query: ReturnType<typeof sql>): Promise<T[]> {
  const result = (await db.execute(query)) as unknown as { rows: T[] };
  return result.rows;
}

const since = (staleMs: number) => sql`now() - make_interval(secs => ${staleMs / 1000})`;

export function postgresRunners(db: Database) {
  const beat = async (id: string, host: string) => {
    await db
      .insert(localRunners)
      .values({ id, host })
      .onConflictDoUpdate({ target: localRunners.id, set: { lastSeen: sql`now()` } });
  };
  return {
    /** Registers runner `id`, alive now. */
    register: beat,
    /**
     * Marks `id` alive now. A runner whose row was pruned while it couldn't reach the database
     * gets it back.
     */
    heartbeat: (id: string, host: string) => beat(id, host),
    /** The runners with a heartbeat in the last `staleMs`. */
    async live(staleMs: number): Promise<Set<string>> {
      const found = await db
        .select({ id: localRunners.id })
        .from(localRunners)
        .where(sql`${localRunners.lastSeen} > ${since(staleMs)}`);
      return new Set(found.map((row) => row.id));
    },
    /** A runner that stopped cleanly: its row goes. */
    async remove(id: string): Promise<void> {
      await db.delete(localRunners).where(eq(localRunners.id, id));
    },
    /** Deletes the stale runners that no longer own a running execution. */
    async pruneStale(staleMs: number): Promise<number> {
      const deleted = await rows<{ id: string }>(
        db,
        sql`
          delete from local_runners r
          where r.last_seen <= ${since(staleMs)}
            and not exists (
              select 1 from local_executions e where e.owner = r.id and e.status = 'RUNNING'
            )
          returning r.id`,
      );
      return deleted.length;
    },
  };
}

export type PostgresRunners = ReturnType<typeof postgresRunners>;

/** One connection of a pool, as `runExclusive` uses it (`pg.PoolClient`). */
export interface LockClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(destroy?: boolean | Error): void;
}

/** The row that says since when a job has failed, or was cut short: gone once it has worked. */
const failingRow = (name: string) => `${name} (failing since)`;

/**
 * Runs a scheduled job on one runner at a time (NIC-1056): behind `pg_try_advisory_lock`, held
 * on one connection while `task` runs, and only when the job hasn't run in the last `minGapMs`
 * (`local_schedules`), so several runners, each running the job on its own timer, run it about
 * once per interval between them. Returns whether it ran here. The lock is a session lock: if the
 * runner dies, Postgres drops it with the connection. A job that fails is `retryExclusive`'s.
 */
export function runExclusive(
  pool: { connect(): Promise<LockClient> },
  name: string,
  minGapMs: number,
  task: () => Promise<unknown>,
): Promise<boolean> {
  return exclusively(
    pool,
    name,
    `insert into local_schedules as job (name, last_run_at) values ($1, now())
     on conflict (name) do update set last_run_at = now()
     where job.last_run_at <= now() - make_interval(secs => $3::float8)`,
    [minGapMs / 1000],
    task,
  );
}

/**
 * Runs a scheduled job again whose last run failed, or was cut short with its runner (NIC-2529),
 * under the same lock. Called often; returns whether it ran here. The job is due `retryMs` after
 * that run, then after twice as long each time, for one `intervalMs`: a job that always fails is
 * back to its own turns after that. Also due is one that has missed its turn by `retryMs`, as when
 * the database was away then.
 */
export function retryExclusive(
  pool: { connect(): Promise<LockClient> },
  name: string,
  intervalMs: number,
  retryMs: number,
  task: () => Promise<unknown>,
): Promise<boolean> {
  return exclusively(
    pool,
    name,
    `update local_schedules job set last_run_at = now()
     where job.name = $1 and (
       job.last_run_at <= now() - make_interval(secs => $3::float8 + $4::float8)
       or exists (
         select 1 from local_schedules failing
         where failing.name = $2
           and failing.last_run_at > now() - make_interval(secs => $3::float8)
           and job.last_run_at <= now() - greatest(
             make_interval(secs => $4::float8), job.last_run_at - failing.last_run_at)
       )
     )`,
    [intervalMs / 1000, retryMs / 1000],
    task,
  );
}

/**
 * Runs `task` under the job's lock when `take`, which records the run, says it's due. `take`'s
 * parameters are the job's row, its failing row and `values`.
 */
async function exclusively(
  pool: { connect(): Promise<LockClient> },
  name: string,
  take: string,
  values: number[],
  task: () => Promise<unknown>,
): Promise<boolean> {
  const key = `lgtmoose:schedule:${name}`;
  const failing = failingRow(name);
  const client = await pool.connect();
  let broken = false;
  try {
    const lock = await client.query(
      "select pg_try_advisory_lock(hashtextextended($1, 0)) as locked",
      [key],
    );
    if (lock.rows[0]?.locked !== true) return false;
    try {
      // Failing until it has worked, so a runner killed in the middle leaves it so.
      const due = await client.query(
        `with due as (${take} returning job.last_run_at),
           failing as (
             insert into local_schedules (name, last_run_at) select $2, last_run_at from due
             on conflict (name) do nothing
           )
         select 1 from due`,
        [name, failing, ...values],
      );
      if (due.rows.length === 0) return false;
      await task();
      await client.query("delete from local_schedules where name = $1", [failing]);
      return true;
    } finally {
      try {
        await client.query("select pg_advisory_unlock(hashtextextended($1, 0))", [key]);
      } catch {
        // Destroying the connection drops the lock with it.
        broken = true;
      }
    }
  } finally {
    client.release(broken);
  }
}
