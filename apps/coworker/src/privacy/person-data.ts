import type pg from "pg";

import { normalEmail } from "../identity/index.js";

/** What the coworker keeps about one person (NIC-1698), as `/coworker export` sends it. */
export interface PersonRecord {
  /** Their Slack user id. */
  readonly userId: string;
  /** Their people-list entry, found by their email. Null when they have none. */
  readonly person: {
    readonly id: string;
    readonly email: string;
    readonly name: string | null;
    readonly createdAt: string;
  } | null;
  /** Their tool calls in the audit log: argument names, never values. */
  readonly toolCalls: readonly {
    readonly at: string;
    readonly tool: string;
    readonly argNames: readonly string[];
    readonly outcome: string;
    readonly resultBytes: number | null;
  }[];
  /** The spend rows that name them. */
  readonly spend: readonly {
    readonly period: string;
    readonly channelId: string;
    readonly reservedUsd: number;
    readonly costUsd: number | null;
    readonly createdAt: string;
  }[];
  /** Channels they turned the coworker on in, as an admin. */
  readonly channelsTurnedOn: readonly { readonly channelId: string; readonly enabledAt: string }[];
  /** The kill switch, while they are the admin who paused it. */
  readonly pause: { readonly pausedAt: string } | null;
  /** When the privacy notice was claimed for them (NIC-1697). */
  readonly privacyNotice: { readonly claimedAt: string } | null;
  /**
   * The custom sources they signed in to (NIC-1871): each source's name and when its sign-in was
   * last stored, by connecting or a refresh. Never the tokens.
   */
  readonly sourceSignIns: readonly { readonly source: string; readonly updatedAt: string }[];
}

/** What `/coworker forget` changed (NIC-1698). */
export interface ForgetResult {
  /** Whether their people-list entry was removed. */
  readonly personRemoved: boolean;
  readonly toolCallsDeleted: number;
  /** Spend rows whose user id was blanked; their cost and channel stay. */
  readonly spendRowsBlanked: number;
  readonly privacyNoticeDeleted: boolean;
  /** Their sign-ins to custom sources deleted here (NIC-1871). The sources aren't told. */
  readonly sourceSignInsDeleted: number;
}

export interface PersonData {
  /**
   * Everything the coworker keeps about the Slack user. `email` is their email as Slack shows it now,
   * which finds their people-list entry; without one, the entry isn't found.
   */
  collect(userId: string, email: string | undefined): Promise<PersonRecord>;
  /**
   * Deletes what `collect` finds, in one transaction: their people-list entry, their tool calls,
   * their privacy notice row and their sign-ins to custom sources, and blanks the user id on their
   * spend rows. Channel switches and
   * the pause, which record an admin's action, stay.
   */
  forget(userId: string, email: string | undefined): Promise<ForgetResult>;
}

type Query = Pick<pg.Pool | pg.PoolClient, "query">;

/**
 * A person's data on Postgres (NIC-1698), by their Slack user id: a deployment serves one Slack
 * workspace, whose user ids don't repeat. Their tool calls are found by every id they had as a
 * person: their people-list entry's, and any in their run records (a run keeps the person id it
 * was issued for, so while those run records last, a day, this finds calls from before an entry
 * was removed and added again; older calls under an earlier entry id are not found).
 *
 * Not covered: run records and turn jobs, which hold their Slack user id with no content and
 * expire within a day and a week (the daily prune); the export lists neither and forget leaves
 * them.
 */
export function createPersonData(pool: pg.Pool): PersonData {
  return {
    async collect(userId, email) {
      const person = await personRow(pool, email);
      const ids = await personIds(pool, userId, person?.id);
      const [calls, spend, channels, pause, notice, signIns] = await Promise.all([
        pool.query<{
          at: Date;
          tool: string;
          arg_names: string[];
          outcome: string;
          result_bytes: number | null;
        }>(
          `select at, tool, arg_names, outcome, result_bytes from coworker_tool_audit
           where person_id = any($1::text[]) order by at, id`,
          [ids],
        ),
        pool.query<{
          period: string;
          channel_id: string;
          reserved_usd: number;
          cost_usd: number | null;
          created_at: Date;
        }>(
          `select period, channel_id, reserved_usd, cost_usd, created_at from coworker_spend
           where user_id = $1 order by created_at, id`,
          [userId],
        ),
        pool.query<{ channel_id: string; enabled_at: Date }>(
          `select channel_id, enabled_at from coworker_channel_states
           where enabled_by = $1 and enabled_at is not null order by channel_id`,
          [userId],
        ),
        pool.query<{ paused_at: Date }>(
          "select paused_at from coworker_pauses where paused_by = $1 order by scope",
          [userId],
        ),
        pool.query<{ claimed_at: Date }>(
          "select claimed_at from coworker_privacy_notices where user_id = $1",
          [userId],
        ),
        pool.query<{ source: string; updated_at: Date }>(
          `select source, updated_at from coworker_source_grants
           where person_id::text = any($1::text[]) or slack_user_id = $2
           order by source, person_id`,
          [ids, userId],
        ),
      ]);
      const paused = pause.rows[0];
      const claimed = notice.rows[0];
      return {
        userId,
        person: person ?? null,
        toolCalls: calls.rows.map((row) => ({
          at: row.at.toISOString(),
          tool: row.tool,
          argNames: row.arg_names,
          outcome: row.outcome,
          resultBytes: row.result_bytes,
        })),
        spend: spend.rows.map((row) => ({
          period: row.period,
          channelId: row.channel_id,
          reservedUsd: row.reserved_usd,
          costUsd: row.cost_usd,
          createdAt: row.created_at.toISOString(),
        })),
        channelsTurnedOn: channels.rows.map((row) => ({
          channelId: row.channel_id,
          enabledAt: row.enabled_at.toISOString(),
        })),
        pause: paused === undefined ? null : { pausedAt: paused.paused_at.toISOString() },
        privacyNotice:
          claimed === undefined ? null : { claimedAt: claimed.claimed_at.toISOString() },
        sourceSignIns: signIns.rows.map((row) => ({
          source: row.source,
          updatedAt: row.updated_at.toISOString(),
        })),
      };
    },

    async forget(userId, email) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const person = await personRow(client, email);
        const ids = await personIds(client, userId, person?.id);
        const calls = await client.query(
          "delete from coworker_tool_audit where person_id = any($1::text[])",
          [ids],
        );
        const spend = await client.query(
          "update coworker_spend set user_id = null where user_id = $1",
          [userId],
        );
        const notice = await client.query(
          "delete from coworker_privacy_notices where user_id = $1",
          [userId],
        );
        // Deleted here, not only by the people-list entry's cascade, so a sign-in under a person id
        // found only through run records goes too, and one this Slack account connected, and the
        // admin is told how many.
        const signIns = await client.query(
          "delete from coworker_source_grants where person_id::text = any($1::text[]) or slack_user_id = $2",
          [ids, userId],
        );
        const removed =
          person === undefined
            ? undefined
            : await client.query("delete from coworker_people where id = $1::uuid", [person.id]);
        await client.query("commit");
        return {
          personRemoved: removed?.rowCount === 1,
          toolCallsDeleted: calls.rowCount ?? 0,
          spendRowsBlanked: spend.rowCount ?? 0,
          privacyNoticeDeleted: notice.rowCount === 1,
          sourceSignInsDeleted: signIns.rowCount ?? 0,
        };
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  };
}

async function personRow(db: Query, email: string | undefined) {
  const normal = email === undefined ? undefined : normalEmail(email);
  if (normal === undefined) return undefined;
  const { rows } = await db.query<{
    id: string;
    email: string;
    name: string | null;
    created_at: Date;
  }>("select id, email, name, created_at from coworker_people where email = $1", [normal]);
  const row = rows[0];
  if (row === undefined) return undefined;
  return { id: row.id, email: row.email, name: row.name, createdAt: row.created_at.toISOString() };
}

/** Every person id the Slack user had: its people-list entry's, and those in its run records. */
async function personIds(
  db: Query,
  userId: string,
  personId: string | undefined,
): Promise<string[]> {
  const { rows } = await db.query<{ person_id: string }>(
    "select distinct person_id from coworker_runs where user_id = $1",
    [userId],
  );
  const ids = new Set(rows.map((row) => row.person_id));
  if (personId !== undefined) ids.add(personId);
  return [...ids];
}
