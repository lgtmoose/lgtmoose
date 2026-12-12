import type pg from "pg";

/** How long a finished job is kept, for looking into what happened: 7 days. */
export const JOB_RETENTION_DAYS = 7;
/**
 * How long a dedupe key is kept: 2 days. Slack retries an event within about an hour, so a key
 * older than that drops nothing; a retry that comes after its key is gone is queued again.
 */
export const KEY_RETENTION_DAYS = 2;

export interface TurnQueuePruneOptions {
  readonly now: Date;
  /** Rows deleted per statement, so no delete holds its locks long. Default 5000. */
  readonly batchSize?: number;
}

/** What `pruneTurnQueue` deleted. */
export interface TurnQueuePruneResult {
  readonly jobs: number;
  readonly keys: number;
}

/**
 * Deletes finished jobs (`done`, `dropped`, `failed`) queued more than `JOB_RETENTION_DAYS` ago and
 * dedupe keys older than `KEY_RETENTION_DAYS`, in batches (NIC-1629). The queue reads only open
 * jobs, so it is safe to run while workers do. Meant for the daily prune.
 */
export async function pruneTurnQueue(
  pool: pg.Pool,
  options: TurnQueuePruneOptions,
): Promise<TurnQueuePruneResult> {
  const { now } = options;
  const batchSize = options.batchSize ?? 5000;
  if (Number.isNaN(now.getTime())) throw new RangeError("now must be a date");
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("batchSize must be a whole number above 0");
  }
  const jobs = await deleteInBatches(
    pool,
    `delete from coworker_turn_jobs where id in
       (select id from coworker_turn_jobs
        where state in ('done', 'dropped', 'failed') and enqueued_at < $1 limit $2)`,
    daysBefore(now, JOB_RETENTION_DAYS),
    batchSize,
  );
  const keys = await deleteInBatches(
    pool,
    `delete from coworker_turn_job_keys where key in
       (select key from coworker_turn_job_keys where created_at < $1 limit $2)`,
    daysBefore(now, KEY_RETENTION_DAYS),
    batchSize,
  );
  return { jobs, keys };
}

function daysBefore(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 86_400_000);
}

async function deleteInBatches(
  pool: pg.Pool,
  sql: string,
  before: Date,
  batchSize: number,
): Promise<number> {
  let total = 0;
  for (;;) {
    const deleted = (await pool.query(sql, [before, batchSize])).rowCount ?? 0;
    total += deleted;
    if (deleted < batchSize) return total;
  }
}
