import {
  bigint,
  bigserial,
  doublePrecision,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

const tz = { withTimezone: true } as const;

/**
 * What each turn costs (NIC-1491). A turn reserves its cap before it starts (`cost_usd` null) and
 * records what it cost when it ends. A reservation counts at its full amount until then.
 */
export const spend = pgTable(
  "coworker_spend",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    /** The calendar month in UTC, as `YYYY-MM`. The cap is per month. */
    period: text().notNull(),
    workspaceId: text().notNull(),
    channelId: text().notNull(),
    /** The Slack user whose message started the turn. Null on rows from before NIC-1633. */
    userId: text(),
    /** The routine whose run this is (NIC-1978), or null for a person's own turn. */
    routineId: bigint({ mode: "number" }),
    reservedUsd: doublePrecision().notNull(),
    costUsd: doublePrecision(),
    createdAt: timestamp(tz).defaultNow().notNull(),
    settledAt: timestamp(tz),
  },
  // The admin page's Live tab reads the spend rows since a time (`readLiveRows`).
  // Each look for turns, and each turn's reservation, sums one month (`readMonthSpend`, NIC-2360).
  (table) => [
    index("coworker_spend_created_at").on(table.createdAt),
    index("coworker_spend_period").on(table.period),
  ],
);

/** Each alert sent, so a month crosses each threshold once under each cap. */
export const spendAlerts = pgTable(
  "coworker_spend_alerts",
  {
    period: text().notNull(),
    percent: integer().notNull(),
    /** The cap the percent is of. 0 on alerts sent before the cap was kept. */
    capUsd: doublePrecision().default(0).notNull(),
    createdAt: timestamp(tz).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.period, table.percent, table.capUsd] })],
);
