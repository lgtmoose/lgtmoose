import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ArnFormat,
  CfnOutput,
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import {
  Alarm,
  type CfnAlarm,
  ComparisonOperator,
  MathExpression,
  Metric,
  TreatMissingData,
} from "aws-cdk-lib/aws-cloudwatch";
import type { ISecurityGroup, IVpc, SubnetSelection } from "aws-cdk-lib/aws-ec2";
import {
  Capability,
  Cluster,
  CpuArchitecture,
  FargateTaskDefinition,
  LinuxParameters,
  type ContainerImage,
  LogDrivers,
  OperatingSystemFamily,
  Secret as EcsSecret,
  type ContainerDefinition,
} from "aws-cdk-lib/aws-ecs";
import { Effect, Policy, PolicyStatement, Role, type IGrantable } from "aws-cdk-lib/aws-iam";
import { Key, type IKey } from "aws-cdk-lib/aws-kms";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { Schedule, ScheduleExpression } from "aws-cdk-lib/aws-scheduler";
import { LambdaInvoke } from "aws-cdk-lib/aws-scheduler-targets";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import type { IBucket } from "aws-cdk-lib/aws-s3";
import { Secret, type ISecret } from "aws-cdk-lib/aws-secretsmanager";
import { Queue, QueueEncryption, type IQueue } from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import {
  credentialConcurrency,
  BOOTSTRAP_REQUEST_PREFIX,
  PERSON_SECRET_PREFIX,
  FEEDBACK_REPORT_KEY,
  VERIFY_PLAN_KEY_PATTERN,
  CLI_COMMAND,
  modelFor,
  chainConfigEnv,
  cloudAuthRefusal,
  effortEnv,
  personalChainForRole,
  personalChainOf,
  personalProviders,
  planModelChecks,
  providerModelEnv,
  RUNTIME_PROVIDERS_ENV,
  SECRET_NAMES,
  STACK_OUTPUTS,
  VERIFY_AFTER_REVIEW_ENV,
  VERIFY_IMAGES_ENV,
  VERIFY_RUNS_ENV,
  verifyRunsEnv,
  type ChainConfig,
  type DeployConfig,
  type RuntimeProvider,
  type VerifyRunsPolicy,
} from "@lgtmoose/config";
import { HANDOFF_PREFIX, PERSON_REFRESH_PREFIX, TENANT_PREFIX } from "@lgtmoose/pipeline";
import { ORIGIN_PARAMETER_NAME } from "./dashboard-stack.js";
import { resolveLogRetention } from "./data-stack.js";
import { autoReviewBotsEnv } from "./api-stack.js";
import { checkEnvironmentSize, lgtmooseFunction, type LambdaEntry } from "./lambda.js";
import type { Profile } from "./network-stack.js";
import { bedrockProfiles, bedrockStatements, modelCheckStatements } from "./bedrock.js";
import {
  BATCH_TIMEOUT,
  byoHandoffContextCondition,
  handoffContextCondition,
  RUN_PREFIX,
  ReviewWorkflow,
  type PersonalReviewProvider,
  type ReviewProvider,
} from "./review-workflow.js";
import {
  TENANT_PRINCIPAL_TAG,
  tenantAssumeRoleStatement,
  tenantAssumedPrincipal,
  tenantKmsStatement,
  tenantS3ListStatement,
  tenantS3ObjectStatement,
} from "./tenant-iam.js";
import { VerifyRunTasks } from "./verify-run-tasks.js";
import { VerifySetupTasks } from "./verify-setup-tasks.js";
import { VerifyWorkflow } from "./verify-workflow.js";
import { partialArnHidesName, secretArnPattern, secretId } from "./secret-ref.js";
import { taskImage } from "./images.js";
import { sandboxBuildArgs } from "./sandbox-image.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Where the control image installs the RDS global bundle. The task passes this file only to
 * the Postgres client. It is not added to Node's trust store.
 */
export const DATABASE_CA_FILE = "/etc/ssl/rds-global-bundle.pem";
const DISPATCH_HANDLER = join(REPO_ROOT, "apps/control/src/dispatch-lambda.ts");
const CREDENTIAL_HEALTH_HANDLER = join(REPO_ROOT, "apps/control/src/credential-health-lambda.ts");
const RECONCILE_HANDLER = join(REPO_ROOT, "apps/control/src/reconcile-lambda.ts");
const QUEUE_REFRESH_HANDLER = join(REPO_ROOT, "apps/control/src/queue-refresh-lambda.ts");
const LEARNINGS_SYNC_HANDLER = join(REPO_ROOT, "apps/control/src/learnings-sync-lambda.ts");
const CONVERSATION_HANDLER = join(REPO_ROOT, "apps/control/src/conversation-lambda.ts");

/** The conversation Lambda's limit per batch: a few GitHub calls per command. */
export const CONVERSATION_TIMEOUT = Duration.seconds(60);

/** Conversation Lambdas at once: each holds a database connection, like the dispatcher. */
export const CONVERSATION_CONCURRENCY = 2;

/** How often stored credentials are checked, and the period their alarms look at. */
export const CREDENTIAL_CHECK_INTERVAL = Duration.hours(6);

/** The reconciler's limit per run: listing every open PR of every installation. */
export const RECONCILE_TIMEOUT = Duration.minutes(10);

/** How many intervals in a row without a clean reconciler run raise its alarm. */
const RECONCILE_ALARM_INTERVALS = 3;
/** CloudWatch's longest alarm warm-up, in minutes. */
const MAX_WARM_UP_MINUTES = 2880;

/**
 * The dispatcher's limit per job. It's well under the job queue's visibility timeout (five
 * minutes), as Lambda wants for a queue source, so a slow job isn't delivered twice.
 */
export const DISPATCH_TIMEOUT = Duration.seconds(45);
/** Dispatcher instances at once. Jobs are small; more PRs at once only wait a little. */
export const DISPATCH_CONCURRENCY = 5;

/** Where tasks may write: the root filesystem is read-only. */
const WRITABLE_MOUNTS = { work: "/work", tmp: "/tmp" } as const;

/**
 * Hosts sandbox tasks reach directly, not through the proxy: loopback, the ECS credential and
 * metadata endpoints, and the AWS services that have VPC endpoints in the sandbox subnets.
 * Everything else, model APIs and Bedrock included, goes through the proxy.
 */
function noProxy(region: string): string {
  return [
    "localhost",
    "127.0.0.1",
    "::1",
    "169.254.170.2",
    "169.254.169.254",
    `s3.${region}.amazonaws.com`,
    `.s3.${region}.amazonaws.com`,
    `secretsmanager.${region}.amazonaws.com`,
    `logs.${region}.amazonaws.com`,
  ].join(",");
}

export interface WorkflowStackProps extends StackProps {
  profile: Profile;
  providers: DeployConfig["providers"];
  /**
   * The provider that reviews the batches; it must be one of `providers`. Unset only with no
   * shared provider: then batches run on their author's personal providers alone.
   */
  reviewerProviderId?: string;
  /**
   * The provider the verifier starts on (`roles.verifier`). Unset: the reviewer. It must be
   * one of `providers`.
   */
  verifierProviderId?: string;
  /** The reviewer's model; empty for the harness's default. */
  reviewerModel: string;
  /** Sandbox tasks per review at once. */
  maxConcurrency: number;
  /**
   * How long batches after the first wait, so they can read its prompt cache: the deploy file's,
   * which the control task overrides from the runtime settings (NIC-1470).
   */
  batchStaggerSeconds: number;
  /** Record reviews instead of posting them to GitHub. */
  shadow: boolean;
  vpc: IVpc;
  /** Where control tasks run: the app subnets, with egress. */
  controlSubnets: SubnetSelection;
  controlSecurityGroup: ISecurityGroup;
  /** Where sandbox tasks run: isolated subnets whose only way out is the proxy. */
  sandboxSubnets: SubnetSelection;
  sandboxSecurityGroup: ISecurityGroup;
  /** The egress proxy, as sandbox tasks reach it (`proxyUrl` of the proxy stack). */
  proxyUrl: string;
  artifactBucket: IBucket;
  /**
   * The database's generated secret. It holds the host and port too, so the endpoint isn't
   * passed separately: a cross-stack reference to it would block replacing the database.
   */
  databaseSecret: ISecret;
  databaseName: string;
  githubAppSecret: ISecret;
  /** Provider id → its credential secret, for providers that have one (not Bedrock). */
  providerSecrets: ReadonlyMap<string, ISecret>;
  /** The gateway's FIFO job queue, which the dispatcher consumes. */
  jobQueue: IQueue;
  /** The job queue's dead-letter queue, where the dispatcher puts messages that aren't jobs. */
  deadLetterQueue: IQueue;
  /** GitHub orgs or users whose repositories may be reviewed (the reconciler checks these). */
  allowedOrgs: readonly string[];
  /** The deploy config's `autoReviewBots`: bots whose PRs the reconciler looks after too. */
  autoReviewBots?: readonly string[];
  /** Minutes between reconciler runs. */
  reconcileIntervalMinutes: number;
  /** Hours back the reconciler queues reviews for. */
  reconcileLookbackHours: number;
  /** Feedback signals (NIC-841), read by the reconciler. Defaults when left out. */
  feedback?: { acceptanceThreshold: number; minSamples: number; maxCommentsPerRun: number };
  /** The most replies the reply judge reads per run (`maxReplyJudgements`). Left out: 10. */
  maxReplyJudgements?: number;
  /** The most `explain`s the explainer answers per PR per run (`maxExplanations`). Left out: 5. */
  maxExplanations?: number;
  /** When a large PR needs a full review before approval (`fullBeforeApproval`). Left out: always. */
  fullBeforeApproval?: string;
  /** Other handles `@`-commands may use besides the App's own (`commandAliases`). Left out: none. */
  commandAliases?: readonly string[];
  /** Whether a wrong-handle comment gets the one-time hint (`commandHint`). Left out: on. */
  commandHint?: boolean;
  /**
   * The verify-run policy (`verify`, NIC-1319), for `@lgtmoose verify`. Left out: verify runs
   * are off, and the conversation Lambda's environment is as it was before them. With the
   * runner, the control task may read verify environments, for prepare (NIC-1398).
   */
  verifyRuns?: VerifyRunsPolicy;
  /**
   * The verify runner (NIC-1321): its own security group, the verify egress proxy's URL when
   * `verify.hosts` lists any, and `verify.images`, one run task each (NIC-1358). Given only with
   * verify runs on. Left out: no run task.
   */
  verifyRunner?: {
    securityGroup: ISecurityGroup;
    proxyUrl?: string;
    images: readonly { name: string; ref: string }[];
    /**
     * The setup tasks' own security group and the verify setup proxy's URL (NIC-1382): one setup
     * task per base image.
     */
    setup: { securityGroup: ISecurityGroup; proxyUrl: string };
  };
  /** How long a push's review waits for the next push (`reviewDebounceSeconds`). Left out: 60. */
  reviewDebounceSeconds?: number;
  /**
   * Spend caps and prices (`budgets`, NIC-1079), passed to the control task as JSON. With a
   * monthly cap, CloudWatch alarms at 50%, 80% and 100% of it. Left out: no caps.
   */
  budgets?: DeployConfig["budgets"];
  /**
   * How the control task ranks learnings (`learnings.embeddings`): none (keywords), Bedrock in
   * this account, or OpenAI with the key in `SECRET_NAMES.openAiEmbeddings`. Left out: none.
   */
  embeddings?: DeployConfig["learnings"]["embeddings"];
  /** `learnings.maxPendingPerAuthor`: the most pending learnings one author may have. */
  maxPendingLearnings?: number;
  /** `learnings.bootstrapMaxCostUsd`: the cost cap of one bootstrap from review history. */
  bootstrapMaxCostUsd?: number;
  /** `learnings.repeatThreshold` (NIC-1081): rejections on how many PRs make a learning. */
  repeatThreshold?: number;
  /**
   * Ticket coverage (`tickets`): the control task reads linked tickets with the key in
   * `SECRET_NAMES.linearTickets`. Left out: off. Sandbox tasks never get the key.
   */
  tickets?: DeployConfig["tickets"];
  /**
   * Build the sandbox image with the Grok Build CLI even though its checksum isn't recorded
   * (`sandboxBuildArgs`). Off by default.
   */
  allowUnverifiedGrokBuild?: boolean;
  /** Where the control and sandbox images come from (`images` in the deploy config). */
  images?: DeployConfig["images"];
  /**
   * The config's providers, `personalCredentials`, `access` and `roles`, for PR authors' own
   * credentials (personal providers, NIC-1230). With any personal provider, a sandbox task
   * definition for each (no secret), and the broker's personal leases. Left out, or with no
   * personal provider: none of it. `providers` above are the shared ones only.
   */
  chain?: ChainConfig;
  /**
   * The providers' per-tier tuning (`runtimeProvidersOf`, NIC-1469), which the control task puts
   * in each batch input with the runtime settings on top. Left out: none, and each sandbox task
   * runs its task definition's model, effort and thinking caps.
   */
  runtimeProviders?: Record<string, RuntimeProvider>;
  /**
   * The dashboard is deployed: the credentials notice links its Contributors page, by the origin
   * in its SSM parameter (`ORIGIN_PARAMETER_NAME`), which the control task may read.
   */
  dashboard?: boolean;
  /**
   * Multi-tenant Cloud mode: creates a session-tagged ControlTenantRole for S3/KMS isolation and
   * scopes workflow Lambda S3/KMS grants under `tenants/*`. Default false.
   */
  multiTenant?: boolean;
  /** Customer-managed KMS key encrypting S3 artifacts when `multiTenant` is enabled. */
  artifactEncryptionKey?: IKey;
  /** Per-environment CloudWatch Logs retention in days (`7` lean / `30` standard & cloud by default). */
  logRetentionDays?: number;
  /** Override the repository root directory used when building control/sandbox/verify images from source. */
  repoRoot?: string;
  /** Override the dispatcher Lambda handler entry or prebuilt `Code` asset. */
  dispatchHandler?: LambdaEntry;
  /** Override the conversation Lambda handler entry or prebuilt `Code` asset. */
  conversationHandler?: LambdaEntry;
  /** Override the reconciler Lambda handler entry or prebuilt `Code` asset. */
  reconcileHandler?: LambdaEntry;
  /** Override the multi-tenant queue-refresh Lambda handler entry or prebuilt `Code` asset. */
  queueRefreshHandler?: LambdaEntry;
  /** Override the learnings-sync Lambda handler entry or prebuilt `Code` asset. */
  learningsSyncHandler?: LambdaEntry;
  /** Override the credential-health Lambda handler entry or prebuilt `Code` asset. */
  credentialHealthHandler?: LambdaEntry;
  /** Override the review workflow's presign Lambda handler entry or prebuilt `Code` asset. */
  presignHandler?: LambdaEntry;
  /** Override the review workflow's credential-broker Lambda handler entry or prebuilt `Code` asset. */
  brokerHandler?: LambdaEntry;
}

/**
 * What a Lambda prices spend by (`tierPrices`): the deploy file's prices, and the shared
 * providers' models (NIC-2449). Without the personal ones, whose runs cost the deployment
 * nothing: a function's variables have a 4 KB limit.
 */
function priceEnv(
  props: Pick<WorkflowStackProps, "budgets" | "runtimeProviders">,
): Record<string, string> {
  return {
    LGTMOOSE_BUDGETS: JSON.stringify(props.budgets ?? {}),
    ...(props.runtimeProviders === undefined
      ? {}
      : {
          [RUNTIME_PROVIDERS_ENV]: JSON.stringify(
            Object.fromEntries(
              Object.entries(props.runtimeProviders).filter(
                ([, provider]) => provider.credentials !== "personal",
              ),
            ),
          ),
        }),
  };
}

/**
 * The review workflow: an ECS cluster, the control task, one sandbox task per model provider,
 * the Step Functions state machine that runs them (`ReviewWorkflow`), and the dispatcher Lambda
 * that starts and supersedes its executions from the job queue.
 *
 * - The control task holds the GitHub App credentials and the database, and never runs a model.
 * - A sandbox task holds one provider's credential and no GitHub token. Its role has no S3
 *   access at all: one role is shared by every run, so it couldn't be limited to a run's own
 *   files. The workflow passes each task presigned URLs for its batch input and its output
 *   instead. It can call Bedrock when the provider uses it. One task definition per
 *   provider means a task can only ever see its own credential.
 *
 * Both run as a non-root user with a read-only root filesystem and writable volumes only at
 * /work and /tmp. Fargate mounts those volumes owned by root, so the task starts as root. Fargate
 * can drop capabilities and can only add SYS_PTRACE, so the task keeps SETUID, SETGID and SETPCAP
 * from Docker's defaults and drops the rest. The entrypoint uses them to open the volumes and
 * become uid 10001, then clears them and execs tini. The platform init stays off, because that
 * init would keep running as root. Networking is set when a task is started
 * (RunTask), so the workflow must start sandbox tasks in `sandboxSubnets` with the sandbox
 * security group and no public IP; the outputs give both.
 */
export class WorkflowStack extends Stack {
  readonly cluster: Cluster;
  readonly controlTaskDefinition: FargateTaskDefinition;
  /** Provider id → its sandbox task definition. */
  readonly sandboxTaskDefinitions: ReadonlyMap<string, FargateTaskDefinition>;
  /** Personal provider id → its sandbox task definition (NIC-1230). */
  readonly personalSandboxTaskDefinitions: ReadonlyMap<string, FargateTaskDefinition>;
  readonly reviewWorkflow: ReviewWorkflow;
  readonly dispatchFunction: LambdaFunction;
  /** Multi-tenant Cloud 4-lane priority-queue trigger SQS + 1-minute refresher Lambda (`NIC-1565`). */
  readonly queueRefreshTriggerQueue: Queue | undefined;
  readonly queueRefreshFunction: LambdaFunction | undefined;
  /** Provider id → the alarm on its credential's `CredentialProblem`. */
  readonly credentialAlarms: ReadonlyMap<string, Alarm>;
  /**
   * Provider id → the alarm on its pinned models' `ModelUnavailable` (NIC-1121). Like every
   * alarm in the app, it notifies the alarm topic when one is configured (`notifyAlarms`).
   */
  readonly modelAlarms: ReadonlyMap<string, Alarm>;
  /** CloudWatch alarms for Cloud commercial pool exhaustion, 429 failovers, and spend warnings (NIC-1563). */
  readonly commercialPoolAlarms: readonly Alarm[];
  /** Multi-tenant Cloud fair-scheduler p95 time-to-first-comment SLO alarm (`NIC-1060`). */
  readonly fairSchedulerAlarms: readonly Alarm[];
  /** Multi-tenant Cloud retention sweep missing-execution proof alarm (`NIC-1070`). */
  readonly retentionAlarms: readonly Alarm[];
  readonly reconcileFunction: LambdaFunction;
  /** Comment jobs the dispatcher forwards, for the conversation Lambda. */
  readonly conversationQueue: Queue;
  readonly conversationFunction: LambdaFunction;
  /** The verify run tasks (NIC-1358), one per base image, only with verify runs on. */
  readonly verifyRunTasks: VerifyRunTasks | undefined;
  /** The verify setup tasks (NIC-1382), one per base image, when verify runs are on. */
  readonly verifySetupTasks: VerifySetupTasks | undefined;
  /** The verify workflow (NIC-1357), which starts the runner: only with verify runs on. */
  readonly verifyWorkflow: VerifyWorkflow | undefined;

  constructor(scope: Construct, id: string, props: WorkflowStackProps) {
    super(scope, id, props);
    if (props.profile === "cloud") {
      for (const provider of props.providers) {
        const refusal = cloudAuthRefusal(provider);
        if (refusal !== undefined) {
          throw new Error(`Invalid cloud workflow provider "${provider.id}": ${refusal}`);
        }
      }
      if (
        props.chain !== undefined &&
        (personalProviders(props.chain).length > 0 ||
          props.chain.personalCredentials.claude ||
          props.chain.access !== undefined)
      ) {
        throw new Error("Cloud profile disallows personal providers and personal credentials.");
      }
    }
    const lean = props.profile === "lean";
    const retention = resolveLogRetention(
      props.logRetentionDays,
      lean ? RetentionDays.ONE_WEEK : RetentionDays.ONE_MONTH,
    );
    const embeddings = props.embeddings ?? { provider: "none" };
    // The personal providers, in the order a batch tries them (`personalChainOf`).
    const chainConfig = props.chain;
    const personalById = new Map(
      (chainConfig === undefined ? [] : personalProviders(chainConfig)).map((provider) => [
        provider.id,
        provider,
      ]),
    );
    const personal =
      chainConfig === undefined
        ? []
        : (personalChainOf(chainConfig)?.providers ?? []).flatMap((id) => {
            const provider = personalById.get(id);
            return provider === undefined ? [] : [provider];
          });
    const chainEnv =
      chainConfig === undefined || personal.length === 0 ? undefined : chainConfigEnv(chainConfig);

    this.cluster = new Cluster(this, "Cluster", { vpc: props.vpc });

    const repoRoot = props.repoRoot ?? REPO_ROOT;
    const images = props.images ?? { source: "build" };
    const controlImage = taskImage(images, "control", {
      directory: repoRoot,
      file: "apps/control/Dockerfile",
    });
    const sandboxImage = taskImage(images, "sandbox", {
      directory: repoRoot,
      file: "infra/sandbox/Dockerfile",
      buildArgs:
        images.source === "build"
          ? sandboxBuildArgs(
              [...props.providers, ...personal],
              props.allowUnverifiedGrokBuild ?? false,
            )
          : {},
    });

    const multiTenant = props.multiTenant === true;
    this.controlTaskDefinition = this.taskDefinition("Control", {
      cpu: 1024,
      memoryLimitMiB: 2048,
      // Clones of large repositories.
      ephemeralStorageGiB: 50,
    });
    const controlRole = this.controlTaskDefinition.taskRole;
    let controlTenantRole: Role | undefined;
    if (multiTenant) {
      controlTenantRole = new Role(this, "ControlTenantRole", {
        assumedBy: tenantAssumedPrincipal(controlRole),
        maxSessionDuration: Duration.hours(1),
        description: "Tenant-scoped S3 and KMS role assumed by the control task.",
      });
      controlTenantRole.addToPolicy(
        tenantS3ObjectStatement({
          bucket: props.artifactBucket,
          actions: ["s3:GetObject*", "s3:PutObject*", "s3:DeleteObject*", "s3:Abort*"],
          suffixPatterns: ["*"],
        }),
      );
      controlTenantRole.addToPolicy(
        tenantS3ObjectStatement({
          bucket: props.artifactBucket,
          actions: ["s3:*"],
          suffixPatterns: [`${HANDOFF_PREFIX}*`, `${PERSON_REFRESH_PREFIX}*`],
          effect: Effect.DENY,
        }),
      );
      controlTenantRole.addToPolicy(tenantS3ListStatement(props.artifactBucket, ["*"]));
      if (props.artifactEncryptionKey !== undefined) {
        controlTenantRole.addToPolicy(
          tenantKmsStatement({
            key: props.artifactEncryptionKey,
            actions: ["kms:Decrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
          }),
        );
      }
      controlRole.addToPrincipalPolicy(tenantAssumeRoleStatement(controlTenantRole.roleArn));
    }
    const controlContainer = this.container(this.controlTaskDefinition, "control", {
      image: controlImage,
      retention,
      environment: {
        ARTIFACT_BUCKET: props.artifactBucket.bucketName,
        ...(props.artifactEncryptionKey === undefined
          ? {}
          : { ARTIFACT_KMS_KEY_ID: props.artifactEncryptionKey.keyArn }),
        ...(controlTenantRole === undefined
          ? {}
          : { LGTMOOSE_TENANT_ROLE_ARN: controlTenantRole.roleArn }),
        ...(multiTenant ? { MULTI_TENANT: "true" } : {}),
        DATABASE_SECRET_ARN: props.databaseSecret.secretArn,
        DATABASE_NAME: props.databaseName,
        LGTMOOSE_DATABASE_CA_FILE: DATABASE_CA_FILE,
        GITHUB_APP_SECRET_ARN: secretId(props.githubAppSecret),
        LGTMOOSE_REVIEWER_MODEL: props.reviewerModel,
        LGTMOOSE_BATCH_TIMEOUT_MS: String(BATCH_TIMEOUT.toMilliseconds()),
        LGTMOOSE_SHADOW: String(props.shadow),
        LGTMOOSE_MAX_REPLY_JUDGEMENTS: String(props.maxReplyJudgements ?? 10),
        LGTMOOSE_MAX_EXPLANATIONS: String(props.maxExplanations ?? 5),
        LGTMOOSE_FULL_BEFORE_APPROVAL: props.fullBeforeApproval ?? "always",
        // A check run that says how to ask for a review names the handle (NIC-1119).
        LGTMOOSE_COMMAND_ALIASES: (props.commandAliases ?? []).join(","),
        // Prepare's output carries it (with its override) to the batches' wait (NIC-1470).
        LGTMOOSE_BATCH_STAGGER_SECONDS: String(props.batchStaggerSeconds),
        ...embeddingsEnvironment(embeddings),
        ...ticketsEnvironment(props.tickets),
        LGTMOOSE_MAX_PENDING_LEARNINGS: String(props.maxPendingLearnings ?? 5),
        LGTMOOSE_BOOTSTRAP_MAX_COST_USD: String(props.bootstrapMaxCostUsd ?? 5),
        LGTMOOSE_LEARNINGS_REPEAT_THRESHOLD: String(props.repeatThreshold ?? 2),
        LGTMOOSE_BUDGETS: JSON.stringify(props.budgets ?? {}),
        ...(props.runtimeProviders === undefined
          ? {}
          : { [RUNTIME_PROVIDERS_ENV]: JSON.stringify(props.runtimeProviders) }),
        // Name each eligible PR author for their own credentials (NIC-1230), and the access gate.
        ...(chainEnv === undefined ? {} : { LGTMOOSE_PERSONAL_PROVIDERS: chainEnv }),
        ...(props.dashboard === true
          ? { LGTMOOSE_DASHBOARD_ORIGIN_PARAMETER: ORIGIN_PARAMETER_NAME }
          : {}),
        // The planner writes scenarios only for a repository verify runs may run (NIC-1356):
        // the repositories, not the hosts, set only when they're on, so the task is as before
        // with them off.
        ...(props.verifyRuns === undefined
          ? {}
          : { [VERIFY_RUNS_ENV]: verifyRunsEnv({ repos: props.verifyRuns.repos, hosts: [] }) }),
      },
    });
    this.describePersonSecrets(controlRole, props);
    if (props.dashboard === true) {
      // The credentials notice's link: the dashboard's origin, nothing else in SSM.
      controlRole.addToPrincipalPolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["ssm:GetParameter"],
          resources: [
            this.formatArn({
              service: "ssm",
              resource: "parameter",
              resourceName: ORIGIN_PARAMETER_NAME.slice(1),
            }),
          ],
        }),
      );
    }
    props.githubAppSecret.grantRead(controlRole);
    props.databaseSecret.grantRead(controlRole);
    if (!multiTenant) {
      props.artifactBucket.grantReadWrite(controlRole);
      // The control task reads and writes the whole bucket, except PR authors' sealed tokens
      // (NIC-1230): only the broker writes those, and only a task's presigned URLs read them. Nor
      // their refreshed ChatGPT sign-ins, which a task writes and only the broker reads.
      controlRole.addToPrincipalPolicy(
        new PolicyStatement({
          effect: Effect.DENY,
          actions: ["s3:*"],
          resources: [
            props.artifactBucket.arnForObjects(`${HANDOFF_PREFIX}*`),
            props.artifactBucket.arnForObjects(`${PERSON_REFRESH_PREFIX}*`),
          ],
        }),
      );
    }
    // Learnings are ranked in the control task, never in the sandbox: only it may embed.
    if (embeddings.provider === "bedrock") {
      controlRole.addToPrincipalPolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["bedrock:InvokeModel"],
          resources: [
            `arn:${this.partition}:bedrock:${this.region}::foundation-model/${embeddings.model}`,
          ],
        }),
      );
    } else if (embeddings.provider === "openai") {
      Secret.fromSecretNameV2(this, "OpenAiEmbeddingsKey", SECRET_NAMES.openAiEmbeddings).grantRead(
        controlRole,
      );
    }
    // Linked tickets are read in the control task, never in the sandbox: only it gets the key.
    if (props.tickets?.provider === "linear") {
      Secret.fromSecretNameV2(this, "LinearTicketsKey", SECRET_NAMES.linearTickets).grantRead(
        controlRole,
      );
    }
    if (multiTenant) {
      controlRole.addToPrincipalPolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:GetSecretValue"],
          resources: [
            this.formatArn({
              service: "secretsmanager",
              resource: "secret",
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
              resourceName: "lgtmoose/cloud/tenants/*/tickets/*",
            }),
          ],
        }),
      );
      if (props.artifactEncryptionKey !== undefined) {
        controlRole.addToPrincipalPolicy(
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["kms:Decrypt"],
            resources: [props.artifactEncryptionKey.keyArn],
            conditions: { Null: { [`kms:EncryptionContext:${TENANT_PRINCIPAL_TAG}`]: "false" } },
          }),
        );
      }
    }
    // Post's review claim names the claiming task; a later attempt asks whether it still runs.
    controlRole.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["ecs:DescribeTasks"],
        resources: [
          `arn:${this.partition}:ecs:${this.region}:${this.account}:task/${this.cluster.clusterName}/*`,
        ],
      }),
    );

    const sandboxes = new Map<string, FargateTaskDefinition>();
    const sandboxContainers = new Map<string, ContainerDefinition>();
    let byoHandoffKey: Key | undefined;
    if (multiTenant) {
      byoHandoffKey = new Key(this, "ByoHandoffKey", {
        description: "Seals tenant BYO model credentials for the one sandbox task that runs each.",
        enableKeyRotation: true,
        removalPolicy: RemovalPolicy.DESTROY,
        pendingWindow: Duration.days(7),
      });
    }
    for (const provider of props.providers) {
      const definition = this.taskDefinition(`Sandbox-${provider.id}`, {
        cpu: 2048,
        memoryLimitMiB: 4096,
        ephemeralStorageGiB: 30,
      });
      const secret = props.providerSecrets.get(provider.id);
      // Bedrock tiers on a pinned model call it through a tagged profile (NIC-1500).
      const profiles = provider.auth === "bedrock" ? bedrockProfiles(this, provider) : {};
      const sandboxContainer = this.container(definition, "sandbox", {
        image: sandboxImage,
        retention,
        environment: {
          LGTMOOSE_PROVIDER: provider.id,
          LGTMOOSE_HARNESS: provider.harness,
          LGTMOOSE_AUTH: provider.auth,
          HTTPS_PROXY: props.proxyUrl,
          NO_PROXY: multiTenant
            ? `${noProxy(this.region)},kms.${this.region}.amazonaws.com`
            : noProxy(this.region),
          AWS_REGION: this.region,
          ...(multiTenant ? { LGTMOOSE_BYO_HANDOFF: "1" } : {}),
          // The model this provider reviews with, so a batch that falls back to it runs its
          // own model (`default`: the harness's).
          LGTMOOSE_MODEL: modelFor(provider, "standard") ?? "default",
          // Its fast-tier model, for the reply judge.
          LGTMOOSE_FAST_MODEL: modelFor(provider, "fast") ?? "default",
          ...(provider.thinkingTokens?.standard === undefined
            ? {}
            : { LGTMOOSE_THINKING_TOKENS: String(provider.thinkingTokens.standard) }),
          ...(provider.thinkingTokens?.fast === undefined
            ? {}
            : { LGTMOOSE_FAST_THINKING_TOKENS: String(provider.thinkingTokens.fast) }),
          ...effortEnv(provider),
          ...providerModelEnv(provider, profiles),
          ...(Object.keys(profiles).length === 0
            ? {}
            : { LGTMOOSE_MODEL_PROFILES: this.toJsonString(profiles) }),
        },
        // The execution role reads the secret to start the task; the task's own role can't
        // read any secret.
        ...(secret === undefined
          ? {}
          : { secrets: { LGTMOOSE_PROVIDER_CREDENTIAL: sandboxCredential(provider.id, secret) } }),
      });
      if (provider.auth === "bedrock") {
        const profileArns = Object.values(profiles).map((profile) => profile.arn);
        for (const statement of bedrockStatements(
          provider,
          this.partition,
          this.account,
          profileArns,
        )) {
          definition.taskRole.addToPrincipalPolicy(statement);
        }
      }
      if (multiTenant && byoHandoffKey !== undefined) {
        definition.taskRole.addToPrincipalPolicy(
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["kms:Decrypt"],
            resources: [byoHandoffKey.keyArn],
            conditions: byoHandoffContextCondition(provider.id),
          }),
        );
      }
      dependOnTaskRole(definition);
      sandboxes.set(provider.id, definition);
      sandboxContainers.set(provider.id, sandboxContainer);
    }
    this.sandboxTaskDefinitions = sandboxes;

    // PR authors' own credentials (NIC-1230): one task definition per personal provider, with no
    // secret. Each task gets its author's credential from the batch's sealed, one-time handoff,
    // and only the CLI's environment ever holds it. Its role, like every sandbox's, reads no
    // secret.
    const personalSandboxes: PersonalReviewProvider[] = [];
    const personalDefinitions = new Map<string, FargateTaskDefinition>();
    let handoffKey: Key | undefined;
    if (personal.length > 0) {
      // The key handoffs are sealed with: the broker may only encrypt with it, and these tasks'
      // roles may only decrypt, both only under the handoff context
      // `{ run, batch, person, provider }`. Nothing that opens a handoff travels in the state
      // machine or the task's overrides.
      handoffKey = new Key(this, "PersonalHandoffKey", {
        description: "Seals PR authors' own credentials for the one sandbox task that runs each.",
        enableKeyRotation: true,
        removalPolicy: RemovalPolicy.DESTROY,
        pendingWindow: Duration.days(7),
      });
    }
    for (const provider of personal) {
      const definition = this.taskDefinition(`PersonalSandbox-${provider.id}`, {
        cpu: 2048,
        memoryLimitMiB: 4096,
        ephemeralStorageGiB: 30,
      });
      const container = this.container(definition, "sandbox", {
        image: sandboxImage,
        retention,
        environment: {
          // The handoff's context names it: a task opens only its own provider's handoffs.
          LGTMOOSE_PROVIDER: provider.id,
          LGTMOOSE_HARNESS: provider.harness,
          // The handoff says which of `authMethods` the person stored.
          LGTMOOSE_AUTH: provider.auth,
          LGTMOOSE_CREDENTIAL_SOURCE: "handoff",
          HTTPS_PROXY: props.proxyUrl,
          // KMS through its VPC endpoint, to open the handoff.
          NO_PROXY: `${noProxy(this.region)},kms.${this.region}.amazonaws.com`,
          AWS_REGION: this.region,
          LGTMOOSE_MODEL: modelFor(provider, "standard") ?? "default",
          LGTMOOSE_FAST_MODEL: modelFor(provider, "fast") ?? "default",
          ...(provider.thinkingTokens?.standard === undefined
            ? {}
            : { LGTMOOSE_THINKING_TOKENS: String(provider.thinkingTokens.standard) }),
          ...(provider.thinkingTokens?.fast === undefined
            ? {}
            : { LGTMOOSE_FAST_THINKING_TOKENS: String(provider.thinkingTokens.fast) }),
          ...effortEnv(provider),
        },
      });
      definition.taskRole.addToPrincipalPolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["kms:Decrypt"],
          resources: [handoffKey!.keyArn],
          // Only its own provider's handoffs.
          conditions: handoffContextCondition(provider.id, multiTenant),
        }),
      );
      dependOnTaskRole(definition);
      personalDefinitions.set(provider.id, definition);
      personalSandboxes.push({
        providerId: provider.id,
        sandbox: { taskDefinition: definition, container },
        refresh: provider.authMethods.includes("chatgpt-login"),
      });
    }
    this.personalSandboxTaskDefinitions = personalDefinitions;
    // The verifier's personal chain (NIC-1239): `roles.verifier` first, each on its deep-tier
    // model, for runs that wait on their author's credentials and never use the shared ones.
    const sandboxOf = new Map(personalSandboxes.map((sandbox) => [sandbox.providerId, sandbox]));
    const personalVerifiers: PersonalReviewProvider[] =
      chainConfig === undefined
        ? []
        : personalChainForRole(chainConfig, personal, "verifier").flatMap((provider) => {
            const sandbox = sandboxOf.get(provider.id);
            const model = modelFor(provider, "deep");
            return sandbox === undefined
              ? []
              : [{ ...sandbox, ...(model === undefined ? {} : { model }) }];
          });

    // A batch is reviewed on the reviewer's provider, then on the others in config order when it
    // hits a limit there (`providerChain` in @lgtmoose/config).
    const reviewer = props.providers.find((provider) => provider.id === props.reviewerProviderId);
    if (reviewer === undefined && props.providers.length > 0) {
      throw new Error(`No sandbox task for the reviewer provider ${props.reviewerProviderId}.`);
    }
    const chain =
      reviewer === undefined
        ? []
        : [reviewer, ...props.providers.filter((provider) => provider.id !== reviewer.id)];
    const toReviewProvider = (provider: (typeof chain)[number], model?: string): ReviewProvider => {
      const taskDefinition = sandboxes.get(provider.id);
      const container = sandboxContainers.get(provider.id);
      if (taskDefinition === undefined || container === undefined) {
        throw new Error(`No sandbox task for the provider ${provider.id}.`);
      }
      const secret = props.providerSecrets.get(provider.id);
      return {
        providerId: provider.id,
        sandbox: { taskDefinition, container },
        ...(model === undefined ? {} : { model }),
        ...(multiTenant ? { auth: provider.auth, harness: provider.harness } : {}),
        ...(secret === undefined
          ? {}
          : {
              credential: {
                ...(multiTenant ? { harness: provider.harness } : {}),
                auth: provider.auth,
                limit: credentialConcurrency(provider),
                secret,
              },
            }),
      };
    };
    const reviewProviders = chain.map((provider) => toReviewProvider(provider));
    const verifierId = props.verifierProviderId ?? props.reviewerProviderId;
    const verifier = props.providers.find((provider) => provider.id === verifierId) ?? reviewer;
    const verifierChain =
      verifier === undefined
        ? []
        : [verifier, ...props.providers.filter((provider) => provider.id !== verifier.id)];
    const verifierProviders = verifierChain.map((provider) =>
      toReviewProvider(provider, modelFor(provider, "deep")),
    );
    this.reviewWorkflow = new ReviewWorkflow(this, "Review", {
      cluster: this.cluster,
      retention,
      artifactBucket: props.artifactBucket,
      ...(multiTenant
        ? {
            multiTenant: true,
            vpc: props.vpc,
            databaseSecret: props.databaseSecret,
            databaseName: props.databaseName,
            priceEnv: priceEnv(props),
            ...(byoHandoffKey === undefined ? {} : { byoHandoffKey }),
          }
        : {}),
      ...(props.artifactEncryptionKey === undefined
        ? {}
        : { artifactEncryptionKey: props.artifactEncryptionKey }),
      ...(props.presignHandler === undefined ? {} : { presignHandler: props.presignHandler }),
      ...(props.brokerHandler === undefined ? {} : { brokerHandler: props.brokerHandler }),
      control: { taskDefinition: this.controlTaskDefinition, container: controlContainer },
      controlSubnets: props.controlSubnets,
      controlSecurityGroup: props.controlSecurityGroup,
      providers: reviewProviders,
      verifierProviders,
      sandboxSubnets: props.sandboxSubnets,
      sandboxSecurityGroup: props.sandboxSecurityGroup,
      maxConcurrency: props.maxConcurrency,
      ...(props.verifyRuns?.allowAfterReview === true
        ? { verifyAfterReviewQueueUrl: props.jobQueue.queueUrl }
        : {}),
      auditRetention: lean ? RetentionDays.THREE_MONTHS : RetentionDays.ONE_YEAR,
      ...(chainEnv === undefined || handoffKey === undefined
        ? {}
        : {
            personal: {
              providers: personalSandboxes,
              verifierProviders: personalVerifiers,
              handoffKey,
              chainEnv,
            },
          }),
    });

    const health = this.credentialHealth(props, retention);
    this.credentialAlarms = health.credentialAlarms;
    this.modelAlarms = health.modelAlarms;
    this.commercialPoolAlarms = multiTenant ? this.commercialPoolHealthAlarms() : [];
    this.fairSchedulerAlarms = multiTenant ? this.fairSchedulerHealthAlarms() : [];
    this.retentionAlarms = multiTenant ? this.retentionHealthAlarms() : [];
    if (!lean) {
      // Standard only. A stopped (superseded) execution is ABORTED, not FAILED, so this counts
      // reviews that broke, not ones a newer push replaced.
      new Alarm(this, "ReviewFailuresAlarm", {
        alarmDescription:
          "3 or more LGTMoose review executions failed in the last hour. See the review workflow's failed executions.",
        metric: this.reviewWorkflow.stateMachine.metricFailed({
          period: Duration.hours(1),
          statistic: "Sum",
        }),
        threshold: 3,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      });
    }

    this.budgetAlarms(props.budgets);
    this.spendRiseAlarm();
    this.reconcilerAlarm(props.reconcileIntervalMinutes);

    this.conversationQueue = this.conversationQueueOf();
    this.queueRefreshTriggerQueue = multiTenant ? this.queueRefreshTriggerQueueOf() : undefined;
    this.dispatchFunction = this.dispatcher(props, retention);
    this.queueRefreshFunction =
      this.queueRefreshTriggerQueue === undefined
        ? undefined
        : this.queueRefresher(props, this.queueRefreshTriggerQueue, retention);
    this.reconcileFunction = this.reconciler(props, retention);
    this.learningsSync(props, retention);
    // The runner, and the workflow that starts it for an accepted `@lgtmoose verify` (NIC-1357).
    const runner =
      props.verifyRunner === undefined
        ? undefined
        : this.verifyRunner(props.verifyRunner, images, retention, repoRoot);
    this.verifyRunTasks = runner;
    this.verifySetupTasks =
      props.verifyRunner === undefined
        ? undefined
        : this.verifySetup(props.verifyRunner, images, retention, repoRoot);
    this.verifyWorkflow =
      runner === undefined ||
      this.verifySetupTasks === undefined ||
      props.verifyRunner === undefined ||
      props.verifyRuns === undefined
        ? undefined
        : new VerifyWorkflow(this, "VerifyWorkflow", {
            cluster: this.cluster,
            retention,
            control: { taskDefinition: this.controlTaskDefinition, container: controlContainer },
            controlSubnets: props.controlSubnets,
            controlSecurityGroup: props.controlSecurityGroup,
            runner,
            runnerSubnets: props.sandboxSubnets,
            runnerSecurityGroup: props.verifyRunner.securityGroup,
            setup: {
              tasks: this.verifySetupTasks,
              securityGroup: props.verifyRunner.setup.securityGroup,
            },
            presignFunction: this.reviewWorkflow.presignFunction,
            jobQueue: props.jobQueue,
            ...(multiTenant ? { multiTenant: true } : {}),
          });
    this.conversationFunction = this.conversation(props, retention);

    const subnetIds = (selection: SubnetSelection) =>
      Fn.join(",", props.vpc.selectSubnets(selection).subnetIds);
    const out = STACK_OUTPUTS.workflow;
    new CfnOutput(this, out.clusterArn, { value: this.cluster.clusterArn });
    new CfnOutput(this, out.controlTaskDefinitionArn, {
      value: this.controlTaskDefinition.taskDefinitionArn,
    });
    new CfnOutput(this, out.controlSubnetIds, { value: subnetIds(props.controlSubnets) });
    new CfnOutput(this, out.controlSecurityGroupId, {
      value: props.controlSecurityGroup.securityGroupId,
    });
    new CfnOutput(this, out.sandboxSubnetIds, { value: subnetIds(props.sandboxSubnets) });
    new CfnOutput(this, out.sandboxSecurityGroupId, {
      value: props.sandboxSecurityGroup.securityGroupId,
    });
    new CfnOutput(this, out.stateMachineArn, {
      value: this.reviewWorkflow.stateMachine.stateMachineArn,
    });
    new CfnOutput(this, out.sandboxTaskDefinitionArns, {
      value: this.toJsonString(
        Object.fromEntries(
          [...sandboxes].map(([providerId, def]) => [providerId, def.taskDefinitionArn]),
        ),
      ),
    });
    if (this.verifyRunTasks !== undefined && props.verifyRunner !== undefined) {
      new CfnOutput(this, out.verifyRunTaskDefinitionArns, {
        value: this.toJsonString(
          Object.fromEntries(
            this.verifyRunTasks.tasks.map(({ image, taskDefinition }) => [
              image,
              taskDefinition.taskDefinitionArn,
            ]),
          ),
        ),
      });
      new CfnOutput(this, out.verifyRunnerSecurityGroupId, {
        value: props.verifyRunner.securityGroup.securityGroupId,
      });
    }
    if (this.verifySetupTasks !== undefined && props.verifyRunner !== undefined) {
      new CfnOutput(this, out.verifySetupTaskDefinitionArns, {
        value: this.toJsonString(
          Object.fromEntries(
            this.verifySetupTasks.tasks.map(({ image, taskDefinition }) => [
              image,
              taskDefinition.taskDefinitionArn,
            ]),
          ),
        ),
      });
      new CfnOutput(this, out.verifySetupSecurityGroupId, {
        value: props.verifyRunner.setup.securityGroup.securityGroupId,
      });
    }
  }

  /**
   * The verify runner (NIC-1321, NIC-1358): one run task per base image (`VerifyRunTasks`), each
   * with fetch, the app and the executor. It shares nothing with the review sandboxes but the
   * cluster and the isolated subnets: its own task definitions and execution role, and its own
   * security group, whose only way out is the verify egress proxy. Its tasks have no task role
   * (NIC-1398), so no container gets AWS credentials. It can't reach GitHub, a model API, a
   * secret or the database, and reaches the artifact bucket only through its presigned URLs. Its
   * execution role pulls the images and writes the logs, and reads no secret: no `secrets` are
   * given to a container. Every root filesystem is read-only, and the volumes go with the task:
   * nothing persists from one run to the next. The verify workflow starts it in
   * `sandboxSubnets` with its security group and no public IP; the outputs give both.
   */
  private verifyRunner(
    runner: NonNullable<WorkflowStackProps["verifyRunner"]>,
    images: DeployConfig["images"],
    retention: RetentionDays,
    repoRoot: string,
  ): VerifyRunTasks {
    return new VerifyRunTasks(this, "VerifyRun", {
      images: runner.images,
      runnerImage: taskImage(images, "verifyRunner", {
        directory: repoRoot,
        file: "apps/verify-runner/Dockerfile",
      }),
      retention,
      environment: {
        ...(runner.proxyUrl === undefined ? {} : { HTTPS_PROXY: runner.proxyUrl }),
        NO_PROXY: noProxy(this.region),
      },
    });
  }

  /**
   * The verify setup tasks (NIC-1382): one per base image (`VerifySetupTasks`), each with
   * setup-fetch, setup in the base image and the carrier. Like the run tasks, they have no task
   * role and their own execution role; their security group's only way out is the verify setup
   * proxy, which allows the package registries. The verify workflow starts one before a run with
   * `verify.setup`, in `sandboxSubnets` with their group; the outputs give both.
   */
  private verifySetup(
    runner: NonNullable<WorkflowStackProps["verifyRunner"]>,
    images: DeployConfig["images"],
    retention: RetentionDays,
    repoRoot: string,
  ): VerifySetupTasks {
    return new VerifySetupTasks(this, "VerifySetup", {
      images: runner.images,
      runnerImage: taskImage(images, "verifyRunner", {
        directory: repoRoot,
        file: "apps/verify-runner/Dockerfile",
      }),
      proxyUrl: runner.setup.proxyUrl,
      retention,
    });
  }

  /**
   * The dispatcher: jobs from the queue become executions (`dispatch` in @lgtmoose/control). It
   * runs in the app subnets with the control security group to mark stopped runs in the
   * database; it holds no GitHub or model credential. A job that keeps failing goes to the
   * queue's dead-letter queue, whose alarm is in the API stack.
   */
  private dispatcher(props: WorkflowStackProps, retention: RetentionDays): LambdaFunction {
    const multiTenant = props.multiTenant === true;
    const stateMachine = this.reviewWorkflow.stateMachine;
    const fn = lgtmooseFunction(this, "DispatchFunction", {
      entry: props.dispatchHandler ?? DISPATCH_HANDLER,
      description: "Starts and supersedes review workflow executions from the job queue.",
      memorySize: 256,
      timeout: DISPATCH_TIMEOUT,
      vpc: props.vpc,
      vpcSubnets: props.controlSubnets,
      securityGroups: [props.controlSecurityGroup],
      environment: {
        STATE_MACHINE_ARN: stateMachine.stateMachineArn,
        DEAD_LETTER_QUEUE_URL: props.deadLetterQueue.queueUrl,
        DATABASE_SECRET_ARN: props.databaseSecret.secretArn,
        DATABASE_NAME: props.databaseName,
        CONVERSATION_QUEUE_URL: this.conversationQueue.queueUrl,
        ...(this.queueRefreshTriggerQueue === undefined
          ? {}
          : { QUEUE_REFRESH_QUEUE_URL: this.queueRefreshTriggerQueue.queueUrl }),
        ...(multiTenant ? { MULTI_TENANT: "true" } : {}),
        LGTMOOSE_REVIEW_DEBOUNCE_SECONDS: String(props.reviewDebounceSeconds ?? 60),
        // Lets Node verify the RDS server certificate.
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
      bundling: { externalModules: ["pg-native"] },
      logGroup: new LogGroup(this, "DispatchLogs", {
        retention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    props.databaseSecret.grantRead(fn);
    props.deadLetterQueue.grantSendMessages(fn);
    this.conversationQueue.grantSendMessages(fn);
    if (this.queueRefreshTriggerQueue !== undefined) {
      this.queueRefreshTriggerQueue.grantSendMessages(fn);
    }
    stateMachine.grantStartExecution(fn);
    stateMachine.grantExecution(fn, "states:StopExecution", "states:DescribeExecution");
    fn.addEventSource(
      new SqsEventSource(props.jobQueue, {
        // As for the conversation queue: a job handed back because an earlier one of its PR failed
        // would count as received, and be dead-lettered with it untried (NIC-2545).
        batchSize: 1,
        reportBatchItemFailures: true,
        // Each instance holds a database connection; the lean database has few to spare.
        maxConcurrency: DISPATCH_CONCURRENCY,
      }),
    );
    return fn;
  }

  /**
   * Multi-tenant Cloud 4-lane priority-queue wake-up SQS queue (`NIC-1565`).
   */
  private queueRefreshTriggerQueueOf(): Queue {
    return new Queue(this, "QueueRefreshTriggerQueue", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(1),
      visibilityTimeout: Duration.seconds(120),
    });
  }

  /**
   * Multi-tenant Cloud 4-lane priority-queue drainer and 1-minute GitHub check-run ETA refresher
   * (`NIC-1565`). Never deployed in self-hosted (`lean` / `standard` / `personal`) templates.
   */
  private queueRefresher(
    props: WorkflowStackProps,
    triggerQueue: Queue,
    retention: RetentionDays,
  ): LambdaFunction {
    const stateMachine = this.reviewWorkflow.stateMachine;
    const fn = lgtmooseFunction(this, "QueueRefreshFunction", {
      entry: props.queueRefreshHandler ?? QUEUE_REFRESH_HANDLER,
      description:
        "Drains the Cloud 4-lane priority queue and updates queued GitHub check-run ETAs every minute.",
      memorySize: 256,
      timeout: Duration.seconds(45),
      reservedConcurrentExecutions: 1,
      vpc: props.vpc,
      vpcSubnets: props.controlSubnets,
      securityGroups: [props.controlSecurityGroup],
      environment: {
        STATE_MACHINE_ARN: stateMachine.stateMachineArn,
        DATABASE_SECRET_ARN: props.databaseSecret.secretArn,
        DATABASE_NAME: props.databaseName,
        GITHUB_APP_SECRET_ARN: secretId(props.githubAppSecret),
        MULTI_TENANT: "true",
        // Lets Node verify the RDS server certificate.
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
      bundling: { externalModules: ["pg-native"] },
      logGroup: new LogGroup(this, "QueueRefreshLogs", {
        retention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    props.databaseSecret.grantRead(fn);
    props.githubAppSecret.grantRead(fn);
    stateMachine.grantStartExecution(fn);
    stateMachine.grantExecution(fn, "states:DescribeExecution");
    fn.addEventSource(
      new SqsEventSource(triggerQueue, {
        batchSize: 10,
      }),
    );
    new Schedule(this, "QueueRefreshSchedule", {
      description:
        "Drains queued Cloud priority-queue reviews and updates live check-run ETAs every minute.",
      schedule: ScheduleExpression.rate(Duration.minutes(1)),
      target: new LambdaInvoke(fn, { retryAttempts: 0 }),
    });
    return fn;
  }

  /**
   * The conversation queue (FIFO, one message group per PR) and its dead-letter queue, with an
   * alarm. Jobs that fail every attempt wait there for someone to look at them.
   */
  private conversationQueueOf(): Queue {
    const deadLetter = new Queue(this, "ConversationDeadLetterQueue", {
      fifo: true,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    new Alarm(this, "ConversationDeadLetterAlarm", {
      alarmDescription:
        "LGTMoose comment jobs failed every attempt and wait in the dead-letter queue.",
      metric: deadLetter.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }),
      threshold: 0,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    return new Queue(this, "ConversationQueue", {
      fifo: true,
      // The dispatcher sets the deduplication ID to the job's delivery ID.
      contentBasedDeduplication: false,
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      // Well over the Lambda's timeout, as SQS event sources need.
      visibilityTimeout: Duration.seconds(CONVERSATION_TIMEOUT.toSeconds() * 6),
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: deadLetter, maxReceiveCount: 5 },
    });
  }

  /**
   * The conversation Lambda: `@lgtmoose` commands in PR comments (`handleConversation` in
   * @lgtmoose/control). It reads and answers comments as the GitHub App, so it holds the App's
   * credentials and runs in the app subnets with the control security group, for the database
   * and GitHub. It holds no model credential, and can't start review executions: a review a
   * command asks for goes on the job queue for the dispatcher. With verify runs on, it may start
   * the verify workflow, and nothing else (NIC-1357). In the artifact bucket it reads only the
   * heads' verification plans, which `verify-plan` posts.
   */
  private conversation(props: WorkflowStackProps, retention: RetentionDays): LambdaFunction {
    const multiTenant = props.multiTenant === true;
    const fn = lgtmooseFunction(this, "ConversationFunction", {
      entry: props.conversationHandler ?? CONVERSATION_HANDLER,
      description: "Handles @lgtmoose commands in pull request comments.",
      memorySize: 256,
      timeout: CONVERSATION_TIMEOUT,
      vpc: props.vpc,
      vpcSubnets: props.controlSubnets,
      securityGroups: [props.controlSecurityGroup],
      environment: {
        JOB_QUEUE_URL: props.jobQueue.queueUrl,
        DATABASE_SECRET_ARN: props.databaseSecret.secretArn,
        DATABASE_NAME: props.databaseName,
        GITHUB_APP_SECRET_ARN: secretId(props.githubAppSecret),
        // Where `verify-plan` reads a head's stored plan (NIC-1284).
        ARTIFACT_BUCKET: props.artifactBucket.bucketName,
        ...(multiTenant ? { MULTI_TENANT: "true" } : {}),
        LGTMOOSE_SHADOW: String(props.shadow),
        LGTMOOSE_MAX_PENDING_LEARNINGS: String(props.maxPendingLearnings ?? 5),
        LGTMOOSE_LEARNINGS_REPEAT_THRESHOLD: String(props.repeatThreshold ?? 2),
        // Whether `explain` asks the explainer (in a run) or replies with the stored finding.
        LGTMOOSE_MAX_EXPLANATIONS: String(props.maxExplanations ?? 5),
        // Handles `@`-commands may use besides the App's own, and the wrong-handle hint (NIC-1119).
        LGTMOOSE_COMMAND_ALIASES: (props.commandAliases ?? []).join(","),
        LGTMOOSE_COMMAND_HINT: String(props.commandHint ?? true),
        // Verify runs (NIC-1319): which repositories may ask and the approved hosts, set only
        // when they're on. The config holds it to VERIFY_RUNS_ENV_MAX_BYTES.
        // With the base images' names (NIC-1358), which a run's `verify.image` must be one of.
        ...(props.verifyRuns === undefined
          ? {}
          : {
              [VERIFY_RUNS_ENV]: verifyRunsEnv(props.verifyRuns),
              [VERIFY_IMAGES_ENV]: props.verifyRuns.images.join(","),
              // Whether a clean review may start one (NIC-1987).
              ...(props.verifyRuns.allowAfterReview === true
                ? { [VERIFY_AFTER_REVIEW_ENV]: "true" }
                : {}),
            }),
        // Starts an accepted verify run's workflow (NIC-1357), only with verify runs on.
        ...(this.verifyWorkflow === undefined
          ? {}
          : { VERIFY_STATE_MACHINE_ARN: this.verifyWorkflow.stateMachine.stateMachineArn }),
        // Lets Node verify the RDS server certificate.
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
      bundling: { externalModules: ["pg-native"] },
      logGroup: new LogGroup(this, "ConversationLogs", {
        retention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    // The command aliases, and the verify-run policy when verify runs are on, are the
    // deployer's: fails synth past Lambda's 4 KB rather than at deploy.
    checkEnvironmentSize(
      fn,
      "conversation Lambda",
      props.verifyRuns === undefined
        ? "Fewer commandAliases in lgtmoose.config.ts bring it under."
        : "Fewer or shorter verify.repos and verify.hosts, or fewer commandAliases, in lgtmoose.config.ts bring it under.",
    );
    // A reply on the App's own thread that no finding is linked to, even after the re-link
    // (NIC-1816): findings saved without their comment's ID once went unnoticed for weeks.
    new Alarm(this, "UnlinkedFindingThreadAlarm", {
      alarmDescription:
        "A reply landed on a review thread LGTMoose started that no finding is linked to. The conversation log's `reply on our thread with no finding linked` warning names the repo, PR and comment.",
      metric: new Metric({
        namespace: "LGTMoose",
        metricName: "UnlinkedFindingThread",
        dimensionsMap: { Component: "conversation" },
        statistic: "Sum",
        period: Duration.hours(1),
      }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    props.databaseSecret.grantRead(fn);
    props.githubAppSecret.grantRead(fn);
    props.jobQueue.grantSendMessages(fn);
    if (this.verifyWorkflow !== undefined) {
      // Starts the verify workflow and nothing else (NIC-1357). A policy of its own, so the
      // function's own is the same with verify runs off.
      new Policy(this, "VerifyStartPolicy", {
        roles: [fn.role!],
        statements: [
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["states:StartExecution"],
            resources: [this.verifyWorkflow.stateMachine.stateMachineArn],
          }),
        ],
      });
    }
    const tenantPattern = (pattern: string) =>
      multiTenant ? `${TENANT_PREFIX}*/${pattern}` : pattern;
    // `verify-plan` posts a head's stored plan (NIC-1284): GetObject on those keys and nothing
    // else. Listing under `runs/heads/` tells a key not there yet (no plan stored) from one it
    // can't read; it reads no object. With several tenants the condition lets a read through (it
    // carries no `s3:prefix`), so S3 answers a missing key with NoSuchKey. With one it doesn't, so
    // S3 may answer AccessDenied, and the function then lists for the key (NIC-2477).
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:ListBucket"],
        resources: [props.artifactBucket.bucketArn],
        conditions: {
          [multiTenant ? "StringLikeIfExists" : "StringLike"]: {
            "s3:prefix": [tenantPattern("runs/heads/*")],
          },
        },
      }),
    );
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [props.artifactBucket.arnForObjects(tenantPattern(VERIFY_PLAN_KEY_PATTERN))],
      }),
    );
    if (multiTenant && props.artifactEncryptionKey !== undefined) {
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["kms:Decrypt", "kms:DescribeKey"],
          resources: [props.artifactEncryptionKey.keyArn],
          conditions: { Null: { [`kms:EncryptionContext:${TENANT_PRINCIPAL_TAG}`]: "false" } },
        }),
      );
    } else if (props.artifactBucket.encryptionKey !== undefined) {
      props.artifactBucket.encryptionKey.grantDecrypt(fn);
    }
    fn.addEventSource(
      new SqsEventSource(this.conversationQueue, {
        // A job handed back because an earlier one of its PR failed would count as received, and be
        // dead-lettered with it untried (NIC-2543).
        batchSize: 1,
        reportBatchItemFailures: true,
        maxConcurrency: CONVERSATION_CONCURRENCY,
      }),
    );
    return fn;
  }

  /**
   * The access gate (with a provider marked personal): `role` may describe people's secrets
   * (`lgtmoose/person/*`), to tell whether a PR's author stored one, and is denied reading any,
   * whatever else grants it. The broker alone reads them.
   */
  private describePersonSecrets(role: IGrantable, props: WorkflowStackProps): void {
    // Providers marked personal only: the deprecated `personalCredentials.claude` has no gate.
    if (!(props.chain?.providers ?? []).some((provider) => provider.credentials === "personal")) {
      return;
    }
    const personSecrets = this.formatArn({
      service: "secretsmanager",
      resource: "secret",
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
      resourceName: `${PERSON_SECRET_PREFIX}*`,
    });
    role.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["secretsmanager:DescribeSecret"],
        resources: [personSecrets],
      }),
    );
    role.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        effect: Effect.DENY,
        actions: ["secretsmanager:GetSecretValue"],
        resources: [personSecrets],
      }),
    );
  }

  /**
   * The reconciler: on a schedule, compares open PRs with the database, queues reviews and
   * comments a missed webhook lost, and syncs drifted status labels (`reconcile` in
   * @lgtmoose/control). It runs in the app subnets with the control security group, for the
   * database and GitHub, and holds the GitHub App's credentials but no model credential. One
   * at a time: a slow run isn't overtaken by the next.
   */
  private reconciler(props: WorkflowStackProps, retention: RetentionDays): LambdaFunction {
    const multiTenant = props.multiTenant === true;
    const tenantPattern = (pattern: string) =>
      multiTenant ? `${TENANT_PREFIX}*/${pattern}` : pattern;
    const fn = lgtmooseFunction(this, "ReconcileFunction", {
      entry: props.reconcileHandler ?? RECONCILE_HANDLER,
      description: "Queues missed reviews and syncs drifted status labels, on a schedule.",
      memorySize: 256,
      timeout: RECONCILE_TIMEOUT,
      reservedConcurrentExecutions: 1,
      vpc: props.vpc,
      vpcSubnets: props.controlSubnets,
      securityGroups: [props.controlSecurityGroup],
      environment: {
        JOB_QUEUE_URL: props.jobQueue.queueUrl,
        DATABASE_SECRET_ARN: props.databaseSecret.secretArn,
        DATABASE_NAME: props.databaseName,
        GITHUB_APP_SECRET_ARN: secretId(props.githubAppSecret),
        ALLOWED_ORGS: props.allowedOrgs.join(","),
        ...autoReviewBotsEnv(props.autoReviewBots),
        ...(multiTenant ? { MULTI_TENANT: "true" } : {}),
        LGTMOOSE_SHADOW: String(props.shadow),
        RECONCILE_LOOKBACK_HOURS: String(props.reconcileLookbackHours),
        LGTMOOSE_FULL_BEFORE_APPROVAL: props.fullBeforeApproval ?? "always",
        // The schedule's interval, which an overridden lookback must cover (NIC-1408).
        RECONCILE_INTERVAL_MINUTES: String(props.reconcileIntervalMinutes),
        // Spend caps' prices, to settle runs post never reached (NIC-1079).
        ...priceEnv(props),
        // Where a batch's shared attempts start, after its personal providers' (NIC-1230).
        ...(props.chain === undefined || personalProviders(props.chain).length === 0
          ? {}
          : { LGTMOOSE_PERSONAL_PROVIDERS: chainConfigEnv(props.chain) }),
        // Whether the control task's ticket overrides apply, to check them (NIC-2489).
        ...(props.tickets === undefined ? {} : { LGTMOOSE_TICKETS: props.tickets.provider }),
        // Feedback signals: the acceptance report goes to the artifact bucket.
        ARTIFACT_BUCKET: props.artifactBucket.bucketName,
        ...(props.artifactEncryptionKey === undefined
          ? {}
          : { ARTIFACT_KMS_KEY_ID: props.artifactEncryptionKey.keyArn }),
        // Bootstraps from review history (NIC-1080) run on the review workflow.
        STATE_MACHINE_ARN: this.reviewWorkflow.stateMachine.stateMachineArn,
        LGTMOOSE_BOOTSTRAP_MAX_COST_USD: String(props.bootstrapMaxCostUsd ?? 5),
        ...(props.feedback === undefined
          ? {}
          : {
              FEEDBACK_ACCEPTANCE_THRESHOLD: String(props.feedback.acceptanceThreshold),
              FEEDBACK_MIN_SAMPLES: String(props.feedback.minSamples),
              FEEDBACK_MAX_COMMENTS: String(props.feedback.maxCommentsPerRun),
            }),
        // A newly 👎'd finding may complete a repeated rejection, which proposes a learning.
        LGTMOOSE_MAX_PENDING_LEARNINGS: String(props.maxPendingLearnings ?? 5),
        LGTMOOSE_LEARNINGS_REPEAT_THRESHOLD: String(props.repeatThreshold ?? 2),
        // Lets Node verify the RDS server certificate.
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
      bundling: { externalModules: ["pg-native"] },
      logGroup: new LogGroup(this, "ReconcileLogs", {
        retention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    // It reads the personal providers too: fails synth past Lambda's 4 KB, as the broker does.
    checkEnvironmentSize(fn, "reconcile Lambda");
    props.databaseSecret.grantRead(fn);
    props.githubAppSecret.grantRead(fn);
    props.jobQueue.grantSendMessages(fn);
    this.describePersonSecrets(fn, props);
    // The CLI's bootstrap requests (NIC-1080): listed, read and removed under their prefix only.
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:ListBucket"],
        resources: [props.artifactBucket.bucketArn],
        conditions: {
          StringLike: { "s3:prefix": [tenantPattern(`${BOOTSTRAP_REQUEST_PREFIX}*`)] },
        },
      }),
    );
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:GetObject", "s3:DeleteObject"],
        resources: [
          props.artifactBucket.arnForObjects(tenantPattern(`${BOOTSTRAP_REQUEST_PREFIX}*`)),
        ],
      }),
    );
    this.reviewWorkflow.stateMachine.grantStartExecution(fn);
    // Whether a review was stopped by hand, to end it (NIC-2608). Read-only.
    this.reviewWorkflow.stateMachine.grantExecution(fn, "states:DescribeExecution");
    if (multiTenant) {
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "s3:Abort*",
            "s3:PutObject",
            "s3:PutObjectLegalHold",
            "s3:PutObjectRetention",
            "s3:PutObjectTagging",
            "s3:PutObjectVersionTagging",
          ],
          resources: [props.artifactBucket.arnForObjects(tenantPattern(FEEDBACK_REPORT_KEY))],
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:GetBucket*", "s3:GetObject*", "s3:List*"],
          resources: [
            props.artifactBucket.bucketArn,
            props.artifactBucket.arnForObjects(
              tenantPattern(`${RUN_PREFIX}*/batches/*/output.json`),
            ),
            props.artifactBucket.arnForObjects(
              tenantPattern(`${RUN_PREFIX}*/batches/*/attempts/*`),
            ),
          ],
        }),
      );
      if (props.artifactEncryptionKey !== undefined) {
        fn.addToRolePolicy(
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["kms:Decrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
            resources: [props.artifactEncryptionKey.keyArn],
            conditions: { Null: { [`kms:EncryptionContext:${TENANT_PRINCIPAL_TAG}`]: "false" } },
          }),
        );
        fn.addToRolePolicy(
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["kms:ListGrants", "kms:RevokeGrant"],
            resources: [props.artifactEncryptionKey.keyArn],
          }),
        );
      }
      // Scheduled DSAR tenant deletion purge sweep (NIC-1559): S3 tenants/*, tenant secrets, and KMS aliases.
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:ListBucket"],
          resources: [props.artifactBucket.bucketArn],
          conditions: { StringLike: { "s3:prefix": [`${TENANT_PREFIX}*`] } },
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:DeleteObject*"],
          resources: [props.artifactBucket.arnForObjects(`${TENANT_PREFIX}*`)],
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:ListSecrets"],
          resources: ["*"],
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:DeleteSecret"],
          resources: [
            this.formatArn({
              service: "secretsmanager",
              resource: "secret",
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
              resourceName: "lgtmoose/tenant/*",
            }),
            this.formatArn({
              service: "secretsmanager",
              resource: "secret",
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
              resourceName: "lgtmoose/cloud/tenants/*",
            }),
          ],
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:DeleteSecret"],
          resources: ["*"],
          conditions: { Null: { "secretsmanager:ResourceTag/tenant_id": "false" } },
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["kms:ListAliases"],
          resources: ["*"],
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["kms:DeleteAlias"],
          resources: [
            this.formatArn({
              service: "kms",
              resource: "alias",
              arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
              resourceName: "lgtmoose/tenant/*",
            }),
          ],
        }),
      );
    } else {
      // The feedback report only: nothing else in the bucket.
      props.artifactBucket.grantPut(fn, FEEDBACK_REPORT_KEY);
      if (props.artifactBucket.encryptionKey !== undefined) {
        props.artifactBucket.encryptionKey.grantDecrypt(fn);
      }
      // Batch outputs only, read-only: their reported usage settles runs post never reached
      // (NIC-1079). Not inputs, checkouts or transcripts. And each batch's attempt records, so a
      // batch a PR author's own plan paid for isn't charged to the deployment (NIC-1230).
      props.artifactBucket.grantRead(fn, `${RUN_PREFIX}*/batches/*/output.json`);
      props.artifactBucket.grantRead(fn, `${RUN_PREFIX}*/batches/*/attempts/*`);
    }
    new Schedule(this, "ReconcileSchedule", {
      description: "Runs the reconciler.",
      schedule: ScheduleExpression.rate(Duration.minutes(props.reconcileIntervalMinutes)),
      // The next run is soon; a failed one isn't retried.
      target: new LambdaInvoke(fn, { retryAttempts: 0 }),
    });
    return fn;
  }

  /**
   * The learnings sync (NIC-838): daily, it opens or updates the learnings sync PR in each
   * repository that opts in and is due (every 30 days), and retires what a merged one removed
   * (`syncLearnings` in @lgtmoose/control). Its own function, so a long run never holds up the
   * reconciler. Like the reconciler it runs in the app subnets with the control security group,
   * holds the GitHub App's credentials and no model credential. One at a time; each run starts
   * work for 10 minutes from its start and the next picks up the rest.
   */
  private learningsSync(props: WorkflowStackProps, retention: RetentionDays): void {
    const multiTenant = props.multiTenant === true;
    const fn = lgtmooseFunction(this, "LearningsSyncFunction", {
      entry: props.learningsSyncHandler ?? LEARNINGS_SYNC_HANDLER,
      description: "Opens or updates the learnings sync PR in repositories that opt in, daily.",
      memorySize: 256,
      timeout: Duration.minutes(15),
      reservedConcurrentExecutions: 1,
      vpc: props.vpc,
      vpcSubnets: props.controlSubnets,
      securityGroups: [props.controlSecurityGroup],
      environment: {
        DATABASE_SECRET_ARN: props.databaseSecret.secretArn,
        DATABASE_NAME: props.databaseName,
        GITHUB_APP_SECRET_ARN: secretId(props.githubAppSecret),
        ALLOWED_ORGS: props.allowedOrgs.join(","),
        ...(multiTenant ? { MULTI_TENANT: "true" } : {}),
        LGTMOOSE_SHADOW: String(props.shadow),
        // The PR body names the first when the App's slug can't be read.
        LGTMOOSE_COMMAND_ALIASES: (props.commandAliases ?? []).join(","),
        // Lets Node verify the RDS server certificate.
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
      bundling: { externalModules: ["pg-native"] },
      logGroup: new LogGroup(this, "LearningsSyncLogs", {
        retention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    props.databaseSecret.grantRead(fn);
    props.githubAppSecret.grantRead(fn);
    new Schedule(this, "LearningsSyncSchedule", {
      description: "Runs the learnings sync.",
      schedule: ScheduleExpression.cron({ hour: "6", minute: "17" }),
      // Tomorrow's run picks up what this one didn't reach.
      target: new LambdaInvoke(fn, { retryAttempts: 0 }),
    });
  }

  /**
   * Alarms as the deployment's estimated spend passes 50%, 80% and 100% of its monthly cap, from
   * the `BudgetUsed` metric the post step writes (NIC-1079). Missing data keeps the alarm where
   * it is: the metric is only written when a run settles, and spend doesn't go down mid-month.
   * Without a monthly cap there's nothing to alarm on.
   */
  private budgetAlarms(budgets: DeployConfig["budgets"] | undefined): void {
    const cap = budgets?.monthlyUsd;
    if (cap === undefined) return;
    for (const percent of [50, 80, 100]) {
      new Alarm(this, `BudgetAlarm${percent}`, {
        alarmDescription: `LGTMoose's estimated model spend this month passed ${percent}% of its $${cap} cap (budgets.monthlyUsd).`,
        metric: new Metric({
          namespace: "LGTMoose",
          metricName: "BudgetUsed",
          statistic: "Maximum",
          period: Duration.hours(1),
        }),
        threshold: percent,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.IGNORE,
      });
    }
  }

  /**
   * Alarms when a UTC day's spend passes the larger of $50 and three times the recent daily average,
   * from the `DailySpendRise` metric each reconciler run logs (`reportSpendRise` in
   * @lgtmoose/control), with a monthly cap or without (NIC-2606). Missing data keeps the alarm where
   * it is: the metric comes once per run, far apart next to the period, which is short so the alarm
   * follows the run. So it notifies once, and clears when a later run is within the limit.
   */
  private spendRiseAlarm(): void {
    new Alarm(this, "SpendRiseAlarm", {
      alarmDescription:
        "LGTMoose's estimated model spend today (UTC) passed both $50 and three times the daily average of the last 7 days. The reconciler's log has the figures (daily spend). See docs/costs.md, Stop reviews now.",
      metric: new Metric({
        namespace: "LGTMoose",
        metricName: "DailySpendRise",
        statistic: "Maximum",
        period: Duration.minutes(5),
      }),
      threshold: 100,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.IGNORE,
    });
  }

  /**
   * Alarms when the reconciler has no clean run for several intervals in a row (NIC-2488). Each run
   * that gets to its end logs `ReconcileErrors`, 0 when it's clean, so one metric says it all: a run
   * that threw first, timed out, was throttled or never started logs none, and `FILL` counts the
   * interval as failed. One metric is also what the alarm is billed for. `Minimum`: one clean run in
   * an interval is enough, such as Lambda's retry. At the longest interval, a day, the window is 3
   * days of CloudWatch's 7. The warm-up keeps it quiet until a new deployment's first runs.
   */
  private reconcilerAlarm(intervalMinutes: number): void {
    const window = RECONCILE_ALARM_INTERVALS * intervalMinutes;
    const alarm = new Alarm(this, "ReconcilerFailingAlarm", {
      alarmDescription: `LGTMoose's reconciler had no run without errors for ${RECONCILE_ALARM_INTERVALS} intervals in a row (${window} minutes): its runs had errors, failed or didn't start. See docs/troubleshooting.md, The reconciler alarm fired.`,
      metric: new MathExpression({
        expression: "FILL(errors, 1)",
        usingMetrics: {
          errors: new Metric({
            namespace: "LGTMoose",
            metricName: "ReconcileErrors",
            dimensionsMap: { Component: "reconciler" },
            statistic: "Minimum",
          }),
        },
        period: Duration.minutes(intervalMinutes),
        label: "Fewest errors in a reconciler run",
      }),
      threshold: 1,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: RECONCILE_ALARM_INTERVALS,
      // `FILL` has nothing to fill when no run logged the metric at all.
      treatMissingData: TreatMissingData.BREACHING,
    });
    (alarm.node.defaultChild as CfnAlarm).warmUpConfiguration = {
      // Not ended early by what `FILL` makes up. An hour at least, for the deploy to finish.
      onlyStartEvaluatingAfterWarmUpPeriodEnds: true,
      warmUpPeriodDurationInMinutes: Math.min(Math.max(window, 60), MAX_WARM_UP_MINUTES),
    };
  }

  /**
   * The credential health check and an alarm per stored credential. The check runs every
   * `CREDENTIAL_CHECK_INTERVAL` and describes each provider's secret, never reading its value;
   * the broker also reports a run refused for auth (an expired or revoked token). Either sets
   * the provider's `CredentialProblem` metric to 1, which alarms until a check finds it fine.
   *
   * The same check asks Bedrock whether each pinned Bedrock model can still be called (NIC-1121)
   * and sets `ModelUnavailable`, which alarms per provider. Its role may only describe those
   * models and profiles: it can't call one.
   */
  private credentialHealth(
    props: WorkflowStackProps,
    retention: RetentionDays,
  ): { credentialAlarms: Map<string, Alarm>; modelAlarms: Map<string, Alarm> } {
    const alarms = new Map<string, Alarm>();
    const modelAlarms = new Map<string, Alarm>();
    const stored = props.providers.flatMap((provider) => {
      const secret = props.providerSecrets.get(provider.id);
      return secret === undefined ? [] : [{ provider, secret }];
    });
    const modelChecks = planModelChecks({ providers: props.providers }).checks.filter(
      (check) => check.kind === "bedrock",
    );
    if (stored.length === 0 && modelChecks.length === 0) {
      return { credentialAlarms: alarms, modelAlarms };
    }
    const multiTenant = props.multiTenant === true || props.profile === "cloud";
    const fn = lgtmooseFunction(this, "CredentialHealthFunction", {
      entry: props.credentialHealthHandler ?? CREDENTIAL_HEALTH_HANDLER,
      description:
        "Checks each model provider's stored credential, without reading it, and its Bedrock models.",
      memorySize: 256,
      // At most two Bedrock calls per pinned model, at most 42 s a check (BEDROCK_CHECK_WORST_MS);
      // no check is started with less than 60 s left, so what was found is still reported.
      timeout: Duration.minutes(5),
      environment: {
        ...(multiTenant ? { MULTI_TENANT: "true" } : {}),
        ...(props.profile === "cloud" ? { LGTMOOSE_PROFILE: "cloud" } : {}),
        LGTMOOSE_MODEL_CHECKS: JSON.stringify(modelChecks),
        LGTMOOSE_CREDENTIALS: JSON.stringify(
          Object.fromEntries(
            stored.map(({ provider, secret }) => [
              provider.id,
              {
                secretId: secretId(secret),
                ...(multiTenant ? { harness: provider.harness } : {}),
                auth: provider.auth,
                limit: credentialConcurrency(provider),
              },
            ]),
          ),
        ),
      },
      logGroup: new LogGroup(this, "CredentialHealthLogs", {
        retention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    if (stored.length > 0) {
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:DescribeSecret", "secretsmanager:ListSecretVersionIds"],
          resources: stored.map(({ secret }) => secretArnPattern(secret)),
        }),
      );
    }
    for (const statement of modelCheckStatements(
      modelChecks,
      this.partition,
      this.region,
      this.account,
    )) {
      fn.addToRolePolicy(statement);
    }
    new Schedule(this, "CredentialHealthSchedule", {
      description: "Runs the credential health check.",
      schedule: ScheduleExpression.rate(CREDENTIAL_CHECK_INTERVAL),
      target: new LambdaInvoke(fn, { retryAttempts: 2 }),
    });
    for (const { provider } of stored) {
      alarms.set(
        provider.id,
        new Alarm(this, `CredentialAlarm-${provider.id}`, {
          alarmDescription: `The ${provider.id} provider's credential is missing, being deleted, expiring, or was refused for auth. Run lgtmoose auth for it.`,
          metric: new Metric({
            namespace: "LGTMoose",
            metricName: "CredentialProblem",
            dimensionsMap: { Provider: provider.id },
            statistic: "Maximum",
            period: CREDENTIAL_CHECK_INTERVAL,
          }),
          threshold: 1,
          comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
          evaluationPeriods: 1,
          treatMissingData: TreatMissingData.NOT_BREACHING,
        }),
      );
    }
    for (const providerId of new Set(modelChecks.map((check) => check.providerId))) {
      const alarm = new Alarm(this, `ModelAlarm-${providerId}`, {
        // A fixed name, so the docs' `<stack>-ModelAlarm-<provider>` finds it: at most
        // 128 + 12 + 32 characters, within CloudWatch's 255 (NIC-1125).
        alarmName: `${this.stackName}-ModelAlarm-${providerId}`,
        alarmDescription: `A model the ${providerId} provider is pinned to can't be called in ${this.region}: model access, an agreement, or a profile ID. The health check's log says which, and ${CLI_COMMAND} auth bedrock --id ${providerId} checks it.`,
        metric: new Metric({
          namespace: "LGTMoose",
          metricName: "ModelUnavailable",
          dimensionsMap: { Provider: providerId },
          statistic: "Maximum",
          period: CREDENTIAL_CHECK_INTERVAL,
        }),
        threshold: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        // A check that couldn't run writes no point: it neither raises nor clears the alarm.
        treatMissingData: TreatMissingData.IGNORE,
      });
      modelAlarms.set(providerId, alarm);
    }
    return { credentialAlarms: alarms, modelAlarms };
  }

  /**
   * Multi-tenant Cloud alarms for commercial model-key pool health and spend (`NIC-1563`).
   * Self-hosted (`lean` / `standard`) deployments never create these alarms.
   */
  private commercialPoolHealthAlarms(): Alarm[] {
    const poolMetric = (metricName: string, period: Duration) =>
      new Metric({
        namespace: "LGTMoose",
        metricName,
        dimensionsMap: { Scope: "commercial_pool" },
        statistic: "Sum",
        period,
      });
    return [
      new Alarm(this, "CommercialPoolExhaustedAlarm", {
        alarmDescription:
          "All configured commercial model-pool keys and fallback vendors are exhausted, cooling down, or over spend caps.",
        metric: poolMetric("CommercialPoolExhausted", Duration.minutes(5)),
        threshold: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
      new Alarm(this, "CommercialPoolFailoverAlarm", {
        alarmDescription:
          "Elevated commercial model-pool 429 rate-limit / provider error failovers in the last 5 minutes.",
        metric: poolMetric("CommercialPoolFailover", Duration.minutes(5)),
        threshold: 5,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
      new Alarm(this, "CommercialPoolKeyExhaustedAlarm", {
        alarmDescription:
          "One or more commercial model-pool keys hit quota exhaustion, auth rejection, or spend cap limits.",
        metric: poolMetric("CommercialPoolKeyExhausted", Duration.minutes(5)),
        threshold: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
      new Alarm(this, "CommercialPoolSpendWarningAlarm", {
        alarmDescription:
          "A commercial model-pool key passed 80% of its configured monthly spend cap.",
        metric: poolMetric("CommercialPoolSpendWarning", Duration.minutes(15)),
        threshold: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    ];
  }

  /**
   * Multi-tenant Cloud 5-minute p95 time-to-first-comment and 15-minute review success-rate SLO
   * alarms (`NIC-1060`, `NIC-1072`). Automatically wired to `alarmTopic` by `notifyAlarms`;
   * self-hosted stacks never create them.
   */
  private fairSchedulerHealthAlarms(): Alarm[] {
    return [
      new Alarm(this, "TimeToFirstCommentSloAlarm", {
        alarmDescription:
          "Multi-tenant Cloud p95 time-to-first-comment exceeded the 5-minute (300,000 ms) SLO target.",
        metric: new Metric({
          namespace: "LGTMoose",
          metricName: "TimeToFirstCommentMs",
          dimensionsMap: { Scope: "fair_scheduler" },
          statistic: "p95",
          period: Duration.minutes(5),
        }),
        threshold: 300_000,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 2,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
      new Alarm(this, "ReviewSuccessRateSloAlarm", {
        alarmDescription:
          "Multi-tenant Cloud review workflow success rate dropped below the 98% SLO target over 15 minutes.",
        metric: new MathExpression({
          expression: "100 - (100 * FILL(failed, 0) / MAX([FILL(started, 0), 1]))",
          usingMetrics: {
            started: this.reviewWorkflow.stateMachine.metricStarted({
              period: Duration.minutes(15),
              statistic: "Sum",
            }),
            failed: this.reviewWorkflow.stateMachine.metricFailed({
              period: Duration.minutes(15),
              statistic: "Sum",
            }),
          },
          period: Duration.minutes(15),
          label: "Review Success Rate (%)",
        }),
        threshold: 98,
        comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    ];
  }

  /**
   * Multi-tenant Cloud alarm proving the automated 24–72h S3 retention sweep executed cleanly
   * within every 24-hour window (`NIC-1070`). Self-hosted stacks never create it.
   */
  private retentionHealthAlarms(): Alarm[] {
    return [
      new Alarm(this, "RetentionSweepMissingAlarm", {
        alarmDescription:
          "Multi-tenant Cloud automated S3 artifact retention sweep did not complete cleanly in the last 24 hours.",
        metric: new Metric({
          namespace: "LGTMoose",
          metricName: "RetentionSweepCompleted",
          dimensionsMap: { Scope: "retention_sweep" },
          statistic: "Sum",
          period: Duration.hours(24),
        }),
        threshold: 1,
        comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.BREACHING,
      }),
    ];
  }

  private taskDefinition(
    id: string,
    size: { cpu: number; memoryLimitMiB: number; ephemeralStorageGiB: number },
  ): FargateTaskDefinition {
    const definition = new FargateTaskDefinition(this, `${id}Task`, {
      ...size,
      // Matches the Lambdas; images are built for ARM64.
      runtimePlatform: {
        cpuArchitecture: CpuArchitecture.ARM64,
        operatingSystemFamily: OperatingSystemFamily.LINUX,
      },
    });
    for (const name of Object.keys(WRITABLE_MOUNTS)) definition.addVolume({ name });
    return definition;
  }

  private container(
    definition: FargateTaskDefinition,
    name: string,
    options: {
      image: ContainerImage;
      retention: RetentionDays;
      environment: Record<string, string>;
      secrets?: Record<string, EcsSecret>;
    },
  ): ContainerDefinition {
    const linuxParameters = new LinuxParameters(this, `${definition.node.id}Linux`, {
      // The entrypoint execs tini after it drops privileges. The platform init would stay
      // root with the capabilities below, so it stays off.
      initProcessEnabled: false,
    });
    // Fargate rejects adding SETUID. These three stay because they are Docker defaults and are
    // not in this list. The entrypoint clears them before tini runs.
    linuxParameters.dropCapabilities(
      Capability.AUDIT_WRITE,
      Capability.CHOWN,
      Capability.DAC_OVERRIDE,
      Capability.FOWNER,
      Capability.FSETID,
      Capability.KILL,
      Capability.MKNOD,
      Capability.NET_BIND_SERVICE,
      Capability.NET_RAW,
      Capability.SETFCAP,
      Capability.SYS_CHROOT,
    );
    const container = definition.addContainer(name, {
      image: options.image,
      essential: true,
      readonlyRootFilesystem: true,
      user: "0",
      linuxParameters,
      environment: options.environment,
      ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
      logging: LogDrivers.awsLogs({
        streamPrefix: name,
        logGroup: new LogGroup(this, `${definition.node.id}Logs`, {
          retention: options.retention,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      }),
    });
    for (const [volume, path] of Object.entries(WRITABLE_MOUNTS)) {
      container.addMountPoints({ sourceVolume: volume, containerPath: path, readOnly: false });
    }
    return container;
  }
}

/**
 * Registers the definition's new revision only after its task role's policy is updated (NIC-1510).
 * The state machine starts a task by its family, so a revision is used as soon as it exists. The
 * dependency is on the resource: the role is a child of `definition`, so one on that is a cycle.
 */
function dependOnTaskRole(definition: FargateTaskDefinition): void {
  definition.node.defaultChild!.node.addDependency(definition.taskRole);
}

/**
 * The sandbox task's provider credential. ECS injects a secret only by ARN, and a secret imported
 * by name has no full ARN. A partial ARN is fine unless the name ends in a hyphen and six
 * characters: Secrets Manager then looks up a different secret and the task never starts.
 */
function sandboxCredential(providerId: string, secret: ISecret): EcsSecret {
  if (partialArnHidesName(secret.secretName)) {
    throw new Error(
      `The sandbox for provider "${providerId}" can't be given secret "${secret.secretName}" by ARN. ` +
        "The name ends in a hyphen and six characters, so Secrets Manager reads that ending as the " +
        "secret's random suffix and looks up a different secret. Choose a provider id that doesn't end that way.",
    );
  }
  return EcsSecret.fromSecretsManager(secret);
}

/**
 * The control task's embeddings settings (`readEmbeddingsSettings` in @lgtmoose/control). The
 * OpenAI key is passed by its secret's name, never its value.
 */
export function embeddingsEnvironment(
  embeddings: DeployConfig["learnings"]["embeddings"],
): Record<string, string> {
  switch (embeddings.provider) {
    case "none":
      return { LGTMOOSE_EMBEDDINGS: "none" };
    case "bedrock":
      return { LGTMOOSE_EMBEDDINGS: `bedrock:${embeddings.model}` };
    case "openai":
      return {
        LGTMOOSE_EMBEDDINGS: `openai:${embeddings.model}`,
        LGTMOOSE_EMBEDDINGS_SECRET_ID: SECRET_NAMES.openAiEmbeddings,
      };
  }
}

/**
 * The control task's ticket settings (`readTicketSettings` in @lgtmoose/control). The API key
 * is passed by its secret's name, never its value.
 */
export function ticketsEnvironment(tickets: DeployConfig["tickets"]): Record<string, string> {
  if (tickets === undefined) return { LGTMOOSE_TICKETS: "none" };
  return {
    LGTMOOSE_TICKETS: tickets.provider,
    LGTMOOSE_TICKETS_SECRET_ID: SECRET_NAMES.linearTickets,
    LGTMOOSE_TICKETS_MAX: String(tickets.maxPerPullRequest),
    LGTMOOSE_TICKETS_TEAMS: tickets.teamKeys.map((team) => team.toUpperCase()).join(","),
    LGTMOOSE_TICKETS_PUBLIC_DETAILS: String(tickets.detailsOnPublicRepos),
  };
}
