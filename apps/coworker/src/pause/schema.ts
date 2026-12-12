import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The kill switch (NIC-1661). A row means the coworker is paused in its scope; no row means it
 * answers. The only scope so far is `all`, the whole coworker.
 */
export const pauses = pgTable("coworker_pauses", {
  scope: text().primaryKey(),
  /** The Slack user id of the admin who paused it. */
  pausedBy: text().notNull(),
  pausedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});

/**
 * What the coworker last saw of each channel it was asked in (NIC-1673): whether it was private,
 * and whether it is paused there. A channel it answered in while private and later finds public
 * is paused, because earlier answers there were written for the people who were in it. An admin
 * turns it back on there with `/coworker allow`.
 */
export const channelStates = pgTable("coworker_channel_states", {
  channelId: text().primaryKey(),
  wasPrivate: boolean().notNull(),
  /** When it was paused, or null while it answers there. */
  pausedAt: timestamp({ withTimezone: true }),
  updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});
