import { coworkerSchema } from "@lgtmoose/config";

import { prunePendingActions, pruneWriteTombstones } from "./approvals/index.js";
import { awsDeps, openDatabase, readRequiredSecret, type DeployedDeps } from "./deployed.js";
import { pruneFollowUpOffers } from "./followups/index.js";
import { pruneGatewayRecords, type PruneResult } from "./gateway/index.js";
import { forgetOldSpendAskers } from "./model/index.js";
import { pruneTurnQueue, type TurnQueuePruneResult } from "./queue/index.js";
import { pruneRoutineRequests } from "./routines/index.js";

/** How long one of the prune's statements may run: a batch of up to 5,000 deletes. */
export const PRUNE_QUERY_TIMEOUT_MS = 60_000;

export interface PruneDeps extends DeployedDeps {
  now(): Date;
}

/**
 * The daily prune (NIC-1425, NIC-1629): deletes the tool gateway's expired runs and audit rows
 * older than `coworker.auditRetentionDays` (`pruneGatewayRecords`), then the turn queue's finished
 * jobs and old dedupe keys (`pruneTurnQueue`), then blanks the asker on spend rows older than
 * `SPEND_ASKER_MONTHS` months (`forgetOldSpendAskers`, NIC-1696), then deletes held writes whose
 * `expires_at` is more than `coworker.auditRetentionDays` ago, as long as the audit row of the
 * call that held each is kept (`prunePendingActions`, NIC-1890), and the tombstones forget left of
 * such writes on the same schedule (`pruneWriteTombstones`, NIC-1902), then deletes webhook request
 * bodies more than a day old (`pruneRoutineRequests`, NIC-1980) and
 * follow-up offers more than two days old (`pruneFollowUpOffers`, NIC-1982). It runs on a schedule; a failure throws,
 * so Lambda retries the run and its error metric counts it, and tomorrow's run deletes what this
 * one left. Each run opens and closes its own pool.
 */
export function createPruneHandler(deps: PruneDeps) {
  return async (): Promise<
    PruneResult & {
      turnQueue: TurnQueuePruneResult;
      spendAskers: number;
      pendingActions: number;
      writeTombstones: number;
      routineRequests: number;
      followUpOffers: number;
    }
  > => {
    const env = deps.env;
    const databaseArn = env.COWORKER_DATABASE_SECRET_ARN;
    const database = env.COWORKER_DATABASE_NAME;
    const config = env.COWORKER_CONFIG;
    if (!databaseArn || !database || !config) {
      throw new Error(
        "COWORKER_DATABASE_SECRET_ARN, COWORKER_DATABASE_NAME and COWORKER_CONFIG must be set",
      );
    }
    const { auditRetentionDays } = coworkerSchema.parse(JSON.parse(config));
    // A batch of deletes can outlast the default statement limit on a large table.
    const pool = openDatabase(
      deps,
      await readRequiredSecret(deps, databaseArn, "database secret"),
      database,
      { queryMs: PRUNE_QUERY_TIMEOUT_MS },
    );
    try {
      const now = deps.now();
      const gateway = await pruneGatewayRecords(pool, { now, auditRetentionDays });
      const turnQueue = await pruneTurnQueue(pool, { now });
      const spendAskers = await forgetOldSpendAskers(pool, { now });
      const pendingActions = await prunePendingActions(pool, {
        now,
        retentionDays: auditRetentionDays,
      });
      const writeTombstones = await pruneWriteTombstones(pool, {
        now,
        retentionDays: auditRetentionDays,
      });
      const routineRequests = await pruneRoutineRequests(pool, { now });
      const followUpOffers = await pruneFollowUpOffers(pool, { now });
      const result = {
        ...gateway,
        turnQueue,
        spendAskers,
        pendingActions,
        writeTombstones,
        routineRequests,
        followUpOffers,
      };
      console.log("coworker: pruned old records", result);
      return result;
    } finally {
      await pool.end();
    }
  };
}

/** The Lambda entry point. */
export const handler = createPruneHandler({ ...awsDeps(), now: () => new Date() });
