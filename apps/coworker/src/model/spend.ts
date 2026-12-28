import type pg from "pg";

/** The share of the month's cap at which an alert goes out (NIC-1491). */
export const SPEND_ALERT_PERCENTS = [75, 90] as const;

/** Serializes reservations, so two turns can't both fit under the cap from the same view. */
export const SPEND_LOCK = 0x73706e64; // "spnd"

export interface SpendOptions {
  /** The organisation's cap for a calendar month (UTC), in US dollars. */
  readonly capUsd: number;
}

export interface SpendPlace {
  readonly workspaceId: string;
  readonly channelId: string;
  /** The Slack user whose message started the turn, for the spend report (NIC-1633). */
  readonly userId?: string | undefined;
  /** The routine whose run this is, for its own cap (NIC-1978). */
  readonly routineId?: number | undefined;
}

export type Reservation =
  | { readonly ok: true; readonly id: number }
  /**
   * The turn would pass the month's cap, so it must not start. `alerts` are the alert percents
   * nobody was told of yet under this cap, as after it was lowered; the caller sends them (NIC-2530).
   */
  | {
      readonly ok: false;
      readonly spentUsd: number;
      readonly capUsd: number;
      readonly alerts: readonly number[];
    };

export interface ChannelSpend {
  readonly workspaceId: string;
  readonly channelId: string;
  readonly costUsd: number;
}

export interface PersonSpend {
  readonly workspaceId: string;
  readonly userId: string;
  readonly costUsd: number;
}

/** This month's turns, for the CSV export (NIC-1635). */
export interface SpendTurns {
  /** The calendar month in UTC, as `YYYY-MM`, by the database's clock. */
  readonly period: string;
  readonly turns: readonly SpendTurn[];
}

/** One turn's row this month, for the CSV export (NIC-1635). */
export interface SpendTurn {
  readonly createdAt: Date;
  readonly workspaceId: string;
  readonly channelId: string;
  /** Null on rows from before NIC-1633. */
  readonly userId: string | null;
  readonly reservedUsd: number;
  /** Null while the turn is still running. */
  readonly costUsd: number | null;
}

/** One UTC day's spend this month, for the admin page (NIC-1636). */
export interface DaySpend {
  /** The day in UTC, as `YYYY-MM-DD`. */
  readonly day: string;
  /** What the day's turns cost, a running turn at its full reservation. */
  readonly costUsd: number;
  readonly turns: number;
}

/** The month so far, for `/coworker spend` (NIC-1633). */
export interface SpendReport {
  /** The calendar month in UTC, as `YYYY-MM`. */
  readonly period: string;
  /** The database's clock when the report was read. */
  readonly asOf: Date;
  /** What finished turns cost. */
  readonly settledUsd: number;
  /**
   * What unfinished turns hold, at their full reservation: running ones, and crashed ones, which
   * hold it until the month ends (NIC-2267).
   */
  readonly openUsd: number;
  /** Turns started this month, finished or not. A turn tried again counts each time. */
  readonly turns: number;
  /** The channels that spent the most, settled and open together, most first. */
  readonly topChannels: readonly ChannelSpend[];
  /** What turns in DMs spent, which `topChannels` leaves out (NIC-2265). */
  readonly dmUsd: number;
  /** The people whose turns spent the most, most first. Turns from before NIC-1633 have nobody. */
  readonly topPeople: readonly PersonSpend[];
}

/** The alert percents that `spentUsd` has reached, of `capUsd`. */
export function alertPercentsReached(spentUsd: number, capUsd: number): number[] {
  return SPEND_ALERT_PERCENTS.filter((percent) => spentUsd >= (capUsd * percent) / 100);
}

/**
 * When a month (`YYYY-MM`) starts, for reading its rows by the index on `created_at` rather than
 * every row since the install (NIC-2360). A turn's `period` and `created_at` come from one
 * `now()`, so none of a month's rows is older than its start.
 */
const monthStart = (period: string) => `(${period} || '-01')::timestamp at time zone 'UTC'`;
/** The condition that a spend row is one of a month's, for a read that uses that index. */
const inMonth = (period: string) => `period = ${period} and created_at >= ${monthStart(period)}`;

const PERIOD = `to_char(now() at time zone 'UTC', 'YYYY-MM')`;
/** The month before this one (UTC): the last day of the month before this month's first. */
const PREVIOUS_PERIOD = `to_char(date_trunc('month', now() at time zone 'UTC') - interval '1 day', 'YYYY-MM')`;

/** One routine's spend this month (NIC-1978). */
export interface RoutineMonthSpend {
  /** The calendar month in UTC, as `YYYY-MM`, by the database's clock. */
  readonly period: string;
  /** What its finished runs cost. */
  readonly spentUsd: number;
}

/** The month's spend so far as `reserve` counts it: open turns at their reservation. */
export async function readMonthSpend(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ spent: number | null }>(
    `select sum(coalesce(cost_usd, reserved_usd))::double precision as spent
     from coworker_spend where ${inMonth(PERIOD)}`,
  );
  return rows[0]?.spent ?? 0;
}

/**
 * What this routine's finished runs have cost this month, as recorded: a run that failed or was cut
 * short counts at its full reservation (`costOf`). A run still going isn't counted.
 */
export async function readRoutineSpend(
  pool: Pick<pg.Pool, "query">,
  routineId: number,
): Promise<RoutineMonthSpend> {
  const { rows } = await pool.query<{ period: string; spent: number | null }>(
    `select ${PERIOD} as period,
       (select sum(cost_usd)::double precision
          from coworker_spend where ${inMonth(PERIOD)} and routine_id = $1) as spent`,
    [routineId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error("The routine's spend wasn't read");
  return { period: row.period, spentUsd: row.spent ?? 0 };
}

/** What each routine's finished runs have cost this month, by routine (NIC-1979). */
export async function readRoutinesSpend(
  pool: Pick<pg.Pool, "query">,
): Promise<ReadonlyMap<number, number>> {
  const { rows } = await pool.query<{ routine_id: string; spent: number | null }>(
    `select routine_id, sum(cost_usd)::double precision as spent
     from coworker_spend where ${inMonth(PERIOD)} and routine_id is not null
     group by routine_id`,
  );
  return new Map(rows.map((row) => [Number(row.routine_id), row.spent ?? 0]));
}

/** Which month a report reads: this one so far, or the one before (NIC-1645). */
export type ReportMonth = "current" | "previous";

/** pg's client-side `query_timeout` error: the query it gave up on may still be running. */
function isReadTimeout(error: unknown): error is Error {
  return error instanceof Error && error.message === "Query read timeout";
}

/**
 * The organisation's monthly spend cap on Postgres (NIC-1491).
 *
 * - `reserve` takes a turn's cost cap from the month's budget before the turn starts, or declines
 *   when the month's spend and open reservations, plus this one, would pass the cap. So turns that
 *   run at once can't pass it together, by more than nothing. When it declines, it returns the
 *   alert percents that `settle` would: with a cap lowered below what was spent, no turn settles.
 * - `settle` records what the turn cost in place of its reservation, and returns each alert percent
 *   that the month's settled spend has now reached for the first time. Open reservations don't count
 *   toward alerts, since a turn usually costs far less than it reserves.
 * - `byChannel` is the month's spend per channel, for the dashboard.
 * - `report` is the month so far, for `/coworker spend` (NIC-1633).
 * - `turns` is each of the month's turns, oldest first, for the CSV export (NIC-1635).
 *
 * A reservation whose turn never settles (a worker that crashed) keeps counting at its full
 * amount: the cap errs on the side of spending less. Months and times come from the database's
 * clock.
 */
export function createSpendBudget(pool: pg.Pool, options: SpendOptions) {
  if (!(Number.isFinite(options.capUsd) && options.capUsd > 0)) {
    throw new RangeError("capUsd must be a positive number");
  }

  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    // A client that may still hold a query is destroyed rather than returned to the pool; the server
    // rolls back the transaction when the connection closes. A client that vanishes instead is
    // ended by the server's idle-in-transaction limit (`openDatabase`, NIC-1656).
    let broken: Error | undefined;
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock($1)", [SPEND_LOCK]);
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      if (isReadTimeout(error)) {
        // The timed-out query is still the client's active one, so a rollback would wait behind it
        // for another full query_timeout.
        broken = error;
      } else {
        await client.query("rollback").catch((rollbackError: unknown) => {
          broken =
            rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
        });
      }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  /** The month's spend: settled turns at their cost and, with `open`, open ones at their reservation. */
  async function monthSpend(client: pg.PoolClient, period?: string, open = true): Promise<number> {
    const month = period === undefined ? PERIOD : "$1::text";
    const result = await client.query<{ spent: number | null }>(
      `select sum(${open ? "coalesce(cost_usd, reserved_usd)" : "cost_usd"})::double precision as spent
       from coworker_spend where ${inMonth(month)}`,
      period === undefined ? [] : [period],
    );
    return result.rows[0]?.spent ?? 0;
  }

  /**
   * The alerts that settling this turn made, while its month lasts. Both rows got their time from
   * the `now()` of one transaction, so it says which are its own.
   */
  async function alertsOf(client: pg.PoolClient, id: number): Promise<number[]> {
    const { rows } = await client.query<{ percent: number }>(
      `select a.percent from coworker_spend s
         join coworker_spend_alerts a on a.period = s.period and a.created_at = s.settled_at
       where s.id = $1 and a.cap_usd = $2
         and s.period = to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM')
       order by a.percent`,
      [id, options.capUsd],
    );
    return rows.map((row) => row.percent);
  }

  /** Records the alert percents the month's settled spend has reached, and returns the new ones. */
  async function newAlerts(client: pg.PoolClient, period: string): Promise<number[]> {
    const settled = await monthSpend(client, period, false);
    const reached = alertPercentsReached(settled, options.capUsd);
    if (reached.length === 0) return [];
    const inserted = await client.query<{ percent: number }>(
      `insert into coworker_spend_alerts (period, percent, cap_usd)
       select $1, unnest($2::integer[]), $3 on conflict do nothing returning percent`,
      [period, reached, options.capUsd],
    );
    return inserted.rows.map((row) => row.percent).sort((a, b) => a - b);
  }

  return {
    async reserve(place: SpendPlace, reserveUsd: number): Promise<Reservation> {
      if (!(Number.isFinite(reserveUsd) && reserveUsd >= 0)) {
        throw new RangeError("reserveUsd must be a number of 0 or more");
      }
      let declined: Reservation | undefined;
      return inTransaction<Reservation>(async (client) => {
        const spentUsd = await monthSpend(client);
        if (spentUsd + reserveUsd > options.capUsd) {
          declined = { ok: false, spentUsd, capUsd: options.capUsd, alerts: [] };
          const { rows } = await client.query<{ period: string }>(`select ${PERIOD} as period`);
          const alerts = rows[0] === undefined ? [] : await newAlerts(client, rows[0].period);
          declined = { ...declined, alerts };
          return declined;
        }
        const result = await client.query<{ id: number }>(
          `insert into coworker_spend (period, workspace_id, channel_id, user_id, routine_id, reserved_usd)
           values (${PERIOD}, $1, $2, $3, $4, $5) returning id`,
          [
            place.workspaceId,
            place.channelId,
            place.userId ?? null,
            place.routineId ?? null,
            reserveUsd,
          ],
        );
        const id = result.rows[0]?.id;
        if (id === undefined) throw new Error("The reservation wasn't recorded");
        return { ok: true, id: Number(id) };
      }).catch((error: unknown) => {
        // Declining holds no budget, so it stands. When recording the alerts failed, the next refusal
        // offers them. When only the commit's answer was lost, they are sent now: if they were
        // recorded, nothing offers them again.
        if (declined !== undefined) return declined;
        throw error;
      });
    },

    /**
     * Records what the turn cost. Returns the alert percents the month's settled spend reached for
     * the first time under this cap, which the caller sends. Settling twice changes nothing, and
     * returns the same alerts: the first answer may not have arrived (NIC-2416).
     */
    async settle(id: number, costUsd: number): Promise<{ readonly alerts: readonly number[] }> {
      if (!(Number.isFinite(costUsd) && costUsd >= 0)) {
        throw new RangeError("costUsd must be a number of 0 or more");
      }
      return inTransaction(async (client) => {
        const updated = await client.query<{ period: string; current: boolean }>(
          `update coworker_spend set cost_usd = $2, settled_at = now()
           where id = $1 and cost_usd is null returning period,
             period = to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM') as current`,
          [id, costUsd],
        );
        const { period, current } = updated.rows[0] ?? {};
        // An alert speaks of "this month", so a turn that ran past the month's end sends none. By
        // the clock, not `now()`, which is when this began to wait for its turn.
        if (period === undefined) return { alerts: await alertsOf(client, id) };
        if (current !== true) return { alerts: [] };
        return { alerts: await newAlerts(client, period) };
      });
    },

    /**
     * Forgets that these alerts were returned this month under this cap, so the next turn to settle
     * or be refused returns them as new: they couldn't be sent (NIC-2627). Not when a higher one was
     * returned meanwhile, whose message covers them: sent later, they would look like spend that fell.
     */
    async offerAgain(percents: readonly number[]): Promise<void> {
      await inTransaction((client) =>
        client.query(
          `delete from coworker_spend_alerts
         where period = ${PERIOD} and cap_usd = $1 and percent = any($2::integer[])
           and not exists (
             select 1 from coworker_spend_alerts higher
             where higher.period = ${PERIOD} and higher.cap_usd = $1
               and higher.percent > all($2::integer[])
           )`,
          [options.capUsd, [...percents]],
        ),
      );
    },

    /** The month's spend per channel, settled turns at their cost and open ones at their reservation. */
    async byChannel(): Promise<ChannelSpend[]> {
      const result = await pool.query<{
        workspace_id: string;
        channel_id: string;
        cost_usd: number;
      }>(
        `select workspace_id, channel_id,
           sum(coalesce(cost_usd, reserved_usd))::double precision as cost_usd
         from coworker_spend where ${inMonth(PERIOD)}
         group by workspace_id, channel_id order by cost_usd desc, channel_id`,
      );
      return result.rows.map((row) => ({
        workspaceId: row.workspace_id,
        channelId: row.channel_id,
        costUsd: row.cost_usd,
      }));
    },

    /**
     * The month so far, or with `month` "previous" the month before: settled and open spend, the
     * turn count, and the `top` channels and people that spent the most. Reads without the lock, in
     * one statement, so all the figures come from one snapshot and agree with each other.
     */
    async report(top = 5, month: ReportMonth = "current"): Promise<SpendReport> {
      const period = month === "previous" ? PREVIOUS_PERIOD : PERIOD;
      // One query, so a cold pool opens one connection (NIC-1644): Slack gives a slash command 3 s.
      const result = await pool.query<{
        period: string;
        as_of: Date;
        settled: number | null;
        open: number | null;
        dms: number | null;
        turns: string;
        channels: { workspace_id: string; channel_id: string; cost_usd: number }[];
        people: { workspace_id: string; user_id: string; cost_usd: number }[];
      }>(
        `with month as (select * from coworker_spend where ${inMonth(period)}),
           channels as (
             select workspace_id, channel_id,
               sum(coalesce(cost_usd, reserved_usd))::double precision as cost_usd
             from month where channel_id not like 'D%' group by workspace_id, channel_id
             order by cost_usd desc, channel_id limit $1),
           people as (
             select workspace_id, user_id,
               sum(coalesce(cost_usd, reserved_usd))::double precision as cost_usd
             from month where user_id is not null group by workspace_id, user_id
             order by cost_usd desc, user_id limit $1)
         select ${period} as period, now() as as_of,
           (select sum(cost_usd)::double precision from month) as settled,
           (select sum(case when cost_usd is null then reserved_usd end)::double precision
              from month) as open,
           -- Slack starts a DM's id with D.
           (select sum(coalesce(cost_usd, reserved_usd))::double precision
              from month where channel_id like 'D%') as dms,
           (select count(*) from month) as turns,
           (select coalesce(json_agg(c order by c.cost_usd desc, c.channel_id), '[]')
              from channels c) as channels,
           (select coalesce(json_agg(p order by p.cost_usd desc, p.user_id), '[]')
              from people p) as people`,
        [top],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("The spend report wasn't read");
      return {
        period: row.period,
        asOf: row.as_of,
        settledUsd: row.settled ?? 0,
        openUsd: row.open ?? 0,
        turns: Number(row.turns),
        topChannels: row.channels.map((r) => ({
          workspaceId: r.workspace_id,
          channelId: r.channel_id,
          costUsd: r.cost_usd,
        })),
        dmUsd: row.dms ?? 0,
        topPeople: row.people.map((r) => ({
          workspaceId: r.workspace_id,
          userId: r.user_id,
          costUsd: r.cost_usd,
        })),
      };
    },

    /**
     * Each UTC day of this month that had a turn, oldest first, by when the turn started. A running
     * turn counts at its full reservation, as in `report`. Days without a turn are left out.
     */
    async daily(): Promise<DaySpend[]> {
      const result = await pool.query<{ day: string; cost_usd: number; turns: string }>(
        `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
           sum(coalesce(cost_usd, reserved_usd))::double precision as cost_usd,
           count(*) as turns
         from coworker_spend where ${inMonth(PERIOD)}
         group by day order by day`,
      );
      return result.rows.map((r) => ({ day: r.day, costUsd: r.cost_usd, turns: Number(r.turns) }));
    },

    /**
     * A month's turns, oldest first, with the month they are for: `period` (`YYYY-MM`) when given
     * (NIC-1931), else this month by the database's clock.
     */
    async turns(period?: string): Promise<SpendTurns> {
      const result = await pool.query<{
        period: string;
        created_at: Date;
        workspace_id: string;
        channel_id: string;
        user_id: string | null;
        reserved_usd: number;
        cost_usd: number | null;
      }>(
        `with month as (select ${period === undefined ? PERIOD : "$1::text"} as period)
         select month.period, s.created_at, s.workspace_id, s.channel_id, s.user_id,
           s.reserved_usd, s.cost_usd
         from month left join coworker_spend s on s.period = month.period
           and s.created_at >= ${monthStart("month.period")}
         order by s.created_at, s.id`,
        period === undefined ? [] : [period],
      );
      const read = result.rows[0]?.period;
      if (read === undefined) throw new Error("The month's turns weren't read");
      const turns = result.rows
        .filter((row) => row.created_at !== null)
        .map((row) => ({
          createdAt: row.created_at,
          workspaceId: row.workspace_id,
          channelId: row.channel_id,
          userId: row.user_id,
          reservedUsd: row.reserved_usd,
          costUsd: row.cost_usd,
        }));
      return { period: read, turns };
    },
  };
}

export type SpendBudget = ReturnType<typeof createSpendBudget>;

/** How long a spend row keeps the asker's Slack user id (NIC-1696), in calendar months. */
export const SPEND_ASKER_MONTHS = 13;

/**
 * Blanks the asker's user id, and the routine, whose own row names its creator, on spend rows created more than `SPEND_ASKER_MONTHS` months before
 * `now` (NIC-1696), in batches. The cost and the channel stay, so totals still add up. Returns the
 * number of rows it blanked.
 */
export async function forgetOldSpendAskers(
  pool: pg.Pool,
  options: { now: Date; batchSize?: number },
): Promise<number> {
  const { now } = options;
  const batchSize = options.batchSize ?? 5000;
  if (Number.isNaN(now.getTime())) throw new RangeError("now must be a date");
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("batchSize must be a whole number above 0");
  }
  let total = 0;
  for (;;) {
    // Steps back calendar months in UTC, whatever the session's time zone, and keeps the day
    // within the month: 31 March less a month is 28 or 29 February.
    const blanked =
      (
        await pool.query(
          `update coworker_spend set user_id = null, routine_id = null where id in
             (select id from coworker_spend
              where user_id is not null
                and created_at < (($1::timestamptz at time zone 'UTC')
                  - make_interval(months => ${SPEND_ASKER_MONTHS})) at time zone 'UTC'
              limit $2)`,
          [now, batchSize],
        )
      ).rowCount ?? 0;
    total += blanked;
    if (blanked < batchSize) return total;
  }
}
