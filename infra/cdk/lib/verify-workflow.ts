import { VERIFY_SECRET_PREFIX } from "@lgtmoose/config";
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

/** How often the workflow looks at the runner task (`RUNNER_POLL_SECONDS` in @lgtmoose/control). */
export const RUNNER_POLL = Duration.seconds(30);

/**
 * The longest a runner task may take before the outside stop: its longest own limit and the
 * start-up allowance (`MAX_RUN_MS` and `RUNNER_START_ALLOWANCE_MS` in @lgtmoose/control). The
 * runner's presigned URLs must outlive it; a CDK test checks they do.
 */
export const VERIFY_RUNNER_DEADLINE = Duration.minutes(40 + 10);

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
  /** The review workflow's presign Lambda: its `verify-run` action signs the runner's URLs. */
  presignFunction: LambdaFunction;
  /**
   * The gateway's job queue: finish asks for a pull request's decision again on it after a run
   * with `verify.blocking` (NIC-1396).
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
 * 2. Presign (the presign Lambda): a GET for the checkout and the input, a PUT for the result.
 * 3. Start the run task of the run's base image (NIC-1358), in the sandbox subnets with the
 *    runner's security group and no task role (NIC-1398): fetch gets the GETs, the executor the
 *    PUT, and the app nothing. A fixed map in the definition picks the task definition by the
 *    image name prepare gives; an image with none runs finish with the reason "no run task for
 *    this base image". It's started request-response, so the workflow has its task ARN to stop it
 *    by. A start that gives no task runs finish with the reason "the runner task didn't start".
 * 4. Look at the task every `RUNNER_POLL` until it has stopped, ECS no longer describes it, or the
 *    polls run out.
 * 5. Stop the task, whether it has stopped or not: the outside stop when it outlived its limit,
 *    and a no-op when it ended on its own.
 * 6. Finish (control task): deletes the run's input, settles the run's reserved runner compute
 *    at the task's time as ECS reports it, by the task's ARN (NIC-1381), then records the run
 *    from its result. After a run with `verify.blocking`, it queues the claims-only run that
 *    decides the pull request again on the job queue (NIC-1396).
 *
 * A step that fails for good runs finish with the error's name, then fails the execution. That
 * finish names no task, so the run's reservation settles at 0. A task ECS started anyway (a start
 * that timed out or was retried) isn't counted.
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
    const start = new CustomState(this, "StartRunner", {
      stateJson: {
        Type: "Task",
        // Request-response: the workflow keeps the task's ARN, to stop it by.
        Resource: `arn:${Aws.PARTITION}:states:::ecs:runTask`,
        Parameters: {
          Cluster: props.cluster.clusterArn,
          "TaskDefinition.$": "$.runTask.family",
          LaunchType: "FARGATE",
          NetworkConfiguration: {
            AwsvpcConfiguration: {
              Subnets: runnerSubnets,
              SecurityGroups: [props.runnerSecurityGroup.securityGroupId],
              // The sandbox subnets have no route out; never give the runner a public address.
              AssignPublicIp: "DISABLED",
            },
          },
          // The app container gets no URL.
          Overrides: {
            ContainerOverrides: [
              urls(VERIFY_CONTAINERS.fetch, "$.presigned.fetch"),
              urls(VERIFY_CONTAINERS.executor, "$.presigned.executor"),
            ],
          },
        },
        // The whole response: a RunTask that started nothing answers with no task, only a
        // failure, and a selector naming the first task would fail the execution where no catch
        // reaches.
        ResultPath: "$.runner",
        TimeoutSeconds: Duration.minutes(1).toSeconds(),
      },
    });
    start.addRetry({ errors: ECS_START_ERRORS, maxAttempts: 3, ...retry });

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

    for (const step of [prepare, presign]) {
      step.addCatch(finishFailed, { errors: [Errors.ALL], resultPath: "$.error" });
    }
    start.addCatch(finishFailed, { errors: [Errors.ALL], resultPath: "$.error" });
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
    const definition = prepare.next(
      new Choice(this, "Run?")
        .when(Condition.booleanEquals("$.prepared.run", true), presign.next(pickTask))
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
    // The start runs only the run tasks, any revision of their families (`:*`), and may pass only
    // their execution role: they have no task role. A policy of its own, as the state machine's
    // default policy is already long.
    new Policy(this, "StartRunnerPolicy", {
      roles: [this.stateMachine.role],
      statements: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["ecs:RunTask"],
          resources: props.runner.tasks.map(({ taskDefinition }) =>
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
          resources: [props.runner.executionRole.roleArn],
        }),
      ],
    });
    // Prepare reports through its task token, and checks whether its execution was stopped when
    // the token no longer counts. Prepare and finish price the run task's compute with the
    // Pricing API (NIC-1381), which has no resource-level permissions; they read the task's
    // times with the control role's own DescribeTasks. Prepare reads the run's environment secret
    // (NIC-1398), under the verify environments' prefix only. The control task role may send to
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
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["secretsmanager:GetSecretValue"],
          resources: [
            Stack.of(this).formatArn({
              service: "secretsmanager",
              resource: "secret",
              resourceName: `${VERIFY_SECRET_PREFIX}*`,
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          ],
        }),
        // On the control task role, which every control task shares; only the finish steps get
        // JOB_QUEUE_URL, to ask for a pull request's decision again (NIC-1396). The queue is
        // SQS-managed encryption, so no key grant.
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["sqs:SendMessage"],
          resources: [props.jobQueue.queueArn],
        }),
      ],
    });
  }
}
