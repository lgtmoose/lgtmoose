import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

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
