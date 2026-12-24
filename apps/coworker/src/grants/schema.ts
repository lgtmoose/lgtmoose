import { customType, index, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { people } from "../identity/people-schema.js";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/**
 * Each person's sign-in to each custom MCP source (NIC-1871): one row per person per source,
 * sealed with the grant key (`sealGrant`). Removing a person removes their grants. `slackUserId`
 * is the Slack account that connected it, so deactivating that account deletes it.
 */
export const sourceGrants = pgTable(
  "coworker_source_grants",
  {
    personId: uuid()
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    source: text().notNull(),
    slackUserId: text().notNull(),
    sealed: bytea().notNull(),
    updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
    /** Until when the worker refreshing this grant has it to itself (NIC-2356); null when none is. */
    refreshingUntil: timestamp({ withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.personId, table.source] }),
    index().on(table.slackUserId),
  ],
);

/**
 * The coworker's client registration at each custom source's authorization server (NIC-1871),
 * sealed because it can hold a client secret. A source pointed at another server registers again.
 */
export const sourceClients = pgTable("coworker_source_clients", {
  source: text().primaryKey(),
  serverUrl: text().notNull(),
  sealed: bytea().notNull(),
  updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
});
