import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Who has been sent the privacy notice (NIC-1697): one row per person, by chat account. A row
 * means the notice was claimed for them and sent, or is being sent now; a DM that fails deletes it.
 * No row means the next question the coworker takes up from the person sends it.
 */
export const privacyNotices = pgTable(
  "coworker_privacy_notices",
  {
    platform: text().notNull(),
    workspaceId: text().notNull(),
    userId: text().notNull(),
    /** When the row was claimed, just before the DM: not proof the DM arrived. */
    claimedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.platform, table.workspaceId, table.userId] })],
);
