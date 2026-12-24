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
  /**
   * Other people-list entries of theirs, as from before their email changed (NIC-2263), found
   * through their sign-ins, held writes and run records.
   */
  readonly earlierEntries: readonly {
    readonly id: string;
    readonly email: string;
    readonly name: string | null;
    readonly createdAt: string;
  }[];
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
  /**
   * Writes they turned off as an admin (NIC-1900), while they stay off: every write (`source`
   * null) or one source's.
   */
  readonly writesOff: readonly { readonly source: string | null; readonly offAt: string }[];
  /** When the privacy notice was claimed for them (NIC-1697). */
  readonly privacyNotice: { readonly claimedAt: string } | null;
  /**
   * The custom sources they signed in to (NIC-1871): each source's name and when its sign-in was
   * last stored, by connecting or a refresh. Never the tokens.
   */
  readonly sourceSignIns: readonly { readonly source: string; readonly updatedAt: string }[];
  /**
   * The write tool calls the gateway held for their approval (NIC-1890), with the arguments the
   * model gave, which are kept until the action is pruned.
   */
  readonly pendingActions: readonly {
    readonly id: string;
    readonly tool: string;
    readonly args: unknown;
    readonly state: string;
    readonly approvers: readonly string[];
    readonly revision: number;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly decidedBy: string | null;
    readonly decidedAt: string | null;
    /** When a runner took it to run, once approved (NIC-1897). */
    readonly claimedAt: string | null;
    /** When it was recorded done or failed. */
    readonly finishedAt: string | null;
    /** Why it failed: a fixed code (`ACTION_FAILURES`). */
    readonly failure: string | null;
    /** The channel and thread the write was asked in (NIC-1896); null for one held before. */
    readonly channelId: string | null;
    readonly threadId: string | null;
  }[];
  /** The routines they created as an admin (NIC-1943), with the prompt they wrote for each. */
  readonly routines: readonly {
    readonly id: number;
    readonly channelId: string;
    readonly schedule: string;
    readonly timeZone: string;
    readonly prompt: string;
    readonly createdAt: string;
    readonly nextRunAt: string;
    readonly pausedAt: string | null;
    readonly pausedReason: string | null;
  }[];
}

/** What `/coworker forget` changed (NIC-1698). */
export interface ForgetResult {
  /** Whether their people-list entry was removed. */
  readonly personRemoved: boolean;
  /** Their other people-list entries removed (`PersonRecord.earlierEntries`). */
  readonly earlierEntriesRemoved: number;
  readonly toolCallsDeleted: number;
  /** Spend rows whose user id was blanked; their cost and channel stay. */
  readonly spendRowsBlanked: number;
  readonly privacyNoticeDeleted: boolean;
  /** Their sign-ins to custom sources deleted here (NIC-1871). The sources aren't told. */
  readonly sourceSignInsDeleted: number;
  /**
   * Their held write calls deleted (NIC-1890). Each leaves a tombstone with no personal data: when
   * it was held, the tool and how it ended (NIC-1902).
   */
  readonly pendingActionsDeleted: number;
  /** The routines they created, deleted here (NIC-1972), so they no longer run for anyone. */
  readonly routinesDeleted: number;
}

export interface PersonData {
  /**
   * Everything the coworker keeps about the Slack user. `email` is their email as Slack shows it now,
   * which finds their people-list entry; without one, the entry isn't found.
   */
  collect(userId: string, email: string | undefined): Promise<PersonRecord>;
  /**
   * Deletes what `collect` finds, in one transaction: their people-list entries, their tool calls,
   * their privacy notice row, their sign-ins to custom sources, their held writes and the routines
   * they created, and blanks the user id on their spend rows. Channel switches, the pause and writes turned off, which
   * record an admin's action, stay, and so does a tombstone of each held write, with no personal
   * data.
   */
  forget(userId: string, email: string | undefined): Promise<ForgetResult>;
}

type Query = Pick<pg.Pool | pg.PoolClient, "query">;

/** A person's held writes: by any of their person ids ($1), or the Slack account that asked ($2). */
const PENDING_ACTIONS_OF = "(person_id = any($1::text[]) or (platform = 'slack' and user_id = $2))";

/**
 * How a forgotten write ended, as the Writes tab reads it (`outcomeOf` in `admin/writes.ts`): a
 * pending write past its expiry is `expired`, and one that hadn't ended, pending or approved, is
 * `forgotten`, since deleting it stops it from running. A state this version doesn't know is
 * `failed`, so it never reads as harmless.
 */
const TOMBSTONE_OUTCOME = `case
  when state = 'pending' and expires_at <= now() then 'expired'
  when state in ('pending', 'approved') then 'forgotten'
  when state in ('denied', 'expired', 'done', 'failed') then state
  else 'failed'
end`;

/**
 * A person's data on Postgres (NIC-1698), by their Slack user id: a deployment serves one Slack
 * workspace, whose user ids don't repeat. Their tool calls are found by every id they had as a
 * person: their people-list entry's, and any in their run records, sign-ins to custom sources and
 * held writes, which keep the person id they were made under. So an entry from before their email
 * changed is found while one of those is left (NIC-2263).
 *
 * Not covered: an entry, or calls under one, that none of those name any more, or that another Slack
 * account's rows name too, as for an email a colleague has now; run records and turn jobs, which
 * hold their Slack user id with no content and expire within a day and a week (the daily prune):
 * the export lists neither and forget leaves them.
 */
export function createPersonData(pool: pg.Pool): PersonData {
  return {
    async collect(userId, email) {
      const person = await personRow(pool, email);
      const ids = await personIds(pool, userId, person?.id);
      const earlier = await earlierRows(pool, ids, person?.id);
      const [calls, spend, channels, pause, notice, signIns, actions, routines] = await Promise.all(
        [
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
          // The kill switch's `all` row and the writes-off switch's `writes` and `writes:<source>` rows.
          pool.query<{ scope: string; paused_at: Date }>(
            "select scope, paused_at from coworker_pauses where paused_by = $1 order by scope",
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
          pool.query<{
            id: string;
            tool: string;
            args: unknown;
            state: string;
            approvers: string[];
            revision: number;
            created_at: Date;
            expires_at: Date;
            decided_by: string | null;
            decided_at: Date | null;
            claimed_at: Date | null;
            finished_at: Date | null;
            failure: string | null;
            channel_id: string | null;
            thread_id: string | null;
          }>(
            `select id, tool, args, state, approvers, revision, created_at, expires_at, decided_by,
             decided_at, claimed_at, finished_at, failure, channel_id, thread_id
           from coworker_pending_actions
           where ${PENDING_ACTIONS_OF}
           order by created_at, id`,
            [ids, userId],
          ),
          pool.query<{
            id: string;
            channel_id: string;
            schedule: string;
            time_zone: string;
            prompt: string;
            created_at: Date;
            next_run_at: Date;
            paused_at: Date | null;
            paused_reason: string | null;
          }>(
            `select id, channel_id, schedule, time_zone, prompt, created_at, next_run_at, paused_at,
             paused_reason
           from coworker_routines where platform = 'slack' and created_by = $1 order by id`,
            [userId],
          ),
        ],
      );
      const paused = pause.rows.find((row) => row.scope === "all");
      const writesOff = pause.rows.flatMap((row): PersonRecord["writesOff"] => {
        if (row.scope === "writes") return [{ source: null, offAt: row.paused_at.toISOString() }];
        if (row.scope.startsWith("writes:")) {
          return [
            { source: row.scope.slice("writes:".length), offAt: row.paused_at.toISOString() },
          ];
        }
        return [];
      });
      const claimed = notice.rows[0];
      return {
        userId,
        person: person ?? null,
        earlierEntries: earlier,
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
        writesOff,
        privacyNotice:
          claimed === undefined ? null : { claimedAt: claimed.claimed_at.toISOString() },
        sourceSignIns: signIns.rows.map((row) => ({
          source: row.source,
          updatedAt: row.updated_at.toISOString(),
        })),
        pendingActions: actions.rows.map((row) => ({
          id: row.id,
          tool: row.tool,
          args: row.args,
          state: row.state,
          approvers: row.approvers,
          revision: row.revision,
          createdAt: row.created_at.toISOString(),
          expiresAt: row.expires_at.toISOString(),
          decidedBy: row.decided_by,
          decidedAt: row.decided_at?.toISOString() ?? null,
          claimedAt: row.claimed_at?.toISOString() ?? null,
          finishedAt: row.finished_at?.toISOString() ?? null,
          failure: row.failure,
          channelId: row.channel_id,
          threadId: row.thread_id,
        })),
        routines: routines.rows.map((row) => ({
          id: Number(row.id),
          channelId: row.channel_id,
          schedule: row.schedule,
          timeZone: row.time_zone,
          prompt: row.prompt,
          createdAt: row.created_at.toISOString(),
          nextRunAt: row.next_run_at.toISOString(),
          pausedAt: row.paused_at?.toISOString() ?? null,
          pausedReason: row.paused_reason,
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
          "update coworker_spend set user_id = null, routine_id = null where user_id = $1",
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
        // Each deleted write leaves a tombstone with no personal data, so the admin page's Writes
        // tab still shows it happened (NIC-1902). Its count is the writes deleted.
        const actions = await client.query(
          `with gone as (
             delete from coworker_pending_actions where ${PENDING_ACTIONS_OF}
             returning platform, tool, created_at, expires_at, state, failure
           )
           insert into coworker_write_tombstones
             (id, platform, tool, held_at, expires_at, outcome, failure)
           select gen_random_uuid(), platform, tool, created_at, expires_at, ${TOMBSTONE_OUTCOME},
                  case when state = 'failed' then failure end
             from gone`,
          [ids, userId],
        );
        const routines = await client.query(
          "delete from coworker_routines where platform = 'slack' and created_by = $1",
          [userId],
        );
        const earlierIds = ids.filter((id) => id !== person?.id);
        const earlier =
          earlierIds.length === 0
            ? undefined
            : await client.query("delete from coworker_people where id::text = any($1::text[])", [
                earlierIds,
              ]);
        const removed =
          person === undefined
            ? undefined
            : await client.query("delete from coworker_people where id = $1::uuid", [person.id]);
        await client.query("commit");
        return {
          personRemoved: removed?.rowCount === 1,
          earlierEntriesRemoved: earlier?.rowCount ?? 0,
          toolCallsDeleted: calls.rowCount ?? 0,
          spendRowsBlanked: spend.rowCount ?? 0,
          privacyNoticeDeleted: notice.rowCount === 1,
          sourceSignInsDeleted: signIns.rowCount ?? 0,
          pendingActionsDeleted: actions.rowCount ?? 0,
          routinesDeleted: routines.rowCount ?? 0,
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

interface PersonColumns {
  id: string;
  email: string;
  name: string | null;
  created_at: Date;
}

function entryOf(row: PersonColumns) {
  return { id: row.id, email: row.email, name: row.name, createdAt: row.created_at.toISOString() };
}

async function personRow(db: Query, email: string | undefined) {
  const normal = email === undefined ? undefined : normalEmail(email);
  if (normal === undefined) return undefined;
  const { rows } = await db.query<PersonColumns>(
    "select id, email, name, created_at from coworker_people where email = $1",
    [normal],
  );
  const row = rows[0];
  return row === undefined ? undefined : entryOf(row);
}

/** The people-list entries with any of the ids, the current one aside. */
async function earlierRows(db: Query, ids: readonly string[], personId: string | undefined) {
  const { rows } = await db.query<PersonColumns>(
    `select people.id, email, name, created_at from coworker_people people
     where id::text = any($1::text[]) order by created_at, id`,
    [ids.filter((id) => id !== personId)],
  );
  return rows.map(entryOf);
}

/**
 * Every person id the Slack user had: its people-list entry's, and those in its run records,
 * sign-ins and held writes. An id that another Slack account's rows name too is left out: an email
 * given to a colleague since is the colleague's entry now.
 */
async function personIds(
  db: Query,
  userId: string,
  personId: string | undefined,
): Promise<string[]> {
  const { rows } = await db.query<{ person_id: string }>(
    `with named (person_id, user_id) as (
       select person_id, user_id from coworker_runs
       union select person_id::text, slack_user_id from coworker_source_grants
       union select person_id, user_id from coworker_pending_actions where platform = 'slack'
     )
     select person_id from named group by person_id having bool_and(user_id = $1)`,
    [userId],
  );
  const ids = new Set(rows.map((row) => row.person_id));
  if (personId !== undefined) ids.add(personId);
  return [...ids];
}
