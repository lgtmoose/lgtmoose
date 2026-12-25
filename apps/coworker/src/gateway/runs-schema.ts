import { bigserial, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

const tz = { withTimezone: true } as const;

/**
 * The gateway's own record of each run (NIC-1425), written when a turn starts. The gateway reads
 * the principal and the tool list from here, never from the token a caller passes.
 */
export const runs = pgTable(
  "coworker_runs",
  {
    runId: uuid().primaryKey(),
    personId: text().notNull(),
    platform: text().notNull(),
    workspaceId: text().notNull(),
    userId: text().notNull(),
    /** In the order they were issued: the gateway compares the token's list to this one. */
    allowedTools: text().array().notNull(),
    expiresAt: timestamp({ ...tz, precision: 3 }).notNull(),
    createdAt: timestamp(tz).defaultNow().notNull(),
    /** The chat thread the turn was asked in (NIC-1896): both set, or both null. */
    channelId: text(),
    threadId: text(),
    /**
     * The chat message's turn (`turnIdFor`, NIC-2070), the same for each run that answers it; null
     * for a run issued without one. Held writes are matched by it.
     */
    turnId: uuid(),
  },
  // Pruning deletes expired runs (`pruneGatewayRecords`). The admin page's Live tab reads the runs
  // created since a time (`readLiveRows`).
  (table) => [
    index("coworker_runs_expires_at").on(table.expiresAt),
    index("coworker_runs_created_at").on(table.createdAt),
  ],
);

/** Every tool call the gateway answered: argument names, never their values. */
export const toolAudit = pgTable(
  "coworker_tool_audit",
  {
    id: bigserial({ mode: "number" }).primaryKey(),
    at: timestamp(tz).notNull(),
    runId: text().notNull(),
    personId: text(),
    tool: text().notNull(),
    argNames: text().array().notNull(),
    outcome: text().notNull(),
    resultBytes: integer(),
  },
  (table) => [
    // Pruning deletes rows past the retention period (`pruneGatewayRecords`).
    index("coworker_tool_audit_at").on(table.at),
    // An export or forget finds one person's calls (`createPersonData`, NIC-2441).
    index("coworker_tool_audit_person_id").on(table.personId),
  ],
);
