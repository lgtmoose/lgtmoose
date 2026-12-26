import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SFNClient } from "@aws-sdk/client-sfn";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { readSettingOverrides, resolveTenantForInstallation } from "@lgtmoose/db";
import { onDroppedConnection, withPrintableErrors } from "@lgtmoose/db/errors";
import { drizzle } from "drizzle-orm/node-postgres";
import { databasePool } from "./database.js";
import {
  drizzleChecksWaits,
  drizzleDispatchStore,
  drizzleInstallationStore,
  sfnExecutions,
  sqsConversationQueue,
  sqsDeadLetter,
} from "./dispatch-aws.js";
import {
  dispatchBatch,
  type DispatchDeps,
  type QueueRecord,
  type ResolveTenant,
} from "./dispatch.js";
import { readDispatchEnv } from "./env.js";
import { log } from "./log.js";
import { drizzlePriorityQueuePort } from "./priority-queue.js";
import { RUNTIME_READS, readRuntimeFile, runtimeWithStandIns } from "./runtime-settings.js";

/**
 * The dispatcher Lambda, fed by the job queue (FIFO, one job at a time). It runs in the VPC with
 * the control security group, for the database; it holds no GitHub credential.
 * Comment jobs are forwarded to the conversation queue, whose Lambda does hold one.
 */

let deps: Promise<{ db: ReturnType<typeof drizzle>; deps: DispatchDeps }> | undefined;

/** Built once per container: the pool outlives invocations. */
function dispatchDeps(): Promise<{ db: ReturnType<typeof drizzle>; deps: DispatchDeps }> {
  deps ??= (async () => {
    const env = readDispatchEnv(process.env);
    if ("missing" in env) {
      throw new Error(`Missing environment variables: ${env.missing.join(", ")}`);
    }
    const pool = await databasePool(
      new SecretsManagerClient({}),
      env.databaseSecretArn,
      env.databaseName,
      1,
    );
    // An idle connection can drop while the container is frozen. Without a listener, the
    // pool's error event would crash the process; the next query reconnects instead.
    onDroppedConnection(pool, (error) =>
      log("database connection dropped", { error: error.message }),
    );
    const sqs = new SQSClient({});
    const db = drizzle({ client: pool });
    const nudgeRefresh =
      env.queueRefreshQueueUrl === undefined
        ? undefined
        : async (tenantId: string) => {
            await sqs.send(
              new SendMessageCommand({
                QueueUrl: env.queueRefreshQueueUrl,
                MessageBody: JSON.stringify({ tenantId }),
              }),
            );
          };
    return {
      db,
      deps: {
        executions: sfnExecutions(new SFNClient({}), env.stateMachineArn),
        store: drizzleDispatchStore(db),
        checksWaits: drizzleChecksWaits(db),
        installations: drizzleInstallationStore(db),
        ...(env.multiTenant === true
          ? {
              multiTenant: true,
              resolveTenant: ((installationId, repo, rename) =>
                resolveTenantForInstallation(db, {
                  githubInstallationId: installationId,
                  ...(repo === undefined ? {} : { repo }),
                  ...rename,
                  onRenamed: (renamed) => log("repository renamed", { ...renamed }),
                })) satisfies ResolveTenant,
              storeForTenant: (tenantId: string) => drizzleDispatchStore(db, undefined, tenantId),
              checksWaitsForTenant: (tenantId: string) => drizzleChecksWaits(db, tenantId),
              priorityQueue: drizzlePriorityQueuePort(db, {
                log,
                ...(nudgeRefresh === undefined
                  ? {}
                  : {
                      onQueued: async (event) => nudgeRefresh(event.tenantId),
                      onCanceled: async (canceled) => {
                        const first = canceled[0];
                        if (first !== undefined) await nudgeRefresh(first.tenantId);
                      },
                    }),
              }),
            }
          : {}),
        deadLetter: sqsDeadLetter(sqs, env.deadLetterQueueUrl),
        ...(env.conversationQueueUrl === undefined
          ? {}
          : { conversation: sqsConversationQueue(sqs, env.conversationQueueUrl) }),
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

async function handle(event: {
  Records: QueueRecord[];
}): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  const { db, deps: ready } = await dispatchDeps();
  // Runtime settings (NIC-1408): read as each invocation starts, so a change applies to the next.
  const runtime = runtimeWithStandIns(
    readRuntimeFile(process.env, RUNTIME_READS.dispatch),
    await readSettingOverrides(db),
  );
  return dispatchBatch(
    { ...ready, pushDebounceSeconds: runtime.reviewDebounceSeconds },
    event.Records,
  );
}

export const handler = withPrintableErrors(handle);
