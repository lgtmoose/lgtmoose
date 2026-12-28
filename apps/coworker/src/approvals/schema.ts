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
 * itself, and two keys that collide fail the call rather than share an action. An undo (NIC-1911)
 * is a row too, approved when it is stored, and `undoOf` names the write it undoes.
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
    /** When its asker is next sent its result, until a DM with it was sent (NIC-2624). */
    resultDue: timestamp({ ...tz, precision: 3 }),
    /** Why it failed, one of `ACTION_FAILURES`; null unless `failed`. Never text from a source. */
    failure: text(),
    /**
     * For an undo (NIC-1911), the done write it undoes; null for a write the gateway held. A write
     * has at most one undo.
     */
    undoOf: uuid(),
    /** The chat thread the write was asked in, from its run (NIC-1896): both set, or both null. */
    channelId: text(),
    threadId: text(),
  },
  // The daily prune deletes rows by `expires_at` (`prunePendingActions`).
  (table) => [
    // Only held calls: an undo shares its write's run and arguments, and may name a tool the run
    // also held with them.
    uniqueIndex("coworker_pending_actions_call")
      .on(table.runId, table.tool, sql`md5(${table.argsKey})`)
      .where(sql`${table.undoOf} is null`),
    uniqueIndex("coworker_pending_actions_undo_of")
      .on(table.undoOf)
      .where(sql`${table.undoOf} is not null`),
    index("coworker_pending_actions_expires_at").on(table.expiresAt),
    // Runners look only at approved actions, to claim one or to fail one a crash left (NIC-1897).
    index("coworker_pending_actions_approved")
      .on(table.decidedAt)
      .where(sql`${table.state} = 'approved'`),
    index("coworker_pending_actions_result_due")
      .on(table.resultDue)
      .where(sql`${table.resultDue} is not null`),
  ],
);

/**
 * What `/coworker forget` keeps of each held write it deletes (NIC-1902), so the admin page's
 * Writes tab still shows that the write happened: when it was held, the tool and how it ended. It
 * keeps no arguments, card, run, person id, workspace or chat user id, and a fresh id, not the
 * write's. The daily prune deletes it on the write's own schedule, by `expires_at`.
 */
export const writeTombstones = pgTable(
  "coworker_write_tombstones",
  {
    id: uuid().primaryKey(),
    /** The asker's chat platform, `slack` or `teams`. */
    platform: text().notNull(),
    tool: text().notNull(),
    heldAt: timestamp({ ...tz, precision: 3 }).notNull(),
    /** When the write's approval would have expired, for the prune. */
    expiresAt: timestamp({ ...tz, precision: 3 }).notNull(),
    /** How it ended when it was forgotten: a `WriteOutcome`, `forgotten` when it hadn't ended. */
    outcome: text().notNull(),
    /** One of `ACTION_FAILURES`, when `failed`. */
    failure: text(),
  },
  (table) => [
    index("coworker_write_tombstones_held_at").on(table.heldAt),
    index("coworker_write_tombstones_expires_at").on(table.expiresAt),
  ],
);
