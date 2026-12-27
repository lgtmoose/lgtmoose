import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as setTimeoutPromise } from "node:timers/promises";
import {
  FEEDBACK_REPORT_KEY,
  HARNESS_SETUP_TIMEOUT_MS,
  SECRET_NAMES,
  fetchStatus,
  planModelChecks,
  verifyRunsPolicy,
  verifyRunsProp,
  type RuntimeConfig,
} from "@lgtmoose/config";
import {
  DEFAULT_TENANT_ID,
  ensureDashboardRole,
  ensureGatewayRole,
  getTenantBudgetConfig,
  PostgresQueue,
  postgresArtifactStore,
  postgresExecutions,
  postgresRunners,
  postgresSpend,
  readSettingOverrides,
  retryExclusive,
  runExclusive,
} from "@lgtmoose/db";
import { onDroppedConnection, printUncaughtErrors, withoutQueryParams } from "@lgtmoose/db/errors";
import { MIGRATIONS_FOLDER, runMigrations } from "@lgtmoose/db/migrate";
import { reconcileCredentials } from "../access-gate.js";
import { composeAuthorCredentials } from "../author-credentials.js";
import { drizzleLearningStore } from "@lgtmoose/learnings";
import { appJwt, GitHubClient, installationTokenProvider } from "@lgtmoose/poster";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { z } from "zod";
import { controlDepsFor } from "../aws.js";
import { drizzleNamedCheckStore } from "../named-checks-aws.js";
import { bootstrapRefusalFor } from "../bootstrap-start.js";
import { drizzleBootstrapStore } from "../bootstrap-store.js";
import { drizzleConversationStore, githubConversation } from "../conversation-aws.js";
import { conversationBatch } from "../conversation-lambda.js";
import { drizzleDashboardStore } from "../dashboard-store.js";
import { checkCredentials, personalProvidersOf, sealWithFreshKey } from "../credentials.js";
import { reportModel, reportProblem } from "../credentials-aws.js";
import { healthCheck } from "../model-health.js";
import {
  drizzleChecksWaits,
  drizzleDispatchStore,
  drizzleInstallationStore,
} from "../dispatch-aws.js";
import { drizzleFeedbackStore, githubFeedback } from "../feedback-aws.js";
import { drizzleAnswerLearningStore } from "../outcome-learning-aws.js";
import { embedderFor } from "../learnings.js";
import { syncLearnings } from "../learnings-sync.js";
import { drizzleLearningSyncStore, githubLearningsSync } from "../learnings-sync-aws.js";
import { log } from "../log.js";
import { metricsLine } from "../reconcile.js";
import { drizzleReconcileStore, githubReconcile } from "../reconcile-aws.js";
import { runReconcilePass, withoutInvalid } from "../reconcile-lambda.js";
import {
  RUNTIME_READS,
  batchProviders,
  chainWith,
  composeRuntimeSource,
  reconcileRuntime,
  runtimeWithOverrides,
  runtimeWithStandIns,
  sectionsOf,
  ticketsWith,
} from "../runtime-settings.js";
import { budgetsWithOverrides } from "../spend.js";
import { firstSharedFor } from "../env.js";
import { drizzleReplyStore } from "../replies-aws.js";
import { ticketSourceFor } from "../tickets.js";
import { BATCH_TIMEOUT_MS } from "./batch-timeout.js";
import { Docker, socketTransport } from "./docker.js";
import { DEAD_QUEUE, JOBS_QUEUE, createRunner } from "./runner.js";
import { cleanUpStopped, dockerBatchRunner, killSandboxes, STOPPED_HOLD_MS } from "./sandbox.js";
import { fileCredentialSecrets, readSecretFile } from "./secrets.js";
import { consumeConversations, every, queueSender, sweep } from "./services.js";
import { checkEgressHosts, readLocalSettings } from "./settings.js";

/**
 * The docker compose runner (NIC-843): one long-running process that does what the dispatcher
 * Lambda, the review state machine, the control and sandbox tasks, the conversation Lambda and
 * the scheduled Lambdas do on AWS, over Postgres and the Docker socket. Several may run against
 * one database (NIC-1056): each beats in `local_runners`, cleans up only after runners whose
 * heartbeat is stale, and runs each scheduled job only while it holds that job's advisory lock.
 */

const CONVERSATION_QUEUE = "conversation";
const GITHUB_TIMEOUT_MS = 30_000;
const TICK_MS = 1_000;
/** How often a runner beats. LGTMOOSE_RUNNER_STALE_SECONDS must be well above it. */
const HEARTBEAT_MS = 10_000;
/** How often a runner looks for runners that stopped, to fail their runs. */
const RECOVER_MS = 60_000;
/**
 * How long a runner told to stop waits for its work to end, and then to delete its row. Together
 * within the 10 s Docker gives a container before it kills it.
 */
const STOP_MS = 8_000;
const LEAVE_MS = 1_000;

/** How soon a scheduled job that failed is run again, and how often that's looked for. */
const JOB_RETRY_MS = 5 * 60_000;
/**
 * How long a learnings sync starts work for. Its lock goes when its database connection drops
 * (NIC-2548), and a retry can then start while it still runs: two at once could push the same
 * branch and close each other's pull request. So it's normally done before that.
 */
const LEARNINGS_SYNC_BUDGET_MS = JOB_RETRY_MS - 60_000;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/**
 * The longest a sandbox container runs before it's killed: the model's limit, the harness's own
 * setup limit, which comes before the model's starts, and 10 minutes for the rest, as on AWS.
 */
const SANDBOX_TIMEOUT_MS = BATCH_TIMEOUT_MS + HARNESS_SETUP_TIMEOUT_MS + 10 * 60_000;

const appSecretSchema = z.object({
  appId: z.coerce.number().int().positive(),
  privateKey: z.string().min(1),
});

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") throw new Error(`${name} must be set.`);
  return value;
}

function whole(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number from ${min} to ${max}.`);
  }
  return value;
}

async function main(): Promise<void> {
  const databaseUrl = required("DATABASE_URL");
  const secretsDir = process.env.LGTMOOSE_SECRETS_DIR?.trim() || "/run/lgtmoose/secrets";
  const settings = await readLocalSettings(
    process.env.LGTMOOSE_CONFIG?.trim() || "/config/lgtmoose.config.json",
  );
  const { config } = settings;
  checkEgressHosts(config, process.env.LGTMOOSE_EGRESS_HOSTS);

  // The schema first, then the gateway's login, which can only add jobs.
  await runMigrations({ connectionString: databaseUrl, migrationsFolder: MIGRATIONS_FOLDER });
  // And the dashboard's, which reads reviews and changes only sessions and learnings' status.
  const gatewayPassword = process.env.LGTMOOSE_GATEWAY_DB_PASSWORD?.trim();
  const dashboardPassword = process.env.LGTMOOSE_DASHBOARD_DB_PASSWORD?.trim();
  {
    const client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      // Runners starting together would race on `create role`: one at a time.
      await client.query("select pg_advisory_lock(hashtextextended('lgtmoose:roles', 0))");
      if (gatewayPassword !== undefined && gatewayPassword !== "") {
        await ensureGatewayRole(client, gatewayPassword);
      }
      if (dashboardPassword !== undefined && dashboardPassword !== "") {
        await ensureDashboardRole(client, dashboardPassword, { reportKey: FEEDBACK_REPORT_KEY });
      }
    } finally {
      await client.end();
    }
  }
  const staleMs = whole("LGTMOOSE_RUNNER_STALE_SECONDS", 120, 45, 3600) * 1000;

  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  onDroppedConnection(pool, (error) =>
    log("database connection dropped", { error: error.message }),
  );
  const db = drizzle({ client: pool });
  const store = postgresArtifactStore(db);
  const executions = postgresExecutions(db);
  const runners = postgresRunners(db);
  const jobs = new PostgresQueue(db, JOBS_QUEUE);
  const dead = new PostgresQueue(db, DEAD_QUEUE);
  const conversations = new PostgresQueue(db, CONVERSATION_QUEUE);

  const secret = async (name: string) => {
    const value = await readSecretFile(secretsDir, name);
    if (value === undefined) throw new Error(`No ${name} in the secrets directory.`);
    return value;
  };
  const app = appSecretSchema.parse(JSON.parse(await secret(SECRET_NAMES.githubApp)));
  const embedder = await embedderFor(settings.embeddings, {
    bedrock: () => {
      throw new Error("Bedrock embeddings need AWS.");
    },
    secret,
  });
  // People's own tokens (NIC-1230) in a subdirectory of their own, which the dashboard shares for
  // its token form (NIC-1231): `<secrets dir>/person` unless set.
  const personDir = process.env.LGTMOOSE_PERSON_SECRETS_DIR?.trim() || join(secretsDir, "person");
  // Runtime settings (NIC-1408): the file's with the overrides on top, read as each execution,
  // dispatch, conversation batch and scheduled run starts, so a change applies to the next one.
  // The providers by id, and always an `access` section (`composeRuntimeSource`).
  const source = composeRuntimeSource(config);
  const runtime = async (reads: readonly string[]) =>
    runtimeWithOverrides(sectionsOf(source, reads), await readSettingOverrides(db));
  // The compose runner has one tenant, so an override caps the deployment.
  const budgetsOf = (values: RuntimeConfig) => budgetsWithOverrides(values.budgets, {}, false);
  const controlFor = (values: RuntimeConfig) => {
    const tickets = ticketSourceFor(ticketsWith(settings.tickets, values), secret);
    return {
      ...controlDepsFor({
        app,
        db,
        store,
        // Prepare and post report back to Step Functions only on AWS.
        tokens: { succeed: async () => undefined, fail: async () => undefined },
        shadow: values.shadow,
        fullBeforeApproval: values.fullBeforeApproval,
        embedder,
        ...(tickets === undefined ? {} : { tickets }),
        maxPendingLearnings: values.learnings.maxPendingPerAuthor,
        bootstrapMaxCostUsd: config.learnings.bootstrapMaxCostUsd,
        repeatThreshold: values.learnings.repeatThreshold,
        budgets: budgetsOf(values),
        commandAliases: values.commandAliases,
        firstShared: firstSharedFor(config),
        providers: values.providers,
      }),
      // The access gate: whether a person's secret file is there, never its value.
      authorCredentials: composeAuthorCredentials(personDir),
    };
  };
  // For what doesn't start an execution, such as failing one a stopped runner left.
  const control = controlFor(runtimeWithOverrides(source, {}));
  const reviewSettings = (values: RuntimeConfig) => ({
    model: settings.reviewerModel,
    providers: batchProviders(values.providers),
    batchTimeoutMs: BATCH_TIMEOUT_MS,
    maxReplyJudgements: values.maxReplyJudgements,
    maxExplanations: values.maxExplanations,
    chain: chainWith(config, values),
    // The planner writes scenarios only for a repository verify runs may run (NIC-1356).
    ...verifyRunsProp(verifyRunsPolicy(config)),
  });

  const docker = new Docker(
    socketTransport(process.env.DOCKER_SOCKET?.trim() || "/var/run/docker.sock"),
  );
  const network = process.env.LGTMOOSE_SANDBOX_NETWORK?.trim() || "lgtmoose-sandbox";
  if (!(await docker.networkExists(network))) {
    throw new Error(
      `The sandbox network ${network} doesn't exist: start the runner with docker compose.`,
    );
  }
  const stopping = new AbortController();
  /** `wait`, cut short once this runner is told to stop. */
  const waitUnlessStopping = async (ms: number) => {
    await setTimeoutPromise(ms, undefined, { signal: stopping.signal }).catch(() => undefined);
  };
  const owner = `runner-${randomUUID()}`;
  const host = hostname();
  await runners.register(owner, host);

  const secrets = fileCredentialSecrets(secretsDir, { personDir });
  const personal = personalProvidersOf(config);
  const runBatch = dockerBatchRunner({
    docker,
    store,
    secrets,
    providers: settings.providers,
    verifierProviders: settings.verifierProviders,
    image: required("LGTMOOSE_SANDBOX_IMAGE"),
    network,
    runnerId: owner,
    proxyUrl: process.env.LGTMOOSE_PROXY_URL?.trim() || "http://egress-proxy:3128",
    timeoutMs: SANDBOX_TIMEOUT_MS,
    memoryBytes: whole("LGTMOOSE_SANDBOX_MEMORY_MB", 4096, 512, 65_536) * 1024 * 1024,
    cpus: whole("LGTMOOSE_SANDBOX_CPUS", 2, 0.5, 64),
    leaseWaitMs: 3 * 60 * 60_000,
    // PR authors' own tokens (NIC-1230), from the secrets directory, as on AWS.
    ...(personal === undefined
      ? {}
      : {
          personal: {
            providers: settings.personalProviders,
            verifierProviders: settings.personalVerifierProviders,
            leaseWaitMs: 5 * 60_000,
          },
        }),
    stopping: stopping.signal,
    sleep: waitUnlessStopping,
    log,
    holdsSlots: (arn) => executions.holdsSlots(arn, STOPPED_HOLD_MS),
    broker: {
      ...(personal === undefined
        ? {}
        : {
            personal: {
              providers: personal,
              problem: (userId: number, providerId: string, reason: string) =>
                log("personal credential problem", { audit: true, userId, providerId, reason }),
              // No KMS here: a fresh AES key per lease, which the runner gives the container.
              seal: sealWithFreshKey,
            },
          }),
      store,
      executionRunning: async (arn) => (await executions.status(arn)) === "RUNNING",
      // Longer than a sandbox may run, as `LEASE_TTL` on AWS.
      leaseTtlMs: SANDBOX_TIMEOUT_MS + 10 * 60_000,
      now: Date.now,
      newToken: () => randomBytes(16).toString("hex"),
      random: Math.random,
      audit: (event, fields) => log(event, { audit: true, ...fields }),
      problem: reportProblem,
    },
  });
  const sender = queueSender(jobs);
  const runner = createRunner({
    jobs,
    dead,
    executions,
    dispatchStore: drizzleDispatchStore(db),
    checksWaits: drizzleChecksWaits(db),
    installations: drizzleInstallationStore(db),
    conversation: queueSender(conversations),
    pushDebounceSeconds: async () =>
      runtimeWithStandIns(
        sectionsOf(source, RUNTIME_READS.dispatch),
        await readSettingOverrides(db),
      ).reviewDebounceSeconds,
    workflow: {
      control,
      async forExecution() {
        const values = await runtime(RUNTIME_READS.control);
        return { control: controlFor(values), settings: reviewSettings(values) };
      },
      runBatch,
      settings: reviewSettings(runtimeWithOverrides(source, {})),
      maxConcurrency: config.maxConcurrency,
      runnerAlive: async (id) => (await runners.live(staleMs)).has(id),
      attempts: 3,
      stopping: stopping.signal,
      sleep: wait,
    },
    owner,
    staleMs,
    maxExecutions: whole("LGTMOOSE_MAX_EXECUTIONS", 2, 1, 32),
    log,
  });

  // What the conversation Lambda does on AWS.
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
  const conversationDeps = (values: RuntimeConfig) => {
    const { outcomes } = controlFor(values);
    return {
      async github(installationId: number) {
        const token = installationTokenProvider({
          ...app,
          installationId,
          timeoutMs: GITHUB_TIMEOUT_MS,
        });
        return githubConversation(
          new GitHubClient({ token, timeoutMs: GITHUB_TIMEOUT_MS }),
          slug,
          log,
          app.appId,
        );
      },
      store: drizzleConversationStore(db),
      // `decline` answers a verify finding as the dashboard does (NIC-1397).
      answers: {
        store: drizzleDashboardStore(db, { live: !values.shadow }),
        log,
        now: () => new Date(),
      },
      learnings: drizzleLearningStore(db),
      maxPendingLearnings: values.learnings.maxPendingPerAuthor,
      // An `ignore` may complete a repeated rejection (NIC-1081).
      ...(outcomes === undefined ? {} : { outcomes }),
      replies: drizzleReplyStore(db),
      maxExplanations: values.maxExplanations,
      commandAliases: values.commandAliases,
      commandHint: values.commandHint,
      // `verify-plan` posts a head's stored plan (NIC-1284).
      storedPlan: (key: string) => store.getText(key),
      // Verify runs (NIC-1319): only when the deployment turned them on.
      ...verifyRunsProp(verifyRunsPolicy(config)),
      queue: sender,
      shadow: values.shadow,
      // Named-check overrides (NIC-1241).
      namedChecks: drizzleNamedCheckStore(db),
      log,
    };
  };

  // The scheduled Lambdas.
  const credentialsAgain = reconcileCredentials(config, composeAuthorCredentials(personDir));
  const reconcileDeps = (values: RuntimeConfig) => ({
    github: githubReconcile(app, { timeoutMs: GITHUB_TIMEOUT_MS }),
    store: drizzleReconcileStore(db),
    queue: {
      send: (
        job: Parameters<typeof sender.sendWith>[0],
        options: { groupId: string; dedupeId: string },
      ) => sender.sendWith(job, options),
    },
    allowedOrgs: config.allowedOrgs,
    autoReviewBots: config.autoReviewBots,
    shadow: values.shadow,
    lookbackMs: values.reconcileLookbackHours * 3_600_000,
    fullBeforeApproval: values.fullBeforeApproval,
    log,
    // The access gate: PRs turned away for credentials, queued again once they're stored.
    ...(credentialsAgain === undefined ? {} : { credentials: credentialsAgain }),
    // Bootstraps from review history (NIC-1080), asked for on the dashboard, run as executions
    // of the runner's workflow like reviews.
    bootstraps: {
      store: drizzleBootstrapStore(db),
      async startExecution(name: string, input: unknown) {
        await executions.start(name, input);
        return executions.arnOf(name);
      },
      maxCostUsd: config.learnings.bootstrapMaxCostUsd,
      // Only personal providers: nothing to run a bootstrap's batches on.
      ...bootstrapRefusalFor(config),
    },
  });
  const reconcileOnce = async () => {
    // A section with an invalid override is skipped, as on AWS, and the run fails once the rest is
    // done (NIC-2487). Logged by name, never the value.
    const {
      runtime: values,
      invalid,
      sections,
    } = reconcileRuntime(
      sectionsOf(source, RUNTIME_READS.reconcile),
      sectionsOf(source, RUNTIME_READS.control),
      await readSettingOverrides(db),
    );
    if (sections.length > 0) {
      log("reconcile: runtime settings invalid, what needs them is skipped", {
        tenantId: DEFAULT_TENANT_ID,
        sections,
      });
    }
    const { outcomes } = controlFor(values);
    const { budgets, tenantBounds, multiTenant } = budgetsOf(values);
    const deps = withoutInvalid(
      {
        ...reconcileDeps(values),
        learnings: drizzleLearningStore(db),
        feedback: {
          store: drizzleFeedbackStore(db),
          github: githubFeedback(app, { timeoutMs: GITHUB_TIMEOUT_MS }),
          putReport: (key, body) => store.putText(key, body),
          log,
          maxComments: values.feedback.maxCommentsPerRun,
          threshold: values.feedback.acceptanceThreshold,
          minSamples: values.feedback.minSamples,
          // A comment newly 👎'd may complete a repeated rejection (NIC-1081).
          onRejected: (comment) =>
            outcomes?.rejected(comment.installationId, comment.repo, [
              { findingId: comment.findingId },
            ]) ?? Promise.resolve(),
        },
        // Findings declined from the CLI or the dashboard (NIC-1140): outcome learning.
        ...(outcomes === undefined
          ? {}
          : {
              answers: {
                store: drizzleAnswerLearningStore(db),
                rejected: (installationId, repo, rejected) =>
                  outcomes.rejectedResults?.(installationId, repo, rejected) ??
                  outcomes.rejected(installationId, repo, rejected),
                log,
              },
            }),
        // Spend caps (NIC-1079): settle runs post never reached, from their batches' outputs.
        spend: {
          store: postgresSpend(db),
          budgets,
          providers: values.providers,
          multiTenant,
          tenantBudgets: () => getTenantBudgetConfig(db, DEFAULT_TENANT_ID, tenantBounds),
          firstShared: firstSharedFor(config),
          manifests: true,
        },
        runOutputs: store,
      },
      invalid,
      sections,
    );
    const counts = await runReconcilePass(deps);
    if (sections.length > 0) counts.errors += 1;
    process.stdout.write(`${metricsLine(counts, new Date())}\n`);
    if (sections.length > 0) {
      throw new Error(`The runtime settings are invalid: ${sections.join(", ")}`);
    }
  };
  // The learnings sync PR (NIC-838), run daily as on AWS.
  const learningsSync = async () => {
    const values = await runtime(RUNTIME_READS.learningsSync);
    return {
      github: githubLearningsSync(app, { timeoutMs: GITHUB_TIMEOUT_MS, log }),
      store: drizzleLearningSyncStore(db),
      learnings: drizzleLearningStore(db),
      allowedOrgs: config.allowedOrgs,
      commandAliases: values.commandAliases,
      shadow: values.shadow,
      budgetMs: LEARNINGS_SYNC_BUDGET_MS,
      log,
    };
  };
  // The runner holds every provider's key already, so it checks API-key models too (NIC-1121).
  const modelChecks = planModelChecks(config).checks;
  // Compose refuses Bedrock providers (`localSettings`), so there's never a Bedrock model here.
  const health = () =>
    healthCheck({
      credentials: () =>
        checkCredentials({
          secrets,
          credentials: Object.fromEntries(
            settings.providers.flatMap((provider) =>
              provider.credential === undefined
                ? []
                : [[provider.id, { ...provider.credential, auth: provider.auth }]],
            ),
          ),
          now: Date.now,
          problem: reportProblem,
        }),
      checks: () => modelChecks,
      region: config.region,
      bedrock: () => Promise.reject(new Error("docker compose has no Bedrock providers")),
      api: {
        get: fetchStatus,
        key: async (providerId) => {
          const secretId = settings.providers.find((p) => p.id === providerId)?.credential
            ?.secretId;
          return secretId === undefined ? undefined : secrets.read(secretId);
        },
      },
      report: reportModel,
      log,
    });

  /** Ends what runners that have stopped left: their executions, and their sandboxes. */
  const cleanUp = async () =>
    cleanUpStopped({ docker, store, log }, owner, await runners.live(staleMs), () =>
      runner.recover(),
    );
  await cleanUp();
  log("runner started", {
    owner,
    host,
    providers: settings.providers.map((provider) => provider.id),
  });

  /**
   * A scheduled job, run by one runner at a time and about once per interval between them all:
   * each runner's timer fires every `intervalMs`, and the job runs only where the lock is free
   * and it hasn't run for half an interval. One that fails is run again within minutes
   * (`retryExclusive`), unless its own next turn comes within the hour anyway.
   */
  const scheduled = (
    name: string,
    intervalMs: number,
    task: () => Promise<unknown>,
    firstAfterMs: number,
  ) => [
    every(
      name,
      intervalMs,
      () => runExclusive(pool, name, intervalMs / 2, task),
      log,
      firstAfterMs,
    ),
    ...(intervalMs <= 3_600_000
      ? []
      : [
          every(
            `${name} retry`,
            JOB_RETRY_MS,
            () => retryExclusive(pool, name, intervalMs, JOB_RETRY_MS, task),
            log,
          ),
        ]),
  ];
  const stops = [
    every("heartbeat", HEARTBEAT_MS, () => runners.heartbeat(owner, host), log),
    every(
      "recovery",
      RECOVER_MS,
      async () => {
        await cleanUp();
        await runners.pruneStale(staleMs);
      },
      log,
    ),
    ...scheduled("reconcile", config.reconcileIntervalMinutes * 60_000, reconcileOnce, 60_000),
    ...scheduled("credential health", 6 * 3_600_000, health, 30_000),
    // Daily, as on AWS: a repository with the sync on is checked every 30 days (`SYNC_INTERVAL_MS`).
    ...scheduled(
      "learnings sync",
      24 * 3_600_000,
      async () => {
        // It logs its own errors and goes on: what failed is tried again.
        const { errors } = await syncLearnings(await learningsSync());
        if (errors > 0) throw new Error(`${errors} of its steps failed`);
      },
      10 * 60_000,
    ),
    ...scheduled(
      "retention sweep",
      24 * 3_600_000,
      async () =>
        log(
          "swept",
          await sweep({ artifacts: store, executions, queues: [jobs, dead, conversations] }),
        ),
      5 * 60_000,
    ),
  ];

  const stop = (signal: string) => {
    if (stopping.signal.aborted) return;
    log("stopping", { signal });
    stopping.abort();
  };
  process.once("SIGTERM", () => stop("SIGTERM"));
  process.once("SIGINT", () => stop("SIGINT"));

  const work = async () => {
    while (!stopping.signal.aborted) {
      try {
        await runner.tick();
        if (stopping.signal.aborted) return;
        await consumeConversations({ queue: conversations, dead, log }, async (records) => {
          const values = runtimeWithStandIns(
            sectionsOf(source, RUNTIME_READS.conversation),
            await readSettingOverrides(db),
          );
          return conversationBatch(conversationDeps(values), records);
        });
      } catch (error) {
        log("tick failed", { error: error instanceof Error ? error.message : String(error) });
      }
      await waitUnlessStopping(TICK_MS);
    }
  };
  const working = work();
  if (!stopping.signal.aborted) await once(stopping.signal, "abort");

  // Its reviews end here, except a post that has begun, which may finish. Again and again: a
  // sandbox may have been about to start.
  every("stopping sandboxes", 250, () => killSandboxes(docker, owner), log, 0);
  const ended = Promise.all([working, ...stops.map((stopTask) => stopTask())])
    .then(() => runner.idle())
    .then(() => true);
  const clean = await Promise.race([ended, wait(STOP_MS).then(() => false)]);
  // Without its row, another runner or the next start ends at once what's left (`recover`).
  const left = runners.remove(owner).catch((error: unknown) => {
    log("runner not removed", { error: error instanceof Error ? error.message : String(error) });
  });
  await Promise.race([left, wait(LEAVE_MS)]);
  log("stopped", { clean, executions: runner.running });
  // What's still at work, such as a reconcile, would keep the process alive.
  process.exit(0);
}

printUncaughtErrors();
main().catch((error: unknown) => {
  process.stderr.write(
    `${withoutQueryParams(error instanceof Error ? error.message : String(error))}\n`,
  );
  process.exitCode = 1;
});
