import type pg from "pg";

import { TurnJobSchema, type TurnJob } from "../contracts/index.js";
import { dedupeKeys, threadKey } from "./keys.js";
import {
  isRunJob,
  newer,
  plan,
  type MayReplace,
  type PlanLimits,
  type RunJob,
  type QueuedJob,
  type RunningTurn,
} from "./plan.js";

export interface QueueOptions extends PlanLimits {
  /** How long a started turn is held without a heartbeat. */
  readonly leaseSeconds: number;
  /** Starts per turn, counting the first. A crash or failure past this marks it failed. */
  readonly maxAttempts: number;
  /**
   * The wait before the first retry of a turn that failed; each later retry waits twice as long. A
   * turn whose lease ran out (its worker crashed or gave up) is due again at once: the wake-up that
   * recovers it is the one that can start it.
   */
  readonly retryAfterSeconds: number;
}

export interface StartedTurn {
  readonly id: string;
  readonly job: RunJob;
  /** 1 on the first start, 2 on the first retry. */
  readonly attempt: number;
}

/** One start of a turn: its id and which start it is. */
export type TurnStart = Pick<StartedTurn, "id" | "attempt">;

/** The turns waiting to start (`depth`, NIC-1669). */
export interface QueueDepth {
  /** Turns queued and due: not waiting out a retry's backoff. */
  readonly due: number;
  /** Seconds the longest-waiting due turn has been queued, or 0 with none. */
  readonly oldestSeconds: number;
}

/** A turn that failed, or lost part of its answer, whose asker is still to be told. */
export interface OwedNotice {
  readonly id: string;
  readonly job: RunJob;
  /** It answered, but part of the answer may be missing (NIC-2626). */
  readonly restLost?: boolean;
}

export interface ScheduleResult {
  readonly started: readonly StartedTurn[];
  /**
   * Turns this look marked failed, because their worker crashed on their last attempt (NIC-2186).
   * Each is returned once. One whose asker wrote a
   * newer message in the thread, or stopped it, is left out: they have moved on.
   */
  readonly crashed: readonly RunJob[];
  /**
   * Whom to tell now that their turn failed: those in `crashed`, and those an earlier look returned
   * and `noticed` hasn't been called for since (NIC-2599). Also those whose answer may miss a part
   * (`finish` with `restUntold`). Nobody else tells them.
   */
  readonly owed: readonly OwedNotice[];
  /**
   * Turns this look ended that a worker had started and no longer runs, and whose asker moved on or
   * stopped them (NIC-2321). Their working message may still be in the thread.
   */
  readonly abandoned: readonly RunJob[];
  /**
   * Turns left queued: another person's turn runs or goes first in their thread, they may not
   * replace their asker's running turn, their workspace is at its cap, or they wait out a retry's backoff.
   */
  readonly waiting: readonly string[];
  /**
   * The questions among them whose asker should be told now that they wait (NIC-2355): for
   * another person's turn in their thread, or for a place in the workspace. Each is returned once, before its first start. Left out: a
   * routine's run, and a follow-up to its asker's own running turn, which shows its progress.
   */
  readonly nowWaiting: readonly RunJob[];
  /**
   * The stops this look dropped because someone other than the asker pressed them (NIC-2640), each
   * returned once. Whoever pressed one should be told: the button shows for everyone.
   */
  readonly notAsker: readonly TurnJob[];
}

export type Heartbeat =
  /** Keep going; the lease is extended. */
  | { readonly kind: "continue" }
  /** Stop now: a stop was pressed or a newer message came. Then call `finish`. */
  | { readonly kind: "interrupted"; readonly reason: string }
  /** The turn is no longer this worker's: its lease ran out. Stop without posting. */
  | { readonly kind: "lost" };

/** Thrown inside `enqueue`'s transaction to roll back a duplicate's keys. */
const DUPLICATE = Symbol("duplicate");

/** Serializes `schedule` across workers, so two can't start turns from the same view. */
export const SCHEDULE_LOCK = 0x636f776f; // "cowo"

/** pg's client-side `query_timeout` error: the query it gave up on may still be running. */
function isReadTimeout(error: unknown): error is Error {
  return error instanceof Error && error.message === "Query read timeout";
}

/**
 * How long a turn with attempts left waits before its wake-up counts as lost. SQS delivers a wake-up
 * 3 times, each a visibility timeout after the last: at most 17 minutes (Lambda's 15 and two
 * leases), so the third comes at most 34 after the first. A shorter wait would use up the attempts
 * of a turn whose own wake-up still comes (NIC-2248).
 */
const RETRY_LOST_AFTER = "35 minutes";

/** How long the notice of a failed turn may take before the next look returns it again (NIC-2599). */
const NOTICE_AGAIN_AFTER = "2 minutes";

/** Lets the next pass send a wake-up for the notices that are due. */
const NOTICES_NEED_WAKING =
  "update coworker_turn_jobs set run_after = now() where notice_due <= now()";

/** How many earlier notices one look returns, so an outage's don't all go out at once. */
const NOTICES_PER_LOOK = 5;

/**
 * The turn queue on Postgres (NIC-1419). The pure rules are `dedupeKeys` and `plan`; this applies
 * them to the `coworker_turn_jobs` table.
 *
 * - `enqueue` records the job's dedupe keys and the job in one transaction, or nothing when a key
 *   was seen before.
 * - `schedule` takes a transaction-wide advisory lock, returns crashed turns (lease run out) to the
 *   queue or fails them, runs `plan` over every open job and applies its steps.
 * - A worker calls `heartbeat` while it runs a turn, then `finish` or `fail`.
 *
 * The cap counts `running` turns. A turn asked to stop (`interrupted`) frees its place at once,
 * though its worker may run until its next heartbeat, at most one lease.
 *
 * Times come from the database's clock, so workers' clocks don't matter.
 */
export function createTurnQueue(pool: pg.Pool, options: QueueOptions) {
  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    // A client that may still hold a query is destroyed rather than returned to the pool; the server
    // rolls back the transaction when the connection closes. A client that vanishes instead is
    // ended by the server's idle-in-transaction limit (`openDatabase`, NIC-1656).
    let broken: Error | undefined;
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      if (isReadTimeout(error)) {
        // The timed-out query is still the client's active one, so a rollback would wait behind it
        // for another full query_timeout.
        broken = error;
      } else {
        await client.query("rollback").catch((rollbackError: unknown) => {
          broken =
            rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
        });
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  return {
    /** Queues the job, or returns `duplicate` when it was seen before. */
    async enqueue(job: TurnJob, eventId: string): Promise<"queued" | "duplicate"> {
      const parsed = TurnJobSchema.parse(job);
      return inTransaction<"queued" | "duplicate">(async (client) => {
        const keys = dedupeKeys(parsed, eventId);
        const inserted = await client.query(
          `insert into coworker_turn_job_keys (key) values ($1), ($2)
           on conflict do nothing returning key`,
          [...keys],
        );
        if (inserted.rowCount !== keys.length) {
          throw DUPLICATE;
        }
        await client.query(
          `insert into coworker_turn_jobs (kind, message_id, thread_key, received_at, job)
           values ($1, $2, $3, $4, $5)`,
          [parsed.kind, parsed.messageId, threadKey(parsed), parsed.receivedAt, parsed],
        );
        return "queued";
      }).catch((error: unknown) => {
        if (error === DUPLICATE) return "duplicate";
        throw error;
      });
    },

    /** Decides and records what runs next. Call it after each enqueue and each finished turn. */
    async schedule(mayReplace?: MayReplace): Promise<ScheduleResult> {
      return inTransaction(async (client) => {
        await client.query("select pg_advisory_xact_lock($1)", [SCHEDULE_LOCK]);
        const { outOfAttempts, interrupted } = await recoverExpired(client);

        const open = await client.query<{
          id: string;
          state: string;
          job: TurnJob;
          due: boolean;
          retry: boolean;
        }>(
          `select id::text, state, job, run_after <= now() as due, attempts > 0 as retry
           from coworker_turn_jobs
           where state in ('queued', 'running') order by enqueued_at, id`,
        );
        const late = await dueNotices(client);
        const failed = outOfAttempts.filter(
          ({ job }) => !open.rows.some((row) => movedOn(job, row.job)),
        );
        const crashed = failed.map(({ job }) => job);
        const owed = [...failed, ...late.owed];
        await client.query(
          `update coworker_turn_jobs set notice_due = now() + $2::interval
           where id = any($1::bigint[])`,
          [owed.map(({ id }) => id), NOTICE_AGAIN_AFTER],
        );
        const abandoned = [
          ...interrupted,
          ...outOfAttempts.map(({ job }) => job).filter((job) => !crashed.includes(job)),
          ...late.movedOn,
        ];
        const queued: QueuedJob[] = [];
        const running: RunningTurn[] = [];
        for (const row of open.rows) {
          if (row.state === "running" && isRunJob(row.job)) {
            running.push({ id: row.id, job: row.job });
          } else if (row.state === "queued") {
            queued.push({ id: row.id, job: row.job, notDue: !row.due, retry: row.retry });
          }
        }

        const started: StartedTurn[] = [];
        const waiting: string[] = [];
        const notAsker: TurnJob[] = [];
        for (const step of plan(queued, running, options, mayReplace)) {
          if (step.kind === "drop") {
            await client.query(
              `update coworker_turn_jobs set state = 'dropped', drop_reason = $2 where id = $1`,
              [step.id, step.reason],
            );
            if (step.reason === "superseded") {
              // The asker's newer message keeps the older one's place in the queue (NIC-2571).
              await client.query(
                `update coworker_turn_jobs newer
                 set enqueued_at = least(newer.enqueued_at, older.enqueued_at)
                 from coworker_turn_jobs older
                 where older.id = $1 and newer.state = 'queued' and newer.kind <> 'stop'
                   and newer.thread_key = older.thread_key
                   and newer.job->>'userId' = older.job->>'userId'`,
                [step.id],
              );
            }
            const dropped = queued.find((entry) => entry.id === step.id);
            if (dropped !== undefined && step.reason === "not-asker") notAsker.push(dropped.job);
            if (dropped?.retry === true && isRunJob(dropped.job)) abandoned.push(dropped.job);
          } else if (step.kind === "interrupt") {
            await client.query(
              `update coworker_turn_jobs set state = 'interrupted', interrupt_reason = $2
               where id = $1 and state = 'running'`,
              [step.id, step.reason],
            );
          } else if (step.kind === "wait") {
            waiting.push(step.id);
          } else {
            const row = await client.query<{ job: TurnJob; attempts: number }>(
              `update coworker_turn_jobs set state = 'running', attempts = attempts + 1,
                 lease_until = now() + make_interval(secs => $2::double precision)
               where id = $1 and state = 'queued' returning job, attempts`,
              [step.id, options.leaseSeconds],
            );
            const started_ = row.rows[0];
            if (started_ !== undefined && isRunJob(started_.job)) {
              started.push({ id: step.id, job: started_.job, attempt: started_.attempts });
            }
          }
        }
        const told = await client.query<{ job: RunJob }>(
          `update coworker_turn_jobs waiting set waiting_told = true
           where id = any($1::bigint[]) and kind = 'turn' and not waiting_told
             and attempts = 0 and run_after <= now()
             and not exists (
               select 1 from coworker_turn_jobs own
               where own.state = 'running' and own.thread_key = waiting.thread_key
                 and own.job->>'userId' = waiting.job->>'userId')
           returning job`,
          [waiting],
        );
        const nowWaiting = told.rows.map((row) => row.job);
        return { started, crashed, owed, abandoned, waiting, nowWaiting, notAsker };
      });
    },

    /**
     * Extends the turn's lease, and says whether to stop. Each call names the start it is for
     * (`attempt`), so a worker whose lease ran out can't touch the turn's next start.
     */
    async heartbeat(turn: TurnStart): Promise<Heartbeat> {
      const result = await pool.query<{ state: string; interrupt_reason: string | null }>(
        `update coworker_turn_jobs
         set lease_until = case when state = 'running'
           then now() + make_interval(secs => $2::double precision) else lease_until end
         where id = $1 and attempts = $3 and state in ('running', 'interrupted')
           and lease_until > now()
         returning state, interrupt_reason`,
        [turn.id, options.leaseSeconds, turn.attempt],
      );
      const row = result.rows[0];
      if (row === undefined) return { kind: "lost" };
      return row.state === "interrupted"
        ? { kind: "interrupted", reason: row.interrupt_reason ?? "unknown" }
        : { kind: "continue" };
    },

    /**
     * Marks the turn finished. With `restUntold`, a later `schedule` returns it in `owed`, unless its
     * asker stopped or replaced it. Returns false when it was no longer this worker's.
     */
    async finish(turn: TurnStart, restUntold = false): Promise<boolean> {
      const result = await pool.query(
        `update coworker_turn_jobs set state = case when state = 'interrupted'
           then 'dropped' else 'done' end,
           drop_reason = case when state = 'interrupted' then 'interrupted' else drop_reason end,
           notice_due = case when $3::boolean and state = 'running'
             then now() + $4::interval else notice_due end
         where id = $1 and attempts = $2 and state in ('running', 'interrupted')
           and lease_until > now()`,
        [turn.id, turn.attempt, restUntold, NOTICE_AGAIN_AFTER],
      );
      return result.rowCount === 1;
    },

    /**
     * The turn failed: queue it again after a backoff. Out of attempts, its lease ends now, so the
     * next `schedule` marks it failed and returns it to be told, as after a crash (NIC-2321).
     * With `told`, the thread already says that it stopped, so it is marked failed at once. One
     * asked to stop isn't tried again: the next `schedule` returns it in `abandoned`. Nor is one
     * that may not run again (`final`): it is out of attempts now.
     * Returns false, and does nothing, when the turn is no longer this worker's.
     */
    async fail(turn: TurnStart, told = false, final = false): Promise<boolean> {
      const result = await pool.query(
        `update coworker_turn_jobs set
           state = case when state = 'interrupted' then state
             when attempts < $2::integer and not $6::boolean then 'queued'
             when $5::boolean then 'failed' else state end,
           lease_until = case when state = 'running' and attempts < $2::integer
             and not $6::boolean then null else now() end,
           attempts = case when $6::boolean then greatest(attempts, $2::integer) else attempts end,
           run_after = ${retryAfter("$3")}
         where id = $1 and attempts = $4 and state in ('running', 'interrupted')
           and lease_until > now()`,
        [turn.id, options.maxAttempts, options.retryAfterSeconds, turn.attempt, told, final],
      );
      return result.rowCount === 1;
    },

    /** A turn returned in `owed` needs no more tries: its asker was told, or can't be. */
    async noticed(id: string): Promise<void> {
      await pool.query("update coworker_turn_jobs set notice_due = null where id = $1", [id]);
    },

    /**
     * How many turns wait to start, and how long the oldest has waited since it was first queued
     * (NIC-1669): a retried turn counts from its first try. Only turns that are due count: one waiting out a retry's backoff isn't held up.
     * A stop job is quick and isn't counted.
     */
    async depth(): Promise<QueueDepth> {
      const { rows } = await pool.query<{ due: string; oldest_seconds: number | null }>(
        `select count(*) as due,
           extract(epoch from now() - min(enqueued_at))::float8 as oldest_seconds
         from coworker_turn_jobs
         where state = 'queued' and kind <> 'stop' and run_after <= now()`,
      );
      const row = rows[0];
      return { due: Number(row?.due ?? 0), oldestSeconds: Math.max(0, row?.oldest_seconds ?? 0) };
    },

    /**
     * How many turns a look for turns (`schedule`) could act on now (NIC-1680): queued turns that are
     * due, and started turns whose lease has run out, which it recovers or ends (a worker crashed). A worker
     * short of time sends a fresh wake-up only when this is more than 0. A turn waiting out a
     * retry's backoff isn't counted, nor is a stop job.
     */
    async startable(): Promise<number> {
      const { rows } = await pool.query<{ startable: string }>(
        `select count(*) as startable
         from coworker_turn_jobs
         where kind <> 'stop'
           and ((state = 'queued' and run_after <= now())
             or (state in ('running', 'interrupted') and lease_until <= now()))`,
      );
      return Number(rows[0]?.startable ?? 0);
    },

    /**
     * Whether a turn's worker crashed on its last attempt and its asker hasn't been told (NIC-2248),
     * or after its asker stopped it (NIC-2321): the next look for turns ends it and returns it in
     * `crashed` or `abandoned`. Or whether an earlier look's notice is due again (NIC-2599)
     * and no turn that was started is open: that turn's own worker or wake-up looks for turns too, and
     * a wake-up before it would start its retry early, and use up its attempts in an outage.
     */
    async untold(): Promise<boolean> {
      const { rows } = await pool.query<{ untold: boolean }>(
        `select exists (
           select 1 from coworker_turn_jobs
           where lease_until <= now()
             and (state = 'interrupted' or (state = 'running' and attempts >= $1::integer))
         ) or exists (
           select 1 from coworker_turn_jobs where notice_due <= now() and run_after <= now()
         ) and not exists (
           select 1 from coworker_turn_jobs
           where kind <> 'stop' and state in ('queued', 'running', 'interrupted') and attempts > 0
         ) as untold`,
        [options.maxAttempts],
      );
      return rows[0]?.untold === true;
    },

    /**
     * Whether a turn's wake-up was lost:
     * - One has waited over a minute for its first start while no turn runs (NIC-2385). While one
     *   runs, its worker looks for more when it ends.
     * - Every turn that was started before has been due, or past its lease, for over
     *   `RETRY_LOST_AFTER` (NIC-2595). Every one, since the worker this wakes starts them all.
     */
    async unwoken(): Promise<boolean> {
      const { rows } = await pool.query<{ unwoken: boolean }>(
        `select (exists (
           select 1 from coworker_turn_jobs
           where kind <> 'stop' and state = 'queued' and attempts = 0
             and run_after <= now() - interval '1 minute'
         ) and not exists (
           select 1 from coworker_turn_jobs
           where state in ('running', 'interrupted') and lease_until > now()
         )) or coalesce((
           select max(case state when 'queued' then run_after else lease_until end)
           from coworker_turn_jobs
           where kind <> 'stop' and state in ('queued', 'running', 'interrupted') and attempts > 0
         ) <= now() - $1::interval, false) as unwoken`,
        [RETRY_LOST_AFTER],
      );
      return rows[0]?.unwoken === true;
    },

    /**
     * Before a wake-up is sent: counts `RETRY_LOST_AFTER` again from now for the turns it is sent
     * for (NIC-2595). Without it, a worker that can't start would get one a minute, and those left
     * over would use up a turn's attempts once it can. For a notice that is due (NIC-2599), the next
     * wake-up goes out after as long, unless a look for turns comes first. Returns those turns,
     * each as its id and attempts, for `notWoken`.
     */
    async waking(): Promise<string[]> {
      const { rows } = await pool.query<{ turn: string }>(
        `update coworker_turn_jobs
         set run_after = case state when 'queued' then now() else run_after end,
           lease_until = case state when 'queued' then lease_until else now() end
         where kind <> 'stop' and state in ('queued', 'running', 'interrupted') and attempts > 0
           and case state when 'queued' then run_after else lease_until end
             <= now() - $1::interval
         returning id || ':' || attempts as turn`,
        [RETRY_LOST_AFTER],
      );
      await pool.query(
        `update coworker_turn_jobs set run_after = now() + $1::interval where notice_due <= now()`,
        [RETRY_LOST_AFTER],
      );
      return rows.map(({ turn }) => turn);
    },

    /**
     * The wake-up couldn't be sent, so the next one need not wait, for a due notice (NIC-2599) or
     * for `turns`, as `waking` returned them (NIC-2632), but not for one a worker has started since.
     */
    async notWoken(turns: readonly string[]): Promise<void> {
      await pool.query(
        `update coworker_turn_jobs
         set run_after = case state when 'queued' then now() - $2::interval else run_after end,
           lease_until = case state when 'queued' then lease_until else now() - $2::interval end
         where id || ':' || attempts = any($1::text[])
           and state in ('queued', 'running', 'interrupted')`,
        [turns, RETRY_LOST_AFTER],
      );
      await pool.query(NOTICES_NEED_WAKING);
    },
  };

  /**
   * Ends or requeues the turns whose lease ran out, and returns those out of attempts and those that
   * were asked to stop.
   */
  async function recoverExpired(
    client: pg.PoolClient,
  ): Promise<{ outOfAttempts: OwedNotice[]; interrupted: RunJob[] }> {
    const stopped = await client.query<{ job: TurnJob }>(
      `update coworker_turn_jobs set state = 'dropped', drop_reason = 'interrupted'
       where state = 'interrupted' and lease_until <= now() returning job`,
    );
    const recovered = await client.query<{ id: string; state: string; job: TurnJob }>(
      `update coworker_turn_jobs set ${retryOrFail("$1", "$2")}
       where state = 'running' and lease_until <= now() returning id::text, state, job`,
      [options.maxAttempts, 0],
    );
    return {
      outOfAttempts: recovered.rows.flatMap(({ id, state, job }) =>
        state === "failed" && isRunJob(job) ? [{ id, job }] : [],
      ),
      interrupted: stopped.rows.map((row) => row.job).filter(isRunJob),
    };
  }
}

/**
 * Earlier notices that are due again, picked at random: a look's notices end at the first that
 * fails, so one that always fails would else keep the others from being sent. One that failed and
 * whose asker has moved on since is owed no more. One that lost part of its answer still is: the
 * answer looks complete, so nobody has cause to ask for the rest.
 */
async function dueNotices(
  client: pg.PoolClient,
): Promise<{ owed: OwedNotice[]; movedOn: RunJob[] }> {
  const owed: OwedNotice[] = [];
  const gone: RunJob[] = [];
  // A worker looks now, so the next wake-up for these need not wait (`waking`).
  await client.query(NOTICES_NEED_WAKING);
  const due = await client.query<{ id: string; job: RunJob; state: string }>(
    `select id::text, job, state from coworker_turn_jobs
     where notice_due <= now() order by random() limit $1`,
    [NOTICES_PER_LOOK],
  );
  for (const { id, job, state } of due.rows) {
    if (state === "done") {
      owed.push({ id, job, restLost: true });
      continue;
    }
    const later = await client.query<{ job: TurnJob }>(
      `select job from coworker_turn_jobs where id > $1 and thread_key = $2`,
      [id, threadKey(job)],
    );
    if (later.rows.some((row) => movedOn(job, row.job))) {
      await client.query("update coworker_turn_jobs set notice_due = null where id = $1", [id]);
      gone.push(job);
    } else {
      owed.push({ id, job });
    }
  }
  return { owed, movedOn: gone };
}

/** Whether the later job says the turn's asker no longer waits: their newer message in the thread, or their stop. */
function movedOn(turn: RunJob, later: TurnJob): boolean {
  if (threadKey(later) !== threadKey(turn) || later.userId !== turn.userId) return false;
  return isRunJob(later) ? newer(later, turn) : later.messageId === turn.messageId;
}

/** The update for a turn that crashed. Takes the parameters for max attempts and the first wait. */
function retryOrFail(maxAttempts: string, retryAfterSeconds: string): string {
  return `
    state = case when attempts < ${maxAttempts}::integer then 'queued' else 'failed' end,
    lease_until = null,
    run_after = ${retryAfter(retryAfterSeconds)}`;
}

/** When a turn may start again. Takes the parameter for the first wait. */
function retryAfter(seconds: string): string {
  return `now() + make_interval(
    secs => ${seconds}::double precision * power(2, greatest(attempts - 1, 0)))`;
}

export type TurnQueue = ReturnType<typeof createTurnQueue>;
