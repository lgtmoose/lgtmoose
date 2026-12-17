import type pg from "pg";

/**
 * Under Docker Compose the chat and worker services share only the database, so a wake-up for the
 * worker is a Postgres notification on this channel (NIC-1922), where the Lambdas send a message
 * to the turn queue. It carries no payload: the jobs are in Postgres, as on AWS.
 */
export const WAKE_CHANNEL = "coworker_wake";

/** Wakes the worker. A lost notification only delays the work until the worker's next poll. */
export async function notifyWake(pool: Pick<pg.Pool, "query">): Promise<void> {
  await pool.query("select pg_notify($1, '')", [WAKE_CHANNEL]);
}
