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

/**
 * What a restore deploy's pause did (NIC-1739, NIC-1803): `paused` the coworker, `kept` a pause
 * the database already held, or found the database `handled` before for this snapshot, as the
 * live database a rollback returns to is, and left it alone.
 */
export type RestorePauseResult = "paused" | "kept" | "handled";

/**
 * Pauses the whole coworker for a database restored from `snapshot`, unless this database was
 * already paused for it (`coworker_restore_pauses`). Records the snapshot with the pause, in one
 * transaction, whether it paused or kept a pause, so a later rollback onto this database doesn't
 * pause it again after an admin resumed.
 *
 * The record is by name: a snapshot deleted and taken again under the same name, from a database
 * that holds its row, builds a database this leaves unpaused.
 */
export async function pauseForRestore(
  pool: pg.Pool,
  snapshot: string,
): Promise<RestorePauseResult> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const seen = await client.query("select 1 from coworker_restore_pauses where snapshot = $1", [
      snapshot,
    ]);
    if ((seen.rowCount ?? 0) > 0) {
      await client.query("commit");
      return "handled";
    }
    const { rowCount } = await client.query(
      "insert into coworker_pauses (scope, paused_by) values ($1, $2) on conflict (scope) do nothing",
      [ALL, restorePausedBy(snapshot)],
    );
    await client.query(
      "insert into coworker_restore_pauses (snapshot) values ($1) on conflict (snapshot) do nothing",
      [snapshot],
    );
    await client.query("commit");
    return rowCount === 1 ? "paused" : "kept";
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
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
