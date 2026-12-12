import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Who has been sent the privacy notice (NIC-1697): one row per person, by chat account. A row
 * means the notice went out, or is going out now; no row means the person's next answered
 * question sends it.
 */
export const privacyNotices = pgTable(
  "coworker_privacy_notices",
  {
    platform: text().notNull(),
    workspaceId: text().notNull(),
    userId: text().notNull(),
    sentAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.platform, table.workspaceId, table.userId] })],
);
