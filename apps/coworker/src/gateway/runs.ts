import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";

import type { ChatPlatform, Principal, RunPlace, RunToken } from "../contracts/index.js";
import type { AuditEntry, AuditLog, RunStore } from "./gateway.js";

export interface RunOptions {
  /** The gateway names (`<source>__<tool>`) every run may call: the curated list. */
  readonly allowedTools: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The run id for a chat message's turn: the same each time that turn runs, so a write it proposes
 * again after a crash finds the one already held (NIC-2070).
 */
export function runIdFor(...message: readonly string[]): string {
  const hex = createHash("sha256").update(JSON.stringify(message)).digest("hex");
  // The version and variant of a UUIDv8, which is for ids made this way.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

interface RunRow {
  run_id: string;
  person_id: string;
  platform: ChatPlatform;
  workspace_id: string;
  user_id: string;
  allowed_tools: string[];
  expires_at: Date;
  channel_id: string | null;
  thread_id: string | null;
}

/**
 * The gateway's record of runs on Postgres (NIC-1425). `issue` is the turn's `RunIssuer`: it
 * writes a run with the given id or a random one, the asker and the curated tool list, and returns its token. `get`
 * is the gateway's `RunStore`. A token is only as good as its row: the gateway compares the two
 * and refuses a token that differs or has expired. Issuing a run again replaces its row, so the
 * earlier token stops working unless it expires at the same millisecond.
 *
 * Expired runs are deleted by `pruneGatewayRecords`.
 */
export function createRunStore(pool: pg.Pool, options: RunOptions) {
  const allowedTools = [...options.allowedTools];
  return {
    async issue(
      principal: Principal,
      expiresAt: Date,
      place?: RunPlace,
      runId: string = randomUUID(),
    ): Promise<RunToken> {
      if (Number.isNaN(expiresAt.getTime())) throw new RangeError("expiresAt must be a date");
      if (place !== undefined && (place.channelId === "" || place.threadId === "")) {
        throw new RangeError("a place needs a channel and a thread");
      }
      await pool.query(
        `insert into coworker_runs
           (run_id, person_id, platform, workspace_id, user_id, allowed_tools, expires_at,
            channel_id, thread_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (run_id) do update
           set person_id = excluded.person_id, platform = excluded.platform,
               workspace_id = excluded.workspace_id, user_id = excluded.user_id,
               allowed_tools = excluded.allowed_tools, expires_at = excluded.expires_at,
               channel_id = excluded.channel_id, thread_id = excluded.thread_id,
               created_at = now()`,
        [
          runId,
          principal.personId,
          principal.chat.platform,
          principal.chat.workspaceId,
          principal.chat.userId,
          allowedTools,
          expiresAt,
          place?.channelId ?? null,
          place?.threadId ?? null,
        ],
      );
      return {
        runId,
        principal: { personId: principal.personId, chat: { ...principal.chat } },
        allowedTools: [...allowedTools],
        expiresAt: expiresAt.toISOString(),
        ...(place === undefined
          ? {}
          : { place: { channelId: place.channelId, threadId: place.threadId } }),
      };
    },

    /** The run with this id, or undefined. An id that isn't a lower-case uuid names no run. */
    async get(runId: string): Promise<RunToken | undefined> {
      if (!UUID.test(runId)) return undefined;
      const result = await pool.query<RunRow>(
        `select run_id, person_id, platform, workspace_id, user_id, allowed_tools, expires_at,
                channel_id, thread_id
         from coworker_runs where run_id = $1`,
        [runId],
      );
      const row = result.rows[0];
      if (row === undefined) return undefined;
      return {
        runId: row.run_id,
        principal: {
          personId: row.person_id,
          chat: { platform: row.platform, workspaceId: row.workspace_id, userId: row.user_id },
        },
        allowedTools: row.allowed_tools,
        expiresAt: row.expires_at.toISOString(),
        ...(row.channel_id === null || row.thread_id === null
          ? {}
          : { place: { channelId: row.channel_id, threadId: row.thread_id } }),
      };
    },
  } satisfies RunStore & {
    issue(principal: Principal, expiresAt: Date, place?: RunPlace): Promise<RunToken>;
  };
}

export type PgRunStore = ReturnType<typeof createRunStore>;

/** The longest tool or argument name the audit log keeps; longer ones are cut. */
export const MAX_AUDIT_NAME = 200;
const MAX_INT = 2_147_483_647;

/**
 * A name the model chose, as the audit log can store it: NUL, which Postgres text can't hold, is
 * written as `\u0000`, and the name is cut at `MAX_AUDIT_NAME` characters.
 */
export function auditName(name: string): string {
  return name.replaceAll("\0", "\\u0000").slice(0, MAX_AUDIT_NAME);
}

/**
 * The gateway's audit log on Postgres: one row per call, argument names but not their values. The
 * tool and argument names come from the model, so they go through `auditName` first.
 */
export function createAuditLog(pool: pg.Pool): AuditLog {
  return {
    async record(entry: AuditEntry): Promise<void> {
      await pool.query(
        `insert into coworker_tool_audit
           (at, run_id, person_id, tool, arg_names, outcome, result_bytes)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [
          entry.at,
          entry.runId,
          entry.personId ?? null,
          auditName(entry.tool),
          entry.argNames.map(auditName),
          entry.outcome,
          entry.resultBytes === undefined ? null : Math.min(entry.resultBytes, MAX_INT),
        ],
      );
    },
  };
}

/** The longest audit retention `pruneGatewayRecords` takes: 100 years. */
export const MAX_AUDIT_RETENTION_DAYS = 36_500;

export interface PruneOptions {
  readonly now: Date;
  /** Audit rows older than this many days are deleted. At most `MAX_AUDIT_RETENTION_DAYS`. */
  readonly auditRetentionDays: number;
  /** Rows deleted per statement, so no delete holds its locks long. Default 5000. */
  readonly batchSize?: number;
}

/** What `pruneGatewayRecords` deleted. */
export interface PruneResult {
  readonly runs: number;
  readonly auditRows: number;
}

/**
 * Deletes runs that have expired and audit rows past the retention period, in batches. A run is
 * deleted once `expires_at` has passed, when the gateway already refuses its token. Meant for a
 * scheduled job; safe to run while the gateway serves calls.
 *
 * Not covered: a `now` so early that the audit cutoff falls before the earliest date Postgres
 * stores (4713 BC). Then the audit delete fails after the runs delete has run.
 */
export async function pruneGatewayRecords(
  pool: pg.Pool,
  options: PruneOptions,
): Promise<PruneResult> {
  const { now, auditRetentionDays } = options;
  const batchSize = options.batchSize ?? 5000;
  if (Number.isNaN(now.getTime())) throw new RangeError("now must be a date");
  if (!(auditRetentionDays > 0 && auditRetentionDays <= MAX_AUDIT_RETENTION_DAYS)) {
    throw new RangeError(
      `auditRetentionDays must be above 0 and at most ${MAX_AUDIT_RETENTION_DAYS}`,
    );
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("batchSize must be a whole number above 0");
  }
  const auditCutoff = new Date(now.getTime() - auditRetentionDays * 86_400_000);
  const runs = await deleteInBatches(
    pool,
    `delete from coworker_runs where run_id in
       (select run_id from coworker_runs where expires_at < $1 limit $2)`,
    now,
    batchSize,
  );
  const auditRows = await deleteInBatches(
    pool,
    `delete from coworker_tool_audit where id in
       (select id from coworker_tool_audit where at < $1 limit $2)`,
    auditCutoff,
    batchSize,
  );
  return { runs, auditRows };
}

async function deleteInBatches(
  pool: pg.Pool,
  sql: string,
  before: Date,
  batchSize: number,
): Promise<number> {
  let total = 0;
  for (;;) {
    const deleted = (await pool.query(sql, [before, batchSize])).rowCount ?? 0;
    total += deleted;
    if (deleted < batchSize) return total;
  }
}
