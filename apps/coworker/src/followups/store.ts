import type pg from "pg";

const DAY_MS = 24 * 60 * 60_000;

/** How often a channel is read. */
export const CHECK_EVERY_MS = 30 * 60_000;
/** The most offers one channel gets in a day. */
export const OFFERS_PER_DAY = 3;
/** How long an offer is remembered: past the age at which its question can still be picked. */
export const OFFER_RETENTION_MS = 2 * DAY_MS;

/** No row while the kill switch is off (NIC-1661). */
const NOT_PAUSED = "not exists (select from coworker_pauses where scope = 'all')";

/** A channel a scheduler pass claimed. */
export interface FollowUpChannel {
  readonly channelId: string;
  /** When the channel was told that follow-ups are on, or undefined when it hasn't been yet. */
  readonly announcedAt: Date | undefined;
}

/** Follow-ups' switch and what they remember, on Postgres (NIC-1982). */
export interface FollowUpStore {
  /**
   * Turns follow-ups on in the channel (`/coworker followups on`). `channel-off` when the coworker
   * itself is off there, which changes nothing.
   */
  turnOn(channelId: string): Promise<"on" | "already-on" | "channel-off">;
  /** Turns them off. Resolves false when they were off already. */
  turnOff(channelId: string): Promise<boolean>;
  /**
   * Claims one channel to read: the kill switch is off, follow-ups are on, the coworker is on and not paused there, no pass
   * claimed it in the last `CHECK_EVERY_MS`, and it has had fewer than `OFFERS_PER_DAY` offers in
   * the last day or hasn't been told that they are on. Two passes never claim the same channel at once.
   */
  claim(now: Date): Promise<FollowUpChannel | undefined>;
  /** Records when the channel was told follow-ups are on: the time of that message. */
  announced(channelId: string, at: Date): Promise<void>;
  /**
   * Records an offer on a message, before it is posted. Resolves false, and nothing may be posted,
   * when the message had one already, or when an admin turned on the kill switch or turned off follow-ups or the
   * coworker there meanwhile.
   */
  offer(channelId: string, messageId: string, now: Date): Promise<boolean>;
}

export function createFollowUpStore(pool: pg.Pool): FollowUpStore {
  return {
    async turnOn(channelId) {
      const { rows } = await pool.query<{ enabled: boolean; added: boolean }>(
        `with state as (
           select 1 from coworker_channel_states where channel_id = $1 and enabled_at is not null
         ), added as (
           insert into coworker_followups (channel_id) select $1 from state
           on conflict (channel_id) do nothing returning 1
         )
         select exists (select from state) as enabled, exists (select from added) as added`,
        [channelId],
      );
      if (rows[0]?.enabled !== true) return "channel-off";
      return rows[0].added ? "on" : "already-on";
    },
    async turnOff(channelId) {
      const { rowCount } = await pool.query(
        "delete from coworker_followups where channel_id = $1",
        [channelId],
      );
      return rowCount === 1;
    },
    async claim(now) {
      const { rows } = await pool.query<{ channel_id: string; announced_at: Date | null }>(
        `update coworker_followups set checked_at = $1
         where channel_id = (
           select f.channel_id from coworker_followups f
           join coworker_channel_states s on s.channel_id = f.channel_id
           where ${NOT_PAUSED} and s.enabled_at is not null and s.paused_at is null
             and (f.checked_at is null or f.checked_at <= $2)
             and (f.announced_at is null
                  or (select count(*) from coworker_followup_offers o
                      where o.channel_id = f.channel_id and o.offered_at > $3) < $4)
           order by f.checked_at nulls first, f.channel_id
           limit 1 for update of f skip locked
         )
         returning channel_id, announced_at`,
        [
          now,
          new Date(now.getTime() - CHECK_EVERY_MS),
          new Date(now.getTime() - DAY_MS),
          OFFERS_PER_DAY,
        ],
      );
      const row = rows[0];
      return row && { channelId: row.channel_id, announcedAt: row.announced_at ?? undefined };
    },
    async announced(channelId, at) {
      await pool.query("update coworker_followups set announced_at = $2 where channel_id = $1", [
        channelId,
        at,
      ]);
    },
    async offer(channelId, messageId, now) {
      const { rowCount } = await pool.query(
        `insert into coworker_followup_offers (channel_id, message_id, offered_at)
         select f.channel_id, $2, $3 from coworker_followups f
         join coworker_channel_states s on s.channel_id = f.channel_id
         where f.channel_id = $1 and ${NOT_PAUSED}
           and s.enabled_at is not null and s.paused_at is null
         on conflict (channel_id, message_id) do nothing`,
        [channelId, messageId, now],
      );
      return rowCount === 1;
    },
  };
}

/** Deletes the offers made more than `OFFER_RETENTION_MS` before `now`. */
export async function pruneFollowUpOffers(
  pool: pg.Pool,
  { now }: { readonly now: Date },
): Promise<number> {
  const { rowCount } = await pool.query(
    "delete from coworker_followup_offers where offered_at < $1",
    [new Date(now.getTime() - OFFER_RETENTION_MS)],
  );
  return rowCount ?? 0;
}
