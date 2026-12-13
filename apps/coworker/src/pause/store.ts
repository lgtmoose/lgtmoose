import type pg from "pg";

/** The scope that pauses the whole coworker. */
const ALL = "all";

/** Who paused the coworker, and when. */
export interface PauseState {
  /** A Slack user id, or `restore:<snapshot>` after a restore (see `pauses.pausedBy`). */
  readonly pausedBy: string;
  readonly pausedAt: Date;
}

/** The kill switch on Postgres (`coworker_pauses`). */
export interface PauseSwitch {
  /** Whether the coworker is paused, and by whom, or undefined when it answers. */
  state(): Promise<PauseState | undefined>;
  /**
   * Pauses the coworker. Returns false when it was already paused, and keeps who paused it first.
   * `pausedBy` is a Slack user id, or `restore:<snapshot>` from a restore deploy (NIC-1739),
   * which nothing announces.
   */
  pause(pausedBy: string): Promise<boolean>;
  /** Turns the coworker back on, for `userId`. Returns false when it wasn't paused. */
  resume(userId: string): Promise<boolean>;
}

/**
 * The kill switch (NIC-1661), stored in the coworker's database so every worker and every chat
 * endpoint container sees the same answer at once. Times come from the database's clock.
 */
export function createPauseSwitch(pool: pg.Pool): PauseSwitch {
  return {
    async state() {
      const { rows } = await pool.query<{ paused_by: string; paused_at: Date }>(
        "select paused_by, paused_at from coworker_pauses where scope = $1",
        [ALL],
      );
      const row = rows[0];
      return row === undefined ? undefined : { pausedBy: row.paused_by, pausedAt: row.paused_at };
    },
    async pause(pausedBy) {
      const { rowCount } = await pool.query(
        "insert into coworker_pauses (scope, paused_by) values ($1, $2) on conflict (scope) do nothing",
        [ALL, pausedBy],
      );
      return rowCount === 1;
    },
    async resume(_userId) {
      const { rowCount } = await pool.query("delete from coworker_pauses where scope = $1", [ALL]);
      return rowCount === 1;
    },
  };
}
