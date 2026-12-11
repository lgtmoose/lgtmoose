import { randomUUID } from "node:crypto";
import type pg from "pg";

import type { ChatPlatform, Principal, RunToken } from "../contracts/index.js";
import type { AuditEntry, AuditLog, RunStore } from "./gateway.js";

export interface RunOptions {
  /** The gateway names (`<source>__<tool>`) every run may call: the curated list. */
  readonly allowedTools: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface RunRow {
  run_id: string;
  person_id: string;
  platform: ChatPlatform;
  workspace_id: string;
  user_id: string;
  allowed_tools: string[];
  expires_at: Date;
}

/**
 * The gateway's record of runs on Postgres (NIC-1425). `issue` is the turn's `RunIssuer`: it
 * writes a run with a random id, the asker and the curated tool list, and returns its token. `get`
 * is the gateway's `RunStore`. A token is only as good as its row: the gateway compares the two
 * and refuses a token that differs or has expired.
 *
 * Not covered: deleting runs once they have expired.
 */
export function createRunStore(pool: pg.Pool, options: RunOptions) {
  const allowedTools = [...options.allowedTools];
  return {
    async issue(principal: Principal, expiresAt: Date): Promise<RunToken> {
      if (Number.isNaN(expiresAt.getTime())) throw new RangeError("expiresAt must be a date");
      const runId = randomUUID();
      await pool.query(
        `insert into coworker_runs
           (run_id, person_id, platform, workspace_id, user_id, allowed_tools, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [
          runId,
          principal.personId,
          principal.chat.platform,
          principal.chat.workspaceId,
          principal.chat.userId,
          allowedTools,
          expiresAt,
        ],
      );
      return {
        runId,
        principal: { personId: principal.personId, chat: { ...principal.chat } },
        allowedTools: [...allowedTools],
        expiresAt: expiresAt.toISOString(),
      };
    },

    /** The run with this id, or undefined. An id that isn't a lower-case uuid names no run. */
    async get(runId: string): Promise<RunToken | undefined> {
      if (!UUID.test(runId)) return undefined;
      const result = await pool.query<RunRow>(
        `select run_id, person_id, platform, workspace_id, user_id, allowed_tools, expires_at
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
      };
    },
  } satisfies RunStore & { issue(principal: Principal, expiresAt: Date): Promise<RunToken> };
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
