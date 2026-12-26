import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SFNClient } from "@aws-sdk/client-sfn";
import { onDroppedConnection, withPrintableErrors } from "@lgtmoose/db/errors";
import { githubPullReader } from "@lgtmoose/pipeline";
import {
  GitHubClient,
  GitHubPoster,
  installationTokenProvider,
  type TokenProvider,
} from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { databasePool, parseSecret, readSecret, type Db } from "./database.js";
import { drizzleDispatchStore, sfnExecutions } from "./dispatch-aws.js";
import { readQueueRefreshEnv } from "./env.js";
import { log } from "./log.js";
import {
  refreshAndDrainAllTenants,
  type RefreshQueueCounts,
  type RefreshQueueDeps,
} from "./priority-queue.js";

/**
 * Multi-tenant Cloud priority-queue drainer & check-run ETA refresher Lambda (`NIC-1565`).
 * Invoked every 1 minute by `QueueRefreshSchedule` (EventBridge Scheduler) and immediately via
 * `QueueRefreshTriggerQueue` (SQS) when `DispatchFunction` enqueues or cancels queued reviews.
 */

const GITHUB_TIMEOUT_MS = 15_000;

const appSecretSchema = z.object({
  appId: z.coerce.number().int().positive(),
  privateKey: z.string().min(1),
});

interface RefreshParts {
  db: Db;
  executions: ReturnType<typeof sfnExecutions>;
  app: z.infer<typeof appSecretSchema>;
}

let cachedParts: Promise<RefreshParts> | undefined;

function refreshParts(): Promise<RefreshParts> {
  cachedParts ??= (async () => {
    const env = readQueueRefreshEnv(process.env);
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
    onDroppedConnection(pool, (error) =>
      log("database connection dropped", { error: error.message }),
    );
    const db = drizzle({ client: pool }) as unknown as Db;
    const executions = sfnExecutions(new SFNClient({}), env.stateMachineArn);
    return { db, executions, app };
  })().catch((error: unknown) => {
    cachedParts = undefined;
    throw error;
  });
  return cachedParts;
}

const sqsRecordsSchema = z.object({
  Records: z.array(z.object({ body: z.string() })),
});

const sqsBodySchema = z.object({
  tenantId: z.string().uuid(),
});

const directEventSchema = z.object({
  tenantId: z.string().uuid().optional(),
});

async function handle(event: unknown = {}): Promise<RefreshQueueCounts> {
  const parts = await refreshParts();
  // Memoize installationTokenProvider per installationId for this invocation so multiple
  // queued/canceled check runs on the same installation reuse one token.
  const tokens = new Map<number, TokenProvider>();
  const clientFor = (installationId: number, signal?: AbortSignal) => {
    const token =
      tokens.get(installationId) ??
      installationTokenProvider({ ...parts.app, installationId, timeoutMs: GITHUB_TIMEOUT_MS });
    tokens.set(installationId, token);
    return new GitHubClient({
      token,
      timeoutMs: GITHUB_TIMEOUT_MS,
      ...(signal === undefined ? {} : { signal }),
    });
  };
  const deps: RefreshQueueDeps = {
    db: parts.db,
    executions: parts.executions,
    storeForTenant: (tenantId: string) => drizzleDispatchStore(parts.db, undefined, tenantId),
    posterForInstallation: async (installationId, signal) =>
      new GitHubPoster(clientFor(installationId, signal), { appId: parts.app.appId, log }),
    readerForInstallation: async (installationId, signal) => {
      const github = clientFor(installationId, signal);
      return githubPullReader((path) => github.request("GET", path));
    },
    log,
  };

  const sqsParsed = sqsRecordsSchema.safeParse(event);
  if (sqsParsed.success) {
    const tenantIds = new Set<string>();
    for (const record of sqsParsed.data.Records) {
      try {
        const body = sqsBodySchema.safeParse(JSON.parse(record.body));
        if (body.success) tenantIds.add(body.data.tenantId);
      } catch {
        // Ignore malformed nudge records; the 1-minute schedule sweeps all active tenants.
      }
    }
    const total: RefreshQueueCounts = {
      tenantsChecked: 0,
      drained: 0,
      checkRunsRefreshed: 0,
      errors: 0,
    };
    for (const tenantId of tenantIds) {
      const part = await refreshAndDrainAllTenants(deps, tenantId);
      total.tenantsChecked += part.tenantsChecked;
      total.drained += part.drained;
      total.checkRunsRefreshed += part.checkRunsRefreshed;
      total.errors += part.errors;
    }
    log("priority queue wake-up refresh complete", { ...total });
    return total;
  }

  const parsed = directEventSchema.safeParse(event);
  const targetTenantId = parsed.success ? parsed.data.tenantId : undefined;
  const counts = await refreshAndDrainAllTenants(deps, targetTenantId);
  log("priority queue scheduled refresh complete", { ...counts });
  return counts;
}

export const handler = withPrintableErrors(handle);
