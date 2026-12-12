import type pg from "pg";

/** A channel as the chat platform shows it now: public, private, or a DM or group DM. */
export type ChannelVisibility = "public" | "private" | "direct";

/**
 * What `allow` did: lifted a pause; cleared a private past that would have paused the channel once
 * it's found public (NIC-1675); or nothing, for a channel with neither.
 */
export type AllowResult = "lifted" | "cleared" | "none";

/** What `observe` found for a channel. */
export interface ChannelSeen {
  /** Paused because it was made public after the coworker was asked there while private. */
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
   * there. A channel seen private before and public now is paused from this call. A DM or group DM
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
   * Lifts the channel's pause (it doesn't turn the channel on: see `turnOn`), and forgets that it was private (NIC-1675): a
   * channel made public before or after this doesn't pause, until a question finds it private
   * again and records that.
   */
  allow(channelId: string): Promise<AllowResult>;
}

/**
 * The per-channel pause (NIC-1673), read by admission on every question. It needs no Slack event:
 * the first question in a channel made public finds it public where it was private, and pauses it
 * in the same statement, so two workers can't both answer. Times come from the database's clock.
 */
export function createChannelPauses(pool: pg.Pool): ChannelPauses {
  return {
    async observe(channelId, visibility) {
      if (visibility === "direct") return { paused: false, enabled: true };
      const { rows } = await pool.query<{ paused: boolean; enabled: boolean }>(
        `insert into coworker_channel_states as s (channel_id, was_private)
         values ($1, $2)
         on conflict (channel_id) do update set
           paused_at = case
             when s.paused_at is null and s.was_private and not excluded.was_private then now()
             else s.paused_at
           end,
           was_private = excluded.was_private,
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
      const { rows } = await pool.query<{ paused: boolean }>(
        `with prev as (
           select paused_at is not null as paused, was_private
           from coworker_channel_states where channel_id = $1 for update
         )
         update coworker_channel_states s
         set paused_at = null, was_private = false, updated_at = now()
         from prev where s.channel_id = $1 and (prev.paused or prev.was_private)
         returning prev.paused`,
        [channelId],
      );
      const row = rows[0];
      if (row === undefined) return "none";
      return row.paused ? "lifted" : "cleared";
    },
  };
}
