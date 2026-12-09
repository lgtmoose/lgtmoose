import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { readSettingOverrides } from "@lgtmoose/db";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { databasePool, parseSecret, readSecret } from "./database.js";
import { readCommandAliases, readLearningsSyncEnv } from "./env.js";
import {
  syncLearnings,
  type LearningsSyncCounts,
  type LearningsSyncDeps,
} from "./learnings-sync.js";
import { drizzleLearningSyncStore, githubLearningsSync } from "./learnings-sync-aws.js";
import { log } from "./log.js";
import { RUNTIME_READS, readRuntimeFile, runtimeWithOverrides } from "./runtime-settings.js";

/**
 * The learnings sync Lambda (NIC-838), run daily on its own schedule, so it never holds up the
 * reconciler. Like the reconciler, it runs in the VPC for the database and reaches GitHub as
 * the App; it makes no model calls. Each run starts work (listing, settling merged sync PRs and
 * syncing due repositories) for `SYNC_BUDGET_MS` from its start, well inside the Lambda's
 * timeout, and the next run picks up the rest.
 */

/** Each GitHub call gives up after this long. */
const GITHUB_TIMEOUT_MS = 30_000;

/** Work is started for this long from the start of a run; the Lambda's timeout is 15 minutes. */
const SYNC_BUDGET_MS = 10 * 60_000;

const appSecretSchema = z.object({
  appId: z.coerce.number().int().positive(),
  privateKey: z.string().min(1),
});

/** The database, and every dep but shadow mode, which each run reads (NIC-1408). */
type SyncParts = { db: ReturnType<typeof drizzle>; deps: Omit<LearningsSyncDeps, "shadow"> };

let deps: Promise<SyncParts> | undefined;

/** Built once per container: the pool outlives invocations. */
function syncDeps(): Promise<SyncParts> {
  deps ??= (async () => {
    const env = readLearningsSyncEnv(process.env);
    if ("missing" in env) {
      throw new Error(`Missing environment variables: ${env.missing.join(", ")}`);
    }
    const secrets = new SecretsManagerClient({});
    const app = parseSecret(
      appSecretSchema,
      await readSecret(secrets, env.githubAppSecretArn),
      "GitHub App",
    );
    const pool = await databasePool(secrets, env.databaseSecretArn, env.databaseName, 1);
    // An idle connection can drop while the container is frozen; the next query reconnects.
    pool.on("error", (error) => log("database connection dropped", { error: error.message }));
    const db = drizzle({ client: pool });
    return {
      db,
      deps: {
        github: githubLearningsSync(app, { timeoutMs: GITHUB_TIMEOUT_MS, log }),
        store: drizzleLearningSyncStore(db),
        learnings: drizzleLearningStore(db),
        allowedOrgs: env.allowedOrgs,
        commandAliases: readCommandAliases(process.env),
        budgetMs: SYNC_BUDGET_MS,
        log,
      },
    };
  })().catch((error: unknown) => {
    // Try again on the next invocation rather than keep a failed setup.
    deps = undefined;
    throw error;
  });
  return deps;
}

export async function handler(): Promise<LearningsSyncCounts> {
  const { db, deps: ready } = await syncDeps();
  // Runtime settings (NIC-1408): read as each run starts, so a change applies to the next.
  const runtime = runtimeWithOverrides(
    readRuntimeFile(process.env, RUNTIME_READS.learningsSync),
    await readSettingOverrides(db),
  );
  return syncLearnings({ ...ready, shadow: runtime.shadow });
}
