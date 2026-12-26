import type pg from "pg";

/** The most routines one workspace may hold. */
export const MAX_ROUTINES = 50;

/** A routine to add. */
export interface NewRoutine {
  readonly platform: "slack" | "teams";
  readonly workspaceId: string;
  readonly channelId: string;
  readonly createdBy: string;
  readonly schedule: string;
  readonly timeZone: string;
  readonly prompt: string;
  readonly nextRunAt: Date;
}

/** A stored routine. */
export interface Routine extends NewRoutine {
  readonly id: number;
  readonly pausedAt?: Date | undefined;
  readonly pausedReason?: string | undefined;
  /** Whether a webhook can start it (NIC-1973). */
  readonly webhook?: boolean | undefined;
  /** Whether a run its webhook starts reads that request's body (NIC-1980). */
  readonly webhookReadsBody?: boolean | undefined;
  /** The month and cap (`2027-01@5`) its creator was last told it reached (NIC-1978, NIC-2428). */
  readonly cappedPeriod?: string | undefined;
}

/** A routine claimed to run, with the time it was due. */
export interface DueRoutine extends Routine {
  readonly dueAt: Date;
  /** The webhook request whose body the run reads (NIC-1980), when one was kept for it. */
  readonly requestId?: number | undefined;
}

/** Why `claimDue` pauses a routine whose schedule has no run left. */
export const NO_MORE_RUNS_REASON = "its schedule has no more runs";
/** Why the worker pauses a routine whose run refused its creator as an asker (NIC-1962). */
export const CREATOR_REFUSED_REASON = "its creator may no longer ask the coworker";
/** Why the chat endpoint pauses a routine whose creator Slack says was deactivated (NIC-1969). */
export const CREATOR_DEACTIVATED_REASON = "its creator's account was deactivated";
/** Why the worker pauses a routine whose channel is shared with another workspace (NIC-2348). */
export const CHANNEL_SHARED_REASON =
  "its channel is shared with another workspace, or invited to be";
/** Why the scheduler pauses a routine whose channel Slack says is gone to the bot (NIC-1962). */
export const CHANNEL_GONE_REASON = "the coworker can't post in its channel";

/** The routines on Postgres (`coworker_routines`). */
export interface RoutineStore {
  /**
   * Adds the routine, or returns `ok: false` when its workspace already holds `MAX_ROUTINES`. When
   * its creator has the same one in the channel, not paused, it adds none and returns that one's
   * id with `existed` (NIC-2388): a command that Slack showed as failed is often run again.
   */
  add(
    routine: NewRoutine,
  ): Promise<
    { readonly ok: true; readonly id: number; readonly existed: boolean } | { readonly ok: false }
  >;
  /** The workspace's routine `id`, or undefined when it has none by that number. */
  get(
    platform: NewRoutine["platform"],
    workspaceId: string,
    id: number,
  ): Promise<Routine | undefined>;
  /** The workspace's routines, oldest first. */
  list(platform: NewRoutine["platform"], workspaceId: string): Promise<readonly Routine[]>;
  /**
   * Claims the routines due at `now` that aren't paused, at most `limit`, oldest due first, and
   * sets each one's next run to `next(routine)`. One whose `next` is undefined is paused instead,
   * as having no more runs, and isn't returned. Rows another claim holds are skipped, so two
   * schedulers never claim the same run.
   */
  claimDue(
    now: Date,
    limit: number,
    next: (routine: Routine) => Date | undefined,
  ): Promise<readonly DueRoutine[]>;
  /**
   * Pauses routine `id` with `reason`, so the scheduler skips it until it is deleted and added
   * again. Returns false when there is no such routine, or it is paused already (its first reason
   * stays).
   */
  pause(id: number, reason: string): Promise<boolean>;
  /**
   * Records that routine `id`'s creator was told it reached its cap: its new `cappedPeriod`. With
   * undefined, forgets it.
   */
  toldCapped(id: number, reached: string | undefined): Promise<void>;
  /**
   * Pauses every routine this account created, in any workspace, with `reason`, as `pause` does.
   * Returns how many it paused: one paused already keeps its first reason and isn't counted.
   */
  pauseCreatedBy(
    platform: NewRoutine["platform"],
    createdBy: string,
    reason: string,
  ): Promise<number>;
  /** Deletes the workspace's routine `id`. Returns false when it has none by that number. */
  remove(platform: NewRoutine["platform"], workspaceId: string, id: number): Promise<boolean>;
  /**
   * Stores the workspace's routine `id`'s sealed webhook secret (NIC-1973), or deletes it when
   * `sealed` is undefined. With `readsBody`, a run the webhook starts reads that request's body
   * (NIC-1980). Deletes the requests' bodies kept so far, so one sent with a replaced secret is
   * never read (NIC-1981). Returns false when the workspace has none by that number.
   */
  setWebhook(
    platform: NewRoutine["platform"],
    workspaceId: string,
    id: number,
    sealed: Buffer | undefined,
    readsBody?: boolean,
  ): Promise<boolean>;
  /** Routine `id`'s sealed webhook secret and `readsBody`, or undefined when it has no webhook. */
  webhook(
    id: number,
  ): Promise<{ readonly sealed: Buffer; readonly readsBody: boolean } | undefined>;
  /**
   * Takes one webhook request, signed with the secret `sealed`, in one step: records `signedAt`,
   * and makes routine `id` due at `now` for the scheduler to start. Returns whether it did.
   *
   * It changes nothing unless `signedAt` is later than the last one recorded and `sealed` is still
   * the secret. It records `signedAt` but doesn't make the routine due when `start` is false, the
   * routine is paused, or its webhook started it after `since`. A `body` is kept only when the
   * request made the routine due and the routine reads its requests' bodies.
   */
  takeWebhook(
    id: number,
    sealed: Buffer,
    request: {
      readonly signedAt: Date;
      readonly now: Date;
      readonly since: Date;
      readonly start: boolean;
      readonly body?: string | undefined;
    },
  ): Promise<boolean>;
  /** Lets the run with the header `messageId` read the request `requestId` that `claimDue` gave. */
  assignRequest(requestId: number, messageId: string): Promise<void>;
  /**
   * The request body the run with the header `messageId` reads, or undefined when it has none or the
   * routine no longer reads them.
   */
  requestBody(id: number, messageId: string): Promise<string | undefined>;
}

interface RoutineRow {
  id: string;
  platform: NewRoutine["platform"];
  workspace_id: string;
  channel_id: string;
  created_by: string;
  schedule: string;
  time_zone: string;
  prompt: string;
  next_run_at: Date;
  paused_at: Date | null;
  paused_reason: string | null;
  webhook: boolean;
  webhook_reads_body: boolean;
  capped_period: string | null;
}

/**
 * The routine store (NIC-1943). Two adds at the same moment may both pass the limit, so a
 * workspace can go one or two over `MAX_ROUTINES`, and both add the same routine.
 */
export function createRoutineStore(pool: pg.Pool): RoutineStore {
  return {
    async add(routine) {
      const { rows } = await pool.query<{ id: string; existed: boolean }>(
        `with same as (
           select id from coworker_routines
           where platform = $1 and workspace_id = $2 and channel_id = $3 and created_by = $4
             and schedule = $5 and time_zone = $6 and prompt = $7 and paused_at is null
           order by id limit 1
         ), added as (
           insert into coworker_routines
             (platform, workspace_id, channel_id, created_by, schedule, time_zone, prompt, next_run_at)
           select $1, $2, $3, $4, $5, $6, $7, $8
           where not exists (select from same)
             and (select count(*) from coworker_routines where platform = $1 and workspace_id = $2) < $9
           returning id
         )
         select id, true as existed from same union all select id, false from added`,
        [
          routine.platform,
          routine.workspaceId,
          routine.channelId,
          routine.createdBy,
          routine.schedule,
          routine.timeZone,
          routine.prompt,
          routine.nextRunAt,
          MAX_ROUTINES,
        ],
      );
      const row = rows[0];
      return row === undefined
        ? { ok: false }
        : { ok: true, id: Number(row.id), existed: row.existed };
    },
    async get(platform, workspaceId, id) {
      const { rows } = await pool.query<RoutineRow>(
        `select ${COLUMNS} from coworker_routines
         where platform = $1 and workspace_id = $2 and id = $3`,
        [platform, workspaceId, id],
      );
      return rows[0] === undefined ? undefined : fromRow(rows[0]);
    },
    async list(platform, workspaceId) {
      const { rows } = await pool.query<RoutineRow>(
        `select ${COLUMNS} from coworker_routines
         where platform = $1 and workspace_id = $2 order by id`,
        [platform, workspaceId],
      );
      return rows.map(fromRow);
    },
    async claimDue(now, limit, next) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const { rows } = await client.query<RoutineRow>(
          `select ${COLUMNS} from coworker_routines
           where paused_at is null and next_run_at <= $1
           order by next_run_at, id limit $2
           for update skip locked`,
          [now, limit],
        );
        const due: DueRoutine[] = [];
        for (const row of rows) {
          const routine = fromRow(row);
          const nextRunAt = next(routine);
          if (nextRunAt === undefined) {
            await client.query(
              `update coworker_routines set paused_at = now(), paused_reason = $2 where id = $1`,
              [routine.id, NO_MORE_RUNS_REASON],
            );
            continue;
          }
          await client.query(`update coworker_routines set next_run_at = $2 where id = $1`, [
            routine.id,
            nextRunAt,
          ]);
          // `takeWebhook` locks the routine too, so a request is either claimed here with the run it
          // made due, or waits and makes the next one due. The last one is the run's.
          const requests = await client.query<{ id: string }>(
            `with claimed as (
               update coworker_routine_requests set claimed = true
               where routine_id = $1 and not claimed returning id
             )
             select max(id) as id from claimed having count(*) > 0`,
            [routine.id],
          );
          const requestId = requests.rows[0]?.id;
          due.push({
            ...routine,
            dueAt: routine.nextRunAt,
            nextRunAt,
            requestId: requestId === undefined ? undefined : Number(requestId),
          });
        }
        await client.query("commit");
        return due;
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async pause(id, reason) {
      const { rowCount } = await pool.query(
        `update coworker_routines set paused_at = now(), paused_reason = $2
         where id = $1 and paused_at is null`,
        [id, reason],
      );
      return rowCount === 1;
    },
    async toldCapped(id, reached) {
      await pool.query("update coworker_routines set capped_period = $2 where id = $1", [
        id,
        reached ?? null,
      ]);
    },
    async pauseCreatedBy(platform, createdBy, reason) {
      const { rowCount } = await pool.query(
        `update coworker_routines set paused_at = now(), paused_reason = $3
         where platform = $1 and created_by = $2 and paused_at is null`,
        [platform, createdBy, reason],
      );
      return rowCount ?? 0;
    },
    async remove(platform, workspaceId, id) {
      const { rowCount } = await pool.query(
        "delete from coworker_routines where platform = $1 and workspace_id = $2 and id = $3",
        [platform, workspaceId, id],
      );
      return rowCount === 1;
    },
    async setWebhook(platform, workspaceId, id, sealed, readsBody = false) {
      // Both or neither: a failed delete must not leave the secret replaced and its requests kept.
      const client = await pool.connect();
      try {
        await client.query("begin");
        const { rowCount } = await client.query(
          `update coworker_routines set webhook_secret = $4, webhook_signed_at = null,
             webhook_reads_body = $5
           where platform = $1 and workspace_id = $2 and id = $3`,
          [platform, workspaceId, id, sealed ?? null, sealed !== undefined && readsBody],
        );
        // A statement of its own, so it sees a request that was kept while the update waited.
        if (rowCount === 1) {
          await client.query("delete from coworker_routine_requests where routine_id = $1", [id]);
        }
        await client.query("commit");
        return rowCount === 1;
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async webhook(id) {
      const { rows } = await pool.query<{
        webhook_secret: Buffer | null;
        webhook_reads_body: boolean;
      }>("select webhook_secret, webhook_reads_body from coworker_routines where id = $1", [id]);
      const sealed = rows[0]?.webhook_secret ?? undefined;
      return sealed && { sealed, readsBody: rows[0]?.webhook_reads_body === true };
    },
    async takeWebhook(id, sealed, { signedAt, now, since, start, body }) {
      const { rows } = await pool.query<{ starts: boolean }>(
        `with taken as (
           select id, webhook_reads_body, $6::boolean and paused_at is null
             and (webhook_started_at is null or webhook_started_at <= $5) as starts
           from coworker_routines
           where id = $1 and webhook_secret = $2
             and (webhook_signed_at is null or webhook_signed_at < $3)
           for update
         ), kept as (
           insert into coworker_routine_requests (routine_id, body, received_at)
           select id, $7::text, $4 from taken
           where starts and webhook_reads_body and $7::text is not null
         )
         update coworker_routines r
         set webhook_signed_at = $3,
           next_run_at = case when taken.starts then least(r.next_run_at, $4) else r.next_run_at end,
           webhook_started_at = case when taken.starts then $4 else r.webhook_started_at end
         from taken where r.id = taken.id
         returning taken.starts`,
        [id, sealed, signedAt, now, since, start, body ?? null],
      );
      return rows[0]?.starts ?? false;
    },
    async assignRequest(requestId, messageId) {
      await pool.query("update coworker_routine_requests set message_id = $2 where id = $1", [
        requestId,
        messageId,
      ]);
    },
    async requestBody(id, messageId) {
      const { rows } = await pool.query<{ body: string }>(
        `select q.body from coworker_routine_requests q
         join coworker_routines r on r.id = q.routine_id and r.webhook_reads_body
         where q.routine_id = $1 and q.message_id = $2`,
        [id, messageId],
      );
      return rows[0]?.body;
    },
  };
}

/** How long a webhook request's body is kept (NIC-1980): long enough for its run and its retries. */
export const REQUEST_BODY_RETENTION_MS = 24 * 60 * 60_000;

/** Deletes the request bodies that arrived more than `REQUEST_BODY_RETENTION_MS` before `now`. */
export async function pruneRoutineRequests(
  pool: pg.Pool,
  { now }: { readonly now: Date },
): Promise<number> {
  const { rowCount } = await pool.query(
    "delete from coworker_routine_requests where received_at < $1",
    [new Date(now.getTime() - REQUEST_BODY_RETENTION_MS)],
  );
  return rowCount ?? 0;
}

const COLUMNS = `id, platform, workspace_id, channel_id, created_by, schedule, time_zone, prompt,
  next_run_at, paused_at, paused_reason, capped_period, webhook_reads_body,
  webhook_secret is not null as webhook`;

function fromRow(row: RoutineRow): Routine {
  return {
    id: Number(row.id),
    platform: row.platform,
    workspaceId: row.workspace_id,
    channelId: row.channel_id,
    createdBy: row.created_by,
    schedule: row.schedule,
    timeZone: row.time_zone,
    prompt: row.prompt,
    nextRunAt: row.next_run_at,
    pausedAt: row.paused_at ?? undefined,
    pausedReason: row.paused_reason ?? undefined,
    webhook: row.webhook,
    webhookReadsBody: row.webhook_reads_body,
    cappedPeriod: row.capped_period ?? undefined,
  };
}
