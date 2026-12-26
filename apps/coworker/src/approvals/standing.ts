import type pg from "pg";

import type { ChatAccount, PendingActionState, RunPlace } from "../contracts/index.js";
import { UNSENT_FAILURES, type ActionFailure } from "./runs.js";

/** At most this many changes are named, the latest held. */
export const MAX_STANDINGS = 10;

interface StandingRow {
  readonly tool: string;
  readonly state: PendingActionState;
  readonly failure: ActionFailure | null;
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly undo: PendingActionState | null;
}

/**
 * What became of the writes `account` asked for in the thread `place` (NIC-2588), oldest first, one
 * line each, for the model: the tool, when it was held and how it stands at `now`. Never a write's
 * arguments, or any text from a source. `before` leaves out writes held at or after it.
 */
export async function changeStandings(
  pool: pg.Pool,
  account: ChatAccount,
  place: RunPlace,
  now: Date,
  before?: Date,
): Promise<readonly string[]> {
  const { rows } = await pool.query<StandingRow>(
    `select held.tool, held.state, held.failure, held.created_at, held.expires_at,
       undo.state as undo
     from coworker_pending_actions held
     left join coworker_pending_actions undo on undo.undo_of = held.id
     where held.platform = $1 and held.workspace_id = $2 and held.user_id = $3
       and held.channel_id = $4 and held.thread_id = $5 and held.undo_of is null
       and ($6::timestamptz is null or held.created_at < $6)
     order by held.created_at desc, held.id
     limit ${String(MAX_STANDINGS)}`,
    [
      account.platform,
      account.workspaceId,
      account.userId,
      place.channelId,
      place.threadId,
      before ?? null,
    ],
  );
  return rows
    .toReversed()
    .map((row) => `\`${row.tool}\`, held ${row.created_at.toISOString()}: ${standing(row, now)}`);
}

function standing(row: StandingRow, now: Date): string {
  switch (row.state) {
    case "pending":
      return row.expires_at.getTime() <= now.getTime()
        ? "expired before anyone approved it, so it wasn't made"
        : "still waits for approval";
    case "approved":
      return "approved, and being made";
    case "denied":
      return "denied, so it wasn't made";
    case "expired":
      return "expired before anyone approved it, so it wasn't made";
    case "failed":
      return row.failure !== null && UNSENT_FAILURES.includes(row.failure)
        ? "approved, but it failed before it was sent, so it wasn't made"
        : "approved, but it failed or its outcome isn't known, so it may have been made";
    case "done":
      return `approved, and made${undone(row.undo)}`;
  }
}

function undone(undo: PendingActionState | null): string {
  if (undo === null) return "";
  if (undo === "done") return ", then undone";
  return undo === "failed" ? "; an undo of it failed" : "; an undo of it is being made";
}
