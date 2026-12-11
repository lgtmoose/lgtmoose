import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * The coworker's person list (NIC-1504): who may ask it, by email. Kept by an admin, never by a
 * chat profile. An email names one person. `add` stores it as `normalEmail` makes it; the check
 * refuses only upper case and spaces at the ends from anything else that writes a row.
 */
export const people = pgTable(
  "coworker_people",
  {
    id: uuid().defaultRandom().primaryKey(),
    email: text().notNull().unique(),
    name: text(),
    createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("coworker_people_email_normal", sql`${table.email} = lower(btrim(${table.email}))`),
  ],
);
