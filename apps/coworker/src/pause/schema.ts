import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The kill switch (NIC-1661). A row means the coworker is paused in its scope; no row means it
 * answers. The only scope so far is `all`, the whole coworker.
 */
export const pauses = pgTable("coworker_pauses", {
  scope: text().primaryKey(),
  /**
   * The Slack user id of the admin who paused it, or `restore:` and the snapshot's identifier or
   * ARN when a restore deploy paused it (NIC-1739).
   */
  pausedBy: text().notNull(),
  pausedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

/**
 * Each snapshot a restore deploy has paused this database for (NIC-1803), written with that pause.
 * A database built from a snapshot holds no row for it, since the snapshot was taken before. The
 * live database a rollback returns to holds one, so the rollback doesn't pause it again.
 */
export const restorePauses = pgTable("coworker_restore_pauses", {
  /** The snapshot's identifier or ARN, as `restoreFromSnapshot` names it. */
  snapshot: text().primaryKey(),
  pausedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

/**
 * What the coworker last saw of each channel it was asked in (NIC-1673): whether it was private,
 * and whether it is paused there. A channel it was asked in while private and on, and later finds
 * public, is paused, because answers there may have been written for the people who were in it.
 * This counts every question in a channel that is on and reached the channel check, including
 * ones it then refused, so it can pause a channel it never answered in. A question while the
 * channel is off records no private past (NIC-1688). An admin lifts the pause with
 * `/coworker allow`.
 *
 * It also holds the channel opt-in (NIC-1687): the coworker answers in a channel only once an admin
 * has turned it on there with `/coworker on`. A row an admin turned on may have no question yet,
 * so its `wasPrivate` is false until the first question records how the channel looks.
 */
export const channelStates = pgTable("coworker_channel_states", {
  channelId: text().primaryKey(),
  wasPrivate: boolean().notNull(),
  /** When it was paused, or null while it answers there. */
  pausedAt: timestamp({ withTimezone: true }),
  /**
   * When an admin turned the coworker on in the channel with `/coworker on` (NIC-1687), or null
   * while it is off there. It answers only in channels turned on; DMs aren't recorded.
   */
  enabledAt: timestamp({ withTimezone: true }),
  /** The Slack user id of the admin who turned it on, or null while it is off. */
  enabledBy: text(),
  updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});
