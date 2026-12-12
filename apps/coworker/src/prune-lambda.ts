import { coworkerSchema } from "@lgtmoose/config";

import { awsDeps, openDatabase, readRequiredSecret, type DeployedDeps } from "./deployed.js";
import { pruneGatewayRecords, type PruneResult } from "./gateway/index.js";

export interface PruneDeps extends DeployedDeps {
  now(): Date;
}

/**
 * The daily prune (NIC-1425): deletes the tool gateway's expired runs and audit rows older than
 * `coworker.auditRetentionDays` (`pruneGatewayRecords`). It runs on a schedule; a failure throws,
 * so the scheduler's retry and the function's error metric see it, and tomorrow's run deletes what
 * this one left. Each run opens and closes its own pool.
 */
export function createPruneHandler(deps: PruneDeps) {
  return async (): Promise<PruneResult> => {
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
    const pool = openDatabase(
      deps,
      await readRequiredSecret(deps, databaseArn, "database secret"),
      database,
    );
    try {
      const result = await pruneGatewayRecords(pool, { now: deps.now(), auditRetentionDays });
      console.log("coworker: pruned the tool gateway's records", result);
      return result;
    } finally {
      await pool.end();
    }
  };
}

/** The Lambda entry point. */
export const handler = createPruneHandler({ ...awsDeps(), now: () => new Date() });
