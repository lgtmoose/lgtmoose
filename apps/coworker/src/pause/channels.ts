import type pg from "pg";

/** A channel as the chat platform shows it now: public, private, or a DM or group DM. */
export type ChannelVisibility = "public" | "private" | "direct";

/**
 * What `allow` did: lifted a pause; cleared a private past that would have paused the channel once
 * it's found public (NIC-1675); or nothing, for a channel with neither.
 */
export type AllowResult = "lifted" | "cleared" | "none";

/** What `allow` did, and whether the channel is turned on (NIC-1689): `allow` doesn't turn it on. */
export interface Allowed {
  readonly result: AllowResult;
  /** Turned on with `/coworker on` (NIC-1687), as the row stood when `allow` ran. */
  readonly enabled: boolean;
}

/** What `observe` found for a channel. */
export interface ChannelSeen {
  /** Paused because it was made public after the coworker was asked there while private and on. */
  readonly paused: boolean;
  /** Turned on by an admin with `/coworker on` (NIC-1687). A DM or group DM always is. */
  readonly enabled: boolean;
}

/**
 * The per-channel pause (NIC-1673) and opt-in (NIC-1687) on Postgres (`coworker_channel_states`).
 */
export interface ChannelPauses {
  /**
   * Records how the channel looks now and says whether the coworker is paused there and turned on
   * there. A channel seen private before and public now is paused from this call. A channel seen
   * private only while it was off has no private past, so it doesn't pause (NIC-1688): the
   * coworker answered no one there. A private past recorded while it was on is kept while it is
   * off, until a question finds it public. A DM or group DM
   * is never recorded or paused, and is always on: it can't be made public, and no admin is in it
   * to turn it on.
   */
  observe(channelId: string, visibility: ChannelVisibility): Promise<ChannelSeen>;
  /**
   * Turns the coworker on in the channel (`/coworker on`), recording which admin did. Resolves
   * false when it was on already, which changes nothing. It doesn't lift a pause.
   */
  turnOn(channelId: string, adminId: string): Promise<boolean>;
  /**
   * Turns the coworker off in the channel (`/coworker off`). Resolves false when it was off
   * already. Turns already started there finish.
   */
  turnOff(channelId: string): Promise<boolean>;
  /**
   * Lifts the channel's pause (it doesn't turn the channel on: see `turnOn`), and forgets that it
   * was private (NIC-1675): a channel made public before or after this doesn't pause, until a
   * question finds it private again, while it is on, and records that.
   */
  allow(channelId: string): Promise<Allowed>;
  /**
   * The channel as stored (NIC-1961), without asking Slack: `on` when the coworker is on and not
   * paused there, `off` when it is off or paused, `none` when the channel has no row, as a DM or
   * group DM has none. A scheduled routine reads it before it posts; its run is admitted as a
   * question is.
   */
  storedState(channelId: string): Promise<"on" | "off" | "none">;
  /** The channels it is off or paused in, of those someone asked in or an admin set (NIC-2322). */
  offIn(): Promise<ReadonlySet<string>>;
  /**
   * Whether the channel, now public, is paused, or would be by its next question because it is
   * recorded as private (NIC-1996). It only reads: unlike `observe`, it doesn't undo an `allow`.
   * One query for both, as `observe` clears the record in the statement that pauses.
   */
  pausedOncePublic(channelId: string): Promise<boolean>;
}

/**
 * The per-channel pause (NIC-1673) and opt-in (NIC-1687), read by admission on every question. It needs no Slack event:
 * the first question in a channel made public finds it public where it was private, and pauses it
 * in the same statement, so two workers can't both answer. Times come from the database's clock.
 */
export function createChannelPauses(pool: pg.Pool): ChannelPauses {
  return {
    async observe(channelId, visibility) {
      if (visibility === "direct") return { paused: false, enabled: true };
      const { rows } = await pool.query<{ paused: boolean; enabled: boolean }>(
        // A new row is off, so it starts with no private past. While the channel is off, a
        // question seen private records nothing (the coworker writes no answers there), but one
        // seen public still clears a private past and pauses the channel (NIC-1688).
        `insert into coworker_channel_states as s (channel_id, was_private)
         values ($1, false)
         on conflict (channel_id) do update set
           paused_at = case
             when s.paused_at is null and s.was_private and not $2 then now()
             else s.paused_at
           end,
           was_private = case
             when s.enabled_at is null then s.was_private and $2
             else $2
           end,
           updated_at = now()
         returning paused_at is not null as paused, enabled_at is not null as enabled`,
        [channelId, visibility === "private"],
      );
      return { paused: rows[0]?.paused === true, enabled: rows[0]?.enabled === true };
    },
    async turnOn(channelId, adminId) {
      // A channel no one has asked in yet gets a row with no private past: the first question
      // records how it looks.
      const { rowCount } = await pool.query(
        `insert into coworker_channel_states as s (channel_id, was_private, enabled_at, enabled_by)
         values ($1, false, now(), $2)
         on conflict (channel_id) do update set
           enabled_at = now(), enabled_by = excluded.enabled_by, updated_at = now()
         where s.enabled_at is null`,
        [channelId, adminId],
      );
      return rowCount === 1;
    },
    async storedState(channelId) {
      const { rows } = await pool.query<{ on: boolean }>(
        `select (enabled_at is not null and paused_at is null) as on
         from coworker_channel_states where channel_id = $1`,
        [channelId],
      );
      if (rows[0] === undefined) return "none";
      return rows[0].on ? "on" : "off";
    },
    async offIn() {
      const { rows } = await pool.query<{ channel_id: string }>(
        `select channel_id from coworker_channel_states
         where enabled_at is null or paused_at is not null`,
      );
      return new Set(rows.map((row) => row.channel_id));
    },
    async pausedOncePublic(channelId) {
      const { rows } = await pool.query<{ paused: boolean }>(
        `select was_private or paused_at is not null as paused
         from coworker_channel_states where channel_id = $1`,
        [channelId],
      );
      return rows[0]?.paused === true;
    },
    async turnOff(channelId) {
      const { rowCount } = await pool.query(
        `update coworker_channel_states
         set enabled_at = null, enabled_by = null, updated_at = now()
         where channel_id = $1 and enabled_at is not null`,
        [channelId],
      );
      return rowCount === 1;
    },
    async allow(channelId) {
      // One row always comes back: `paused` is null when nothing changed, and `enabled` is null
      // for a channel with no row.
      const { rows } = await pool.query<{ paused: boolean | null; enabled: boolean | null }>(
        `with prev as (
           select paused_at is not null as paused, was_private, enabled_at is not null as enabled
           from coworker_channel_states where channel_id = $1 for update
         ), changed as (
           update coworker_channel_states s
           set paused_at = null, was_private = false, updated_at = now()
           from prev where s.channel_id = $1 and (prev.paused or prev.was_private)
           returning prev.paused
         )
         select (select paused from changed) as paused, (select enabled from prev) as enabled`,
        [channelId],
      );
      const row = rows[0];
      const enabled = row?.enabled === true;
      if (row?.paused == null) return { result: "none", enabled };
      return { result: row.paused ? "lifted" : "cleared", enabled };
    },
  };
}
