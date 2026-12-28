import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

import type { TurnJob } from "../contracts/index.js";

const tz = { withTimezone: true } as const;

/** Every dedupe key the queue has seen (`dedupeKeys`). A job whose key is here is dropped. */
export const turnJobKeys = pgTable("coworker_turn_job_keys", {
  key: text().primaryKey(),
  createdAt: timestamp(tz).defaultNow().notNull(),
});

/**
 * The turn queue. `state` is one of:
 * - `queued`: waiting; it may start once `run_after` has passed.
 * - `running`: a worker holds it until `lease_until`.
 * - `interrupted`: asked to stop (`interrupt_reason`); its worker stops at its next heartbeat.
 * - `done`, `dropped` (`drop_reason`) or `failed` (out of attempts): finished.
 */
export const turnJobs = pgTable(
  "coworker_turn_jobs",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    kind: text().notNull(),
    messageId: text().notNull(),
    threadKey: text().notNull(),
    receivedAt: timestamp(tz).notNull(),
    job: jsonb().$type<TurnJob>().notNull(),
    state: text().notNull().default("queued"),
    dropReason: text(),
    interruptReason: text(),
    attempts: integer().notNull().default(0),
    /** When it may start. While its notice is owed (`notice_due`): when to send another wake-up for that. */
    runAfter: timestamp(tz).defaultNow().notNull(),
    leaseUntil: timestamp(tz),
    /** Whether this turn's asker is told that it waits (NIC-2355), once. */
    waitingTold: boolean().notNull().default(false),
    /** Its place in the queue: when it was queued, or the older message it replaced was (NIC-2571). */
    enqueuedAt: timestamp(tz).defaultNow().notNull(),
    /** When to try again to tell its asker that it failed (NIC-2599). Null when nothing is left to say. */
    noticeDue: timestamp(tz),
  },
  (table) => [
    index("coworker_turn_jobs_open")
      .on(table.state)
      .where(sql`${table.state} in ('queued', 'running', 'interrupted')`),
    // The admin page's Live tab reads the turns queued since the start of the day (`readLiveRows`).
    index("coworker_turn_jobs_enqueued_at").on(table.enqueuedAt),
    index("coworker_turn_jobs_notice_due")
      .on(table.noticeDue)
      .where(sql`${table.noticeDue} is not null`),
  ],
);
