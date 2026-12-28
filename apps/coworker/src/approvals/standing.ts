import type pg from "pg";

import type { ChatAccount, PendingActionState, RunPlace } from "../contracts/index.js";
import { UNSENT_FAILURES, type ActionFailure } from "./runs.js";

/** At most this many changes are listed, the latest held. */
export const MAX_STANDINGS = 10;

/**
 * How long before a DM thread starts a change held elsewhere is still taken for one its first message
 * may be about, in milliseconds: longer than a turn takes to hold a change and send its answer.
 */
const ELSEWHERE_MS = 60 * 60_000;

/** How far this clock may be ahead of Slack's, as a card is sent right after its change is held. */
const CLOCK_SLACK_MS = 5_000;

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
 * the tool, when it was held and how it stands at `now`. Never a write's arguments, or any text
 * from a source. Those that the run `exceptRun` held, the turn's own, are left out.
 *
 * When the coworker started the thread, as it does when it answers a channel question by DM, also
 * those of the last run that held one for them in the hour before (NIC-2633). So `place` must be
 * one that `account` alone reads.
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
       and ((held.channel_id = $4 and held.thread_id = $5) or (
         held.run_id = (
           select run_id from coworker_pending_actions
           where platform = $1 and workspace_id = $2 and user_id = $3 and undo_of is null
             and created_at between $7 and $8
           order by created_at desc limit 1
         ) and not exists (
           select 1 from coworker_turn_jobs
           where message_id = $5 and job->>'channelId' = $4 and job->>'workspaceId' = $2
         )
       ))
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
