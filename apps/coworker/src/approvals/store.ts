import { randomUUID } from "node:crypto";
import type pg from "pg";

import type {
  ActionSummary,
  ChatPlatform,
  PendingAction,
  PendingActionState,
  Principal,
  RunPlace,
} from "../contracts/index.js";
import { canonicalJson } from "./summary.js";

/** A write tool call to hold, as the gateway checked it. */
export interface HoldRequest {
  readonly runId: string;
  readonly principal: Principal;
  /** The chat thread the run was asked in, if its record has one (NIC-1896). */
  readonly place?: RunPlace;
  /** The tool's gateway name, `<source>__<tool>`. */
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly summary: ActionSummary;
  readonly approvers: readonly string[];
  readonly createdAt: Date;
  readonly expiresAt: Date;
  /**
   * The most writes held for the asker and the tool's source in the hour before `createdAt`
   * (NIC-1915). At that many, a new call isn't held. Unset, there is no limit.
   */
  readonly perPersonPerSourcePerHour?: number;
}

/** A held write, and whether this `hold` stored it. */
export interface HeldAction {
  readonly action: PendingAction;
  /** False when the run already held the same call, and `action` is that one. */
  readonly created: boolean;
}

/**
 * Thrown by `hold` for a new call whose asker already has `perPersonPerSourcePerHour` writes held
 * for its source this hour.
 */
export class SourceWriteLimitError extends Error {
  constructor() {
    super("the asker has the most writes an hour allows held for the source");
    this.name = "SourceWriteLimitError";
  }
}

/** Where held writes are kept (NIC-1890). */
export interface PendingActionStore {
  /**
   * Stores the call as a `pending` action at revision 1 with a random id, or, when the run already
   * holds a call of the same tool with equal arguments (`canonicalJson`), returns that one as it is
   * stored, whatever its state, with `created` false. A new call whose asker already has
   * `perPersonPerSourcePerHour` writes held for its source in the hour before `createdAt` isn't stored, and
   * `SourceWriteLimitError` is thrown (NIC-1915); a repeat of a held call is still returned.
   */
  hold(request: HoldRequest): Promise<HeldAction>;
}

export interface ActionRow {
  id: string;
  run_id: string;
  person_id: string;
  platform: ChatPlatform;
  workspace_id: string;
  user_id: string;
  tool: string;
  args: Record<string, unknown>;
  summary: ActionSummary;
  revision: number;
  approvers: string[];
  state: PendingActionState;
  created_at: Date;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  channel_id: string | null;
  thread_id: string | null;
}

export const ACTION_COLUMNS = `id, run_id, person_id, platform, workspace_id, user_id, tool, args, summary, revision,
  approvers, state, created_at, expires_at, decided_by, decided_at, channel_id, thread_id`;

/**
 * Held writes on Postgres (NIC-1890). `hold` inserts with `on conflict do nothing` and, when the
 * unique index on (run, tool, the arguments' md5) already has the call, reads the row whose
 * canonical arguments are equal, so two calls racing in one run get one action. If the conflict is
 * an md5 collision with other arguments, no row is equal and `hold` throws, so the call fails.
 *
 * The hourly limit counts the asker's actions for the source created in the hour before
 * `createdAt`, whatever their state, undos left out: an undo isn't held by the gateway (NIC-1911). A tool is named
 * `<source>__<tool>`, and a source's name has no underscore.
 *
 * Not covered: arguments Postgres can't store as `jsonb`, such as a string with `\u0000` or a lone
 * surrogate. `hold` throws, and the gateway fails the call. Two holds for one source at the same
 * moment by one person may both pass the limit, so a burst can go a little over it.
 */
export function createPendingActionStore(pool: pg.Pool): PendingActionStore {
  return {
    async hold(request) {
      if (Number.isNaN(request.createdAt.getTime()) || Number.isNaN(request.expiresAt.getTime())) {
        throw new RangeError("createdAt and expiresAt must be dates");
      }
      const limit = request.perPersonPerSourcePerHour;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        throw new RangeError("perPersonPerSourcePerHour must be a whole number of at least 1");
      }
      const argsKey = canonicalJson(request.args);
      const { chat } = request.principal;
      // With no limit, $14 is null and the count is never compared.
      const inserted = await pool.query<ActionRow>(
        `insert into coworker_pending_actions
           (id, run_id, person_id, platform, workspace_id, user_id, tool, args, args_key, summary,
            revision, approvers, state, created_at, expires_at, channel_id, thread_id)
         select $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, 1, $11, 'pending', $12, $13,
                $15, $16
         where $14::int is null or (
           select count(*) from coworker_pending_actions
           where person_id = $3
             and split_part(tool, '__', 1) = split_part($7, '__', 1)
             and created_at > $12::timestamptz - interval '1 hour'
             and undo_of is null
         ) < $14::int
         on conflict do nothing
         returning ${ACTION_COLUMNS}`,
        [
          randomUUID(),
          request.runId,
          request.principal.personId,
          chat.platform,
          chat.workspaceId,
          chat.userId,
          request.tool,
          JSON.stringify(request.args),
          argsKey,
          JSON.stringify(request.summary),
          [...request.approvers],
          request.createdAt,
          request.expiresAt,
          limit ?? null,
          request.place?.channelId ?? null,
          request.place?.threadId ?? null,
        ],
      );
      let row = inserted.rows[0];
      const created = row !== undefined;
      if (row === undefined) {
        const held = await pool.query<ActionRow>(
          `select ${ACTION_COLUMNS} from coworker_pending_actions
           where run_id = $1 and tool = $2 and args_key = $3 and undo_of is null`,
          [request.runId, request.tool, argsKey],
        );
        row = held.rows[0];
        // No repeat: the insert found the asker at the source's limit, or the arguments' md5 collided.
        if (row === undefined && limit !== undefined) {
          const counted = await pool.query<{ held: number }>(
            `select count(*)::int as held from coworker_pending_actions
             where person_id = $3
               and split_part(tool, '__', 1) = split_part($1, '__', 1)
               and created_at > $2::timestamptz - interval '1 hour'
               and undo_of is null`,
            [request.tool, request.createdAt, request.principal.personId],
          );
          if ((counted.rows[0]?.held ?? 0) >= limit) throw new SourceWriteLimitError();
        }
      }
      if (row === undefined) throw new Error("the call could not be held");
      return { action: fromRow(row), created };
    },
  };
}

export function fromRow(row: ActionRow): PendingAction {
  return {
    id: row.id,
    runId: row.run_id,
    principal: {
      personId: row.person_id,
      chat: { platform: row.platform, workspaceId: row.workspace_id, userId: row.user_id },
    },
    tool: row.tool,
    args: row.args,
    summary: row.summary,
    revision: row.revision,
    approvers: row.approvers,
    state: row.state,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    ...(row.decided_by === null ? {} : { decidedBy: row.decided_by }),
    ...(row.decided_at === null ? {} : { decidedAt: row.decided_at.toISOString() }),
    ...(row.channel_id === null || row.thread_id === null
      ? {}
      : { place: { channelId: row.channel_id, threadId: row.thread_id } }),
  };
}

/**
 * Expires every write this Slack account asked for that is still `pending` and not yet expired, as
 * when Slack says it was deactivated (NIC-1970), and returns how many. Each gets `expires_at` = `now`,
 * so a click on its card at `now` or later reads it as expired (`createActionDecisions`) and nothing
 * approves it. A write already decided, already expired or asked by another account is unchanged,
 * so a second call for the same account changes nothing.
 */
export async function expireSlackUserActions(
  pool: pg.Pool,
  slackUserId: string,
  now: Date,
): Promise<number> {
  if (slackUserId === "") return 0;
  if (Number.isNaN(now.getTime())) throw new RangeError("now must be a date");
  const result = await pool.query(
    `update coworker_pending_actions set expires_at = $2
     where platform = 'slack' and user_id = $1 and state = 'pending' and expires_at > $2`,
    [slackUserId, now],
  );
  return result.rowCount ?? 0;
}

/** The longest retention `prunePendingActions` takes: 100 years, as the audit log's. */
export const MAX_ACTION_RETENTION_DAYS = 36_500;

export interface PrunePendingOptions {
  readonly now: Date;
  /** Actions whose `expires_at` is more than this many days ago are deleted. */
  readonly retentionDays: number;
  /** Rows deleted per statement. Default 5000. */
  readonly batchSize?: number;
}

/**
 * Deletes held writes whose `expires_at` is more than `retentionDays` ago, in batches: the daily
 * prune passes `coworker.auditRetentionDays`, so an action is kept as long as the audit row of the
 * call that held it. Safe to run while the gateway holds calls.
 */
export function prunePendingActions(pool: pg.Pool, options: PrunePendingOptions): Promise<number> {
  return pruneByExpiry(pool, "coworker_pending_actions", options);
}

/**
 * Deletes the tombstones of forgotten people's writes (NIC-1902) on the writes' own schedule: once
 * the write's `expires_at` is more than `retentionDays` ago, as `prunePendingActions` does.
 */
export function pruneWriteTombstones(pool: pg.Pool, options: PrunePendingOptions): Promise<number> {
  return pruneByExpiry(pool, "coworker_write_tombstones", options);
}

async function pruneByExpiry(
  pool: pg.Pool,
  table: "coworker_pending_actions" | "coworker_write_tombstones",
  options: PrunePendingOptions,
): Promise<number> {
  const { now, retentionDays } = options;
  const batchSize = options.batchSize ?? 5000;
  if (Number.isNaN(now.getTime())) throw new RangeError("now must be a date");
  if (!(retentionDays > 0 && retentionDays <= MAX_ACTION_RETENTION_DAYS)) {
    throw new RangeError(`retentionDays must be above 0 and at most ${MAX_ACTION_RETENTION_DAYS}`);
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("batchSize must be a whole number above 0");
  }
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);
  let total = 0;
  for (;;) {
    const deleted =
      (
        await pool.query(
          `delete from ${table} where id in
             (select id from ${table} where expires_at < $1 limit $2)`,
          [cutoff, batchSize],
        )
      ).rowCount ?? 0;
    total += deleted;
    if (deleted < batchSize) return total;
  }
}
