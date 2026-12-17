import { randomUUID } from "node:crypto";
import type pg from "pg";

import type {
  ActionSummary,
  ChatPlatform,
  PendingAction,
  PendingActionState,
  Principal,
} from "../contracts/index.js";
import { canonicalJson } from "./summary.js";

/** A write tool call to hold, as the gateway checked it. */
export interface HoldRequest {
  readonly runId: string;
  readonly principal: Principal;
  /** The tool's gateway name, `<source>__<tool>`. */
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly summary: ActionSummary;
  readonly approvers: readonly string[];
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

/** A held write, and whether this `hold` stored it. */
export interface HeldAction {
  readonly action: PendingAction;
  /** False when the run already held the same call, and `action` is that one. */
  readonly created: boolean;
}

/** Where held writes are kept (NIC-1890). */
export interface PendingActionStore {
  /**
   * Stores the call as a `pending` action at revision 1 with a random id, or, when the run already
   * holds a call of the same tool with equal arguments (`canonicalJson`), returns that one as it is
   * stored, whatever its state, with `created` false.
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
}

export const ACTION_COLUMNS = `id, run_id, person_id, platform, workspace_id, user_id, tool, args, summary, revision,
  approvers, state, created_at, expires_at, decided_by, decided_at`;

/**
 * Held writes on Postgres (NIC-1890). `hold` inserts with `on conflict do nothing` and, when the
 * unique index on (run, tool, the arguments' md5) already has the call, reads the row whose
 * canonical arguments are equal, so two calls racing in one run get one action. If the conflict is
 * an md5 collision with other arguments, no row is equal and `hold` throws, so the call fails.
 *
 * Not covered: arguments Postgres can't store as `jsonb`, such as a string with `\u0000` or a lone
 * surrogate. `hold` throws, and the gateway fails the call.
 */
export function createPendingActionStore(pool: pg.Pool): PendingActionStore {
  return {
    async hold(request) {
      if (Number.isNaN(request.createdAt.getTime()) || Number.isNaN(request.expiresAt.getTime())) {
        throw new RangeError("createdAt and expiresAt must be dates");
      }
      const argsKey = canonicalJson(request.args);
      const { chat } = request.principal;
      const inserted = await pool.query<ActionRow>(
        `insert into coworker_pending_actions
           (id, run_id, person_id, platform, workspace_id, user_id, tool, args, args_key, summary,
            revision, approvers, state, created_at, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, 1, $11, 'pending', $12, $13)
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
  };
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
