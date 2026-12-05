import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ArnFormat, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type { ISecurityGroup, SubnetSelection } from "aws-cdk-lib/aws-ec2";
import type { ContainerDefinition, ICluster, TaskDefinition } from "aws-cdk-lib/aws-ecs";
import { Effect, Policy, PolicyStatement, Role } from "aws-cdk-lib/aws-iam";
import { LogGroup, type RetentionDays } from "aws-cdk-lib/aws-logs";
import type { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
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
  PERSON_LIMITED_ROUNDS,
  PERSON_LIMITED_WAIT_MS,
  SANDBOX_TRIES,
  PERSON_SECRET_PREFIX,
} from "@lgtmoose/config";
import { HANDOFF_PREFIX, PERSON_LEASE_PREFIX, PERSON_REFRESH_PREFIX } from "@lgtmoose/pipeline";
import { checkEnvironmentSize, lgtmooseFunction } from "./lambda.js";
import { secretArnPattern, secretId } from "./secret-ref.js";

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
): Record<string, Record<string, unknown>> {
  return {
    "ForAllValues:StringEquals": { "kms:EncryptionContextKeys": [...HANDOFF_CONTEXT_KEYS] },
    Null: Object.fromEntries(
      HANDOFF_CONTEXT_KEYS.map((key) => [`kms:EncryptionContext:${key}`, "false"]),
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
 * When every personal credential a PR author has is limited and the deployment waits for them,
 * how long a batch waits before it tries them again, and how many rounds it tries: past the
 * longest cooldown for a limit, as under docker compose (`PERSON_LIMITED_WAIT_MS` and
 * `PERSON_LIMITED_ROUNDS` in @lgtmoose/config).
 */
export const PERSON_LIMITED_WAIT = Duration.millis(PERSON_LIMITED_WAIT_MS);
export { PERSON_LIMITED_ROUNDS };

/** Errors the broker throws on purpose (credentials.ts in @lgtmoose/control). */
export const CREDENTIAL_BUSY = "Lgtmoose.CredentialBusy";
/** A personal release that kept failing after judging a limit (`PersonReleaseLimitedError`). */
export const PERSON_RELEASE_LIMITED = "Lgtmoose.PersonReleaseLimited";
const CREDENTIAL_UNAVAILABLE = "Lgtmoose.CredentialUnavailable";
/** A sandbox attempt that failed after taking its lease, once the lease is given back. */
const SANDBOX_FAILED = "Lgtmoose.SandboxFailed";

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
/** The model's own limit on one batch, which the control task passes to the sandbox. */
export const BATCH_TIMEOUT = Duration.minutes(20);
/** Image pull, checkout download and extraction on top of the model's limit. */
const SANDBOX_OVERHEAD = Duration.minutes(10);
/** How often a failed sandbox task is started, the first time included (`SANDBOX_TRIES`). */
const SANDBOX_ATTEMPTS = SANDBOX_TRIES;

/** How long a batch's presigned URLs last: one attempt, with room to start the task. */
const URL_TTL = BATCH_TIMEOUT.plus(SANDBOX_OVERHEAD).plus(Duration.minutes(15));

/**
 * How long a credential lease lasts if it's never given back (its execution died): longer than
 * one sandbox attempt may run, with room to start it.
 */
export const LEASE_TTL = BATCH_TIMEOUT.plus(SANDBOX_OVERHEAD).plus(Duration.minutes(10));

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
   * Seconds batches after the first wait before their first state. 0 starts them all at once.
   * The wait lets the first batch write the shared prompt into the cache.
   */
  batchStaggerSeconds: number;
  /** How long the broker's audit log is kept. */
  auditRetention: RetentionDays;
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
}

/** One provider a batch can be reviewed on: its sandbox task, and its credential if stored. */
export interface ReviewProvider {
  providerId: string;
  sandbox: { taskDefinition: TaskDefinition; container: ContainerDefinition };
  /**
   * The provider's stored credential, which each attempt on it leases around its sandbox task.
   * None for a Bedrock provider: it signs with the task role and has nothing to lease.
   */
  credential?: {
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
 * Batch 0 starts immediately. Every later batch waits `seconds`, so the first batch can write
 * the shared prompt into the cache before the others send the same prefix. `0` starts them all
 * at once.
 */
function staggeredStart(scope: Construct, batch: IChainable, seconds: number): IChainable {
  if (seconds === 0) return batch;
  const stagger = new Wait(scope, "Stagger", {
    time: WaitTime.duration(Duration.seconds(seconds)),
  });
  stagger.next(batch);
  return new Choice(scope, "Stagger?")
    .when(Condition.numberGreaterThan("$.index", 0), stagger)
    .otherwise(batch);
}

export class ReviewWorkflow extends Construct {
  readonly stateMachine: StateMachine;

  constructor(scope: Construct, id: string, props: ReviewWorkflowProps) {
    super(scope, id);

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

    const prepare = runControl(
      "Prepare",
      [
        { name: "LGTMOOSE_COMMAND", value: "prepare" },
        {
          name: "LGTMOOSE_JOB",
          value: JsonPath.jsonToString(JsonPath.objectAt("$$.Execution.Input")),
        },
        { name: "LGTMOOSE_TASK_TOKEN", value: JsonPath.taskToken },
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
      entry: PRESIGN_HANDLER,
      description: "Presigns one review batch's S3 URLs for its sandbox task.",
      memorySize: 256,
      timeout: Duration.seconds(30),
      environment: {
        ARTIFACT_BUCKET: props.artifactBucket.bucketName,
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
      assumedBy: presignFunction.role!,
      maxSessionDuration: PRESIGNER_SESSION,
      description: "Signs review batches' S3 URLs (assumed by the presign function).",
    });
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
      let onward: IChainable = failed;
      const last = providers.length - 1;
      for (let i = last; i >= 0; i -= 1) {
        const provider = providers[i]!;
        let suffix = `-${provider.providerId}`;
        if (i === 0) suffix = label;
        else if (label !== "") suffix = `${label}-${provider.providerId}`;
        const attempt = this.attempt(props, presignFunction, provider, suffix);
        const outcome = (extra: Record<string, unknown>) =>
          new LambdaInvoke(
            this,
            `${extra.failed === true ? "RecordFailed" : "CheckOutcome"}${suffix}`,
            {
              lambdaFunction: presignFunction,
              payload: TaskInput.fromObject({
                action: "outcome",
                runId: JsonPath.stringAt("$.runId"),
                index: JsonPath.numberAt("$.index"),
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
        const recordFailed = outcome({ failed: true });
        recordFailed.addCatch(onward, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
        recordFailed.next(onward);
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
        : this.personalAttempt(props, props.personal, presignFunction, reviewChain);

    // Every batch starts on the reviewer's provider, so at most as many run at once as its
    // credential allows (`credentialConcurrency`); the broker's leases also cap it across
    // reviews, and a batch waiting for a slot waits in its lease step, not in a sandbox task.
    const concurrency = Math.min(props.maxConcurrency, first?.credential?.limit ?? Infinity);
    const batches = new MapState(this, "Batches", {
      itemsPath: "$.prepared.batches",
      maxConcurrency: concurrency,
      itemSelector: {
        runId: JsonPath.stringAt("$.prepared.runId"),
        index: JsonPath.numberAt("$$.Map.Item.Value.index"),
        // The batch as prepare listed it: with `person` when it tries the PR author's own token
        // first (`PrepareOutput.batches`). The whole item, which is always there, so a batch
        // without one reads no missing path.
        ...(props.personal === undefined ? {} : { item: JsonPath.objectAt("$$.Map.Item.Value") }),
      },
      resultPath: JsonPath.DISCARD,
    });
    batches.itemProcessor(staggeredStart(this, batch, props.batchStaggerSeconds));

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
    // No shared provider: the control task plans no verifier runs (`planVerification`), so there's
    // nothing to run them on and no Verify state.
    let verifyBatches: MapState | undefined;
    if (verifyFirst === undefined) {
      planVerification.next(post);
    } else {
      verifyBatches = new MapState(this, "Verify", {
        itemsPath: "$.verification.batches",
        maxConcurrency: Math.min(props.maxConcurrency, verifyFirst.credential?.limit ?? Infinity),
        itemSelector: {
          runId: JsonPath.stringAt("$.prepared.runId"),
          index: JsonPath.numberAt("$$.Map.Item.Value.index"),
        },
        resultPath: JsonPath.DISCARD,
      });
      // No stagger: each verifier prompt is its own findings, not a shared prefix.
      verifyBatches.itemProcessor(providerChain(verifyProviders, "Verify"));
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
  brokerFunction: NodejsFunction | undefined;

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
    presignFunction: NodejsFunction,
    provider: ReviewProvider,
    suffix: string,
  ): Parallel {
    const presign = new LambdaInvoke(this, `Presign${suffix}`, {
      lambdaFunction: presignFunction,
      payload: TaskInput.fromObject({
        runId: JsonPath.stringAt("$.runId"),
        index: JsonPath.numberAt("$.index"),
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
            ...(provider.model === undefined
              ? []
              : [{ name: "LGTMOOSE_MODEL", value: provider.model }]),
          ],
        },
      ],
      resultPath: JsonPath.DISCARD,
      taskTimeout: Timeout.duration(BATCH_TIMEOUT.plus(SANDBOX_OVERHEAD)),
    });

    const attempt = new Parallel(this, `Attempt${suffix}`, { resultPath: JsonPath.DISCARD });
    attempt.branch(
      provider.credential === undefined
        ? presign.next(sandbox)
        : this.leased(this.broker(props), provider.providerId, suffix, presign, sandbox),
    );
    // Waiting for a credential slot has its own retries; a credential that can't be used won't
    // be fixed by another attempt.
    attempt.addRetry({ errors: [CREDENTIAL_BUSY, CREDENTIAL_UNAVAILABLE], maxAttempts: 0 });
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
   * `PERSON_LIMITED_WAIT` and tries them again, up to `PERSON_LIMITED_ROUNDS` times, then goes to
   * the chain. With `item.person.stayWhenLimited` (`whenLimited: "wait"`), the first limited one
   * ends the round, so the batch waits on the first credential the author has. With
   * `item.person.moveOnWhenLimited` (`whenLimited: "shared"`), a limit or any other fallback from
   * a credential goes straight to the chain.
   */
  private personalAttempt(
    props: ReviewWorkflowProps,
    personal: NonNullable<ReviewWorkflowProps["personal"]>,
    presignFunction: NodejsFunction,
    chain: IChainable,
  ): IChainable {
    // The round's start: none limited yet, and none fell back for another reason.
    const start = new Pass(this, "PersonalRound", {
      result: Result.fromObject({ limited: false }),
      resultPath: "$.personLimited",
    });
    const noneFellBack = new Pass(this, "PersonalRoundOther", {
      result: Result.fromObject({ fellBack: false }),
      resultPath: "$.personOther",
    });
    start.next(noneFellBack);
    // After the last provider: wait for a slot, or the chain.
    const waited = new Pass(this, "PersonalWaited", {
      parameters: { "n.$": "States.MathAdd($.personRound.n, 1)" },
      resultPath: "$.personRound",
    });
    waited.next(start);
    const wait = new Wait(this, "PersonalWait", {
      comment: "Every personal credential the author has is limited: wait for a slot.",
      time: WaitTime.duration(PERSON_LIMITED_WAIT),
    });
    wait.next(waited);
    // Every round adds events to the execution's history (25,000 at most), and the batches run
    // in an inline map. Prepare caps the batches that get a personal chain, and those that wait
    // (`personalBatchPlan`); personal-credentials.test checks a round's longest path against
    // `PERSON_ATTEMPT_EVENTS`.
    // Whether to wait at all: no wait after the last round, nor once the run waited them out
    // (`personWaitCheck`), so a run waits about one wait period however its batches are
    // scheduled. The broker records the wait spent after a batch's last round.
    const lastRound = Condition.numberLessThan("$.personRound.n", PERSON_LIMITED_ROUNDS - 1);
    const waitCheck = new LambdaInvoke(this, "PersonalWaitCheck", {
      lambdaFunction: this.broker(props),
      payload: TaskInput.fromObject({
        action: "wait-check",
        userId: JsonPath.numberAt("$.item.person.userId"),
        providers: JsonPath.listAt("$.item.person.providers"),
        runId: JsonPath.stringAt("$.runId"),
        index: JsonPath.numberAt("$.index"),
        round: JsonPath.numberAt("$.personRound.n"),
        rounds: PERSON_LIMITED_ROUNDS,
      }),
      payloadResponseOnly: true,
      resultPath: "$.personWaitCheck",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    waitCheck.next(
      new Choice(this, "PersonalWaitCheck?")
        .when(Condition.booleanEquals("$.personWaitCheck.wait", true), wait)
        .otherwise(chain),
    );
    // A check that failed: the rounds alone decide, as before the run-wide limit.
    waitCheck.addCatch(
      new Choice(this, "PersonalWaitCheckFailed?").when(lastRound, wait).otherwise(chain),
      { errors: [Errors.ALL], resultPath: JsonPath.DISCARD },
    );
    const waitChoice = new Choice(this, "PersonalWait?")
      .when(
        Condition.and(
          Condition.booleanEquals("$.item.person.waitWhenLimited", true),
          Condition.booleanEquals("$.personLimited.limited", true),
          // A credential that fell back for another reason won't do better after a wait.
          Condition.booleanEquals("$.personOther.fellBack", false),
        ),
        waitCheck,
      )
      .otherwise(chain);
    let onward: IChainable = waitChoice;
    for (let j = personal.providers.length - 1; j >= 0; j -= 1) {
      onward = this.personalProviderAttempt(
        props,
        personal.providers[j]!,
        j,
        presignFunction,
        onward,
        waitChoice,
        chain,
      );
    }
    noneFellBack.next(onward);
    const first = new Pass(this, "PersonalStart", {
      result: Result.fromObject({ n: 0 }),
      resultPath: "$.personRound",
    });
    first.next(start);
    return new Choice(this, "Personal?")
      .when(
        Condition.and(
          Condition.isPresent("$.item.person.userId"),
          Condition.isPresent("$.item.person.providers"),
        ),
        first,
      )
      .otherwise(chain);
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
    presignFunction: NodejsFunction,
    onward: IChainable,
    waitChoice: IChainable,
    chain: IChainable,
  ): IChainable {
    const fn = this.broker(props);
    // Upper case: no provider id can have it, so no fallback provider's state shares a name.
    const suffix = `-Person-${provider.providerId}`;
    const ref = {
      userId: JsonPath.numberAt("$.item.person.userId"),
      runId: JsonPath.stringAt("$.runId"),
      index: JsonPath.numberAt("$.index"),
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
          ],
        },
      ],
      resultPath: JsonPath.DISCARD,
      taskTimeout: Timeout.duration(BATCH_TIMEOUT.plus(SANDBOX_OVERHEAD)),
    });

    const leaseRef = {
      slot: JsonPath.numberAt("$.personLease.slot"),
      holder: JsonPath.stringAt("$.personLease.holder"),
      versionId: JsonPath.stringAt("$.personLease.versionId"),
    };
    // What may follow this attempt, for the broker to judge a fallback by (`followsAttempt`).
    const follow = {
      shared: props.providers.length > 0,
      later: (props.personal?.providers ?? []).slice(position + 1).map((later) => later.providerId),
      person: JsonPath.objectAt("$.item.person"),
      round: JsonPath.numberAt("$.personRound.n"),
      rounds: PERSON_LIMITED_ROUNDS,
      // Set at each round's start (`PersonalRoundOther`). A path only: the value stays a boolean.
      fellBack: JsonPath.stringAt("$.personOther.fellBack"),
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
    const unusable = new Pass(this, `Unusable${suffix}`, {
      result: Result.fromObject({ used: true }),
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
      result: Result.fromObject({ used: false }),
      resultPath: "$.personUsed",
    });
    unused.next(lease);
    const used = new Pass(this, `Used${suffix}`, {
      result: Result.fromObject({ used: true }),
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
        // value): under `whenLimited: "wait"` or `"shared"` it counts as used, so the shared
        // chain takes the batch. Otherwise it's as if nothing were stored: it neither ran nor
        // blocks a wait.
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
    // goes to the shared chain, never the next personal provider.
    const staying = Condition.and(
      Condition.isPresent("$.item.person.stayWhenLimited"),
      Condition.booleanEquals("$.item.person.stayWhenLimited", true),
    );
    // A credential that was used and fell back for something other than a limit: the round
    // doesn't wait for it (`PersonalWait?`), and under "wait" the shared chain takes the batch.
    const fellBack = new Pass(this, `FellBack${suffix}`, {
      result: Result.fromObject({ fellBack: true }),
      resultPath: "$.personOther",
    });
    fellBack.next(
      new Choice(this, `Stay${suffix}After?`)
        .when(Condition.or(staying, movingOn), chain)
        .otherwise(onward),
    );
    // The sandbox failed for good after the credential was handed over (its release recorded
    // why): as a fallback from it.
    attempt.addCatch(fellBack, { errors: [SANDBOX_FAILED], resultPath: "$.error" });
    // Anything else (the lease step itself failed): nothing was used, so the next provider;
    // under "wait", which uses only the first the author has, the shared chain.
    attempt.addCatch(
      new Choice(this, `LeaseFailed${suffix}?`).when(staying, chain).otherwise(onward),
      { errors: [Errors.ALL], resultPath: "$.error" },
    );
    attempt.next(
      new Choice(this, `FallBack${suffix}?`)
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
            Condition.booleanEquals("$.personal.used", true),
          ),
          fellBack,
        )
        .when(Condition.booleanEquals("$.personal.fallback", true), onward)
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
  private broker(props: ReviewWorkflowProps): NodejsFunction {
    if (this.brokerFunction !== undefined) return this.brokerFunction;
    const stored = props.providers.flatMap((provider) =>
      provider.credential === undefined
        ? []
        : [{ ...provider.credential, id: provider.providerId }],
    );
    const fn = lgtmooseFunction(this, "BrokerFunction", {
      entry: BROKER_HANDLER,
      description: "Leases the reviewers' model credentials around each sandbox task.",
      memorySize: 256,
      timeout: Duration.seconds(30),
      environment: {
        ARTIFACT_BUCKET: props.artifactBucket.bucketName,
        LGTMOOSE_LEASE_TTL_SECONDS: String(LEASE_TTL.toSeconds()),
        ...(props.personal === undefined
          ? {}
          : {
              LGTMOOSE_PERSONAL_PROVIDERS: props.personal.chainEnv,
              LGTMOOSE_HANDOFF_KMS_KEY: props.personal.handoffKey.keyArn,
            }),
        LGTMOOSE_CREDENTIALS: JSON.stringify(
          Object.fromEntries(
            stored.map((credential) => [
              credential.id,
              {
                secretId: secretId(credential.secret),
                auth: credential.auth,
                limit: credential.limit,
              },
            ]),
          ),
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
    const bucket = props.artifactBucket;
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        resources: [bucket.arnForObjects(`${LEASE_PREFIX}*`)],
      }),
    );
    // A batch's output, to tell an auth failure; and a sign-in's refreshed auth.json.
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:GetObject"],
        resources: [
          bucket.arnForObjects(`${RUN_PREFIX}*/batches/*/output.json`),
          bucket.arnForObjects(`${RUN_PREFIX}*/batches/*/credential.json`),
        ],
      }),
    );
    fn.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ["s3:DeleteObject"],
        resources: [bucket.arnForObjects(`${RUN_PREFIX}*/batches/*/credential.json`)],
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
            bucket.arnForObjects(`${PERSON_LEASE_PREFIX}*`),
            bucket.arnForObjects(`${HANDOFF_PREFIX}*`),
          ],
        }),
      );
      // Their refreshed ChatGPT sign-ins: read, and deleted once stored or refused.
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:GetObject", "s3:DeleteObject"],
          resources: [bucket.arnForObjects(`${PERSON_REFRESH_PREFIX}*`)],
        }),
      );
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["s3:PutObject"],
          resources: [bucket.arnForObjects(`${RUN_PREFIX}*/batches/*/attempts/*`)],
        }),
      );
      // Sealing: Encrypt with the handoff key, only under the handoff context. Never Decrypt.
      fn.addToRolePolicy(
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["kms:Encrypt"],
          resources: [props.personal.handoffKey.keyArn],
          conditions: handoffContextCondition(),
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
    fn: NodejsFunction,
    providerId: string,
    suffix: string,
    presign: LambdaInvoke,
    sandbox: EcsRunTask,
  ): IChainable {
    const batchRef = {
      providerId,
      runId: JsonPath.stringAt("$.runId"),
      index: JsonPath.numberAt("$.index"),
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
      error: SANDBOX_FAILED,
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
