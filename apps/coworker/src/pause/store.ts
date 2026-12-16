import type pg from "pg";

/** The scope that pauses the whole coworker. */
const ALL = "all";

/** The start of `pausedBy` when a restore deploy paused the coworker (NIC-1739). */
const RESTORE_PAUSED_BY = "restore:";

/** The `pausedBy` a restore deploy writes for the database restored from `snapshot`. */
export function restorePausedBy(snapshot: string): string {
  return `${RESTORE_PAUSED_BY}${snapshot}`;
}

/** Whether a restore deploy, not a person, paused the coworker. */
export function isRestorePause(pausedBy: string): boolean {
  return pausedBy.startsWith(RESTORE_PAUSED_BY);
}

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
   * which the migrations step announces itself (NIC-1798).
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
