import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { KMSClient } from "@aws-sdk/client-kms";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { SQSClient } from "@aws-sdk/client-sqs";
import {
  BOOTSTRAP_REQUEST_PREFIX,
  PERSONAL_PROVIDERS_ENV,
  readChainConfig,
} from "@lgtmoose/config";
import { onDroppedConnection, withPrintableErrors } from "@lgtmoose/db/errors";
import { reconcileCredentials } from "./access-gate.js";
import { awsAuthorCredentials } from "./author-credentials.js";
import { BOOTSTRAP_DEFAULTS } from "./bootstrap.js";
import {
  bootstrapRefusalOf,
  bootstrapRequestFileSchema,
  type BootstrapRequestFile,
  type BootstrapStarter,
} from "./bootstrap-start.js";
import { drizzleBootstrapStore } from "./bootstrap-store.js";
import {
  drizzleLearningStore,
  retireUnusedLearnings,
  type LearningStore,
} from "@lgtmoose/learnings";
import {
  DEFAULT_TENANT_ID,
  STALE_RESERVATION_MS,
  getActiveTenantTicketCredential,
  getTenantBudgetConfig,
  listActiveInstallationTenants,
  listTenantRepositories,
  paidByDayUsd,
  postgresSpend,
  readSettingOverrides,
  resolveTenantForInstallation,
  tenantMonthsUsd,
} from "@lgtmoose/db";
import type { RuntimeConfig } from "@lgtmoose/config";
import { assertTenantPrefix, githubPullReader, scopeArtifactKey } from "@lgtmoose/pipeline";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { databasePool, parseSecret, readSecret } from "./database.js";
import { awsDsarPurgePorts, runDueTenantDeletions, type DsarPurgePorts } from "./dsar-deletion.js";
import { GitHubClient, GitHubPoster, installationTokenProvider } from "@lgtmoose/poster";
import { drizzleRunStore } from "./aws.js";
import { firstSharedFor, readBootstrapMaxCost, readReconcileEnv } from "./env.js";
import { drizzleAnswerLearningStore, outcomeLearner } from "./outcome-learning-aws.js";
import { learnFromAnswers, type AnswerLearningDeps } from "./finding-answers.js";
import { collectFeedback, type FeedbackDeps } from "./feedback.js";
import { drizzleFeedbackStore, githubFeedback } from "./feedback-aws.js";
import { log, logTenantGateDrop } from "./log.js";
import {
  LOOKBACK_UNKNOWN,
  metricsLine,
  reconcile,
  type ReconcileCounts,
  type ReconcileDeps,
  type ReconcileGitHub,
} from "./reconcile.js";
import { drizzleReconcileStore, githubReconcile, sqsReconcileQueue } from "./reconcile-aws.js";
import { kmsPutEncryption, s3ArtifactStore } from "./s3-store.js";
import { runTenantRetentionSweep } from "./retention-sweep.js";
import {
  RUNTIME_READS,
  readControlFile,
  readRuntimeFile,
  reconcileRuntime,
} from "./runtime-settings.js";
import {
  budgetsWithOverrides,
  readBudgets,
  reportSpendRise,
  settleStaleSpend,
  sweepStores,
  type ResolvedBudgets,
  type SettleStore,
  type TenantBudgetCaps,
} from "./spend.js";
import {
  drizzleStoppedRunStore,
  endStoppedRuns,
  stoppedExecutions,
  type StoppedRunsDeps,
} from "./stopped-runs.js";
import { tenantRepositories, type TenantRepositories } from "./tenant-repositories.js";

/**
 * The reconciler Lambda, run on a schedule (EventBridge Scheduler). It runs in the VPC with the
 * control security group, for the database, and reaches GitHub as the App; it holds no model
 * credential and makes no model calls. Each run logs its counts as CloudWatch metrics.
 */

/** Each GitHub call gives up after this long; the Lambda's own timeout bounds the whole run. */
const GITHUB_TIMEOUT_MS = 30_000;

const appSecretSchema = z.object({
  appId: z.coerce.number().int().positive(),
  privateKey: z.string().min(1),
});

type LambdaDeps = ReconcileDeps & {
  learnings: LearningStore;
  /** Undefined without an artifact bucket to write the report to. */
  feedback: FeedbackDeps | undefined;
  /**
   * The spend ledger and the batch outputs (read-only), to settle runs post never reached
   * (NIC-1079). Without a bucket, such runs settle at their estimate. Undefined: none settle.
   */
  spend?: {
    store: SettleStore;
    budgets: RuntimeConfig["budgets"];
    providers: RuntimeConfig["providers"];
    multiTenant: boolean;
    firstShared: number;
    tenantBudgets: () => Promise<TenantBudgetCaps>;
    /** As `settleStaleSpend` takes it: docker compose only. */
    manifests?: boolean;
  };
  runOutputs: { getText(key: string): Promise<string | undefined> };
  /** Findings declined from the CLI or the dashboard, for outcome learning (NIC-1140). */
  answers?: AnswerLearningDeps;
  /** Ends reviews whose execution was stopped outside LGTMoose (NIC-2608): AWS only. */
  stopped?: StoppedRunsDeps;
};

/** The database, and the deps for a run's runtime settings (NIC-1408). */
interface LambdaParts {
  db: ReturnType<typeof drizzle>;
  s3: S3Client;
  artifactBucket: string | undefined;
  multiTenant: boolean;
  github: ReconcileGitHub;
  dsarPorts: DsarPurgePorts;
  deps(
    runtime: RuntimeConfig,
    budgets: ResolvedBudgets,
    tenantId?: string,
    githubOverride?: ReconcileGitHub,
    /** The sweep's `sweepStores`; left out, each alert reads the other tenants' total. */
    sweepStore?: ReturnType<typeof sweepStores>,
  ): LambdaDeps;
  /** One tenant's stopped reviews, for a run of the reconciler. Undefined without a workflow. */
  stoppedRuns: (() => (tenantId?: string) => StoppedRunsDeps) | undefined;
}

let deps: Promise<LambdaParts> | undefined;

/** Requests taken in per run, at most. */
const REQUESTS_PER_RUN = 20;

/**
 * Takes the CLI's bootstrap requests out of the artifact bucket: each valid one is returned, and
 * every one read is deleted, so a bad request isn't read again.
 */
export async function takeBootstrapRequests(
  s3: Pick<S3Client, "send">,
  bucket: string,
  log: (message: string, fields?: Record<string, unknown>) => void,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<BootstrapRequestFile[]> {
  const prefix = assertTenantPrefix(tenantId, BOOTSTRAP_REQUEST_PREFIX);
  const listed = await s3.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      MaxKeys: REQUESTS_PER_RUN,
    }),
  );
  const requests: BootstrapRequestFile[] = [];
  for (const object of listed.Contents ?? []) {
    if (object.Key === undefined) continue;
    const key = scopeArtifactKey(tenantId, object.Key);
    if (!key.startsWith(prefix)) continue;
    try {
      const reply = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const text = (await reply.Body?.transformToString("utf8")) ?? "";
      const parsed = bootstrapRequestFileSchema.safeParse(JSON.parse(text));
      if (parsed.success) requests.push(parsed.data);
      else log("bootstrap request ignored: not valid", { key });
    } catch {
      log("bootstrap request ignored: unreadable", { key });
    }
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }
  return requests;
}

/** Built once per container: the pool outlives invocations. */
function reconcileDeps(): Promise<LambdaParts> {
  deps ??= (async () => {
    const env = readReconcileEnv(process.env);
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
    const credentials = reconcileCredentials(
      readChainConfig(process.env[PERSONAL_PROVIDERS_ENV], { cloud: env.multiTenant === true }),
      awsAuthorCredentials((command) => secrets.send(command)),
    );
    const bucket = env.artifactBucket;
    const kmsKeyId = env.artifactKmsKeyId;
    const s3 = new S3Client({});
    const kms = new KMSClient({});
    const dsarPorts = awsDsarPurgePorts({
      db,
      s3,
      artifactBucket: bucket,
      secrets,
      kms,
      kmsKeyId,
    });
    const baseGithub = githubReconcile(app, { timeoutMs: GITHUB_TIMEOUT_MS });
    const queue = sqsReconcileQueue(new SQSClient({}), env.jobQueueUrl);
    const stateMachineArn = env.stateMachineArn;
    const sfn = new SFNClient({});
    const forRuntime = (
      runtime: RuntimeConfig,
      { budgets, tenantBounds, multiTenant }: ResolvedBudgets,
      tenantId: string = DEFAULT_TENANT_ID,
      githubOverride?: ReconcileGitHub,
      sweepStore: ReturnType<typeof sweepStores> = (_, store) => store,
    ): LambdaDeps => {
      const kmsFields = kmsPutEncryption(tenantId, kmsKeyId);
      const learningStore = drizzleLearningStore(db, undefined, tenantId);
      const outcomes = outcomeLearner({
        db,
        learnings: learningStore,
        client: (installationId) =>
          new GitHubClient({
            token: installationTokenProvider({
              ...app,
              installationId,
              timeoutMs: GITHUB_TIMEOUT_MS,
            }),
            timeoutMs: GITHUB_TIMEOUT_MS,
          }),
        maxPendingPerAuthor: runtime.learnings.maxPendingPerAuthor,
        repeatThreshold: runtime.learnings.repeatThreshold,
        tenantId,
        log,
      });
      const feedback: FeedbackDeps | undefined =
        bucket === undefined
          ? undefined
          : {
              store: drizzleFeedbackStore(db, undefined, tenantId),
              github: githubFeedback(app, { timeoutMs: GITHUB_TIMEOUT_MS }),
              async putReport(key, body) {
                await s3.send(
                  new PutObjectCommand({
                    Bucket: bucket,
                    Key: scopeArtifactKey(tenantId, key),
                    Body: body,
                    ContentType: "application/json",
                    ...kmsFields,
                  }),
                );
              },
              log,
              maxComments: runtime.feedback.maxCommentsPerRun,
              threshold: runtime.feedback.acceptanceThreshold,
              minSamples: runtime.feedback.minSamples,
              ...(env.multiTenant === true ? { multiTenant: true, tenantId } : {}),
              // A comment newly 👎'd may complete a repeated rejection (NIC-1081).
              onRejected: (comment) =>
                outcomes.rejected(comment.installationId, comment.repo, [
                  { findingId: comment.findingId },
                ]),
            };
      // Bootstraps from review history (NIC-1080): started on the review workflow, with the CLI's
      // requests taken from the artifact bucket.
      const multiTenantFields = env.multiTenant === true ? { tenantId } : {};
      const incomingRequests =
        bucket === undefined
          ? {}
          : { incoming: () => takeBootstrapRequests(s3, bucket, log, tenantId) };
      const kmsOption = kmsKeyId === undefined ? {} : { kmsKeyId };
      const bootstraps: BootstrapStarter | undefined =
        stateMachineArn === undefined
          ? undefined
          : {
              store: drizzleBootstrapStore(db, undefined, tenantId),
              ...multiTenantFields,
              async startExecution(name, input) {
                const started = await sfn.send(
                  new StartExecutionCommand({
                    stateMachineArn,
                    name,
                    input: JSON.stringify(input),
                  }),
                );
                if (started.executionArn === undefined) {
                  throw new Error("StartExecution returned no execution ARN.");
                }
                return started.executionArn;
              },
              ...incomingRequests,
              maxCostUsd: readBootstrapMaxCost(process.env) ?? BOOTSTRAP_DEFAULTS.maxCostUsd,
              ...bootstrapRefusalOf(process.env),
            };
      const runOutputs =
        bucket === undefined
          ? { getText: async () => undefined }
          : s3ArtifactStore(s3, bucket, { tenantId, ...kmsOption });
      return {
        feedback,
        answers: {
          store: drizzleAnswerLearningStore(db, tenantId),
          rejected: (installationId: number, repo: string, rejected) =>
            outcomes.rejectedResults?.(installationId, repo, rejected) ??
            outcomes.rejected(installationId, repo, rejected),
          log,
        } satisfies AnswerLearningDeps,
        ...(bootstraps === undefined ? {} : { bootstraps }),
        spend: {
          store: sweepStore(tenantId, postgresSpend(db, tenantId)),
          budgets,
          providers: runtime.providers,
          multiTenant,
          tenantBudgets: () => getTenantBudgetConfig(db, tenantId, tenantBounds),
          firstShared: firstSharedFor(
            readChainConfig(process.env[PERSONAL_PROVIDERS_ENV], {
              cloud: env.multiTenant === true,
            }),
          ),
        },
        runOutputs,
        github: githubOverride ?? baseGithub,
        store: drizzleReconcileStore(db, undefined, tenantId),
        learnings: learningStore,
        queue,
        allowedOrgs: env.allowedOrgs,
        ...(env.autoReviewBots === undefined ? {} : { autoReviewBots: env.autoReviewBots }),
        ...(env.multiTenant === true ? { multiTenant: true, tenantId } : {}),
        shadow: runtime.shadow,
        lookbackMs: runtime.reconcileLookbackHours * 3_600_000,
        fullBeforeApproval: runtime.fullBeforeApproval,
        log,
        // The access gate: PRs turned away for credentials, queued again once they're stored.
        ...(credentials === undefined ? {} : { credentials }),
      };
    };
    const stoppedRuns = (workflowArn: string) => () => {
      const stoppedAt = stoppedExecutions(sfn, log);
      return (tenantId?: string): StoppedRunsDeps => ({
        store: drizzleStoppedRunStore(db, workflowArn, undefined, tenantId),
        stoppedAt,
        runs: drizzleRunStore(db, undefined, tenantId),
        async github(installationId) {
          const token = installationTokenProvider({
            ...app,
            installationId,
            timeoutMs: GITHUB_TIMEOUT_MS,
          });
          const client = new GitHubClient({ token, timeoutMs: GITHUB_TIMEOUT_MS });
          return {
            reader: githubPullReader((path) => client.request("GET", path)),
            poster: () => new GitHubPoster(client, { appId: app.appId, log }),
          };
        },
      });
    };
    return {
      db,
      s3,
      artifactBucket: bucket,
      multiTenant: env.multiTenant === true,
      github: baseGithub,
      dsarPorts,
      deps: forRuntime,
      stoppedRuns: stateMachineArn === undefined ? undefined : stoppedRuns(stateMachineArn),
    };
  })().catch((error: unknown) => {
    // Try again on the next invocation rather than keep a failed setup.
    deps = undefined;
    throw error;
  });
  return deps;
}

/**
 * The deps without what the `invalid` sections of the runtime settings decide (NIC-1457), so
 * nothing runs on values an owner didn't choose. The rest of the pass runs. `sections` are those
 * and the ones only control tasks fail on (`reconcileRuntime`).
 */
export function withoutInvalid(
  ready: LambdaDeps,
  invalid: readonly string[],
  sections: readonly string[] = invalid,
): LambdaDeps {
  const deps = { ...ready };
  const any = (...sections: string[]) => sections.some((section) => invalid.includes(section));
  if (RUNTIME_READS.control.some((section) => sections.includes(section))) {
    // Every control task reads these and fails: what's queued now would be lost. A comment job
    // too: most of what it does is start one.
    deps.holdJobs = true;
    deps.lookbackMs = LOOKBACK_UNKNOWN;
    delete deps.credentials;
    delete deps.bootstraps;
  }
  if (any("reconcileLookbackHours")) deps.lookbackMs = LOOKBACK_UNKNOWN;
  // Unknown: a label is never written on a guess.
  if (any("shadow")) {
    deps.shadow = true;
    // Its check run couldn't be ended.
    delete deps.stopped;
  }
  if (any("budgets", "providers")) delete deps.spend;
  if (any("learnings")) {
    delete deps.answers;
    if (deps.feedback !== undefined) {
      deps.feedback = { ...deps.feedback };
      delete deps.feedback.onRejected;
    }
  }
  if (any("feedback")) deps.feedback = undefined;
  return deps;
}

/** One pass's steps, on AWS and under docker compose. */
export async function runReconcilePass(ready: LambdaDeps): Promise<ReconcileCounts> {
  const counts = await reconcile(ready);
  // Learnings unused for 90 days are retired here too: a small, model-free upkeep step that
  // needs only the database. A failure is logged and counted, never thrown.
  try {
    counts.learningsRetired = await retireUnusedLearnings(ready.learnings);
  } catch (error) {
    counts.errors += 1;
    log("reconcile: unused learnings not retired", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // Feedback signals (NIC-841): reactions on our comments, and the acceptance report. Signals
  // only; a failure is logged and counted, never thrown.
  if (ready.feedback !== undefined) {
    const feedback = await collectFeedback(ready.feedback);
    counts.feedbackCommentsRead = feedback.feedbackCommentsRead;
    counts.categoriesFlagged = feedback.categoriesFlagged;
    counts.errors += feedback.errors;
  }
  // Findings declined from the CLI or the dashboard (NIC-1140): outcome learning, as a decline
  // on a thread gets. A failure is logged and counted, never thrown.
  try {
    if (ready.answers !== undefined) await learnFromAnswers(ready.answers);
  } catch (error) {
    counts.errors += 1;
    log("reconcile: answers not learned from", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // Reviews stopped by hand (NIC-2608). Logged, never thrown.
  try {
    if (ready.stopped !== undefined) await endStoppedRuns(ready.stopped, ready);
  } catch (error) {
    counts.errors += 1;
    log("reconcile: stopped reviews not ended", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  // Spend caps (NIC-1079): runs a newer push stopped, or that failed after their batches ran,
  // are settled at what their batches reported. Logged, never thrown.
  try {
    if (ready.spend !== undefined) {
      await settleStaleSpend(ready.spend, ready.runOutputs, new Date(), log, STALE_RESERVATION_MS);
    }
  } catch (error) {
    counts.errors += 1;
    log("reconcile: stale spend not settled", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return counts;
}

function addCounts(total: ReconcileCounts, part: ReconcileCounts): void {
  for (const key of Object.keys(total) as (keyof ReconcileCounts)[]) {
    total[key] += part[key];
  }
}

export async function reconcileMultiTenant(deps: {
  installations: () => Promise<readonly { id: number; account: string }[]>;
  activeTenants: () => Promise<
    readonly { tenantId: string; githubInstallationId: number; login: string }[]
  >;
  resolveTenant: (
    installationId: number,
  ) => Promise<Awaited<ReturnType<typeof resolveTenantForInstallation>>>;
  repositories: (tenantId: string) => Promise<Parameters<typeof tenantRepositories>[0]>;
  runTenant: (
    tenant: { tenantId: string; githubInstallationId: number; login: string },
    repositories: TenantRepositories,
  ) => Promise<ReconcileCounts>;
  log: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<ReconcileCounts> {
  const total: ReconcileCounts = {
    openPullRequests: 0,
    missedHeads: 0,
    missedLabels: 0,
    missedComments: 0,
    checksRechecked: 0,
    pendingReplies: 0,
    credentialsAdded: 0,
    credentialsRepliesQueued: 0,
    fullReviewsQueued: 0,
    missedBases: 0,
    labelsResynced: 0,
    statesResynced: 0,
    unreviewed: 0,
    skippedStale: 0,
    learningsRetired: 0,
    feedbackCommentsRead: 0,
    categoriesFlagged: 0,
    bootstrapsStarted: 0,
    errors: 0,
  };
  const appInstallations = await deps.installations();
  const activeTenants = await deps.activeTenants();
  const activeByInstall = new Map(
    activeTenants.map((tenant) => [tenant.githubInstallationId, tenant]),
  );

  for (const inst of appInstallations) {
    if (activeByInstall.has(inst.id)) continue;
    try {
      const decision = await deps.resolveTenant(inst.id);
      if (!decision.allowed) {
        logTenantGateDrop((message, fields) => deps.log(message, fields), {
          component: "reconcile",
          reason: decision.reason,
          installationId: inst.id,
          ...(decision.tenantId === undefined ? {} : { tenantId: decision.tenantId }),
          ...(decision.status === undefined ? {} : { status: decision.status }),
        });
      }
    } catch (error) {
      total.errors += 1;
      deps.log("reconcile: inactive installation check failed", {
        installationId: inst.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const tenant of activeTenants) {
    if (!appInstallations.some((inst) => inst.id === tenant.githubInstallationId)) continue;
    try {
      const repositories = tenantRepositories(await deps.repositories(tenant.tenantId));
      const counts = await deps.runTenant(tenant, repositories);
      addCounts(total, counts);
    } catch (error) {
      total.errors += 1;
      deps.log("reconcile: tenant pass failed", {
        tenantId: tenant.tenantId,
        installationId: tenant.githubInstallationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return total;
}

/** The last invocation that failed on invalid settings once its work was done. */
let failedInvocation: { requestId: string; error: Error } | undefined;

async function handle(
  _event?: unknown,
  context?: { awsRequestId: string },
): Promise<ReconcileCounts> {
  // Lambda retries a failed invocation under its own request ID: its work is done already.
  if (failedInvocation !== undefined && failedInvocation.requestId === context?.awsRequestId) {
    throw failedInvocation.error;
  }
  const parts = await reconcileDeps();
  // Before the pass, so no failure in it keeps a rise in spend from its alarm (NIC-2606).
  await reportSpendRise((now, days) => paidByDayUsd(parts.db, now, days), new Date(), log);
  const runtimeFile = readRuntimeFile(process.env, RUNTIME_READS.reconcile);
  const controlFile = readControlFile(process.env);
  const budgets = readBudgets(process.env);
  const stoppedOf = parts.stoppedRuns?.();
  /**
   * What a tenant's control tasks have: in Cloud, tickets only with its own Linear key active, as
   * `resolveRunTicketSettings` has it. Only looked up when there's an override to check.
   */
  const controlFileFor = async (tenantId: string, overrides: Record<string, unknown>) => {
    const lookup =
      parts.multiTenant &&
      controlFile.tickets === undefined &&
      Object.keys(overrides).some((key) => key.startsWith("tickets."));
    if (!lookup) return controlFile;
    const active = await getActiveTenantTicketCredential(parts.db, tenantId);
    return active === undefined ? controlFile : { ...controlFile, tickets: { provider: "linear" } };
  };
  /**
   * One tenant's pass, with its runtime settings (NIC-1408) read as it starts, so a change applies
   * to the next. A section with an invalid override is skipped, logged by name (never the value)
   * and counted as an error (NIC-1457).
   */
  const pass = async (
    tenantId?: string,
    github?: ReconcileGitHub,
    sweepStore?: ReturnType<typeof sweepStores>,
    turnedOff?: ReadonlySet<string>,
  ) => {
    const stored = await readSettingOverrides(parts.db, tenantId);
    const { runtime, overrides, invalid, sections } = reconcileRuntime(
      runtimeFile,
      await controlFileFor(tenantId ?? DEFAULT_TENANT_ID, stored),
      stored,
    );
    if (sections.length > 0) {
      log("reconcile: runtime settings invalid, what needs them is skipped", {
        tenantId: tenantId ?? DEFAULT_TENANT_ID,
        sections,
      });
    }
    const resolved = budgetsWithOverrides(budgets, overrides, parts.multiTenant);
    const counts = await runReconcilePass(
      withoutInvalid(
        {
          ...parts.deps(runtime, resolved, tenantId, github, sweepStore),
          ...(turnedOff === undefined ? {} : { turnedOff }),
          ...(stoppedOf === undefined ? {} : { stopped: stoppedOf(tenantId) }),
        },
        invalid,
        sections,
      ),
    );
    if (sections.length === 0) return { counts };
    counts.errors += 1;
    return { counts, error: new Error(`The runtime settings are invalid: ${sections.join(", ")}`) };
  };
  if (!parts.multiTenant) {
    const { counts, error } = await pass();
    process.stdout.write(`${metricsLine(counts, new Date())}\n`);
    if (error === undefined) return counts;
    if (context !== undefined) failedInvocation = { requestId: context.awsRequestId, error };
    throw error;
  }

  const sweepStore = sweepStores((now) => tenantMonthsUsd(parts.db, now));
  const total = await reconcileMultiTenant({
    installations: () => parts.github.installations(),
    activeTenants: () => listActiveInstallationTenants(parts.db),
    resolveTenant: (installationId) =>
      resolveTenantForInstallation(parts.db, { githubInstallationId: installationId }),
    repositories: (tenantId) => listTenantRepositories(parts.db, tenantId),
    runTenant: async (tenant, { stored, turnedOff }) => {
      const tenantGithub: ReconcileGitHub = {
        installations: async () => [{ id: tenant.githubInstallationId, account: tenant.login }],
        forInstallation: async (installationId) => {
          const ig = await parts.github.forInstallation(installationId);
          if (stored === undefined) return ig;
          return {
            ...ig,
            repositories: async () => (await ig.repositories()).filter(stored),
          };
        },
      };
      return (await pass(tenant.tenantId, tenantGithub, sweepStore, turnedOff)).counts;
    },
    log,
  });
  const dsarCounts = await runDueTenantDeletions({
    db: parts.db,
    ports: parts.dsarPorts,
    log,
  });
  total.errors += dsarCounts.errors;
  const retentionCounts = await runTenantRetentionSweep({
    db: parts.db,
    s3: parts.s3,
    bucket: parts.artifactBucket,
    log,
  });
  total.errors += retentionCounts.errors;
  process.stdout.write(`${metricsLine(total, new Date())}\n`);
  return total;
}

export const handler = withPrintableErrors(handle);
