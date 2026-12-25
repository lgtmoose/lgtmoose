import { bigint, boolean, customType, index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/**
 * Scheduled routines (NIC-1440): a prompt an admin set to run on a schedule in a channel. The
 * runner (a later part) reads the rows that are due, runs each with its creator's rights as they
 * are then, and sets the next run.
 */
export const routines = pgTable(
  "coworker_routines",
  {
    /** The routine's number, which `/coworker routine delete` takes. */
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    platform: text().notNull(),
    workspaceId: text().notNull(),
    /** Where it runs: the channel, or the DM, `/coworker routine add` was run in. */
    channelId: text().notNull(),
    /** The admin who added it. The run uses this person's rights. */
    createdBy: text().notNull(),
    /** The schedule as it was typed: a phrase or cron (`parseSchedule`). */
    schedule: text().notNull(),
    /** The IANA time zone the schedule is read in. */
    timeZone: text().notNull(),
    /** What the coworker is asked each run. */
    prompt: text().notNull(),
    nextRunAt: timestamp({ withTimezone: true }).notNull(),
    /** When the runner paused it, or null while it runs. */
    pausedAt: timestamp({ withTimezone: true }),
    /** Why the runner paused it, for `/coworker routine list`. */
    pausedReason: text(),
    /** The month (UTC) and cap, as `YYYY-MM@5`, its creator was last told it reached (NIC-1978). */
    cappedPeriod: text(),
    /** The webhook's secret, sealed with the grant key (NIC-1973), or null with no webhook. */
    webhookSecret: bytea(),
    /** Whether a run its webhook starts reads that request's body (NIC-1980). */
    webhookReadsBody: boolean().default(false).notNull(),
    /** The timestamp of the last webhook request accepted: one no later counts as sent again. */
    webhookSignedAt: timestamp({ withTimezone: true }),
    /** When the webhook last started the routine. */
    webhookStartedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index().on(table.nextRunAt), index().on(table.workspaceId)],
);

/**
 * The bodies of webhook requests that started a routine whose admin lets it read them (NIC-1980).
 * Text from outside: only the run it started reads it, as untrusted data. The daily prune deletes a
 * row a day after it arrived, and deleting the routine deletes its rows.
 */
export const routineRequests = pgTable(
  "coworker_routine_requests",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    routineId: bigint({ mode: "number" })
      .notNull()
      .references(() => routines.id, { onDelete: "cascade" }),
    body: text().notNull(),
    receivedAt: timestamp({ withTimezone: true }).notNull(),
    /** Whether the scheduler claimed a run with it: no later run gets it, even if that one fails. */
    claimed: boolean().default(false).notNull(),
    /** The header of the run that reads it, or null until the scheduler posts that header. */
    messageId: text(),
  },
  (table) => [index().on(table.routineId)],
);
