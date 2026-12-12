import { GetObjectCommand, NoSuchKey, S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { SQSClient } from "@aws-sdk/client-sqs";
import {
  VERIFY_IMAGES_ENV,
  VERIFY_RUNS_ENV,
  readVerifyRunsEnv,
  verifyRunsProp,
  type RuntimeConfig,
} from "@lgtmoose/config";
import { isInstallationLifecycleJob } from "@lgtmoose/core";
import { DEFAULT_TENANT_ID, readSettingOverrides } from "@lgtmoose/db";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { scopeArtifactKey } from "@lgtmoose/pipeline";
import { appJwt, GitHubClient, installationTokenProvider } from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { drizzleConversationStore, githubConversation, sqsJobQueue } from "./conversation-aws.js";
import { drizzleNamedCheckStore } from "./named-checks-aws.js";
import { handleConversation, type ConversationDeps } from "./conversation.js";
import { drizzleReplyStore } from "./replies-aws.js";
import { databasePool, parseSecret, readSecret } from "./database.js";
import { parseQueuedJob, type DispatchJob, type QueueRecord } from "./dispatch.js";
import { readConversationEnv } from "./env.js";
import { outcomeLearner } from "./outcome-learning-aws.js";
import { RUNTIME_READS, readRuntimeFile, runtimeWithOverrides } from "./runtime-settings.js";

/**
 * Starts a verify run's workflow (NIC-1357), when the Workflow stack set its state machine (only
 * with verify runs on). The execution is named for the run, so starting it again is a no-op.
 */
function startVerifyRun(): Pick<ConversationDeps, "startVerifyRun"> {
  const stateMachineArn = process.env.VERIFY_STATE_MACHINE_ARN?.trim();
  if (!stateMachineArn) return {};
  const sfn = new SFNClient({});
  return {
    async startVerifyRun(run) {
      try {
        await sfn.send(
          new StartExecutionCommand({
            stateMachineArn,
            name: `verify-${run.verifyRunId}`,
            input: JSON.stringify(run),
          }),
        );
      } catch (error) {
        // Started before: by an earlier attempt at this comment.
        if (error instanceof Error && error.name === "ExecutionAlreadyExists") return;
        throw error;
      }
    },
  };
}

import { log } from "./log.js";

/**
 * A head's stored verification plan, for `verify-plan` (NIC-1284). The function may read those
 * keys and no other in the artifact bucket.
 */
function storedPlan(
  bucket: string | undefined,
  tenantId: string = DEFAULT_TENANT_ID,
): Pick<ConversationDeps, "storedPlan"> {
  if (bucket === undefined) return {};
  const s3 = new S3Client({});
  return {
    async storedPlan(key: string) {
      try {
        const object = await s3.send(
          new GetObjectCommand({ Bucket: bucket, Key: scopeArtifactKey(tenantId, key) }),
        );
        return await object.Body?.transformToString("utf8");
      } catch (error) {
        // None made for the head yet. It may list under `runs/heads/`, so a missing key is
        // NoSuchKey; anything else (AccessDenied, say) is a plan that couldn't be read.
        if (error instanceof NoSuchKey) return undefined;
        throw error;
      }
    },
  };
}

/**
 * The conversation Lambda, fed by the conversation queue (FIFO, one message group per PR) that
 * the dispatcher forwards comment jobs to. It holds the GitHub App's credentials, to read the
 * comment and answer it, and the database. It holds no model credential and can't start or
 * stop executions: a review a command asks for goes on the job queue, as a push's would.
 */

/** Each GitHub call gives up after this long; the Lambda's own timeout bounds the whole job. */
const GITHUB_TIMEOUT_MS = 20_000;

const appSecretSchema = z.object({
  appId: z.coerce.number().int().positive(),
  privateKey: z.string().min(1),
});

/** The database, and the deps for an invocation's runtime settings. */
interface ConversationParts {
  db: ReturnType<typeof drizzle>;
  deps(runtime: RuntimeConfig): ConversationDeps;
}

let deps: Promise<ConversationParts> | undefined;

/** Built once per container: the pool outlives invocations. */
function conversationDeps(): Promise<ConversationParts> {
  deps ??= (async () => {
    const env = readConversationEnv(process.env);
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
    // The App's slug, read once with its own JWT: the bot is `@<slug>`.
    let slugOnce: Promise<string> | undefined;
    const slug = () => {
      slugOnce ??= new GitHubClient({
        token: async () => appJwt(app.appId, app.privateKey),
        timeoutMs: GITHUB_TIMEOUT_MS,
      })
        .request<{ slug?: unknown }>("GET", "/app")
        .then((reply) => {
          if (typeof reply.slug !== "string") throw new Error("GET /app returned no slug.");
          return reply.slug;
        });
      slugOnce.catch(() => {
        slugOnce = undefined;
      });
      return slugOnce;
    };
    const base = {
      async github(installationId: number) {
        const token = installationTokenProvider({
          appId: app.appId,
          privateKey: app.privateKey,
          installationId,
          timeoutMs: GITHUB_TIMEOUT_MS,
        });
        const client = new GitHubClient({ token, timeoutMs: GITHUB_TIMEOUT_MS });
        return githubConversation(client, slug, log);
      },
      store: drizzleConversationStore(db),
      learnings: drizzleLearningStore(db),
      replies: drizzleReplyStore(db),
      ...storedPlan(env.artifactBucket),
      queue: sqsJobQueue(new SQSClient({}), env.jobQueueUrl),
      // The policy the Workflow stack sets only when verify runs are on (NIC-1319); unset, off.
      // With the base images' names (NIC-1358), which a run's `verify.image` must be one of.
      ...verifyRunsProp(
        readVerifyRunsEnv(process.env[VERIFY_RUNS_ENV], process.env[VERIFY_IMAGES_ENV]),
      ),
      ...startVerifyRun(),
      // Named-check overrides (NIC-1241), in the database.
      namedChecks: drizzleNamedCheckStore(db),
      log,
    };
    return {
      db,
      deps: (runtime: RuntimeConfig) => ({
        ...base,
        maxPendingLearnings: runtime.learnings.maxPendingPerAuthor,
        // An `ignore` may complete a repeated rejection (NIC-1081).
        outcomes: outcomeLearner({
          db,
          learnings: drizzleLearningStore(db),
          client: (installationId) =>
            new GitHubClient({
              token: installationTokenProvider({
                appId: app.appId,
                privateKey: app.privateKey,
                installationId,
                timeoutMs: GITHUB_TIMEOUT_MS,
              }),
              timeoutMs: GITHUB_TIMEOUT_MS,
            }),
          maxPendingPerAuthor: runtime.learnings.maxPendingPerAuthor,
          repeatThreshold: runtime.learnings.repeatThreshold,
          log,
        }),
        maxExplanations: runtime.maxExplanations,
        commandHint: runtime.commandHint,
        commandAliases: runtime.commandAliases,
        shadow: runtime.shadow,
      }),
    };
  })().catch((error: unknown) => {
    // Try again on the next invocation rather than keep a failed setup.
    deps = undefined;
    throw error;
  });
  return deps;
}

/**
 * Handles a batch in order. A failed message is returned for redelivery with every later
 * message of its PR, which must not overtake it; other PRs go on. A message that isn't a job
 * can't succeed on a retry, so it's logged and dropped (the dispatcher validated it before
 * forwarding, so this doesn't happen in practice).
 */
export async function conversationBatch(
  deps: ConversationDeps,
  records: readonly QueueRecord[],
): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  const failedGroups = new Set<string>();
  const failures: { itemIdentifier: string }[] = [];
  for (const record of records) {
    const group = record.attributes?.MessageGroupId ?? "";
    const held =
      group === "" ? failedGroups.size > 0 : failedGroups.has(group) || failedGroups.has("");
    if (held) {
      failures.push({ itemIdentifier: record.messageId });
      continue;
    }
    let job: DispatchJob;
    try {
      const parsed = parseQueuedJob(record.body);
      if (parsed.kind === "commit_status" || isInstallationLifecycleJob(parsed)) {
        throw new Error("The message isn't a conversation job.");
      }
      job = parsed;
    } catch (error) {
      deps.log("invalid conversation job dropped", {
        messageId: record.messageId,
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    try {
      const result = await handleConversation(deps, job);
      deps.log("conversation", {
        messageId: record.messageId,
        deliveryId: job.deliveryId,
        repo: job.repo,
        prNumber: job.prNumber,
        kind: job.kind,
        ...result,
      });
    } catch (error) {
      deps.log("conversation failed", {
        messageId: record.messageId,
        deliveryId: job.deliveryId,
        error: error instanceof Error ? error.message : String(error),
      });
      failedGroups.add(group);
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failures };
}

export async function handler(event: {
  Records: QueueRecord[];
}): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  const parts = await conversationDeps();
  // Runtime settings (NIC-1408): read as each invocation starts, so a change applies to the next.
  const runtime = runtimeWithOverrides(
    readRuntimeFile(process.env, RUNTIME_READS.conversation),
    await readSettingOverrides(parts.db),
  );
  return conversationBatch(parts.deps(runtime), event.Records);
}
