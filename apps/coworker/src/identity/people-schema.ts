import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * The coworker's person list (NIC-1504): who may ask it, by email. Kept by an admin, never by a
 * chat profile. An email is stored trimmed and in lower case, and names one person.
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
