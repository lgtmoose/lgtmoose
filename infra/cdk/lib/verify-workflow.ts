import { VERIFY_SECRET_PREFIX, VERIFY_SETTING_PREFIX } from "@lgtmoose/config";
import { ArnFormat, Aws, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type { ISecurityGroup, SubnetSelection } from "aws-cdk-lib/aws-ec2";
import type { ContainerDefinition, ICluster, TaskDefinition } from "aws-cdk-lib/aws-ecs";
import { Effect, Policy, PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { Function as LambdaFunction } from "aws-cdk-lib/aws-lambda";
import type { IQueue } from "aws-cdk-lib/aws-sqs";
import { LogGroup, type RetentionDays } from "aws-cdk-lib/aws-logs";
import {
  Choice,
  Condition,
  CustomState,
  DefinitionBody,
  Errors,
  Fail,
  IntegrationPattern,
  JitterType,
  JsonPath,
  LogLevel,
  Pass,
  Result,
  StateMachine,
  Succeed,
  TaskInput,
  Timeout,
  Wait,
  WaitTime,
} from "aws-cdk-lib/aws-stepfunctions";
import {
  CallAwsService,
  EcsFargateLaunchTarget,
  EcsRunTask,
  LambdaInvoke,
  type TaskEnvironmentVariable,
} from "aws-cdk-lib/aws-stepfunctions-tasks";
import { Construct } from "constructs";
import { CONTROL_STEP_TIMEOUT, TASK_HEARTBEAT } from "./review-workflow.js";
import { VERIFY_CONTAINERS, type VerifyRunTasks } from "./verify-run-tasks.js";
import { VERIFY_SETUP_CONTAINERS, type VerifySetupTasks } from "./verify-setup-tasks.js";

/** How often the workflow looks at the runner task (`RUNNER_POLL_SECONDS` in @lgtmoose/control). */
export const RUNNER_POLL = Duration.seconds(30);

/**
 * The longest a runner task may take before the outside stop: its longest own limit and the
 * start-up allowance (`MAX_RUN_MS` and `RUNNER_START_ALLOWANCE_MS` in @lgtmoose/control). The
 * runner's presigned URLs must outlive it; a CDK test checks they do.
 */
export const VERIFY_RUNNER_DEADLINE = Duration.minutes(40 + 10);

/**
 * The longest a setup task may take before the outside stop (NIC-1382): its fixed 20 minutes and
 * the start-up allowance (`SETUP_DEADLINE_MS` in @lgtmoose/control). Its URLs are signed before
 * it starts, so they must outlive it; a CDK test checks they do.
 */
export const VERIFY_SETUP_DEADLINE = Duration.minutes(20 + 10);

/** Why a run with `verify.setup` didn't start, as finish records it (NIC-1382). */
export const SETUP_FAILURES = {
  noTask: "no setup task for this base image",
  notStarted: "the setup task didn't start",
  failed: "a setup command failed",
  tooLarge: "setup's /work is past 4 GiB packed",
  timedOut: "setup outlived its 20-minute limit",
  other: "the setup task failed",
} as const;

/** RunTask failing to start a task: no capacity, throttling. Safe to retry. */
const ECS_START_ERRORS = ["ECS.AmazonECSException", "ECS.ServerException"];

export interface VerifyWorkflowProps {
  cluster: ICluster;
  retention: RetentionDays;
  control: { taskDefinition: TaskDefinition; container: ContainerDefinition };
  controlSubnets: SubnetSelection;
  controlSecurityGroup: ISecurityGroup;
  /** The run tasks, one per base image (NIC-1358). */
  runner: VerifyRunTasks;
  /** The sandbox subnets: no route out but the endpoints and the verify proxy. */
  runnerSubnets: SubnetSelection;
  runnerSecurityGroup: ISecurityGroup;
  /**
   * The setup tasks (NIC-1382), one per base image, and their security group, whose only way out
   * is the verify setup proxy. They run in the runner's subnets.
   */
  setup: { tasks: VerifySetupTasks; securityGroup: ISecurityGroup };
  /**
   * The review workflow's presign Lambda: its `verify-run` action signs the runner's URLs, its
   * `verify-setup` action the setup task's (NIC-1382).
   */
  presignFunction: LambdaFunction;
  /**
   * The gateway's job queue: finish asks for a pull request's decision again on it after a run
   * with `verify.blocking` (NIC-1396), or one that closed or lowered a blocking
   * finding (NIC-1616, NIC-2105).
   */
  jobQueue: IQueue;
  /** Multi-tenant Cloud mode: propagates `tenantId` from execution input into Presign and Finish steps. */
  multiTenant?: boolean;
}

/**
 * The verify workflow (NIC-1357), one execution per accepted `@lgtmoose verify`, started by the
 * conversation Lambda with `{ verifyRunId, installationId }` (verify-run-task.ts in
 * @lgtmoose/control):
 *
 * 1. Prepare (control task, waits for its task token): reads the run's environment secret, clones
 *    the head, stores the checkout and the runner's input (the environment's values and the
 *    run's nonce in it) under the run's keys, and says whether to start the runner and how many
 *    looks (`polls`, every `RUNNER_POLL`) its time limit and start-up allow.
 * 2. Setup, for a run with `verify.setup` (NIC-1382): presign the setup task's URLs (GETs for the
 *    checkout and the setup input, a PUT for its packed `/work`), start the setup task of the
 *    run's base image in the runner's subnets with the setup security group, look at it every
 *    `RUNNER_POLL` until it stops or `setupPolls` run out, and stop it. Its carrier's exit code
 *    says whether `/work` was uploaded (0); anything else runs finish with a reason
 *    (`SETUP_FAILURES`). The run task is signed and started only after the setup task has
 *    stopped.
 * 3. Presign (the presign Lambda): a GET for the checkout, or for the packed `/work` after a
 *    setup task, and the input, a PUT for the result.
 * 4. Start the run task of the run's base image (NIC-1358), in the sandbox subnets with the
 *    runner's security group and no task role (NIC-1398): fetch gets the GETs, the executor the
 *    PUT, and the app nothing. A fixed map in the definition picks the task definition by the
 *    image name prepare gives; an image with none runs finish with the reason "no run task for
 *    this base image". It's started request-response, so the workflow has its task ARN to stop it
 *    by. A start that gives no task runs finish with the reason "the runner task didn't start".
 * 5. Look at the task every `RUNNER_POLL` until it has stopped, ECS no longer describes it, or the
 *    polls run out.
 * 6. Stop the task, whether it has stopped or not: the outside stop when it outlived its limit,
 *    and a no-op when it ended on its own.
 * 7. Finish (control task): deletes the run's input and setup objects, settles the run's reserved
 *    runner compute at its tasks' time as ECS reports it, by the tasks' ARNs (NIC-1381; the
 *    setup task's is "" until one started), then records the run
 *    from its result. After a run with `verify.blocking`, or one that closed or lowered a blocking
 *    finding (NIC-1616, NIC-2105), it queues the claims-only run that decides the pull request again on the job
 *    queue (NIC-1396).
 *
 * A step that fails for good runs finish with the error's name, then fails the execution. That
 * finish names no run task, so the run's reservation settles at 0, or at a setup task's time
 * once one started. A task ECS started anyway (a start that timed out or was retried) isn't
 * counted.
 */
export class VerifyWorkflow extends Construct {
  readonly stateMachine: StateMachine;

  constructor(scope: Construct, id: string, props: VerifyWorkflowProps) {
    super(scope, id);
    const multiTenant = props.multiTenant === true;
    const control = (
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
    const retry = {
      interval: Duration.seconds(15),
      backoffRate: 2,
      jitterStrategy: JitterType.FULL,
    };

    const prepare = control(
      "Prepare",
      [
        { name: "LGTMOOSE_COMMAND", value: "verify-run-prepare" },
        {
          name: "LGTMOOSE_JOB",
          value: JsonPath.jsonToString(JsonPath.objectAt("$$.Execution.Input")),
        },
        { name: "LGTMOOSE_TASK_TOKEN", value: JsonPath.taskToken },
      ],
      IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      "$.prepared",
    );
    prepare.addRetry({ errors: [Errors.ALL], maxAttempts: 2, ...retry });

    const finishWith = (name: string, more: TaskEnvironmentVariable[]) => {
      const step = control(
        name,
        [
          { name: "LGTMOOSE_COMMAND", value: "verify-run-finish" },
          { name: "LGTMOOSE_VERIFY_RUN_ID", value: JsonPath.stringAt("$.verifyRunId") },
          { name: "JOB_QUEUE_URL", value: props.jobQueue.queueUrl },
          ...(multiTenant
            ? [
                {
                  name: "LGTMOOSE_JOB",
                  value: JsonPath.jsonToString(JsonPath.objectAt("$$.Execution.Input")),
                },
              ]
            : []),
          // "" until a setup task started: finish counts its time too (NIC-1382).
          { name: "LGTMOOSE_VERIFY_SETUP_TASK_ARN", value: JsonPath.stringAt("$.setupTask.Arn") },
          ...more,
        ],
        IntegrationPattern.RUN_JOB,
        JsonPath.DISCARD,
      );
      step.addRetry({ errors: [Errors.ALL], maxAttempts: 3, ...retry });
      return step;
    };
    const taskArn = "$.runner.Tasks[0].TaskArn";
    // Reached only once the task started: its time, as ECS reports it, settles the run's compute.
    const finish = finishWith("Finish", [
      { name: "LGTMOOSE_VERIFY_TASK_ARN", value: JsonPath.stringAt(taskArn) },
    ]);
    // The error name only: an ECS task's cause describes the task, presigned URLs included.
    const failed = new Fail(this, "VerifyRunFailed", {
      error: "Lgtmoose.VerifyRunFailed",
      cause: "A step failed; the run is recorded as blocked.",
    });
    const finishFailed = finishWith("FinishFailed", [
      { name: "LGTMOOSE_ERROR", value: JsonPath.stringAt("$.error.Error") },
    ]);
    finishFailed.addCatch(failed, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
    finishFailed.next(failed);

    const presign = new LambdaInvoke(this, "Presign", {
      lambdaFunction: props.presignFunction,
      payload: TaskInput.fromObject({
        action: "verify-run",
        verifyRunId: JsonPath.stringAt("$.verifyRunId"),
        // After a setup task, the run's fetch gets its packed `/work` in place of the checkout.
        setup: JsonPath.stringAt("$.prepared.setup"),
        ...(multiTenant ? { tenantId: JsonPath.stringAt("$$.Execution.Input.tenantId") } : {}),
      }),
      payloadResponseOnly: true,
      resultPath: "$.presigned",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    presign.addRetry({ errors: [Errors.ALL], maxAttempts: 3, ...retry });

    // CDK's EcsRunTask takes one task definition, so the start is written out as it writes it,
    // with the task definition the run's base image picks.
    const runnerSubnets = props.cluster.vpc.selectSubnets(props.runnerSubnets).subnetIds;
    const urls = (name: string, path: string) => ({
      Name: name,
      Environment: [{ Name: "LGTMOOSE_VERIFY_URLS", "Value.$": path }],
    });
    const runTask = (
      name: string,
      family: string,
      securityGroup: ISecurityGroup,
      overrides: ReturnType<typeof urls>[],
      resultPath: string,
    ) => {
      const step = new CustomState(this, name, {
        stateJson: {
          Type: "Task",
          // Request-response: the workflow keeps the task's ARN, to stop it by.
          Resource: `arn:${Aws.PARTITION}:states:::ecs:runTask`,
          Parameters: {
            Cluster: props.cluster.clusterArn,
            "TaskDefinition.$": family,
            LaunchType: "FARGATE",
            NetworkConfiguration: {
              AwsvpcConfiguration: {
                Subnets: runnerSubnets,
                SecurityGroups: [securityGroup.securityGroupId],
                // The sandbox subnets have no route out; never give a task a public address.
                AssignPublicIp: "DISABLED",
              },
            },
            Overrides: { ContainerOverrides: overrides },
          },
          // The whole response: a RunTask that started nothing answers with no task, only a
          // failure, and a selector naming the first task would fail the execution where no
          // catch reaches.
          ResultPath: resultPath,
          TimeoutSeconds: Duration.minutes(1).toSeconds(),
        },
      });
      step.addRetry({ errors: ECS_START_ERRORS, maxAttempts: 3, ...retry });
      return step;
    };
    // The app container gets no URL.
    const start = runTask(
      "StartRunner",
      "$.runTask.family",
      props.runnerSecurityGroup,
      [
        urls(VERIFY_CONTAINERS.fetch, "$.presigned.fetch"),
        urls(VERIFY_CONTAINERS.executor, "$.presigned.executor"),
      ],
      "$.runner",
    );

    // Only tasks in this cluster: what the looks and the stop may name.
    const tasks = Stack.of(this).formatArn({
      service: "ecs",
      resource: "task",
      resourceName: `${props.cluster.clusterName}/*`,
      arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
    });
    const firstLook = new Pass(this, "PollStart", {
      parameters: { n: 0 },
      resultPath: "$.poll",
    });
    const wait = new Wait(this, "WaitForRunner", { time: WaitTime.duration(RUNNER_POLL) });
    const look = new CallAwsService(this, "LookAtRunner", {
      service: "ecs",
      action: "describeTasks",
      parameters: {
        Cluster: props.cluster.clusterArn,
        Tasks: JsonPath.array(JsonPath.stringAt(taskArn)),
      },
      iamResources: [tasks],
      // The whole response, as for the start: a task ECS no longer knows comes back as a failure.
      resultPath: "$.task",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    look.addRetry({ errors: [Errors.ALL], maxAttempts: 3, ...retry });
    const counted = new Pass(this, "PollCount", {
      parameters: { "n.$": "States.MathAdd($.poll.n, 1)" },
      resultPath: "$.poll",
    });
    const stop = new CallAwsService(this, "StopRunner", {
      service: "ecs",
      action: "stopTask",
      parameters: {
        Cluster: props.cluster.clusterArn,
        Task: JsonPath.stringAt(taskArn),
        Reason: "The verify run ended, or outlived its time limit.",
      },
      iamResources: [tasks],
      resultPath: JsonPath.DISCARD,
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    stop.addRetry({ errors: [Errors.ALL], maxAttempts: 3, ...retry });
    // A stop that can't be made still records the run; ECS ends the task at the runner's own limit.
    stop.addCatch(finish, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
    // Once its task is known, every way out stops it.
    look.addCatch(stop, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
    stop.next(finish);
    finish.addCatch(failed, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
    finish.next(new Succeed(this, "Recorded"));

    wait
      .next(look)
      .next(counted)
      .next(
        new Choice(this, "RunnerDone?")
          // A task ECS no longer describes is stopped too, as far as the workflow can tell.
          .when(Condition.isNotPresent("$.task.Tasks[0]"), stop)
          .when(Condition.stringEquals("$.task.Tasks[0].LastStatus", "STOPPED"), stop)
          .when(Condition.numberGreaterThanEqualsJsonPath("$.poll.n", "$.prepared.polls"), stop)
          .otherwise(wait),
      );

    for (const step of [prepare, presign, start]) {
      step.addCatch(finishFailed, { errors: [Errors.ALL], resultPath: "$.error" });
    }
    // The fixed map from base image to run task: a Choice on prepare's `image`, a Pass each. The
    // Pass names the task definition's family, with no revision, so RunTask starts its latest
    // revision: an execution keeps the definition it started with, and a deploy while it runs
    // deregisters the revision it would have named.
    const pickTask = new Choice(this, "RunTask?");
    props.runner.tasks.forEach(({ image, taskDefinition }, index) => {
      pickTask.when(
        Condition.stringEquals("$.prepared.image", image),
        new Pass(this, `RunTask${index + 1}`, {
          comment: image,
          parameters: { family: taskDefinition.family },
          resultPath: "$.runTask",
        }).next(start),
      );
    });
    pickTask.otherwise(
      new Pass(this, "NoRunTask", {
        parameters: { Error: "no run task for this base image" },
        resultPath: "$.error",
      }).next(finishFailed),
    );
    // A RunTask that started no task: recorded as blocked, with the reason, like a failed step.
    const notStarted = new Pass(this, "RunnerNotStarted", {
      parameters: { Error: "the runner task didn't start" },
      resultPath: "$.error",
    }).next(finishFailed);
    const started = new Choice(this, "RunnerStarted?")
      .when(Condition.isPresent(taskArn), firstLook.next(wait))
      .otherwise(notStarted);
    start.next(started);
    presign.next(pickTask);
    const setup = this.setupSteps(props, {
      runTask,
      urls,
      retry,
      tasks,
      finishFailed,
      presign,
    });

    // Finish names the setup task's ARN on every path: "" until one started.
    const begin = new Pass(this, "Begin", {
      result: Result.fromObject({ Arn: "" }),
      resultPath: "$.setupTask",
    });
    const definition = begin
      .next(prepare)
      .next(
        new Choice(this, "Run?")
          .when(
            Condition.booleanEquals("$.prepared.run", true),
            new Choice(this, "Setup?")
              .when(Condition.booleanEquals("$.prepared.setup", true), setup)
              .otherwise(presign),
          )
          .otherwise(
            new Succeed(this, "NotRun", { comment: "Prepare recorded the run as blocked." }),
          ),
      );

    this.stateMachine = new StateMachine(this, "StateMachine", {
      definitionBody: DefinitionBody.fromChainable(definition),
      tracingEnabled: false,
      logs: {
        destination: new LogGroup(this, "Logs", {
          retention: props.retention,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
        level: LogLevel.ERROR,
        // Inputs and outputs hold a task token and presigned URLs.
        includeExecutionData: false,
      },
    });
    // The starts run only the run and setup tasks, any revision of their families (`:*`), and may
    // pass only their execution roles: they have no task role. A policy of its own, as the state machine's
    // default policy is already long.
    new Policy(this, "StartRunnerPolicy", {
      roles: [this.stateMachine.role],
      statements: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["ecs:RunTask"],
          resources: [...props.runner.tasks, ...props.setup.tasks.tasks].map(({ taskDefinition }) =>
            Stack.of(this).formatArn({
              service: "ecs",
              resource: "task-definition",
              resourceName: `${taskDefinition.family}:*`,
              arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
            }),
          ),
        }),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["iam:PassRole"],
          resources: [props.runner.executionRole.roleArn, props.setup.tasks.executionRole.roleArn],
        }),
      ],
    });
    // Prepare reports through its task token, and checks whether its execution was stopped when
    // the token no longer counts. Prepare and finish price the run task's compute with the
    // Pricing API (NIC-1381), which has no resource-level permissions; they read the task's
    // times with the control role's own DescribeTasks. Prepare reads the run's environment secret
    // (NIC-1398), under the verify environments' prefix only, and its settings and secret
    // variables (NIC-1910). The control task role may send to
    // the job queue (NIC-1396); only the finish steps are given its URL. A policy of its own, so
    // the control role's own is as before.
    new Policy(this, "ControlPolicy", {
      roles: [props.control.taskDefinition.taskRole],
      statements: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["states:SendTaskSuccess", "states:SendTaskFailure", "states:SendTaskHeartbeat"],
          resources: [this.stateMachine.stateMachineArn],
        }),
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
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["pricing:GetProducts"],
          resources: ["*"],
        }),
        // GetSecretValue: prepare reads a verify run's environment (NIC-1398), and its secret
        // variables (NIC-1910), under the environment's name. DescribeSecret: the verification
        // planner reads an environment's sign-in names from its tags (NIC-1874).
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"],
          resources: [
            Stack.of(this).formatArn({
              service: "secretsmanager",
              resource: "secret",
              resourceName: `${VERIFY_SECRET_PREFIX}*`,
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          ],
        }),
        // Prepare reads the run's environment's settings (NIC-1910), public values in SSM
        // Parameter Store under the verify prefix, by their environment's path.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["ssm:GetParametersByPath"],
          resources: [
            Stack.of(this).formatArn({
              service: "ssm",
              resource: "parameter",
              resourceName: `${VERIFY_SETTING_PREFIX.slice(1)}*`,
            }),
          ],
        }),
        // Prepare and the planner find the environment's secret variables (NIC-1910) by name,
        // and read them with the statement above. ListSecrets can't be scoped to a resource (an
        // AWS limitation), so it shows the names and tags of every secret in the account, never
        // a value, as the dashboard's does.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:ListSecrets"],
          resources: ["*"],
        }),
        // On the control task role, which every control task shares; only the finish steps get
        // JOB_QUEUE_URL, to ask for a pull request's decision again (NIC-1396), and with
        // `verify.allowAfterReview` the review's post step (NIC-1987). The queue is
        // SQS-managed encryption, so no key grant.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["sqs:SendMessage"],
          resources: [props.jobQueue.queueArn],
        }),
      ],
    });
  }

  /**
   * The setup task before a run with `verify.setup` (NIC-1382): presign its URLs, start the setup
   * task of the run's base image, look at it until it stops or `setupPolls` run out, stop it on
   * every path once it started, and go on to `presign` only when its carrier uploaded `/work`
   * (exit 0). Every other end runs finish with a reason from `SETUP_FAILURES`.
   */
  private setupSteps(
    props: VerifyWorkflowProps,
    steps: {
      runTask: (
        name: string,
        family: string,
        securityGroup: ISecurityGroup,
        overrides: { Name: string; Environment: { Name: string; "Value.$": string }[] }[],
        resultPath: string,
      ) => CustomState;
      urls: (
        name: string,
        path: string,
      ) => { Name: string; Environment: { Name: string; "Value.$": string }[] };
      retry: { interval: Duration; backoffRate: number; jitterStrategy: JitterType };
      tasks: string;
      finishFailed: EcsRunTask;
      presign: LambdaInvoke;
    },
  ): LambdaInvoke {
    const { runTask, urls, retry, tasks, finishFailed, presign } = steps;
    const fail = (id: string, reason: string) =>
      new Pass(this, id, { parameters: { Error: reason }, resultPath: "$.error" }).next(
        finishFailed,
      );

    const presignSetup = new LambdaInvoke(this, "PresignSetup", {
      lambdaFunction: props.presignFunction,
      payload: TaskInput.fromObject({
        action: "verify-setup",
        verifyRunId: JsonPath.stringAt("$.verifyRunId"),
        ...(props.multiTenant === true
          ? { tenantId: JsonPath.stringAt("$$.Execution.Input.tenantId") }
          : {}),
      }),
      payloadResponseOnly: true,
      resultPath: "$.presignedSetup",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    presignSetup.addRetry({ errors: [Errors.ALL], maxAttempts: 3, ...retry });
    // The setup container gets no URL: setup-fetch its GETs, the carrier its PUT.
    const start = runTask(
      "StartSetup",
      "$.setupRunTask.family",
      props.setup.securityGroup,
      [
        urls(VERIFY_SETUP_CONTAINERS.fetch, "$.presignedSetup.fetch"),
        urls(VERIFY_SETUP_CONTAINERS.carrier, "$.presignedSetup.carrier"),
      ],
      "$.setupRunner",
    );
    for (const step of [presignSetup, start]) {
      step.addCatch(finishFailed, { errors: [Errors.ALL], resultPath: "$.error" });
    }

    // The fixed map from base image to setup task, as for the run tasks.
    const pickTask = new Choice(this, "SetupTask?");
    props.setup.tasks.tasks.forEach(({ image, taskDefinition }, index) => {
      pickTask.when(
        Condition.stringEquals("$.prepared.image", image),
        new Pass(this, `SetupTask${index + 1}`, {
          comment: image,
          parameters: { family: taskDefinition.family },
          resultPath: "$.setupRunTask",
        }).next(start),
      );
    });
    pickTask.otherwise(fail("NoSetupTask", SETUP_FAILURES.noTask));

    const taskArn = "$.setupTask.Arn";
    const wait = new Wait(this, "WaitForSetup", { time: WaitTime.duration(RUNNER_POLL) });
    const look = new CallAwsService(this, "LookAtSetup", {
      service: "ecs",
      action: "describeTasks",
      parameters: {
        Cluster: props.cluster.clusterArn,
        Tasks: JsonPath.array(JsonPath.stringAt(taskArn)),
      },
      iamResources: [tasks],
      resultPath: "$.setupLook",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    look.addRetry({ errors: [Errors.ALL], maxAttempts: 3, ...retry });
    const stop = new CallAwsService(this, "StopSetup", {
      service: "ecs",
      action: "stopTask",
      parameters: {
        Cluster: props.cluster.clusterArn,
        Task: JsonPath.stringAt(taskArn),
        Reason: "The verify setup ended, or outlived its time limit.",
      },
      iamResources: [tasks],
      resultPath: JsonPath.DISCARD,
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    stop.addRetry({ errors: [Errors.ALL], maxAttempts: 3, ...retry });
    // A look that fails for good leaves no task to read: "the setup task failed".
    look.addCatch(stop, { errors: [Errors.ALL], resultPath: "$.setupLook" });

    // The carrier's exit code says why there's no `/work` (`SETUP_EXIT` in
    // apps/verify-runner/src/setup-container.ts). The filter always finds the carrier, which every
    // setup task has; its ExitCode is missing when it never ran.
    const exit = "$.carrier.containers[0].ExitCode";
    const result = new Choice(this, "SetupResult?")
      .when(Condition.isNotPresent(exit), fail("SetupNoCarrier", SETUP_FAILURES.other))
      .when(Condition.numberEquals(exit, 0), presign)
      .when(Condition.numberEquals(exit, 10), fail("SetupCommandFailed", SETUP_FAILURES.failed))
      .when(Condition.numberEquals(exit, 11), fail("SetupTooLarge", SETUP_FAILURES.tooLarge))
      .otherwise(fail("SetupCarrierFailed", SETUP_FAILURES.other));
    const looked = new Choice(this, "SetupLooked?")
      .when(Condition.isNotPresent("$.setupLook.Tasks[0]"), fail("SetupGone", SETUP_FAILURES.other))
      // The polls ran out before it stopped: the outside stop ended it.
      .when(
        Condition.not(Condition.stringEquals("$.setupLook.Tasks[0].LastStatus", "STOPPED")),
        fail("SetupTimedOut", SETUP_FAILURES.timedOut),
      )
      .otherwise(
        new Pass(this, "ReadCarrier", {
          parameters: {
            "containers.$": `$.setupLook.Tasks[0].Containers[?(@.Name == '${VERIFY_SETUP_CONTAINERS.carrier}')]`,
          },
          resultPath: "$.carrier",
        }).next(result),
      );
    // A stop that can't be made still reads what the last look saw; ECS ends the task at the
    // carrier's end, and the run waits for neither.
    stop.addCatch(looked, { errors: [Errors.ALL], resultPath: JsonPath.DISCARD });
    stop.next(looked);

    wait
      .next(look)
      .next(
        new Pass(this, "SetupPollCount", {
          parameters: { "n.$": "States.MathAdd($.poll.n, 1)" },
          resultPath: "$.poll",
        }),
      )
      .next(
        new Choice(this, "SetupDone?")
          .when(Condition.isNotPresent("$.setupLook.Tasks[0]"), stop)
          .when(Condition.stringEquals("$.setupLook.Tasks[0].LastStatus", "STOPPED"), stop)
          .when(
            Condition.numberGreaterThanEqualsJsonPath("$.poll.n", "$.prepared.setupPolls"),
            stop,
          )
          .otherwise(wait),
      );
    start.next(
      new Choice(this, "SetupStarted?")
        .when(
          Condition.isPresent("$.setupRunner.Tasks[0].TaskArn"),
          new Pass(this, "SetupRecorded", {
            parameters: { "Arn.$": "$.setupRunner.Tasks[0].TaskArn" },
            resultPath: "$.setupTask",
          })
            .next(new Pass(this, "SetupPollStart", { parameters: { n: 0 }, resultPath: "$.poll" }))
            .next(wait),
        )
        .otherwise(fail("SetupNotStarted", SETUP_FAILURES.notStarted)),
    );
    presignSetup.next(pickTask);
    return presignSetup;
  }
}
