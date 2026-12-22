import { pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The channels an admin turned follow-ups on in with `/coworker followups on` (NIC-1982). No row
 * means they are off there, which is the default.
 */
export const followups = pgTable("coworker_followups", {
  channelId: text().primaryKey(),
  /**
   * When the coworker told the channel that follow-ups are on, or null until it has. It reads
   * nothing there before that, and never a message older than that.
   */
  announcedAt: timestamp({ withTimezone: true }),
  /** When a scheduler pass last claimed the channel, or null before the first. */
  checkedAt: timestamp({ withTimezone: true }),
});

/**
 * The questions the coworker has offered to help with, by message id, so it offers once. It holds
 * no text and no person's id. The daily prune deletes a row once its question is too old to pick.
 */
export const followupOffers = pgTable(
  "coworker_followup_offers",
  {
    channelId: text().notNull(),
    messageId: text().notNull(),
    offeredAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.channelId, table.messageId] })],
);
