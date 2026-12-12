import type pg from "pg";

/** A channel as the chat platform shows it now: public, private, or a DM or group DM. */
export type ChannelVisibility = "public" | "private" | "direct";

/**
 * What `allow` did: lifted a pause; cleared a private past that would have paused the channel once
 * it's found public (NIC-1675); or nothing, for a channel with neither.
 */
export type AllowResult = "lifted" | "cleared" | "none";

/** The per-channel pause on Postgres (`coworker_channel_states`, NIC-1673). */
export interface ChannelPauses {
  /**
   * Records how the channel looks now and says whether the coworker is paused there. A channel
   * seen private before and public now is paused from this call. A DM or group DM is never
   * recorded or paused: it can't be made public.
   */
  observe(channelId: string, visibility: ChannelVisibility): Promise<boolean>;
  /**
   * Turns the coworker back on in the channel, and forgets that it was private, so a channel made
   * public just before doesn't pause at its next question (NIC-1675). If it is still private, the
   * next question there records that again.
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
      if (visibility === "direct") return false;
      const { rows } = await pool.query<{ paused: boolean }>(
        `insert into coworker_channel_states as s (channel_id, was_private)
         values ($1, $2)
         on conflict (channel_id) do update set
           paused_at = case
             when s.paused_at is null and s.was_private and not excluded.was_private then now()
             else s.paused_at
           end,
           was_private = excluded.was_private,
           updated_at = now()
         returning paused_at is not null as paused`,
        [channelId, visibility === "private"],
      );
      return rows[0]?.paused === true;
    },
    async allow(channelId) {
      const { rows } = await pool.query<{ paused: boolean }>(
        `with old as (
           select paused_at is not null as paused, was_private
           from coworker_channel_states where channel_id = $1 for update
         )
         update coworker_channel_states s
         set paused_at = null, was_private = false, updated_at = now()
         from old where s.channel_id = $1 and (old.paused or old.was_private)
         returning old.paused`,
        [channelId],
      );
      const row = rows[0];
      if (row === undefined) return "none";
      return row.paused ? "lifted" : "cleared";
    },
  };
}
