import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const tz = { withTimezone: true } as const;

/**
 * Write tool calls the gateway held instead of running (NIC-1890), one row per `PendingAction`.
 * `argsKey` is the arguments' canonical JSON (`canonicalJson`): a call repeated in a run with
 * equal arguments finds the row already held, by the unique index on its md5, so a long argument
 * never outgrows an index entry. The md5 only finds the row: the store then compares `argsKey`
 * itself, and two keys that collide fail the call rather than share an action.
 */
export const pendingActions = pgTable(
  "coworker_pending_actions",
  {
    /** Also the idempotency key the action runs with. */
    id: uuid().primaryKey(),
    runId: uuid().notNull(),
    personId: text().notNull(),
    platform: text().notNull(),
    workspaceId: text().notNull(),
    userId: text().notNull(),
    tool: text().notNull(),
    args: jsonb().notNull(),
    argsKey: text().notNull(),
    summary: jsonb().notNull(),
    revision: integer().default(1).notNull(),
    approvers: text().array().notNull(),
    state: text().notNull(),
    createdAt: timestamp({ ...tz, precision: 3 })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp({ ...tz, precision: 3 }).notNull(),
    decidedBy: text(),
    decidedAt: timestamp({ ...tz, precision: 3 }),
    /** When a runner took the approved action to run it (NIC-1897); null until then. */
    claimedAt: timestamp({ ...tz, precision: 3 }),
    /** When it was recorded `done` or `failed`. */
    finishedAt: timestamp({ ...tz, precision: 3 }),
    /** Why it failed, one of `ACTION_FAILURES`; null unless `failed`. Never text from a source. */
    failure: text(),
  },
  // The daily prune deletes rows by `expires_at` (`prunePendingActions`).
  (table) => [
    uniqueIndex("coworker_pending_actions_call").on(
      table.runId,
      table.tool,
      sql`md5(${table.argsKey})`,
    ),
    index("coworker_pending_actions_expires_at").on(table.expiresAt),
    // Runners look only at approved actions, to claim one or to fail one a crash left (NIC-1897).
    index("coworker_pending_actions_approved")
      .on(table.decidedAt)
      .where(sql`${table.state} = 'approved'`),
  ],
);
