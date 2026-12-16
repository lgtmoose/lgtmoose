import { customType, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { people } from "../identity/people-schema.js";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/**
 * Each person's sign-in to each custom MCP source (NIC-1871): one row per person per source,
 * sealed with the grant key (`sealGrant`). Removing a person removes their grants.
 */
export const sourceGrants = pgTable(
  "coworker_source_grants",
  {
    personId: uuid()
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    source: text().notNull(),
    sealed: bytea().notNull(),
    updatedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.personId, table.source] })],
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
