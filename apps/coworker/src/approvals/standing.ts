import type pg from "pg";

import type { ChatAccount, PendingActionState, RunPlace } from "../contracts/index.js";
import { UNSENT_FAILURES, type ActionFailure } from "./runs.js";

/** At most this many changes are listed, the latest held. */
export const MAX_STANDINGS = 10;

/**
 * How long before a DM thread starts the changes held elsewhere are listed in it, in milliseconds:
 * longer than a turn takes to hold a change and then send its answer.
 */
const ELSEWHERE_MS = 60 * 60_000;

/** Slack may stamp a card's message just before the change it is about was stored here. */
const CLOCK_SLACK_MS = 60_000;

interface StandingRow {
  readonly here: boolean | null;
  readonly tool: string;
  readonly state: PendingActionState;
  readonly failure: ActionFailure | null;
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly undo: PendingActionState | null;
  readonly undo_failure: ActionFailure | null;
}

/** What became of a thread's held writes, for the model. */
export interface ChangeStandings {
  /** One line each, oldest first. */
  readonly lines: readonly string[];
  /** Whether older ones were left out. */
  readonly more: boolean;
}

/**
 * What became of the writes `account` asked for in the thread `place` (NIC-2588), for the model:
 * the tool, when it was held and how it stands at `now`. Also of those they asked for elsewhere in
 * the hour before the thread started (NIC-2633): an answer to a question in a channel can go by DM,
 * and it starts a thread there. So `place` must be one that `account` alone reads. Never a write's arguments, or any text
 * from a source. Those that the run `exceptRun` held, the turn's own, are left out.
 */
export async function changeStandings(
  pool: pg.Pool,
  account: ChatAccount,
  place: RunPlace,
  now: Date,
  exceptRun: string,
): Promise<ChangeStandings> {
  // A Slack thread's id is the time of its first message, in seconds.
  const started = Number(place.threadId) * 1000;
  const { rows } = await pool.query<StandingRow>(
    `select held.channel_id = $4 and held.thread_id = $5 as here, held.tool, held.state, held.failure, held.created_at, held.expires_at,
       undo.state as undo, undo.failure as undo_failure
     from coworker_pending_actions held
     left join coworker_pending_actions undo on undo.undo_of = held.id
     where held.platform = $1 and held.workspace_id = $2 and held.user_id = $3
       and ((held.channel_id = $4 and held.thread_id = $5) or held.created_at between $7 and $8)
       and held.undo_of is null
       and held.run_id <> $6
     order by held.created_at desc, held.id
     limit ${String(MAX_STANDINGS + 1)}`,
    [
      account.platform,
      account.workspaceId,
      account.userId,
      place.channelId,
      place.threadId,
      exceptRun,
      new Date(started - ELSEWHERE_MS),
      new Date(started + CLOCK_SLACK_MS),
    ],
  );
  const lines = rows
    .slice(0, MAX_STANDINGS)
    .toReversed()
    .map((row) => {
      const where = row.here === true ? "" : " in another thread";
      return `\`${row.tool}\`, held ${row.created_at.toISOString()}${where}: ${standing(row, now)}`;
    });
  return { lines, more: rows.length > MAX_STANDINGS };
}

function standing(row: StandingRow, now: Date): string {
  switch (row.state) {
    case "pending":
      return row.expires_at.getTime() <= now.getTime()
        ? "expired before anyone approved it, so it wasn't made"
        : "not decided yet, so it wasn't made: it waits for approval if its card could be sent";
    case "approved":
      return "approved, and being made";
    case "denied":
      return "denied, so it wasn't made";
    case "expired":
      return "expired before anyone approved it, so it wasn't made";
    case "failed":
      return unsent(row.failure)
        ? "approved, but it failed before it was sent, so it wasn't made"
        : "approved, but it failed or its outcome isn't known, so it may have been made";
    case "done":
      return `approved, and made${undone(row)}`;
  }
}

/** Whether it failed before the source got it. */
const unsent = (failure: ActionFailure | null): boolean =>
  failure !== null && UNSENT_FAILURES.includes(failure);

function undone({ undo, undo_failure: failure }: StandingRow): string {
  if (undo === null) return "";
  if (undo === "done") return ", then undone";
  if (undo !== "failed") return "; an undo of it is being made";
  return unsent(failure)
    ? "; an undo of it failed before it was sent, so the change stands"
    : "; an undo of it failed or its outcome isn't known, so it may have been undone";
}
