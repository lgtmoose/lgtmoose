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
}

export type Reservation =
  | { readonly ok: true; readonly id: number }
  /** The turn would pass the month's cap, so it must not start. */
  | { readonly ok: false; readonly spentUsd: number; readonly capUsd: number };

export interface ChannelSpend extends SpendPlace {
  readonly costUsd: number;
}

/** The alert percents that `spentUsd` has reached, of `capUsd`. */
export function alertPercentsReached(spentUsd: number, capUsd: number): number[] {
  return SPEND_ALERT_PERCENTS.filter((percent) => spentUsd >= (capUsd * percent) / 100);
}

const PERIOD = `to_char(now() at time zone 'UTC', 'YYYY-MM')`;

/**
 * The organisation's monthly spend cap on Postgres (NIC-1491).
 *
 * - `reserve` takes a turn's cost cap from the month's budget before the turn starts, or declines
 *   when the month's spend and open reservations, plus this one, would pass the cap. So turns that
 *   run at once can't pass it together, by more than nothing.
 * - `settle` records what the turn cost in place of its reservation, and returns each alert percent
 *   that the month's settled spend has now reached for the first time. Open reservations don't count
 *   toward alerts, since a turn usually costs far less than it reserves.
 * - `byChannel` is the month's spend per channel, for the dashboard.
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
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock($1)", [SPEND_LOCK]);
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** The month's spend: settled turns at their cost and, with `open`, open ones at their reservation. */
  async function monthSpend(client: pg.PoolClient, period?: string, open = true): Promise<number> {
    const result = await client.query<{ spent: number | null }>(
      `select sum(${open ? "coalesce(cost_usd, reserved_usd)" : "cost_usd"})::double precision as spent
       from coworker_spend where period = ${period === undefined ? PERIOD : "$1"}`,
      period === undefined ? [] : [period],
    );
    return result.rows[0]?.spent ?? 0;
  }

  return {
    async reserve(place: SpendPlace, reserveUsd: number): Promise<Reservation> {
      if (!(Number.isFinite(reserveUsd) && reserveUsd >= 0)) {
        throw new RangeError("reserveUsd must be a number of 0 or more");
      }
      return inTransaction(async (client) => {
        const spentUsd = await monthSpend(client);
        if (spentUsd + reserveUsd > options.capUsd) {
          return { ok: false, spentUsd, capUsd: options.capUsd };
        }
        const result = await client.query<{ id: number }>(
          `insert into coworker_spend (period, workspace_id, channel_id, reserved_usd)
           values (${PERIOD}, $1, $2, $3) returning id`,
          [place.workspaceId, place.channelId, reserveUsd],
        );
        const id = result.rows[0]?.id;
        if (id === undefined) throw new Error("The reservation wasn't recorded");
        return { ok: true, id: Number(id) };
      });
    },

    /**
     * Records what the turn cost. Settling twice changes nothing. Returns the alert percents the
     * month's settled spend reached for the first time, which the caller sends.
     */
    async settle(id: number, costUsd: number): Promise<{ readonly alerts: readonly number[] }> {
      if (!(Number.isFinite(costUsd) && costUsd >= 0)) {
        throw new RangeError("costUsd must be a number of 0 or more");
      }
      return inTransaction(async (client) => {
        const updated = await client.query<{ period: string }>(
          `update coworker_spend set cost_usd = $2, settled_at = now()
           where id = $1 and cost_usd is null returning period`,
          [id, costUsd],
        );
        const period = updated.rows[0]?.period;
        if (period === undefined) return { alerts: [] };
        const settled = await monthSpend(client, period, false);
        const reached = alertPercentsReached(settled, options.capUsd);
        if (reached.length === 0) return { alerts: [] };
        const inserted = await client.query<{ percent: number }>(
          `insert into coworker_spend_alerts (period, percent)
           select $1, unnest($2::integer[]) on conflict do nothing returning percent`,
          [period, reached],
        );
        return { alerts: inserted.rows.map((row) => row.percent).sort((a, b) => a - b) };
      });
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
         from coworker_spend where period = ${PERIOD}
         group by workspace_id, channel_id order by cost_usd desc, channel_id`,
      );
      return result.rows.map((row) => ({
        workspaceId: row.workspace_id,
        channelId: row.channel_id,
        costUsd: row.cost_usd,
      }));
    },
  };
}

export type SpendBudget = ReturnType<typeof createSpendBudget>;
