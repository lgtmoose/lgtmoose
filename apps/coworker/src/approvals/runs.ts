import type pg from "pg";

import type { PendingAction } from "../contracts/index.js";
import { ACTION_COLUMNS, fromRow, type ActionRow } from "./store.js";

/**
 * Why an approved action failed (NIC-1897). Each is a fixed code, so no text from a source is
 * stored:
 *
 * - `interrupted`: its runner stopped after claiming it, so whether the source got the call is
 *   unknown. It is never run again.
 * - `not-allowed`: the write rule, checked again before the run, no longer lets the asker make it.
 * - `paused`: the kill switch was on when it came to run.
 * - `writes-off`: an admin had turned writes off, everywhere or for its source (NIC-1900).
 * - `check-failed`: the write rule couldn't be checked again, as when the database or Slack
 *   failed, so nothing was sent.
 * - `no-write-token`: its source has no write token.
 * - `not-connected`: the connection to its source couldn't be opened, so the call wasn't sent.
 * - `token-refused`: its source refused the write token (NIC-2686), so nothing was changed.
 * - `source-failed`: the source answered with an error, or didn't answer. One that didn't answer
 *   in time may still have made the change.
 */
export const ACTION_FAILURES = [
  "interrupted",
  "not-allowed",
  "paused",
  "writes-off",
  "check-failed",
  "no-write-token",
  "not-connected",
  "token-refused",
  "source-failed",
] as const;

export type ActionFailure = (typeof ACTION_FAILURES)[number];

/** The failures found before the call was sent, so the source surely didn't get it (NIC-2261). */
export const UNSENT_FAILURES: readonly ActionFailure[] = [
  "not-allowed",
  "paused",
  "writes-off",
  "check-failed",
  "no-write-token",
  "not-connected",
  "token-refused",
];

/** How a claimed action ended. */
export type ActionOutcome =
  { readonly state: "done" } | { readonly state: "failed"; readonly failure: ActionFailure };

/**
 * How long a claim may stay unfinished before `failAbandoned` takes it for a crash: past the 15
 * minutes Lambda lets any invocation run, with a minute to spare for clocks. A runner must record
 * its outcome within 15 minutes of claiming.
 */
export const CLAIM_TIMEOUT_MS = 16 * 60_000;

/** How long an approved action waits for the worker its approval woke before it counts as stalled. */
export const APPROVED_WAIT_MS = 60_000;

/**
 * How long after an outcome is recorded its asker is owed the result again, unless `told` was called
 * (NIC-2624): longer than a worker takes to send it. Each next try waits as long as has passed
 * since the outcome, so they are ever further apart, and the last comes at `RESULT_TRIES_MS`.
 */
export const RESULT_AGAIN_MS = 5 * 60_000;
export const RESULT_TRIES_MS = 24 * 60 * 60_000;

/** The advisory lock that takes claims one at a time, so two runners never claim for one source. */
export const CLAIM_LOCK = 0x636c6d73; // "clms"

/** Runs of approved actions on Postgres (NIC-1897). Nothing here runs an action. */
export interface ActionRuns {
  /**
   * Claims the approved action decided first that no runner has claimed, and returns it, or
   * undefined when there is none. Two runners never get the same action. An action whose source
   * already has a claimed action that hasn't finished is passed over, so one write runs at a time
   * for each source, in the order they were approved (NIC-1907).
   */
  claim(now: Date): Promise<PendingAction | undefined>;
  /**
   * Records how a claimed action ended. Returns false, changing nothing, when the action isn't
   * approved and claimed: its outcome was recorded before, by this runner or by `failAbandoned`.
   * With `claimedAt`, the time given to `claim`, it counts only that claim, not a later one of an
   * undo approved again, and may be called again: true when it has recorded this outcome already.
   */
  finish(actionId: string, outcome: ActionOutcome, now: Date, claimedAt?: Date): Promise<boolean>;
  /**
   * Records as `failed` (`interrupted`) each approved action claimed before `claimedBefore` and
   * still unfinished, and returns them as now stored, so their askers can be told. Each is returned
   * to one caller only. Pass `now` less `CLAIM_TIMEOUT_MS`.
   */
  failAbandoned(claimedBefore: Date, now: Date): Promise<readonly PendingAction[]>;
  /**
   * Records that the action's asker was sent its result, so `untold` returns it no more. An undo
   * approved again since is unchanged: its new result is still owed.
   */
  told(action: PendingAction): Promise<void>;
  /**
   * An ended action whose asker is owed its result (`RESULT_AGAIN_MS`) and how it ended, or undefined
   * when there is none. Two callers never get the same one at once, and it is owed again later
   * unless `told` is called.
   */
  untold(
    now: Date,
  ): Promise<{ readonly action: PendingAction; readonly outcome: ActionOutcome } | undefined>;
  /** Whether an approved action waits that no runner has claimed (NIC-1907). */
  waiting(): Promise<boolean>;
  /**
   * Whether a worker woken now would find work nobody else will do (NIC-2067): a claim
   * `failAbandoned` would fail, a result `untold` would return, or an action approved more than `APPROVED_WAIT_MS` ago that `claim`
   * would hand out. The wake-up its approval sent is used up when its source was busy then.
   * A result counts only while no turn waits to be tried again (NIC-2630): a wake-up now would start
   * that try before the turn's own wake-up, and use up its attempts in an outage.
   */
  stalled(now: Date): Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Claims run an action at most once: the claim is one conditional `update` of a row locked with
 * `skip locked`, and an action stays claimed until its outcome is recorded. A runner that stops
 * after its claim leaves the action for `failAbandoned`, which fails it rather than hand it out
 * again, since the source may have got the call.
 *
 * One write runs at a time for each source (NIC-1907): a custom MCP source doesn't say which of its
 * resources a call changes, so two approved writes to one source could change the same issue or
 * budget at once. `claim` takes `CLAIM_LOCK` for its transaction, so claims are taken one at a time
 * and each sees every claim before it. A claim a crashed runner left holds its source until
 * `failAbandoned` fails it.
 */
export function createActionRuns(pool: pg.Pool): ActionRuns {
  return {
    async claim(now) {
      assertDate(now, "now");
      const client = await pool.connect();
      let broken: Error | undefined;
      let row: ActionRow | undefined;
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock($1)", [CLAIM_LOCK]);
        // A tool is named `<source>__<tool>`, and a source's name has no underscore.
        const claimed = await client.query<ActionRow>(
          `update coworker_pending_actions set claimed_at = $1
           where id = (
               select id from coworker_pending_actions waiting
               where state = 'approved' and claimed_at is null
                 and not exists (
                   select 1 from coworker_pending_actions running
                   where running.state = 'approved' and running.claimed_at is not null
                     and split_part(running.tool, '__', 1) = split_part(waiting.tool, '__', 1)
                 )
               order by decided_at, id
               limit 1
               for update skip locked
             )
             and state = 'approved' and claimed_at is null
           returning ${ACTION_COLUMNS}`,
          [now],
        );
        await client.query("commit");
        row = claimed.rows[0];
      } catch (error) {
        // The client may still hold the transaction or a query: it is destroyed, and the server
        // rolls the transaction back and frees the lock when the connection closes.
        broken = error instanceof Error ? error : new Error(String(error));
        throw error;
      } finally {
        client.release(broken);
      }
      return row === undefined ? undefined : fromRow(row);
    },

    async finish(actionId, outcome, now, claimedAt) {
      assertDate(now, "now");
      if (!UUID.test(actionId)) return false;
      const failure = outcome.state === "failed" ? outcome.failure : null;
      if (failure !== null && !(ACTION_FAILURES as readonly string[]).includes(failure)) {
        throw new RangeError(`unknown failure: ${String(failure)}`);
      }
      const finished = await pool.query(
        `update coworker_pending_actions
         set state = $2, failure = $3, finished_at = coalesce(finished_at, $4), result_due = $6
         where id = $1 and (
           (state = 'approved' and claimed_at = coalesce($5::timestamptz, claimed_at))
           or (claimed_at = $5::timestamptz and state = $2 and failure is not distinct from $3)
         )`,
        [
          actionId,
          outcome.state,
          failure,
          now,
          claimedAt ?? null,
          new Date(now.getTime() + RESULT_AGAIN_MS),
        ],
      );
      return finished.rowCount === 1;
    },

    async failAbandoned(claimedBefore, now) {
      assertDate(claimedBefore, "claimedBefore");
      assertDate(now, "now");
      const failed = await pool.query<ActionRow>(
        `update coworker_pending_actions
         set state = 'failed', failure = 'interrupted', finished_at = $2, result_due = $3
         where state = 'approved' and claimed_at < $1
         returning ${ACTION_COLUMNS}`,
        [claimedBefore, now, new Date(now.getTime() + RESULT_AGAIN_MS)],
      );
      return failed.rows.map(fromRow);
    },

    async told({ id, decidedAt }) {
      await pool.query(
        `update coworker_pending_actions set result_due = null
         where id = $1 and decided_at is not distinct from $2::timestamptz`,
        [id, decidedAt ?? null],
      );
    },

    async untold(now) {
      assertDate(now, "now");
      const { rows } = await pool.query<ActionRow & { failure: ActionFailure | null }>(
        `update coworker_pending_actions
         set result_due = case when $1 < finished_at + $3::float8 * interval '1 ms' then least(
           $1 + greatest($2::float8 * interval '1 ms', $1 - finished_at),
           finished_at + $3::float8 * interval '1 ms'
         ) end
         where id = (
           select id from coworker_pending_actions
           where result_due <= $1 and state in ('done', 'failed')
           order by result_due, id
           limit 1
           for update skip locked
         )
         returning ${ACTION_COLUMNS}, failure`,
        [now, RESULT_AGAIN_MS, RESULT_TRIES_MS],
      );
      const row = rows[0];
      if (row === undefined) return undefined;
      const outcome: ActionOutcome =
        row.failure === null ? { state: "done" } : { state: "failed", failure: row.failure };
      return { action: fromRow(row), outcome };
    },

    async waiting() {
      const found = await pool.query<{ waiting: boolean }>(
        `select exists (
           select 1 from coworker_pending_actions where state = 'approved' and claimed_at is null
         ) as waiting`,
      );
      return found.rows[0]?.waiting === true;
    },

    async stalled(now) {
      assertDate(now, "now");
      const found = await pool.query<{ stalled: boolean }>(
        `select exists (
           select 1 from coworker_pending_actions waiting
           where state = 'approved' and (
             claimed_at < $1
             or (claimed_at is null and decided_at < $2 and not exists (
               select 1 from coworker_pending_actions running
               where running.state = 'approved' and running.claimed_at is not null
                 and split_part(running.tool, '__', 1) = split_part(waiting.tool, '__', 1)
             ))
           )
         ) or exists (
           select 1 from coworker_pending_actions where result_due <= $3
         ) and not exists (
           select 1 from coworker_turn_jobs
           where kind <> 'stop' and attempts > 0
             and (state = 'queued' or (state = 'running' and lease_until <= now()))
         ) as stalled`,
        [
          new Date(now.getTime() - CLAIM_TIMEOUT_MS),
          new Date(now.getTime() - APPROVED_WAIT_MS),
          now,
        ],
      );
      return found.rows[0]?.stalled === true;
    },
  };
}

function assertDate(value: Date, name: string): void {
  if (Number.isNaN(value.getTime())) throw new RangeError(`${name} must be a date`);
}
