import {
  GetObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { SQSClient } from "@aws-sdk/client-sqs";
import {
  VERIFY_AFTER_REVIEW_ENV,
  VERIFY_IMAGES_ENV,
  VERIFY_RUNS_ENV,
  readVerifyRunsEnv,
  verifyRunsProp,
  type RuntimeConfig,
} from "@lgtmoose/config";
import { isInstallationLifecycleJob, type CheckRerunJob } from "@lgtmoose/core";
import {
  DEFAULT_TENANT_ID,
  readSettingOverrides,
  resolveTenantForInstallation,
} from "@lgtmoose/db";
import { onDroppedConnection, withPrintableErrors } from "@lgtmoose/db/errors";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { scopeArtifactKey } from "@lgtmoose/pipeline";
import { appJwt, GitHubClient, installationTokenProvider } from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { drizzleConversationStore, githubConversation, sqsJobQueue } from "./conversation-aws.js";
import { drizzleNamedCheckStore } from "./named-checks-aws.js";
import { handleCheckRerun, handleConversation, type ConversationDeps } from "./conversation.js";
import { drizzleDashboardStore } from "./dashboard-store.js";
import { drizzleReplyStore } from "./replies-aws.js";
import { databasePool, parseSecret, readSecret } from "./database.js";
import {
  asGated,
  parseQueuedJob,
  renameFacts,
  type DispatchJob,
  type QueueRecord,
  type ResolveTenant,
} from "./dispatch.js";
import { readConversationEnv } from "./env.js";
import { log, logTenantGateDrop } from "./log.js";
import { outcomeLearner } from "./outcome-learning-aws.js";
import { RUNTIME_READS, readRuntimeFile, runtimeWithStandIns } from "./runtime-settings.js";
import { handleVerifyAfterReview } from "./verify-after-review.js";
import type { VerifyAfterReviewJob } from "./verify-after-review-job.js";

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

/**
 * A head's stored verification plan, for `verify-plan` (NIC-1284). The function may read those
 * keys and no other in the artifact bucket.
 */
export function storedPlan(
  bucket: string | undefined,
  tenantId: string = DEFAULT_TENANT_ID,
  s3: Pick<S3Client, "send"> = new S3Client({}),
): Pick<ConversationDeps, "storedPlan"> {
  if (bucket === undefined) return {};
  /** Whether a listing shows no object at exactly `key`; false when it can't tell. */
  const notListed = async (key: string) => {
    try {
      // Keys come in order, so the exact key is first among those that start with it.
      const listed = await s3.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 1 }),
      );
      return !(listed.Contents ?? []).some((object) => object.Key === key);
    } catch {
      return false;
    }
  };
  return {
    async storedPlan(key: string) {
      const scoped = scopeArtifactKey(tenantId, key);
      try {
        const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: scoped }));
        return await object.Body?.transformToString("utf8");
      } catch (error) {
        // None made for the head yet.
        if (error instanceof NoSuchKey) return undefined;
        // With one tenant, S3 may answer a missing key with AccessDenied: the role may list only
        // with a prefix under `runs/heads/`, and a read carries none (NIC-2477). With several,
        // its condition lets a read through, so a missing key is NoSuchKey. A refusal can also be
        // a plan that couldn't be read, so only a listing without the key makes it missing. By
        // status: a 403 with no body has no `AccessDenied` name.
        if (
          error instanceof S3ServiceException &&
          error.$metadata.httpStatusCode === 403 &&
          (await notListed(scoped))
        ) {
          return undefined;
        }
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
  multiTenant: boolean;
  deps(runtime: RuntimeConfig, tenantId?: string): ConversationDeps;
  resolveTenant: ResolveTenant;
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
    onDroppedConnection(pool, (error) =>
      log("database connection dropped", { error: error.message }),
    );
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
    const queue = sqsJobQueue(new SQSClient({}), env.jobQueueUrl);
    const verifyRunStarter = startVerifyRun();
    const verifyPolicy = verifyRunsProp(
      readVerifyRunsEnv(
        process.env[VERIFY_RUNS_ENV],
        process.env[VERIFY_IMAGES_ENV],
        process.env[VERIFY_AFTER_REVIEW_ENV],
      ),
    );
    const github = async (installationId: number) => {
      const token = installationTokenProvider({
        appId: app.appId,
        privateKey: app.privateKey,
        installationId,
        timeoutMs: GITHUB_TIMEOUT_MS,
      });
      const client = new GitHubClient({ token, timeoutMs: GITHUB_TIMEOUT_MS });
      return githubConversation(client, slug, log, app.appId);
    };
    return {
      db,
      multiTenant: env.multiTenant === true,
      resolveTenant: ((installationId, repo, rename) =>
        resolveTenantForInstallation(db, {
          githubInstallationId: installationId,
          ...(repo === undefined ? {} : { repo }),
          ...rename,
          onRenamed: (renamed) => log("repository renamed", { ...renamed }),
        })) satisfies ResolveTenant,
      deps: (runtime: RuntimeConfig, tenantId: string = DEFAULT_TENANT_ID) => {
        const learningStore = drizzleLearningStore(db, undefined, tenantId);
        return {
          github,
          store: drizzleConversationStore(db, undefined, tenantId),
          learnings: learningStore,
          replies: drizzleReplyStore(db, undefined, tenantId),
          // `decline` answers a verify finding as the dashboard does (NIC-1397).
          answers: {
            store: drizzleDashboardStore(db, { live: !runtime.shadow, tenantId }),
            log,
            now: () => new Date(),
            multiTenant: env.multiTenant === true,
            tenantId,
          },
          ...storedPlan(env.artifactBucket, tenantId),
          queue,
          ...verifyPolicy,
          ...verifyRunStarter,
          namedChecks: drizzleNamedCheckStore(db, tenantId),
          log,
          maxPendingLearnings: runtime.learnings.maxPendingPerAuthor,
          // An `ignore` may complete a repeated rejection (NIC-1081).
          outcomes: outcomeLearner({
            db,
            learnings: learningStore,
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
            tenantId,
            log,
          }),
          maxExplanations: runtime.maxExplanations,
          commandHint: runtime.commandHint,
          commandAliases: runtime.commandAliases,
          shadow: runtime.shadow,
        };
      },
    };
  })().catch((error: unknown) => {
    // Try again on the next invocation rather than keep a failed setup.
    deps = undefined;
    throw error;
  });
  return deps;
}

export interface MultiTenantConversationGate {
  multiTenant: true;
  resolveTenant: ResolveTenant;
  depsForTenant(tenantId: string): ConversationDeps | Promise<ConversationDeps>;
  log(message: string, fields?: Record<string, unknown>): void;
}

/**
 * Builds a `MultiTenantConversationGate` that loads and caches `readSettingOverrides(..., tenantId)`
 * per tenant within one SQS batch (`NIC-1561`).
 */
export function createMultiTenantConversationGate(options: {
  resolveTenant: ResolveTenant;
  readOverrides(tenantId: string): Promise<Parameters<typeof runtimeWithStandIns>[1]>;
  runtimeFile: Record<string, unknown>;
  depsForTenant(runtime: RuntimeConfig, tenantId: string): ConversationDeps;
  log(message: string, fields?: Record<string, unknown>): void;
}): MultiTenantConversationGate {
  const cached = new Map<string, Promise<ConversationDeps>>();
  return {
    multiTenant: true,
    resolveTenant: (...job) => options.resolveTenant(...job),
    depsForTenant: (tenantId) => {
      let pending = cached.get(tenantId);
      if (pending === undefined) {
        pending = options.readOverrides(tenantId).then((overrides) =>
          options.depsForTenant(
            runtimeWithStandIns(options.runtimeFile, overrides, tenantId, (message, fields) =>
              options.log(message, fields),
            ),
            tenantId,
          ),
        );
        pending.catch(() => {
          cached.delete(tenantId);
        });
        cached.set(tenantId, pending);
      }
      return pending;
    },
    log: (message, fields) => options.log(message, fields),
  };
}

function isMultiTenantConversationGate(
  value: ConversationDeps | MultiTenantConversationGate,
): value is MultiTenantConversationGate {
  return "multiTenant" in value && value.multiTenant === true;
}

/**
 * Handles a batch in order. A failed message is returned for redelivery with every later
 * message of its PR, which must not overtake it; other PRs go on. A message that isn't a job
 * can't succeed on a retry, so it's logged and dropped (the dispatcher validated it before
 * forwarding, so this doesn't happen in practice).
 */
export async function conversationBatch(
  depsOrGate: ConversationDeps | MultiTenantConversationGate,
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
    let job: DispatchJob | CheckRerunJob | VerifyAfterReviewJob;
    try {
      const parsed = parseQueuedJob(record.body);
      if (parsed.kind === "commit_status" || isInstallationLifecycleJob(parsed)) {
        throw new Error("The message isn't a conversation job.");
      }
      job = parsed;
    } catch (error) {
      depsOrGate.log("invalid conversation job dropped", {
        messageId: record.messageId,
        reason: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    try {
      let deps: ConversationDeps;
      if (isMultiTenantConversationGate(depsOrGate)) {
        const decision = await depsOrGate.resolveTenant(
          job.installationId,
          job.repo,
          renameFacts(job),
        );
        if (!decision.allowed) {
          logTenantGateDrop((message, fields) => depsOrGate.log(message, fields), {
            component: "conversation",
            reason: decision.reason,
            installationId: job.installationId,
            repo: job.repo,
            deliveryId: job.deliveryId,
            ...(decision.tenantId === undefined ? {} : { tenantId: decision.tenantId }),
            ...(decision.status === undefined ? {} : { status: decision.status }),
          });
          continue;
        }
        job = asGated(job, decision);
        deps = await depsOrGate.depsForTenant(decision.tenantId);
      } else {
        deps = depsOrGate;
      }
      let result;
      if (job.kind === "check_rerun") result = await handleCheckRerun(deps, job);
      else if (job.kind === "verify_after_review") {
        result = await handleVerifyAfterReview(deps, job);
      } else result = await handleConversation(deps, job);
      deps.log("conversation", {
        messageId: record.messageId,
        deliveryId: job.deliveryId,
        ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
        repo: job.repo,
        ...(job.kind === "check_rerun" ? { sha: job.sha } : { prNumber: job.prNumber }),
        kind: job.kind,
        ...result,
      });
    } catch (error) {
      depsOrGate.log("conversation failed", {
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

async function handle(event: {
  Records: QueueRecord[];
}): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  const parts = await conversationDeps();
  const runtimeFile = readRuntimeFile(process.env, RUNTIME_READS.conversation);
  if (parts.multiTenant) {
    return conversationBatch(
      createMultiTenantConversationGate({
        resolveTenant: (...job) => parts.resolveTenant(...job),
        readOverrides: (tenantId) => readSettingOverrides(parts.db, tenantId),
        runtimeFile,
        depsForTenant: (runtime, tenantId) => parts.deps(runtime, tenantId),
        log,
      }),
      event.Records,
    );
  }
  // Runtime settings (NIC-1408): read as each invocation starts, so a change applies to the next.
  const runtime = runtimeWithStandIns(runtimeFile, await readSettingOverrides(parts.db));
  return conversationBatch(parts.deps(runtime), event.Records);
}

export const handler = withPrintableErrors(handle);
