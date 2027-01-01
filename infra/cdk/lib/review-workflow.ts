import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ArnFormat, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type { ISecurityGroup, IVpc, SubnetSelection } from "aws-cdk-lib/aws-ec2";
import type { ContainerDefinition, ICluster, TaskDefinition } from "aws-cdk-lib/aws-ecs";
import { Effect, Policy, PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import { LogGroup, type RetentionDays } from "aws-cdk-lib/aws-logs";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import type { IBucket } from "aws-cdk-lib/aws-s3";
import type { ISecret } from "aws-cdk-lib/aws-secretsmanager";
import {
  Choice,
  Condition,
  DefinitionBody,
  Errors,
  Fail,
  IntegrationPattern,
  JitterType,
  JsonPath,
  LogLevel,
  Map as MapState,
  Parallel,
  Pass,
  Result,
  StateMachine,
  Succeed,
  TaskInput,
  Timeout,
  Wait,
  WaitTime,
  type IChainable,
} from "aws-cdk-lib/aws-stepfunctions";
import {
  EcsFargateLaunchTarget,
  EcsRunTask,
  LambdaInvoke,
  type TaskEnvironmentVariable,
} from "aws-cdk-lib/aws-stepfunctions-tasks";
import { Construct } from "constructs";
import type { IKey } from "aws-cdk-lib/aws-kms";
import {
  HARNESS_SETUP_TIMEOUT_MS,
  PERSON_LIMITED_ROUNDS,
  PERSON_LIMITED_WAIT_MS,
  SANDBOX_TRIES,
  PERSON_SECRET_PREFIX,
  type Harness,
} from "@lgtmoose/config";
import {
  HANDOFF_PREFIX,
  PERSON_LEASE_PREFIX,
  PERSON_REFRESH_PREFIX,
  TENANT_PREFIX,
} from "@lgtmoose/pipeline";
import { checkEnvironmentSize, lgtmooseFunction, type LambdaEntry } from "./lambda.js";
import { secretArnPattern, secretId } from "./secret-ref.js";
import {
  TENANT_PRINCIPAL_TAG,
  tenantAssumeRoleStatement,
  tenantAssumedPrincipal,
  tenantKmsStatement,
  tenantS3ListStatement,
  tenantS3ObjectStatement,
} from "./tenant-iam.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PRESIGN_HANDLER = join(REPO_ROOT, "apps/control/src/lambda.ts");
const BROKER_HANDLER = join(REPO_ROOT, "apps/control/src/credentials-lambda.ts");

/** Where the broker keeps credential leases (`LEASE_PREFIX` in @lgtmoose/control). */
const LEASE_PREFIX = "credentials/leases/";
// A person's own token's leases (`PERSON_LEASE_PREFIX`), and the sealed one-time handoffs of
// those tokens (`HANDOFF_PREFIX`), as @lgtmoose/pipeline names them (NIC-1230). Only the broker
// writes either; only a task's presigned GET and DELETE reach a handoff.

/**
 * The encryption context every handoff is sealed under (`handoffContext` in @lgtmoose/pipeline):
 * KMS Encrypt and Decrypt on the handoff key are allowed only with exactly these keys.
 */
export const HANDOFF_CONTEXT_KEYS = ["run", "batch", "person", "provider"] as const;

/**
 * The IAM condition that limits the handoff key's use to the handoff encryption context. With
 * `provider`, only to that provider's handoffs: a personal provider's task role opens no other's.
 */
export function handoffContextCondition(
  provider?: string,
  multiTenant = false,
): Record<string, Record<string, unknown>> {
  const keys = multiTenant
    ? [...HANDOFF_CONTEXT_KEYS, TENANT_PRINCIPAL_TAG]
    : [...HANDOFF_CONTEXT_KEYS];
  return {
    "ForAllValues:StringEquals": { "kms:EncryptionContextKeys": keys },
    Null: Object.fromEntries(keys.map((key) => [`kms:EncryptionContext:${key}`, "false"])),
    ...(provider === undefined
      ? {}
      : { StringEquals: { "kms:EncryptionContext:provider": provider } }),
  };
}

/**
 * The encryption context every multi-tenant BYO handoff is sealed under (`byoHandoffContext`
 * in @lgtmoose/pipeline): KMS Encrypt/GenerateDataKey and Decrypt on `ByoHandoffKey` are allowed
 * only with exactly these keys.
 */
export const BYO_HANDOFF_CONTEXT_KEYS = ["run", "batch", "tenant", "provider"] as const;

/**
 * The IAM condition limiting `ByoHandoffKey` use to the BYO handoff context `{ run, batch,
 * tenant, provider }`. With `provider`, restricts decryption to that provider's sandbox task role.
 */
export function byoHandoffContextCondition(
  provider?: string,
): Record<string, Record<string, unknown>> {
  return {
    "ForAllValues:StringEquals": { "kms:EncryptionContextKeys": [...BYO_HANDOFF_CONTEXT_KEYS] },
    Null: Object.fromEntries(
      BYO_HANDOFF_CONTEXT_KEYS.map((key) => [`kms:EncryptionContext:${key}`, "false"]),
    ),
    ...(provider === undefined
      ? {}
      : { StringEquals: { "kms:EncryptionContext:provider": provider } }),
  };
}

/**
 * Listing the artifact bucket, with no condition: with it, S3 answers a read of a missing object
 * (a batch that wrote no output, a lease already given back) with NoSuchKey, which reads as
 * missing, instead of AccessDenied, which is a real error. It has to be unconditioned: a GetObject
 * request carries no `s3:prefix`, so a prefix-conditioned grant never applies to it. As
 * `grantRead` gives the control task and the reconciler. Listing shows keys (run IDs, batch
 * numbers), never an object's contents.
 */
export function listBucket(bucket: IBucket): PolicyStatement {
  return new PolicyStatement({
    effect: Effect.ALLOW,
    actions: ["s3:ListBucket"],
    resources: [bucket.bucketArn],
  });
}

/**
 * How long a batch waits for a free slot on its author's own token before it uses the provider
 * chain instead: 5 minutes, asking again every 30 seconds, with no jitter or backoff so the total
 * is what it says (as under docker compose). One person's token has few slots, and a review that
 * waited long for it would be worse than one on the chain.
 */
export const PERSON_LEASE_WAIT = {
  interval: Duration.seconds(30),
  attempts: 10,
};

/**
 * When every personal credential a PR author has is limited and the deployment waits for them
 * (`access.whenLimited` of `next-personal` or `wait`), how long a batch waits before it tries them
 * again, and how many rounds it tries, the last one included, before it ends unreviewed (never on
 * the provider chain): past the longest cooldown for a limit, as under docker compose
 * (`PERSON_LIMITED_WAIT_MS` and `PERSON_LIMITED_ROUNDS` in @lgtmoose/config).
 */
export const PERSON_LIMITED_WAIT = Duration.millis(PERSON_LIMITED_WAIT_MS);
export { PERSON_LIMITED_ROUNDS };

/** Errors the broker throws on purpose (credentials.ts in @lgtmoose/control). */
export const CREDENTIAL_BUSY = "Lgtmoose.CredentialBusy";
/** A personal release that kept failing after judging a limit (`PersonReleaseLimitedError`). */
export const PERSON_RELEASE_LIMITED = "Lgtmoose.PersonReleaseLimited";
/** Tenant BYO credential failed with fallbackToPool disabled (`ByoCredentialPausedError`). */
export const BYO_CREDENTIAL_PAUSED = "Lgtmoose.ByoCredentialPaused";
/** Every configured commercial pool key/provider is exhausted or over limit (`CommercialPoolExhaustedError`). */
export const COMMERCIAL_POOL_EXHAUSTED = "Lgtmoose.CommercialPoolExhausted";
const CREDENTIAL_UNAVAILABLE = "Lgtmoose.CredentialUnavailable";
/** A sandbox attempt that failed after taking its lease, once the lease is given back. */
const SANDBOX_FAILED = "Lgtmoose.SandboxFailed";
/** With several tenants, `SANDBOX_FAILED` ends in the lease's `billingSource`: here, the tenant's own key. */
const SANDBOX_FAILED_OWN_KEY = `${SANDBOX_FAILED}.byo`;

/**
 * How long a batch waits for a free credential slot, at most: asked again every 20 s at first,
 * then every 2 minutes, for about three hours. A batch that never gets one fails, and the
 * review is incomplete.
 */
export const LEASE_WAIT = { first: Duration.seconds(20), max: Duration.minutes(2), attempts: 99 };

/** The S3 prefix of a run's objects (`RUN_PREFIX` in @lgtmoose/pipeline). */
export const RUN_PREFIX = "runs/";

/** How long the prepare step (clone, plan, upload) and the post step may take. */
export const CONTROL_STEP_TIMEOUT = Duration.minutes(30);
/**
 * Prepare and post wait for a task token, so a control task that died without reporting would
 * hold its step for the whole timeout. They send a heartbeat as soon as they start and then
 * every 30 s (`HEARTBEAT_INTERVAL_MS` in @lgtmoose/control); this long without one fails the
 * step. The clock starts when the task is scheduled, so it covers a cold Fargate start too
 * (pulling the image, starting the container).
 */
export const TASK_HEARTBEAT = Duration.minutes(5);
/**
 * The model's own limit on one batch, which the control task passes to the sandbox. Keep it below
 * the egress proxy's 30-minute cap on a tunnel (`DEFAULT_MAX_CONNECTION_MS`).
 */
export const BATCH_TIMEOUT = Duration.minutes(20);
/** Image pull, checkout download and extraction on top of the model's limit. */
const SANDBOX_OVERHEAD = Duration.minutes(10);
/**
 * The longest one sandbox attempt runs: the model's limit, the harness's own setup limit (its
 * temporary home and, for grok-build, the copy of the checkout), which comes before the model's
 * limit starts, and the overhead.
 */
const SANDBOX_TASK_TIMEOUT = BATCH_TIMEOUT.plus(Duration.millis(HARNESS_SETUP_TIMEOUT_MS)).plus(
  SANDBOX_OVERHEAD,
);
/** How often a failed sandbox task is started, the first time included (`SANDBOX_TRIES`). */
const SANDBOX_ATTEMPTS = SANDBOX_TRIES;
/**
 * Asks a sandbox for the figures about requests in its output (NIC-2612), which older control code
 * refuses. It's an override and never on the task definition: a sandbox starts from its family's
 * latest revision, which a deploy can replace before the code that reads the output. The state
 * machine is replaced after that code, and an execution keeps the definition it started with.
 */
const REQUEST_FIGURES = { name: "LGTMOOSE_REQUEST_FIGURES", value: "1" };

/** How long a batch's presigned URLs last: one attempt, with room to start the task. */
const URL_TTL = SANDBOX_TASK_TIMEOUT.plus(Duration.minutes(15));

/**
 * How long a credential lease lasts if it's never given back (its execution died): longer than
 * one sandbox attempt may run, with room to start it.
 */
export const LEASE_TTL = SANDBOX_TASK_TIMEOUT.plus(Duration.minutes(10));

/**
 * The presigner role's session: long enough for every URL signed with it. Role chaining (the
 * function assuming another role) allows at most one hour.
 */
const PRESIGNER_SESSION = Duration.hours(1);

/** How often, and from how far apart, a failed post step is retried. */
export const POST_RETRIES = 3;
export const POST_RETRY_INTERVAL = Duration.minutes(1);

/** The task-token error for a failed post step (`POST_FAILED` in @lgtmoose/control). */
const POST_FAILED = "Lgtmoose.PostFailed";

/** RunTask failing to start a task: no capacity, throttling. Safe to retry for any step. */
const ECS_START_ERRORS = ["ECS.AmazonECSException", "ECS.ServerException"];

export interface ReviewWorkflowProps {
  cluster: ICluster;
  retention: RetentionDays;
  artifactBucket: IBucket;
  control: { taskDefinition: TaskDefinition; container: ContainerDefinition };
  controlSubnets: SubnetSelection;
  controlSecurityGroup: ISecurityGroup;
  /**
   * The providers a batch is reviewed on, in order: the reviewer's, then its fallbacks
   * (`providerChain`). At least one.
   */
  providers: readonly ReviewProvider[];
  /**
   * The providers a verifier batch runs on, the `roles.verifier` chain. Unset: `providers`.
   * Its model override is the provider's deep-tier model.
   */
  verifierProviders?: readonly ReviewProvider[];
  sandboxSubnets: SubnetSelection;
  sandboxSecurityGroup: ISecurityGroup;
  /**
   * Sandbox tasks run at once per review, from the deploy config; lower when the reviewer's
   * credential allows fewer (its `limit`).
   */
  maxConcurrency: number;
  /**
   * The job queue, where the post step asks for a verify run after a clean review (NIC-1987). Only
   * with `verify.allowAfterReview`; the verify workflow lets the control task role send to it.
   */
  verifyAfterReviewQueueUrl?: string;
  /** How long the broker's audit log is kept. */
  auditRetention: RetentionDays;
  /** Multi-tenant Cloud mode: scopes presigner and broker IAM by tenant_id tag and prefix. */
  multiTenant?: boolean;
  /** VPC where the multi-tenant credential broker reaches Postgres for BYO lookups. */
  vpc?: IVpc;
  /** RDS database secret read by the multi-tenant credential broker for BYO lookups. */
  databaseSecret?: ISecret;
  /** RDS database name passed to the multi-tenant credential broker for BYO lookups. */
  databaseName?: string;
  /** The spend prices the multi-tenant credential broker counts its shared pool keys by. */
  priceEnv?: Readonly<Record<string, string>>;
  /** KMS key encrypting S3 artifacts in multi-tenant mode. */
  artifactEncryptionKey?: IKey;
  /** KMS key sealing tenant BYO credentials into one-time sandbox handoffs in multi-tenant mode. */
  byoHandoffKey?: IKey;
  /** Override the presigner Lambda handler entry or prebuilt `Code` asset. */
  presignHandler?: LambdaEntry;
  /** Override the credential-broker Lambda handler entry or prebuilt `Code` asset. */
  brokerHandler?: LambdaEntry;
  /**
   * PR authors' own credentials (personal providers, NIC-1230): each personal provider's sandbox
   * task (no secret, `LGTMOOSE_CREDENTIAL_SOURCE=handoff`), in the order a batch tries them, the
   * KMS key handoffs are sealed with (the broker may encrypt with it and those tasks' roles
   * decrypt, both only under the handoff context), and the broker's
   * `LGTMOOSE_PERSONAL_PROVIDERS` (`chainConfigEnv`). Each batch whose prepare step named its
   * author tries their credentials first, then the provider chain. Left out: off.
   */
  personal?: {
    providers: readonly PersonalReviewProvider[];
    /**
     * The verifier's personal chain (`roles.verifier` first, each with its deep-tier model):
     * a verifier batch whose run waits on its author (`access.whenLimited` of `next-personal`
     * or `wait`) runs on it, never on the shared providers. Unset: `providers`.
     */
    verifierProviders?: readonly PersonalReviewProvider[];
    handoffKey: IKey;
    chainEnv: string;
  };
}

/** A personal provider a batch can try its PR author's own credential on. */
export interface PersonalReviewProvider {
  providerId: string;
  sandbox: { taskDefinition: TaskDefinition; container: ContainerDefinition };
  /** A ChatGPT sign-in may be stored: its task hands the refreshed auth.json back. */
  refresh: boolean;
  /**
   * Overrides the task's `LGTMOOSE_MODEL`: the verifier's personal chain sets the provider's
   * deep-tier model (NIC-1239). Unset: the task definition's model.
   */
  model?: string;
}

/** One provider a batch can be reviewed on: its sandbox task, and its credential if stored. */
export interface ReviewProvider {
  providerId: string;
  sandbox: { taskDefinition: TaskDefinition; container: ContainerDefinition };
  /** Provider auth method (set in multi-tenant mode so Bedrock providers also lease via the broker). */
  auth?: string;
  /** Provider harness (set in multi-tenant mode for BYO resolution). */
  harness?: Harness;
  /**
   * The provider's stored credential, which each attempt on it leases around its sandbox task.
   * None for a Bedrock provider: it signs with the task role and has nothing to lease.
   */
  credential?: {
    harness?: Harness;
    auth: string;
    /** Tasks that may hold it at once, across reviews (`credentialConcurrency`). */
    limit: number;
    secret: ISecret;
  };
  /**
   * Overrides the task's `LGTMOOSE_MODEL` for this chain. The verifier's chain sets the
   * provider's deep-tier model (NIC-1239). Unset: the task definition's model.
   */
  model?: string;
}

/**
 * The review workflow, one execution per review job. The dispatcher starts it with the
 * `ReviewJob` and `debounceSeconds` as input (`WorkflowInput` in @lgtmoose/control):
 *
 * 0. Debounce: wait `debounceSeconds` (a minute for a push, none for an opened PR). A newer push
 *    in that time stops the execution here, before anything is cloned.
 * 1. Prepare (control task, waits for its task token): records the run, clones and plans the
 *    PR, uploads the checkout and each batch's input, and returns the batches.
 * 2. Superseded? A newer push has its own execution: stop here.
 * 3. Batches (map, `maxConcurrency` at once): presign the batch's URLs, then run the reviewer's
 *    sandbox task on it. A batch that still fails after its retries is left without an output,
 *    which the post step counts as a failed batch: the review is incomplete and can't approve.
 * 4. Plan the verifier (control task): reads the new findings, reserves their cost and writes
 *    one deep-tier batch per blocking or should-fix finding, nits grouped (NIC-1239).
 * 5. Verify (map, the `roles.verifier` chain): a batch that fails leaves no verdict, and post
 *    keeps that finding. Then post.
 * 6. Post (control task, waits for its task token, so a stop can't cut it short): reads the
 *    outputs, drops what the verifier rejected, and posts one review, the check run, the
 *    summary and the status label (or records them in shadow mode).
 *
 * Any step failing for good runs the control task's fail step, which marks the run failed and
 * posts nothing more, and the execution fails. An execution stopped from outside (StopExecution)
 * skips it: the dispatcher marks the run superseded before it stops one, and a prepare or post
 * task still running then marks the run when its task token turns out dead.
 *
 * The cross-file pass still goes in `afterBatches`, between the verifier and post.
 */
/**
 * Batch 0 starts immediately. Every later batch waits `$.stagger` seconds (prepare's
 * `staggerSeconds`: `batchStaggerSeconds` with its override, read as the run starts, NIC-1470),
 * so the first batch can write the shared prompt into the cache before the others send the same
 * prefix. `0` starts them all at once.
 */
function staggeredStart(scope: Construct, batch: IChainable): IChainable {
  const stagger = new Wait(scope, "Stagger", { time: WaitTime.secondsPath("$.stagger") });
  stagger.next(batch);
  return new Choice(scope, "Stagger?")
    .when(
      Condition.and(
        Condition.numberGreaterThan("$.index", 0),
        Condition.numberGreaterThan("$.stagger", 0),
      ),
      stagger,
    )
    .otherwise(batch);
}

export class ReviewWorkflow extends Construct {
  readonly stateMachine: StateMachine;
  /** Signs the sandbox tasks' S3 URLs, and the verify runner's (`VerifyWorkflow`, NIC-1357). */
  readonly presignFunction: LambdaFunction;

  constructor(scope: Construct, id: string, props: ReviewWorkflowProps) {
    super(scope, id);

    const multiTenant = props.multiTenant === true;
    const runControl = (
      name: string,
      environment: TaskEnvironmentVariable[],
      pattern: IntegrationPattern,
      resultPath: string,
    ) =>
      new EcsRunTask(this, name, {
        cluster: props.cluster,
        taskDefinition: props.control.taskDefinition,
        launchTarget: new EcsFargateLaunchTarget(),
        subnets: props.controlSubnets,
        securityGroups: [props.controlSecurityGroup],
        assignPublicIp: false,
        integrationPattern: pattern,
        containerOverrides: [
          {
            containerDefinition: props.control.container,
            environment: [
              { name: "LGTMOOSE_EXECUTION_ARN", value: JsonPath.stringAt("$$.Execution.Id") },
              ...(multiTenant && name !== "Prepare"
                ? [
                    {
                      name: "LGTMOOSE_JOB",
                      value: JsonPath.jsonToString(JsonPath.objectAt("$$.Execution.Input")),
                    },
                  ]
                : []),
              ...environment,
            ],
          },
        ],
        resultPath,
        taskTimeout: Timeout.duration(CONTROL_STEP_TIMEOUT),
        ...(pattern === IntegrationPattern.WAIT_FOR_TASK_TOKEN
          ? { heartbeatTimeout: Timeout.duration(TASK_HEARTBEAT) }
          : {}),
      });

    const [prepareFirst] = props.providers;
    const prepareMaxConcurrency = Math.min(
      props.maxConcurrency,
      prepareFirst?.credential?.limit ?? Infinity,
    );
    const prepare = runControl(
      "Prepare",
      [
        { name: "LGTMOOSE_COMMAND", value: "prepare" },
        {
          name: "LGTMOOSE_JOB",
          value: JsonPath.jsonToString(JsonPath.objectAt("$$.Execution.Input")),
        },
        { name: "LGTMOOSE_TASK_TOKEN", value: JsonPath.taskToken },
        ...(multiTenant
          ? [{ name: "LGTMOOSE_MAX_CONCURRENCY", value: String(prepareMaxConcurrency) }]
          : []),
      ],
      IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      "$.prepared",
    );
    // Prepare is safe to run again: it finds the run its first attempt recorded.
    prepare.addRetry({
      errors: [Errors.ALL],
      maxAttempts: 2,
      interval: Duration.seconds(30),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    });

    const presignFunction = lgtmooseFunction(this, "PresignFunction", {
      entry: props.presignHandler ?? PRESIGN_HANDLER,
      description: "Presigns one review batch's S3 URLs for its sandbox task.",
      memorySize: 256,
      timeout: Duration.seconds(30),
      environment: {
        ARTIFACT_BUCKET: props.artifactBucket.bucketName,
        ...(props.artifactEncryptionKey === undefined
          ? {}
          : { ARTIFACT_KMS_KEY_ID: props.artifactEncryptionKey.keyArn }),
        // One attempt of the batch, with room to start. Each attempt is presigned afresh.
        LGTMOOSE_URL_TTL_SECONDS: String(URL_TTL.toSeconds()),
      },
      logGroup: new LogGroup(this, "PresignLogs", {
        retention: props.retention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    // URLs are signed with this role's credentials, assumed for a fixed hour on each
    // invocation: a URL signed with temporary credentials stops working when they expire, and
    // the function's own may be close to expiring. Only run objects, so this is all a URL can
    // ever reach (a URL is one request on one object). It may list the bucket, so that a batch
    // output that isn't there reads as missing (NoSuchKey), not as access denied.
    const presigner = new Role(this, "PresignerRole", {
      assumedBy: multiTenant
        ? tenantAssumedPrincipal(presignFunction.role!)
        : presignFunction.role!,
      maxSessionDuration: PRESIGNER_SESSION,
      description: "Signs review batches' S3 URLs (assumed by the presign function).",
    });
    if (multiTenant) {
      presigner.addToPolicy(
        tenantS3ObjectStatement({
          bucket: props.artifactBucket,
          actions: ["s3:GetObject", "s3:PutObject"],
          suffixPatterns: [`${RUN_PREFIX}*`],
        }),
      );
      presigner.addToPolicy(tenantS3ListStatement(props.artifactBucket, ["*"]));
      if (multiTenant) {
        presigner.addToPolicy(
          tenantS3ObjectStatement({
            bucket: props.artifactBucket,
            actions: ["s3:GetObject", "s3:DeleteObject"],
            suffixPatterns: [`${HANDOFF_PREFIX}*`],
          }),
        );
      }
      if (props.personal !== undefined) {
        presigner.addToPolicy(
          tenantS3ObjectStatement({
            bucket: props.artifactBucket,
            actions: ["s3:PutObject"],
            suffixPatterns: [`${PERSON_REFRESH_PREFIX}*`],
          }),
        );
      }
      if (props.artifactEncryptionKey !== undefined) {
        presigner.addToPolicy(
          tenantKmsStatement({
            key: props.artifactEncryptionKey,
            actions: ["kms:Decrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
          }),
        );
      }
      presignFunction.role!.addToPrincipalPolicy(tenantAssumeRoleStatement(presigner.roleArn));
    } else {
      presigner.addToPolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:GetObject", "s3:PutObject"],
          resources: [props.artifactBucket.arnForObjects(`${RUN_PREFIX}*`)],
        }),
      );
      presigner.addToPolicy(listBucket(props.artifactBucket));
      if (props.personal !== undefined) {
        // A PR author's sealed token (NIC-1230): a GET and a DELETE for its task, nothing more. The
        // presigner can't write one; only the broker does.
        presigner.addToPolicy(
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["s3:GetObject", "s3:DeleteObject"],
            resources: [props.artifactBucket.arnForObjects(`${HANDOFF_PREFIX}*`)],
          }),
        );
        // A PUT for a person's refreshed ChatGPT sign-in, which only the broker reads.
        presigner.addToPolicy(
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["s3:PutObject"],
            resources: [props.artifactBucket.arnForObjects(`${PERSON_REFRESH_PREFIX}*`)],
          }),
        );
      }
      presigner.grantAssumeRole(presignFunction.role!);
    }
    this.presignFunction = presignFunction;
    presignFunction.addEnvironment("LGTMOOSE_PRESIGNER_ROLE_ARN", presigner.roleArn);
    presignFunction.addEnvironment(
      "LGTMOOSE_PRESIGNER_SESSION_SECONDS",
      String(PRESIGNER_SESSION.toSeconds()),
    );

    // With only personal providers there's no shared chain: a batch runs on its author's own.
    const [first] = props.providers;
    if (first === undefined && props.personal === undefined) {
      throw new Error("The review workflow needs at least one provider.");
    }
    // Each provider in turn: an attempt, then (unless it's the last) a look at the batch's
    // output, and the next provider when this one hit a limit or an auth failure, couldn't take
    // the prompt, or left no usable output (`checkOutcome`). The last provider's outcome stands.
    // Built from the last provider back. `label` is "" for the reviewer, whose state names stay
    // as they were, and "Verify" for the verifier chain (NIC-1239).
    // One position per personal provider, then the shared ones (`firstSharedPosition`).
    const firstShared = Math.max(props.personal?.providers.length ?? 0, 1);
    const providerChain = (providers: readonly ReviewProvider[], label: string): IChainable => {
      const failed = new Pass(this, label === "" ? "BatchFailed" : `BatchFailed${label}`, {
        comment: "No output: the post step counts the batch as failed.",
      });
      const byoPaused = multiTenant
        ? new Fail(this, `ByoCredentialPaused${label}`, {
            error: BYO_CREDENTIAL_PAUSED,
            cause: "Tenant BYO credential failed and fallbackToPool is disabled.",
          })
        : undefined;
      let onward: IChainable = failed;
      const last = providers.length - 1;
      for (let i = last; i >= 0; i -= 1) {
        const provider = providers[i]!;
        let suffix = `-${provider.providerId}`;
        if (i === 0) suffix = label;
        else if (label !== "") suffix = `${label}-${provider.providerId}`;
        const providerLeased =
          provider.credential !== undefined || (multiTenant && provider.auth === "bedrock");
        const attempt = this.attempt(props, presignFunction, provider, suffix);
        const outcome = (extra: Record<string, unknown>) =>
          new LambdaInvoke(
            this,
            `${extra.failed === true ? "RecordFailed" : "CheckOutcome"}${extra.isByo === true ? "OwnKey" : ""}${suffix}`,
            {
              lambdaFunction: presignFunction,
              payload: TaskInput.fromObject({
                action: "outcome",
                runId: JsonPath.stringAt("$.runId"),
                index: JsonPath.numberAt("$.index"),
                ...(multiTenant ? { tenantId: JsonPath.stringAt("$.tenantId") } : {}),
                ...(multiTenant && providerLeased && extra.failed !== true
                  ? {
                      isByo: JsonPath.stringAt("$.lease.isByo"),
                      billingSource: JsonPath.stringAt("$.lease.billingSource"),
                    }
                  : {}),
                providerId: provider.providerId,
                // Its place in the batch's attempts: after the PR author's personal providers.
                position: firstShared + i,
                ...(i === last ? { last: true } : {}),
                ...extra,
              }),
              payloadResponseOnly: true,
              resultPath: extra.failed === true ? JsonPath.DISCARD : "$.outcome",
              taskTimeout: Timeout.duration(Duration.minutes(1)),
            },
          );
        // An attempt that failed outright (its retries spent, no credential slot, an unusable
        // credential) is recorded, then goes on to the next provider, or fails the batch after the
        // last. A record that can't be written doesn't hold the batch up.
        const recordFailure = (payer: Record<string, unknown>) => {
          const step = outcome({ failed: true, ...payer });
          step.addCatch(onward, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
          return step.next(onward);
        };
        const recordFailed = recordFailure({});
        // Paused BYO credentials must fail closed before Errors.ALL can advance to the paid Cloud pool.
        if (byoPaused !== undefined) {
          attempt.addCatch(byoPaused, {
            errors: [BYO_CREDENTIAL_PAUSED],
            resultPath: "$.error",
          });
        }
        // The lease is lost with the attempt, so its error says when the last try ran on the
        // tenant's own key, which then paid for it (NIC-2467).
        if (multiTenant && providerLeased) {
          attempt.addCatch(recordFailure({ isByo: true, billingSource: "byo" }), {
            errors: [SANDBOX_FAILED_OWN_KEY],
            resultPath: "$.error",
          });
        }
        attempt.addCatch(recordFailed, { errors: [Errors.ALL], resultPath: "$.error" });
        const check = outcome({});
        check.addRetry({
          errors: [Errors.ALL],
          maxAttempts: 3,
          interval: Duration.seconds(5),
          backoffRate: 2,
          jitterStrategy: JitterType.FULL,
        });
        // The output can't be read: leave it as it is for the post step to judge.
        check.addCatch(new Succeed(this, `OutcomeUnknown${suffix}`), {
          errors: [Errors.ALL],
          resultPath: JsonPath.DISCARD,
        });
        if (i < last) {
          const choice = new Choice(this, `FallBack${suffix}?`)
            .when(Condition.booleanEquals("$.outcome.fallback", true), onward)
            .otherwise(new Succeed(this, `BatchDone${suffix}`));
          attempt.next(check).next(choice);
        } else {
          // The last provider's outcome stands; it's only recorded.
          attempt.next(check).next(new Succeed(this, `BatchDone${suffix}`));
        }
        onward = attempt;
      }
      return onward;
    };
    // With personal tokens on, a batch whose PR names its author tries their token first.
    const reviewChain = providerChain(props.providers, "");
    const batch =
      props.personal === undefined
        ? reviewChain
        : this.personalAttempt(
            props,
            props.personal.providers,
            presignFunction,
            reviewChain,
            "",
            props.providers.length > 0,
          );

    // Every batch starts on the reviewer's provider, so at most as many run at once as its
    // credential allows (`credentialConcurrency`); the broker's leases also cap it across
    // reviews, and a batch waiting for a slot waits in its lease step, not in a sandbox task.
    const concurrency = Math.min(props.maxConcurrency, first?.credential?.limit ?? Infinity);
    const batches = new MapState(this, "Batches", {
      itemsPath: "$.prepared.batches",
      ...(multiTenant
        ? { maxConcurrencyPath: "$.prepared.maxConcurrentBatches" }
        : { maxConcurrency: concurrency }),
      itemSelector: {
        runId: JsonPath.stringAt("$.prepared.runId"),
        index: JsonPath.numberAt("$$.Map.Item.Value.index"),
        stagger: JsonPath.numberAt("$.prepared.staggerSeconds"),
        ...(multiTenant ? { tenantId: JsonPath.stringAt("$.prepared.tenantId") } : {}),
        // The batch as prepare listed it: with `person` when it tries the PR author's own token
        // first (`PrepareOutput.batches`). The whole item, which is always there, so a batch
        // without one reads no missing path.
        ...(props.personal === undefined ? {} : { item: JsonPath.objectAt("$$.Map.Item.Value") }),
      },
      resultPath: JsonPath.DISCARD,
    });
    batches.itemProcessor(staggeredStart(this, batch));

    const post = runControl(
      "Post",
      [
        { name: "LGTMOOSE_COMMAND", value: "post" },
        { name: "LGTMOOSE_RUN_ID", value: JsonPath.stringAt("$.prepared.runId") },
        { name: "LGTMOOSE_TASK_TOKEN", value: JsonPath.taskToken },
        // How many attempts the step has, and the state's retry count: the last attempt
        // finishes what it can rather than fail the run after its review is out. Post also
        // counts its own starts; either saying it's the last is enough (the retry count also
        // counts tasks that never started, the own count misses one that died at once).
        {
          name: "LGTMOOSE_POST_RETRY",
          value: JsonPath.format("{}", JsonPath.stringAt("$$.State.RetryCount")),
        },
        { name: "LGTMOOSE_POST_ATTEMPTS", value: String(POST_RETRIES + 1) },
        ...(props.verifyAfterReviewQueueUrl === undefined
          ? []
          : [{ name: "JOB_QUEUE_URL", value: props.verifyAfterReviewQueueUrl }]),
      ],
      // Not `.sync`: stopping the execution (a newer push, the PR closed) would stop the task
      // halfway through posting. With a task token it finishes, and its review, for an older
      // head, is followed by the next run's.
      IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      JsonPath.DISCARD,
    );
    // The task never started: safe to retry at once.
    post.addRetry({
      errors: ECS_START_ERRORS,
      maxAttempts: 3,
      interval: Duration.seconds(30),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    });
    // A GitHub write failed, or the task died: post records its progress in the run's
    // objects, and claims the review (naming its ECS task) before posting it, so a retry
    // carries on from there and never posts a second review. A retry that finds the claim held
    // by a task still running fails until that task has stopped; one that missed its heartbeat
    // stops at its next beat, or ECS stops it. No jitter, so the retries surely span more than
    // the heartbeat timeout: 1 + 2 + 4 = 7 minutes.
    post.addRetry({
      errors: [POST_FAILED, Errors.HEARTBEAT_TIMEOUT],
      maxAttempts: POST_RETRIES,
      interval: POST_RETRY_INTERVAL,
      backoffRate: 2,
      jitterStrategy: JitterType.NONE,
    });

    const failRun = runControl(
      "MarkFailed",
      [
        { name: "LGTMOOSE_COMMAND", value: "fail" },
        // The error name only: an ECS task's cause describes the task, presigned URLs included.
        { name: "LGTMOOSE_ERROR", value: JsonPath.stringAt("$.error.Error") },
      ],
      IntegrationPattern.RUN_JOB,
      JsonPath.DISCARD,
    );
    failRun.addRetry({
      errors: [Errors.ALL],
      maxAttempts: 3,
      interval: Duration.seconds(15),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    });
    const failed = new Fail(this, "ReviewFailed", {
      error: "Lgtmoose.ReviewFailed",
      cause: "A step failed; the run is marked failed and nothing was posted.",
    });
    failRun.addCatch(failed, { errors: [Errors.ALL], resultPath: "$.failError" });
    const onFailure = failRun.next(failed);

    const planVerification = runControl(
      "PlanVerification",
      [
        { name: "LGTMOOSE_COMMAND", value: "verify" },
        { name: "LGTMOOSE_RUN_ID", value: JsonPath.stringAt("$.prepared.runId") },
        { name: "LGTMOOSE_TASK_TOKEN", value: JsonPath.taskToken },
      ],
      IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      "$.verification",
    );
    planVerification.addRetry({
      errors: [Errors.ALL],
      maxAttempts: 2,
      interval: Duration.seconds(30),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    });
    const verifyProviders = props.verifierProviders ?? props.providers;
    const [verifyFirst] = verifyProviders;
    // The verifier runs on the shared providers, or, for a run that waits on its author
    // (`planVerification` sets `person`), on their personal chain only (NIC-1239). With neither,
    // the control task plans no verifier runs, and there's no Verify state. A personal-only
    // deployment still verifies its strict runs on the author's own credentials.
    let verifyBatches: MapState | undefined;
    if (verifyFirst === undefined && props.personal === undefined) {
      planVerification.next(post);
    } else {
      verifyBatches = new MapState(this, "Verify", {
        itemsPath: "$.verification.batches",
        // The shared verifier's credential caps the verifier batches whenever a shared verifier
        // provider exists, since any run may use it. Only a personal-only deployment, whose
        // batches all run on their author's chain, isn't held to it (their leases cap it).
        maxConcurrency:
          verifyFirst === undefined
            ? props.maxConcurrency
            : Math.min(props.maxConcurrency, verifyFirst.credential?.limit ?? Infinity),
        itemSelector: {
          runId: JsonPath.stringAt("$.prepared.runId"),
          index: JsonPath.numberAt("$$.Map.Item.Value.index"),
          ...(multiTenant ? { tenantId: JsonPath.stringAt("$.prepared.tenantId") } : {}),
          // With `person` when the run waits on its author's credentials (`planVerification`):
          // then it runs on their personal chain only, never on the shared providers.
          ...(props.personal === undefined ? {} : { item: JsonPath.objectAt("$$.Map.Item.Value") }),
        },
        resultPath: JsonPath.DISCARD,
      });
      // No stagger: each verifier prompt is its own findings, not a shared prefix. With no shared
      // verifier provider the chain is only `BatchFailedVerify`: no output.
      const verifyChain = providerChain(verifyProviders, "Verify");
      verifyBatches.itemProcessor(
        props.personal === undefined
          ? verifyChain
          : this.personalAttempt(
              props,
              props.personal.verifierProviders ?? props.personal.providers,
              presignFunction,
              verifyChain,
              "Verify",
              verifyProviders.length > 0,
            ),
      );
      verifyBatches.next(post);
      const verifyOrPost = new Choice(this, "Verify?")
        .when(Condition.booleanEquals("$.verification.run", true), verifyBatches)
        .otherwise(post);
      planVerification.next(verifyOrPost);
    }

    for (const step of [prepare, batches, planVerification, verifyBatches, post]) {
      step?.addCatch(onFailure, { errors: [Errors.ALL], resultPath: "$.error" });
    }

    /** The cross-file pass still goes here, between the verifier and post. */
    const afterBatches: IChainable = planVerification;

    const debounce = new Wait(this, "Debounce", {
      comment: "A newer push in the meantime stops this execution before it clones.",
      time: WaitTime.secondsPath("$.debounceSeconds"),
    });

    const definition = debounce
      .next(prepare)
      .next(
        new Choice(this, "Superseded?")
          .when(
            Condition.booleanEquals("$.prepared.superseded", true),
            new Succeed(this, "Superseded", { comment: "A newer push has its own review." }),
          )
          .otherwise(batches.next(afterBatches)),
      );

    const logs = new LogGroup(this, "Logs", {
      retention: props.retention,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.stateMachine = new StateMachine(this, "StateMachine", {
      definitionBody: DefinitionBody.fromChainable(definition),
      // No execution timeout: one would stop the execution without running the fail step, and
      // leave the run "running". Every task has its own timeout, so an execution still ends.
      tracingEnabled: false,
      logs: {
        destination: logs,
        level: LogLevel.ERROR,
        // Inputs and outputs hold task tokens and presigned URLs.
        includeExecutionData: false,
      },
    });
    // Prepare and post report through their task tokens, and check whether their execution
    // was stopped when a token no longer counts.
    this.stateMachine.grantTaskResponse(props.control.taskDefinition.taskRole);
    this.stateMachine.grantExecution(
      props.control.taskDefinition.taskRole,
      "states:DescribeExecution",
    );
    if (this.brokerFunction !== undefined) {
      // A lease's holder is done when its execution no longer runs. A policy of its own, not
      // the function's default one: the state machine refers to the function, so the function
      // mustn't depend on a policy that refers to the state machine.
      new Policy(this, "BrokerExecutionPolicy", {
        roles: [this.brokerFunction.role!],
        statements: [
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["states:DescribeExecution"],
            resources: [
              Stack.of(this).formatArn({
                service: "states",
                resource: "execution",
                resourceName: `${this.stateMachine.stateMachineName}:*`,
                arnFormat: ArnFormat.COLON_RESOURCE_NAME,
              }),
            ],
          }),
        ],
      });
    }
  }

  /** The credential broker Lambda, when a provider of the chain has a stored credential. */
  brokerFunction: LambdaFunction | undefined;

  /**
   * One batch attempt on one provider: fresh URLs, then the provider's sandbox task. A model
   * failure is written as the batch's output and the task succeeds; a failed task is
   * infrastructure (the image, capacity), worth another go, and the retry presigns again so its
   * URLs are new too. With a stored credential, the attempt first leases it, and gives it back
   * after the task, whatever the task did (`leased`). `suffix` tells a fallback provider's
   * states from the reviewer's.
   */
  private attempt(
    props: ReviewWorkflowProps,
    presignFunction: LambdaFunction,
    provider: ReviewProvider,
    suffix: string,
  ): Parallel {
    const multiTenant = props.multiTenant === true;
    const leasedProvider =
      provider.credential !== undefined || (multiTenant && provider.auth === "bedrock");
    const presign = new LambdaInvoke(this, `Presign${suffix}`, {
      lambdaFunction: presignFunction,
      payload: TaskInput.fromObject({
        runId: JsonPath.stringAt("$.runId"),
        index: JsonPath.numberAt("$.index"),
        ...(multiTenant
          ? {
              tenantId: JsonPath.stringAt("$.tenantId"),
              ...(leasedProvider
                ? {
                    providerId: provider.providerId,
                    handoff: JsonPath.stringAt("$.lease.handoff"),
                  }
                : {}),
            }
          : {}),
        // A ChatGPT sign-in's task also gets a URL to hand its refreshed auth.json back.
        ...(provider.credential?.auth === "chatgpt-login" ? { credentialRefresh: true } : {}),
      }),
      payloadResponseOnly: true,
      resultPath: "$.presigned",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    presign.addRetry({
      errors: [Errors.ALL],
      maxAttempts: 3,
      interval: Duration.seconds(5),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    });

    const sandbox = new EcsRunTask(this, `Review${suffix}`, {
      cluster: props.cluster,
      taskDefinition: provider.sandbox.taskDefinition,
      launchTarget: new EcsFargateLaunchTarget(),
      subnets: props.sandboxSubnets,
      securityGroups: [props.sandboxSecurityGroup],
      // Sandbox subnets have no route out but the proxy; never give a task a public address.
      assignPublicIp: false,
      integrationPattern: IntegrationPattern.RUN_JOB,
      containerOverrides: [
        {
          containerDefinition: provider.sandbox.container,
          environment: [
            { name: "LGTMOOSE_BATCH_URLS", value: JsonPath.stringAt("$.presigned.urls") },
            REQUEST_FIGURES,
            ...(provider.model === undefined
              ? []
              : [{ name: "LGTMOOSE_MODEL", value: provider.model }]),
          ],
        },
      ],
      resultPath: JsonPath.DISCARD,
      taskTimeout: Timeout.duration(SANDBOX_TASK_TIMEOUT),
    });

    const attempt = new Parallel(
      this,
      `Attempt${suffix}`,
      multiTenant && leasedProvider
        ? {
            resultSelector: {
              "isByo.$": "$[0].lease.isByo",
              "billingSource.$": "$[0].lease.billingSource",
            },
            resultPath: "$.lease",
          }
        : { resultPath: JsonPath.DISCARD },
    );
    attempt.branch(
      leasedProvider
        ? this.leased(
            this.broker(props),
            provider.providerId,
            suffix,
            presign,
            sandbox,
            multiTenant,
          )
        : presign.next(sandbox),
    );
    // Waiting for a credential slot has its own retries; a credential that can't be used or a
    // paused tenant BYO credential won't be fixed by retrying the attempt.
    attempt.addRetry({
      errors: [
        CREDENTIAL_BUSY,
        CREDENTIAL_UNAVAILABLE,
        ...(multiTenant ? [BYO_CREDENTIAL_PAUSED, COMMERCIAL_POOL_EXHAUSTED] : []),
      ],
      maxAttempts: 0,
    });
    attempt.addRetry({
      errors: [Errors.ALL],
      maxAttempts: SANDBOX_ATTEMPTS - 1,
      interval: Duration.seconds(30),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    });
    return attempt;
  }

  /**
   * A batch that prepare marked with its PR author (`item.person`) tries their own credentials
   * first (NIC-1230): each personal provider prepare listed (`item.person.providers`), in the
   * deployment's order, then the provider chain (`chain`). For each, the broker takes a lease on
   * the person's credential and seals it with KMS into the batch's one-time handoff (`{ none }`
   * when they stored none, or it's cooling down: on to the next). The batch's URLs add a GET and a
   * DELETE for the handoff; the task reads it, deletes it, and decrypts it with its own role.
   * Nothing in the state or the task's overrides opens it. Release gives the lease back, deletes
   * any handoff left, records the attempt, and says whether to fall back: a plan limit, a rate
   * limit, an auth refusal or no usable output does. A task that fails is retried like any
   * attempt, its lease given back each time; one that never gets a slot within
   * `PERSON_LEASE_WAIT` is recorded as busy and goes on. When every one the author has was
   * limited or busy and prepare said to wait (`item.person.waitWhenLimited`), the batch waits
   * `PERSON_LIMITED_WAIT` and tries them again, up to `PERSON_LIMITED_ROUNDS` times, unless the
   * run already waited them out (`PersonalWaitCheck`, the broker's `wait-check`). With
   * `item.person.stayWhenLimited` (`whenLimited: "wait"`), the first limited one ends the round,
   * so the batch waits on the first credential the author has. With `item.person.onePass` (past
   * prepare's wait cap, `capPersonalBatches`), it tries them once and doesn't wait; with
   * `item.person.exhausted` (past prepare's cap on personal chains, a batch that waits on its
   * author) it doesn't try them at all. Such a batch never goes to the chain. Once the rounds are spent, or none of the author's credentials could be used now, it
   * ends with no output, recorded as waiting on its author (`PersonalExhausted`); when one of
   * theirs was used and failed for another reason, or every lease step that ran failed and
   * nothing else waits on the author, it ends failed (`PersonalFailed`). Without
   * the wait (the deprecated `personalCredentials.claude`, or `access.whenLimited: "shared"`) it
   * goes to the chain; with `item.person.moveOnWhenLimited` (`whenLimited: "shared"`), a limit or
   * any other fallback from a credential goes straight there.
   */
  private personalAttempt(
    props: ReviewWorkflowProps,
    providers: readonly PersonalReviewProvider[],
    presignFunction: LambdaFunction,
    chain: IChainable,
    /** "" for the review batches, whose state names stay as they were; "Verify" for the verifier. */
    label: string,
    /** Whether `chain` has a shared provider to follow a fallback (`followsAttempt`). */
    shared: boolean,
  ): IChainable {
    // The round's start: none limited yet, and none fell back for another reason.
    const start = new Pass(this, `PersonalRound${label}`, {
      result: Result.fromObject({ limited: false }),
      resultPath: "$.personLimited",
    });
    const noneFellBack = new Pass(this, `PersonalRoundOther${label}`, {
      result: Result.fromObject({ fellBack: false }),
      resultPath: "$.personOther",
    });
    // Whether one of the round's credentials waits on the author for something other than a
    // limit (not stored, or stored and not usable now), and whether a lease step itself failed.
    const noneWaits = new Pass(this, `PersonalRoundWaits${label}`, {
      result: Result.fromObject({ waits: false }),
      resultPath: "$.personWaits",
    });
    const noLeaseFailed = new Pass(this, `PersonalRoundLease${label}`, {
      result: Result.fromObject({ failed: false }),
      resultPath: "$.personLeaseFailed",
    });
    start.next(noneFellBack).next(noneWaits).next(noLeaseFailed);
    // After the last provider: wait for a slot, or the chain.
    const waited = new Pass(this, `PersonalWaited${label}`, {
      parameters: { "n.$": "States.MathAdd($.personRound.n, 1)", tries: 0 },
      resultPath: "$.personRound",
    });
    waited.next(start);
    const wait = new Wait(this, `PersonalWait${label}`, {
      comment: "Every personal credential the author has is limited: wait for a slot.",
      time: WaitTime.duration(PERSON_LIMITED_WAIT),
    });
    wait.next(waited);
    // Every round adds events to the execution's history (25,000 at most), and the batches run
    // in an inline map. Prepare caps the batches that get a personal chain, and those that wait
    // (`personalBatchPlan`, over the review and verifier batches together);
    // personal-credentials.test checks a round's longest path against `PERSON_ATTEMPT_EVENTS`.
    // The policy keeps the author's PRs off the shared providers (`waitWhenLimited`, which only
    // `access.whenLimited` of `next-personal` or `wait` sets): the batch ends with no output.
    // When every credential of theirs was limited, busy, unusable now or not stored, it's
    // recorded (`batchWaitedOnAuthor`), so the post step says the batch waits on its author. A
    // record that can't be written leaves the batch's own error.
    const waitsOnAuthor = new LambdaInvoke(this, `PersonalExhausted${label}`, {
      comment:
        "Every credential the author stored was limited or unusable, and their PRs never use the shared providers: no output.",
      lambdaFunction: presignFunction,
      payload: TaskInput.fromObject({
        action: "waited-on-author",
        runId: JsonPath.stringAt("$.runId"),
        index: JsonPath.numberAt("$.index"),
        ...(props.multiTenant === true ? { tenantId: JsonPath.stringAt("$.tenantId") } : {}),
      }),
      payloadResponseOnly: true,
      resultPath: JsonPath.DISCARD,
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    waitsOnAuthor.addRetry({
      errors: [Errors.ALL],
      maxAttempts: 3,
      interval: Duration.seconds(5),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    });
    waitsOnAuthor.addCatch(
      new Pass(this, `PersonalExhaustedUnrecorded${label}`, {
        comment: "The record couldn't be written: the batch reports its own error.",
      }),
      { errors: [Errors.ALL], resultPath: JsonPath.DISCARD },
    );
    const authorOnly = Condition.and(
      Condition.isPresent("$.item.person.waitWhenLimited"),
      Condition.booleanEquals("$.item.person.waitWhenLimited", true),
    );
    const failed = new Pass(this, `PersonalFailed${label}`, {
      comment:
        "The author's credentials failed for something other than a limit (after the hand-over, or in the lease step): no output, reported as failed.",
    });
    // Whether to wait at all: no wait after the last round, nor once the run waited them out
    // (`personWaitCheck`), so a run waits about one wait period however its batches are
    // scheduled. The broker records the wait spent after a batch's last round. A batch that
    // doesn't wait then ends waiting on its author, never on the chain.
    const notLastRound = Condition.numberLessThan("$.personRound.n", PERSON_LIMITED_ROUNDS - 1);
    const waitCheck = new LambdaInvoke(this, `PersonalWaitCheck${label}`, {
      lambdaFunction: this.broker(props),
      payload: TaskInput.fromObject({
        action: "wait-check",
        userId: JsonPath.numberAt("$.item.person.userId"),
        providers: JsonPath.listAt("$.item.person.providers"),
        runId: JsonPath.stringAt("$.runId"),
        index: JsonPath.numberAt("$.index"),
        ...(props.multiTenant === true ? { tenantId: JsonPath.stringAt("$.tenantId") } : {}),
        round: JsonPath.numberAt("$.personRound.n"),
        rounds: PERSON_LIMITED_ROUNDS,
      }),
      payloadResponseOnly: true,
      resultPath: "$.personWaitCheck",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    waitCheck.next(
      new Choice(this, `PersonalWaitCheck${label}?`)
        .when(Condition.booleanEquals("$.personWaitCheck.wait", true), wait)
        .otherwise(waitsOnAuthor),
    );
    // A check that failed: the rounds alone decide, as before the run-wide limit.
    waitCheck.addCatch(
      new Choice(this, `PersonalWaitCheckFailed${label}?`)
        .when(notLastRound, wait)
        .otherwise(waitsOnAuthor),
      { errors: [Errors.ALL], resultPath: JsonPath.DISCARD },
    );
    const waitChoice = new Choice(this, `PersonalWait${label}?`)
      .when(
        Condition.and(
          authorOnly,
          Condition.booleanEquals("$.personLimited.limited", true),
          // A credential that fell back for another reason won't do better after a wait.
          Condition.booleanEquals("$.personOther.fellBack", false),
          // Past prepare's wait cap (`capPersonalBatches`): one pass, then it ends waiting on its
          // author (`PersonalExhausted`), still never on the chain.
          Condition.not(
            Condition.and(
              Condition.isPresent("$.item.person.onePass"),
              Condition.booleanEquals("$.item.person.onePass", true),
            ),
          ),
        ),
        waitCheck,
      )
      // One of theirs was handed over and failed for something other than a limit (a crash, no
      // usable output, an auth refusal): the batch failed, and says so, with no record.
      .when(
        Condition.and(authorOnly, Condition.booleanEquals("$.personOther.fellBack", true)),
        failed,
      )
      // Every one of theirs that was tried failed in its lease step (the broker's Lambda), and
      // none was limited, busy, unusable or not stored: nothing waits on the author, so the
      // batch failed, as a crash does.
      .when(
        Condition.and(
          authorOnly,
          // Every round sets it (`PersonalRoundLease`); checked anyway, so a batch without it
          // can't fail the execution.
          Condition.isPresent("$.personLeaseFailed.failed"),
          Condition.booleanEquals("$.personLeaseFailed.failed", true),
          Condition.booleanEquals("$.personLimited.limited", false),
          Condition.booleanEquals("$.personWaits.waits", false),
        ),
        failed,
      )
      .when(authorOnly, waitsOnAuthor)
      .otherwise(chain);
    let onward: IChainable = waitChoice;
    for (let j = providers.length - 1; j >= 0; j -= 1) {
      onward = this.personalProviderAttempt(
        props,
        providers[j]!,
        j,
        presignFunction,
        onward,
        label,
        waitChoice,
        { providers, shared },
        chain,
      );
    }
    noLeaseFailed.next(onward);
    const first = new Pass(this, `PersonalStart${label}`, {
      // `tries`: the extra tries the round used, for an author with several accounts (`Again`).
      result: Result.fromObject({ n: 0, tries: 0 }),
      resultPath: "$.personRound",
    });
    first.next(start);
    return (
      new Choice(this, `Personal${label}?`)
        // Past prepare's cap on personal chains (`capPersonalBatches`), a batch whose author's PRs
        // never use the shared providers ends waiting on its author without trying a credential:
        // the execution's history has no room for another chain.
        .when(
          Condition.and(
            Condition.isPresent("$.item.person.userId"),
            authorOnly,
            Condition.isPresent("$.item.person.exhausted"),
            Condition.booleanEquals("$.item.person.exhausted", true),
          ),
          waitsOnAuthor,
        )
        .when(
          Condition.and(
            Condition.isPresent("$.item.person.userId"),
            Condition.isPresent("$.item.person.providers"),
          ),
          first,
        )
        .otherwise(chain)
    );
  }

  /**
   * One personal provider's attempt for a batch (`personalAttempt`): skipped when the author's
   * batch doesn't list it, else lease, presign, sandbox and release, then on to `onward` when it
   * falls back. `position` is its place in the batch's attempts.
   */
  private personalProviderAttempt(
    props: ReviewWorkflowProps,
    provider: PersonalReviewProvider,
    position: number,
    presignFunction: LambdaFunction,
    onward: IChainable,
    label: string,
    waitChoice: IChainable,
    /** This chain's personal providers, in order, and whether a shared chain follows them. */
    chainOf: { providers: readonly PersonalReviewProvider[]; shared: boolean },
    /** What follows the personal chain when the batch doesn't wait on its author. */
    chain: IChainable,
  ): IChainable {
    const fn = this.broker(props);
    // Upper case: no provider id can have it, so no fallback provider's state shares a name.
    const suffix = `-${label}Person-${provider.providerId}`;
    const ref = {
      userId: JsonPath.numberAt("$.item.person.userId"),
      runId: JsonPath.stringAt("$.runId"),
      index: JsonPath.numberAt("$.index"),
      ...(props.multiTenant === true ? { tenantId: JsonPath.stringAt("$.tenantId") } : {}),
      providerId: provider.providerId,
      position,
    };
    const invoke = (id: string, payload: Record<string, unknown>, resultPath: string) =>
      new LambdaInvoke(this, id, {
        lambdaFunction: fn,
        payload: TaskInput.fromObject(payload),
        payloadResponseOnly: true,
        resultPath,
        taskTimeout: Timeout.duration(Duration.minutes(1)),
      });

    const lease = invoke(
      `Lease${suffix}`,
      { action: "acquire-person", ...ref, executionArn: JsonPath.stringAt("$$.Execution.Id") },
      "$.personLease",
    );
    lease.addRetry({
      errors: [CREDENTIAL_BUSY],
      interval: PERSON_LEASE_WAIT.interval,
      backoffRate: 1,
      maxAttempts: PERSON_LEASE_WAIT.attempts,
      jitterStrategy: JitterType.NONE,
    });

    const presign = new LambdaInvoke(this, `Presign${suffix}`, {
      lambdaFunction: presignFunction,
      payload: TaskInput.fromObject({
        runId: JsonPath.stringAt("$.runId"),
        index: JsonPath.numberAt("$.index"),
        ...(props.multiTenant === true ? { tenantId: JsonPath.stringAt("$.tenantId") } : {}),
        handoff: true,
        // The handoff is keyed by provider, and so is a ChatGPT sign-in's refreshed auth.json,
        // apart from a shared provider's on the same batch.
        providerId: provider.providerId,
        ...(provider.refresh ? { credentialRefresh: true } : {}),
      }),
      payloadResponseOnly: true,
      resultPath: "$.presigned",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    presign.addRetry({
      errors: [Errors.ALL],
      maxAttempts: 3,
      interval: Duration.seconds(5),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    });

    const sandbox = new EcsRunTask(this, `Review${suffix}`, {
      cluster: props.cluster,
      taskDefinition: provider.sandbox.taskDefinition,
      launchTarget: new EcsFargateLaunchTarget(),
      subnets: props.sandboxSubnets,
      securityGroups: [props.sandboxSecurityGroup],
      assignPublicIp: false,
      integrationPattern: IntegrationPattern.RUN_JOB,
      containerOverrides: [
        {
          containerDefinition: provider.sandbox.container,
          // The batch's URLs only: never the credential, nor anything that opens its handoff.
          // The task's own role decrypts that with KMS.
          environment: [
            { name: "LGTMOOSE_BATCH_URLS", value: JsonPath.stringAt("$.presigned.urls") },
            REQUEST_FIGURES,
            // The verifier's personal chain runs the provider's deep-tier model (NIC-1239).
            ...(provider.model === undefined
              ? []
              : [{ name: "LGTMOOSE_MODEL", value: provider.model }]),
          ],
        },
      ],
      resultPath: JsonPath.DISCARD,
      taskTimeout: Timeout.duration(SANDBOX_TASK_TIMEOUT),
    });

    const leaseRef = {
      slot: JsonPath.numberAt("$.personLease.slot"),
      holder: JsonPath.stringAt("$.personLease.holder"),
      versionId: JsonPath.stringAt("$.personLease.versionId"),
    };
    // What may follow this attempt, for the broker to judge a fallback by (`followsAttempt`).
    const follow = {
      shared: chainOf.shared,
      later: chainOf.providers.slice(position + 1).map((later) => later.providerId),
      person: JsonPath.objectAt("$.item.person"),
      round: JsonPath.numberAt("$.personRound.n"),
      rounds: PERSON_LIMITED_ROUNDS,
      // Set at each round's start (`PersonalRoundOther`). A path only: the value stays a boolean.
      fellBack: JsonPath.stringAt("$.personOther.fellBack"),
      tries: JsonPath.numberAt("$.personRound.tries"),
    };
    const release = (id: string, failed: boolean) => {
      const step = invoke(
        id,
        {
          action: "release-person",
          ...ref,
          lease: leaseRef,
          follow,
          ...(failed ? { failed: true } : {}),
        },
        failed ? JsonPath.DISCARD : "$.personOutcome",
      );
      step.addRetry({
        errors: [Errors.ALL],
        interval: Duration.seconds(5),
        maxAttempts: 4,
        backoffRate: 2,
        jitterStrategy: JitterType.FULL,
      });
      return step;
    };
    // A release that keeps failing: the outcome is unknown, so the batch goes on rather than end
    // without a review. Each failed try hands its lease over once any cooldown it was due is
    // stored (expired, so it's taken over at once, or once the credential's cooldown is over, and
    // a sign-in's refresh stored by the taker); one it couldn't reach expires (`LEASE_TTL`).
    // The bucket expires any handoff left.
    const unknown = new Pass(this, `OutcomeUnknown${suffix}`, {
      result: Result.fromObject({ fallback: true, limited: false }),
      resultPath: "$.personOutcome",
    });
    // One that judged a limit, on this try or an earlier one, stays a limit whether or not its
    // cooldown was stored, so a batch that waits for a slot does.
    const unknownLimited = new Pass(this, `OutcomeUnknownLimited${suffix}`, {
      result: Result.fromObject({ fallback: true, limited: true }),
      resultPath: "$.personOutcome",
    });
    const releaseAfterTask = release(`Release${suffix}`, false);
    releaseAfterTask.addCatch(unknownLimited, {
      errors: [PERSON_RELEASE_LIMITED],
      resultPath: JsonPath.DISCARD,
    });
    releaseAfterTask.addCatch(unknown, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
    const attemptFailed = new Fail(this, `AttemptFailed${suffix}`, {
      error: SANDBOX_FAILED,
      cause: "The sandbox attempt failed; its credential lease was given back.",
    });
    const releaseAfterFailure = release(`ReleaseAfterFailure${suffix}`, true);
    releaseAfterFailure.addCatch(attemptFailed, {
      errors: [Errors.ALL],
      resultPath: JsonPath.DISCARD,
    });
    const failedAfterLease = releaseAfterFailure.next(attemptFailed);
    for (const step of [presign, sandbox]) {
      step.addCatch(failedAfterLease, { errors: [Errors.ALL], resultPath: "$.attemptError" });
    }

    // Nothing stored (or one that can't be used): on to the next. One cooling down is limited.
    const noToken = new Pass(this, `NoToken${suffix}`, {
      result: Result.fromObject({ fallback: true, limited: false }),
      resultPath: "$.personOutcome",
    });
    // `unusable`: stored, but not usable now. Under the access gate's policy that waits on the
    // author, as a limit does, where a credential that failed after the hand-over doesn't.
    const unusable = new Pass(this, `Unusable${suffix}`, {
      result: Result.fromObject({ used: true, unusable: true }),
      resultPath: "$.personUsed",
    });
    unusable.next(noToken);
    const limited = new Pass(this, `Limited${suffix}`, {
      result: Result.fromObject({ fallback: true, limited: true }),
      resultPath: "$.personOutcome",
    });
    // Whether the author's credential was handed to a task this attempt (`whenLimited: "wait"`
    // uses only the first they have).
    const unused = new Pass(this, `Unused${suffix}`, {
      result: Result.fromObject({ used: false, unusable: false }),
      resultPath: "$.personUsed",
    });
    unused.next(lease);
    const used = new Pass(this, `Used${suffix}`, {
      result: Result.fromObject({ used: true, unusable: false }),
      resultPath: "$.personUsed",
    });
    used.next(presign);
    lease.next(
      new Choice(this, `Token${suffix}?`)
        .when(Condition.isPresent("$.personLease.holder"), used)
        // The broker always says `limited`; checked first anyway, so a reply without it can't
        // fail the execution.
        .when(
          Condition.and(
            Condition.isPresent("$.personLease.limited"),
            Condition.booleanEquals("$.personLease.limited", true),
          ),
          limited,
        )
        // Stored but not usable now (cooling down after an auth refusal, unreadable, a bad
        // value): under `whenLimited: "wait"` it counts as used, so the batch, which waits on its
        // author, ends there (`PersonalExhausted`); under `"shared"` the shared chain takes the
        // batch (`StayUnusable?`). Otherwise it's as if nothing were stored: it neither ran nor
        // blocks a wait, and the batch waits on the author for it (`NotStored`).
        .when(
          Condition.and(
            Condition.isPresent("$.personLease.stored"),
            Condition.booleanEquals("$.personLease.stored", true),
            Condition.or(
              Condition.and(
                Condition.isPresent("$.item.person.stayWhenLimited"),
                Condition.booleanEquals("$.item.person.stayWhenLimited", true),
              ),
              Condition.and(
                Condition.isPresent("$.item.person.moveOnWhenLimited"),
                Condition.booleanEquals("$.item.person.moveOnWhenLimited", true),
              ),
            ),
          ),
          unusable,
        )
        .otherwise(noToken),
    );
    presign.next(sandbox).next(releaseAfterTask);

    const attempt = new Parallel(this, `Attempt${suffix}`, {
      // Every outcome says both (`releasePersonLease`, and the passes above), and every branch
      // sets `personUsed`.
      resultSelector: {
        "fallback.$": "$[0].personOutcome.fallback",
        "limited.$": "$[0].personOutcome.limited",
        "used.$": "$[0].personUsed.used",
        "unusable.$": "$[0].personUsed.unusable",
        // Whole, since only a release that found another account says `again`.
        "outcome.$": "$[0].personOutcome",
      },
      resultPath: "$.personal",
    });
    attempt.branch(unused);
    // No retry for a busy credential: it waited in its lease step already.
    attempt.addRetry({ errors: [CREDENTIAL_BUSY], maxAttempts: 0 });
    attempt.addRetry({
      errors: [Errors.ALL],
      maxAttempts: SANDBOX_ATTEMPTS - 1,
      interval: Duration.seconds(30),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    });
    // A limit, a cooldown or every slot busy counts for the wait (`personalAttempt`).
    const markLimited = new Pass(this, `MarkLimited${suffix}`, {
      result: Result.fromObject({ limited: true }),
      resultPath: "$.personLimited",
    });
    // `whenLimited: "shared"` (`item.person.moveOnWhenLimited`): a limit or refusal goes to the
    // shared chain, never the next personal provider.
    const movingOn = Condition.and(
      Condition.isPresent("$.item.person.moveOnWhenLimited"),
      Condition.booleanEquals("$.item.person.moveOnWhenLimited", true),
    );
    // `whenLimited: "wait"` (`item.person.stayWhenLimited`): wait on this one, not the next.
    markLimited.next(
      new Choice(this, `Stay${suffix}?`)
        .when(movingOn, chain)
        .when(
          Condition.and(
            Condition.isPresent("$.item.person.stayWhenLimited"),
            Condition.booleanEquals("$.item.person.stayWhenLimited", true),
          ),
          waitChoice,
        )
        .otherwise(onward),
    );
    // Every slot stayed busy: recorded, then on.
    const busy = invoke(
      `Busy${suffix}`,
      { action: "skip-person", ...ref, reason: "busy" },
      JsonPath.DISCARD,
    );
    busy.addCatch(markLimited, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
    busy.next(markLimited);
    attempt.addCatch(busy, { errors: [CREDENTIAL_BUSY], resultPath: "$.error" });
    // `whenLimited: "wait"`: a fallback from the credential that was used, other than a limit,
    // never goes to the next personal provider. It goes to the wait choice, which ends the batch
    // with no output (`PersonalExhausted`): such a run never uses the shared providers.
    const staying = Condition.and(
      Condition.isPresent("$.item.person.stayWhenLimited"),
      Condition.booleanEquals("$.item.person.stayWhenLimited", true),
    );
    // A credential that was used and fell back for something other than a limit (no usable
    // output, an auth refusal, a task that failed for good after the hand-over): the round
    // doesn't wait for it (`PersonalWait?`). Under "wait" it ends the round; a run that waits on
    // its author then ends failed, never on the shared chain (`PersonalWait?`).
    const fellBack = new Pass(this, `FellBack${suffix}`, {
      result: Result.fromObject({ fellBack: true }),
      resultPath: "$.personOther",
    });
    fellBack.next(
      new Choice(this, `Stay${suffix}After?`)
        .when(staying, waitChoice)
        .when(movingOn, chain)
        .otherwise(onward),
    );
    // Stored but not usable now (`Unusable`): as a limit, it waits on the author, but under
    // "wait" it ends the round rather than try the next, and under "shared" it goes to the shared
    // chain at once.
    const waits = (id: string) =>
      new Pass(this, id, {
        result: Result.fromObject({ waits: true }),
        resultPath: "$.personWaits",
      });
    const unusableAfter = waits(`UnusableWaits${suffix}`).next(
      new Choice(this, `StayUnusable${suffix}?`)
        .when(staying, waitChoice)
        .when(movingOn, chain)
        .otherwise(onward),
    );
    // Nothing stored: on to the next, and the batch waits on the author to store one.
    const notStored = waits(`NotStored${suffix}`).next(onward);
    // The lease step itself failed for good (the broker's Lambda): nothing was handed over, so
    // on to the next; a batch where that's all that happened failed (`PersonalWait?`).
    const leaseFailed = new Pass(this, `LeaseFailed${suffix}`, {
      result: Result.fromObject({ failed: true }),
      resultPath: "$.personLeaseFailed",
    }).next(new Choice(this, `LeaseFailed${suffix}?`).when(staying, waitChoice).otherwise(onward));
    // The sandbox failed for good after the credential was handed over (its release recorded
    // why): as a fallback from it.
    attempt.addCatch(fellBack, { errors: [SANDBOX_FAILED], resultPath: "$.error" });
    // Anything else (the lease step itself failed): nothing was used, so the next provider;
    // under "wait", which uses only the first the author has, the round ends there
    // (`PersonalWait?`: failed, never the shared chain).
    attempt.addCatch(leaseFailed, { errors: [Errors.ALL], resultPath: "$.error" });
    // The author has another account for this provider that can take the batch now (NIC-2618):
    // the same attempt again, whose lease step picks it. Never more often in a round than the
    // `extraTries` prepare sized the batch's events by, whatever the broker says: past them, or
    // without them, the batch goes on as for one account.
    const again = new Pass(this, `Again${suffix}`, {
      parameters: {
        "n.$": "$.personRound.n",
        "tries.$": "States.MathAdd($.personRound.tries, 1)",
      },
      resultPath: "$.personRound",
    });
    again.next(attempt);
    attempt.next(
      new Choice(this, `FallBack${suffix}?`)
        .when(
          Condition.and(
            Condition.isPresent("$.personal.outcome.again"),
            Condition.booleanEquals("$.personal.outcome.again", true),
            Condition.isPresent("$.item.person.extraTries"),
            Condition.numberLessThanJsonPath("$.personRound.tries", "$.item.person.extraTries"),
          ),
          again,
        )
        .when(
          Condition.and(
            Condition.booleanEquals("$.personal.fallback", true),
            Condition.booleanEquals("$.personal.limited", true),
          ),
          markLimited,
        )
        .when(
          Condition.and(
            Condition.booleanEquals("$.personal.fallback", true),
            // Every branch sets it (`Unused`); checked anyway, so a reply without it can't fail
            // the execution.
            Condition.isPresent("$.personal.unusable"),
            Condition.booleanEquals("$.personal.unusable", true),
          ),
          unusableAfter,
        )
        .when(
          Condition.and(
            Condition.booleanEquals("$.personal.fallback", true),
            Condition.booleanEquals("$.personal.used", true),
          ),
          fellBack,
        )
        .when(Condition.booleanEquals("$.personal.fallback", true), notStored)
        .otherwise(new Succeed(this, `BatchDone${suffix}`)),
    );
    const listed = new Pass(this, `Listed${suffix}`, {
      parameters: {
        "has.$": `States.ArrayContains($.item.person.providers, '${provider.providerId}')`,
      },
      resultPath: "$.personListed",
    });
    listed.next(
      new Choice(this, `Has${suffix}?`)
        .when(Condition.booleanEquals("$.personListed.has", true), attempt)
        .otherwise(onward),
    );
    return listed;
  }

  /**
   * The credential broker Lambda, made on first use, for every provider of the chain with a
   * stored credential, and for PR authors' own tokens: one lease table, and IAM for each of
   * their secrets.
   */
  private broker(props: ReviewWorkflowProps): LambdaFunction {
    if (this.brokerFunction !== undefined) return this.brokerFunction;
    const multiTenant = props.multiTenant === true;
    if (
      multiTenant &&
      (props.vpc === undefined ||
        props.databaseSecret === undefined ||
        props.databaseName === undefined ||
        props.byoHandoffKey === undefined)
    ) {
      throw new Error(
        "multiTenant ReviewWorkflow requires vpc, databaseSecret, databaseName, and byoHandoffKey for BrokerFunction.",
      );
    }
    const byoDb =
      multiTenant &&
      props.vpc !== undefined &&
      props.databaseSecret !== undefined &&
      props.databaseName !== undefined
        ? {
            vpc: props.vpc,
            databaseSecret: props.databaseSecret,
            databaseName: props.databaseName,
          }
        : undefined;
    const keyPattern = (pattern: string) =>
      multiTenant ? `${TENANT_PREFIX}*/${pattern}` : pattern;
    const stored = props.providers.flatMap((provider) =>
      provider.credential === undefined
        ? []
        : [{ ...provider.credential, id: provider.providerId }],
    );
    const bedrockLimit = Math.min(Math.max(props.maxConcurrency, 1), 64);
    const bedrockProviders = multiTenant
      ? [
          ...new Map(
            [...props.providers, ...(props.verifierProviders ?? [])]
              .filter(
                (provider) => provider.credential === undefined && provider.auth === "bedrock",
              )
              .map((provider) => [provider.providerId, provider]),
          ).values(),
        ]
      : [];
    const fn = lgtmooseFunction(this, "BrokerFunction", {
      entry: props.brokerHandler ?? BROKER_HANDLER,
      description: "Leases the reviewers' model credentials around each sandbox task.",
      memorySize: 256,
      timeout: Duration.seconds(30),
      ...(byoDb === undefined
        ? {}
        : {
            vpc: byoDb.vpc,
            vpcSubnets: props.controlSubnets,
            securityGroups: [props.controlSecurityGroup],
            bundling: { externalModules: ["pg-native"] },
          }),
      environment: {
        ARTIFACT_BUCKET: props.artifactBucket.bucketName,
        ...(multiTenant ? { MULTI_TENANT: "true" } : {}),
        ...(byoDb === undefined
          ? {}
          : {
              DATABASE_SECRET_ARN: byoDb.databaseSecret.secretArn,
              DATABASE_NAME: byoDb.databaseName,
              // Lets Node verify the RDS server certificate.
              NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
            }),
        ...(props.artifactEncryptionKey === undefined
          ? {}
          : { ARTIFACT_KMS_KEY_ID: props.artifactEncryptionKey.keyArn }),
        ...(props.byoHandoffKey === undefined
          ? {}
          : { LGTMOOSE_BYO_HANDOFF_KMS_KEY: props.byoHandoffKey.keyArn }),
        ...(multiTenant ? props.priceEnv : {}),
        LGTMOOSE_LEASE_TTL_SECONDS: String(LEASE_TTL.toSeconds()),
        ...(props.personal === undefined
          ? {}
          : {
              LGTMOOSE_PERSONAL_PROVIDERS: props.personal.chainEnv,
              LGTMOOSE_HANDOFF_KMS_KEY: props.personal.handoffKey.keyArn,
            }),
        LGTMOOSE_CREDENTIALS: JSON.stringify(
          Object.fromEntries([
            ...stored.map((credential) => [
              credential.id,
              {
                secretId: secretId(credential.secret),
                ...(multiTenant && credential.harness !== undefined
                  ? { harness: credential.harness }
                  : {}),
                auth: credential.auth,
                limit: credential.limit,
              },
            ]),
            ...bedrockProviders.map((provider) => [
              provider.providerId,
              {
                ...(provider.harness === undefined ? {} : { harness: provider.harness }),
                auth: "bedrock",
                limit: bedrockLimit,
              },
            ]),
          ]),
        ),
      },
      // The audit log: which run and batch used which credential version.
      logGroup: new LogGroup(this, "BrokerLogs", {
        retention: props.auditRetention,
        removalPolicy: RemovalPolicy.RETAIN,
      }),
    });
    this.brokerFunction = fn;
    checkEnvironmentSize(fn, "credential broker");
    if (byoDb !== undefined) {
      byoDb.databaseSecret.grantRead(fn);
    }
    const bucket = props.artifactBucket;
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        resources: [bucket.arnForObjects(keyPattern(`${LEASE_PREFIX}*`))],
      }),
    );
    // A batch's output, to tell an auth failure; and a sign-in's refreshed auth.json.
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [
          bucket.arnForObjects(keyPattern(`${RUN_PREFIX}*/batches/*/output.json`)),
          bucket.arnForObjects(keyPattern(`${RUN_PREFIX}*/batches/*/credential.json`)),
        ],
      }),
    );
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:DeleteObject"],
        resources: [bucket.arnForObjects(keyPattern(`${RUN_PREFIX}*/batches/*/credential.json`))],
      }),
    );
    // Their state and version, never their values...
    if (stored.length > 0) {
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:DescribeSecret", "secretsmanager:ListSecretVersionIds"],
          resources: stored.map((credential) => secretArnPattern(credential.secret)),
        }),
      );
    }
    if (props.personal !== undefined) {
      // PR authors' own credentials (NIC-1230): the broker alone reads them, to seal each one
      // into the one-time handoff for the task that runs it, and writes a ChatGPT sign-in's
      // refreshed auth.json back to its owner's secret. No task definition, task role or
      // execution role can read them.
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: [
            "secretsmanager:DescribeSecret",
            "secretsmanager:ListSecretVersionIds",
            "secretsmanager:GetSecretValue",
            "secretsmanager:PutSecretValue",
          ],
          resources: [
            Stack.of(this).formatArn({
              service: "secretsmanager",
              resource: "secret",
              resourceName: `${PERSON_SECRET_PREFIX}*`,
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          ],
        }),
      );
      // Their leases, the sealed handoffs, and each batch's record of the attempt.
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
          resources: [
            bucket.arnForObjects(keyPattern(`${PERSON_LEASE_PREFIX}*`)),
            bucket.arnForObjects(keyPattern(`${HANDOFF_PREFIX}*`)),
          ],
        }),
      );
      // Their refreshed ChatGPT sign-ins: read, and deleted once stored or refused.
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:GetObject", "s3:DeleteObject"],
          resources: [bucket.arnForObjects(keyPattern(`${PERSON_REFRESH_PREFIX}*`))],
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:PutObject"],
          resources: [bucket.arnForObjects(keyPattern(`${RUN_PREFIX}*/batches/*/attempts/*`))],
        }),
      );
      // Sealing: Encrypt with the handoff key, only under the handoff context. Never Decrypt.
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["kms:Encrypt"],
          resources: [props.personal.handoffKey.keyArn],
          conditions: handoffContextCondition(undefined, multiTenant),
        }),
      );
    }
    if (multiTenant && props.artifactEncryptionKey !== undefined) {
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["kms:Decrypt", "kms:GenerateDataKey*", "kms:DescribeKey"],
          resources: [props.artifactEncryptionKey.keyArn],
          conditions: {
            Null: { [`kms:EncryptionContext:${TENANT_PRINCIPAL_TAG}`]: "false" },
          },
        }),
      );
    }
    if (multiTenant) {
      // Per-tenant BYO model credentials and cross-account Bedrock AssumeRole leasing (NIC-1554):
      // only `lgtmoose/tenant/*` secrets, STS AssumeRole with a tenant-bound ExternalId,
      // tenant-scoped handoff S3 writes/deletes, and ByoHandoffKey encryption under { run, batch, tenant, provider }.
      if (props.personal === undefined) {
        fn.addToRolePolicy(
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["s3:PutObject", "s3:DeleteObject"],
            resources: [bucket.arnForObjects(keyPattern(`${HANDOFF_PREFIX}*`))],
          }),
        );
      }
      if (props.byoHandoffKey !== undefined) {
        fn.addToRolePolicy(
          new PolicyStatement({
            effect: Effect.ALLOW,
            actions: ["kms:Encrypt", "kms:GenerateDataKey*"],
            resources: [props.byoHandoffKey.keyArn],
            conditions: byoHandoffContextCondition(),
          }),
        );
      }
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"],
          resources: [
            Stack.of(this).formatArn({
              service: "secretsmanager",
              resource: "secret",
              resourceName: "lgtmoose/tenant/*",
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
            Stack.of(this).formatArn({
              service: "secretsmanager",
              resource: "secret",
              resourceName: "lgtmoose/provider/*",
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          ],
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
          resources: [bucket.arnForObjects("credentials/commercial-pool/*")],
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["sts:AssumeRole"],
          resources: ["arn:aws:iam::*:role/*"],
          conditions: {
            StringLike: { "sts:ExternalId": "lgtmoose-*" },
          },
        }),
      );
    }
    // Objects that may be missing (a batch's output, a lease given back) read as NoSuchKey.
    fn.addToRolePolicy(listBucket(bucket));
    // ...except for a ChatGPT sign-in, whose refreshed auth.json it stores after checking it's
    // for the same account.
    const signIns = stored.filter((credential) => credential.auth === "chatgpt-login");
    if (signIns.length > 0) {
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"],
          resources: signIns.map((credential) => secretArnPattern(credential.secret)),
        }),
      );
    }
    return fn;
  }

  /**
   * One attempt that leases its provider's credential: take a lease (waiting while every slot is
   * in use), presign, run the sandbox task, and give the lease back. A failure after the lease
   * gives it back too, then fails the attempt for the attempt's own retries.
   */
  private leased(
    fn: LambdaFunction,
    providerId: string,
    suffix: string,
    presign: LambdaInvoke,
    sandbox: EcsRunTask,
    multiTenant: boolean,
  ): IChainable {
    const batchRef = {
      providerId,
      runId: JsonPath.stringAt("$.runId"),
      index: JsonPath.numberAt("$.index"),
      ...(multiTenant ? { tenantId: JsonPath.stringAt("$.tenantId") } : {}),
    };
    const acquire = new LambdaInvoke(this, `Lease${suffix}`, {
      lambdaFunction: fn,
      payload: TaskInput.fromObject({
        action: "acquire",
        ...batchRef,
        executionArn: JsonPath.stringAt("$$.Execution.Id"),
      }),
      payloadResponseOnly: true,
      resultPath: "$.lease",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    acquire.addRetry({
      errors: [CREDENTIAL_BUSY],
      interval: LEASE_WAIT.first,
      maxDelay: LEASE_WAIT.max,
      backoffRate: 1.5,
      maxAttempts: LEASE_WAIT.attempts,
      jitterStrategy: JitterType.FULL,
    });
    // Lambda's own transient errors are retried by LambdaInvoke's default retry.
    const release = (id: string) => {
      const step = new LambdaInvoke(this, id, {
        lambdaFunction: fn,
        payload: TaskInput.fromObject({
          action: "release",
          ...batchRef,
          lease: JsonPath.objectAt("$.lease"),
        }),
        payloadResponseOnly: true,
        resultPath: JsonPath.DISCARD,
        taskTimeout: Timeout.duration(Duration.minutes(1)),
      });
      step.addRetry({
        errors: [Errors.ALL],
        interval: Duration.seconds(5),
        maxAttempts: 4,
        backoffRate: 2,
        jitterStrategy: JitterType.FULL,
      });
      return step;
    };
    // A release that keeps failing doesn't fail the batch: its review is done, and the lease
    // expires (`LEASE_TTL`). A refreshed auth.json is then stored by whoever takes the slot.
    const done = new Pass(this, `Released${suffix}`);
    const releaseAfterTask = release(`Release${suffix}`);
    releaseAfterTask.addCatch(done, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
    const attemptFailed = new Fail(this, `AttemptFailed${suffix}`, {
      ...(multiTenant
        ? {
            errorPath: JsonPath.format(
              `${SANDBOX_FAILED}.{}`,
              JsonPath.stringAt("$.lease.billingSource"),
            ),
          }
        : { error: SANDBOX_FAILED }),
      cause: "The sandbox attempt failed; its credential lease was given back.",
    });
    const releaseAfterFailure = release(`ReleaseAfterFailure${suffix}`);
    releaseAfterFailure.addCatch(attemptFailed, {
      errors: [Errors.ALL],
      resultPath: JsonPath.DISCARD,
    });
    const failedAfterLease = releaseAfterFailure.next(attemptFailed);
    for (const step of [presign, sandbox]) {
      step.addCatch(failedAfterLease, { errors: [Errors.ALL], resultPath: "$.attemptError" });
    }
    return acquire.next(presign).next(sandbox).next(releaseAfterTask).next(done);
  }
}
