import { verifyEnvironmentPrefix } from "@lgtmoose/config";
import { ArnFormat, Aws, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import type { ISecurityGroup, SubnetSelection } from "aws-cdk-lib/aws-ec2";
import type { ContainerDefinition, ICluster, TaskDefinition } from "aws-cdk-lib/aws-ecs";
import {
  Effect,
  Policy,
  PolicyDocument,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from "aws-cdk-lib/aws-iam";
import type { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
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
  /** `verify.repos`: each gets its own runner task role, which may read only its environments. */
  repos: readonly string[];
  /** The review workflow's presign Lambda: its `verify-run` action signs the runner's URLs. */
  presignFunction: NodejsFunction;
}

/**
 * The verify workflow (NIC-1357), one execution per accepted `@lgtmoose verify`, started by the
 * conversation Lambda with `{ verifyRunId, installationId }` (verify-run-task.ts in
 * @lgtmoose/control):
 *
 * 1. Prepare (control task, waits for its task token): clones the head, stores the checkout and
 *    the runner's input under the run's keys, and says whether to start the runner and how many
 *    looks (`polls`, every `RUNNER_POLL`) its time limit and start-up allow.
 * 2. Presign (the presign Lambda): a GET for the checkout and the input, a PUT for the result.
 * 3. Start the run task of the run's base image (NIC-1358), in the sandbox subnets with the
 *    runner's security group, as its repository's own task role (NIC-1363): fetch gets the GETs
 *    and the name of the environment's secret, the executor the PUT, and the app nothing. Fixed
 *    maps in the definition pick the role by the repository prepare names and the task
 *    definition by its image name; a repository with no role runs finish with the reason "no
 *    runner role for this repository", and an image with none with "no run task for this base
 *    image". It's started
 *    request-response, so the workflow has its task ARN to stop it by. A start that gives no task
 *    runs finish with the reason "the runner task didn't start".
 * 4. Look at the task every `RUNNER_POLL` until it has stopped, ECS no longer describes it, or the
 *    polls run out.
 * 5. Stop the task, whether it has stopped or not: the outside stop when it outlived its limit,
 *    and a no-op when it ended on its own.
 * 6. Finish (control task): settles the run's reserved runner compute at the task's time as ECS
 *    reports it, by the task's ARN (NIC-1381), then records the run from its result.
 *
 * A step that fails for good runs finish with the error's name, then fails the execution. That
 * finish names no task, so the run's reservation settles at 0. A task ECS started anyway (a start
 * that timed out or was retried) isn't counted.
 */
export class VerifyWorkflow extends Construct {
  readonly stateMachine: StateMachine;

  constructor(scope: Construct, id: string, props: VerifyWorkflowProps) {
    super(scope, id);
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
      }),
      payloadResponseOnly: true,
      resultPath: "$.presigned",
      taskTimeout: Timeout.duration(Duration.minutes(1)),
    });
    presign.addRetry({ errors: [Errors.ALL], maxAttempts: 3, ...retry });

    // One task role per repository: each may read only `lgtmoose/verify/<owner>/<repo>/*`, its
    // own environments (the `*` is the environment's name and the suffix Secrets Manager adds).
    // Repositories compare lowercased, as secret names and prepare's `repo` are.
    const stack = Stack.of(this);
    const roles = [...new Set(props.repos.map((repo) => repo.toLowerCase()))].map((repo) => ({
      repo,
      // A construct ID can't hold `/`; `:` is in no repository name, so no two IDs collide.
      role: new Role(this, `RunnerRole ${repo.replace("/", ":")}`, {
        assumedBy: new ServicePrincipal("ecs-tasks.amazonaws.com"),
        inlinePolicies: {
          VerifyEnvironments: new PolicyDocument({
            statements: [
              new PolicyStatement({
                effect: Effect.ALLOW,
                actions: ["secretsmanager:GetSecretValue"],
                resources: [
                  stack.formatArn({
                    service: "secretsmanager",
                    resource: "secret",
                    resourceName: `${verifyEnvironmentPrefix(repo)}*`,
                    arnFormat: ArnFormat.COLON_RESOURCE_NAME,
                  }),
                ],
              }),
            ],
          }),
        },
      }),
    }));

    // CDK's EcsRunTask takes one task definition and can't override the task role, so the start
    // is written out as it writes it, with the task definition the run's base image picks, the
    // repository's role and the secret's name.
    const runnerSubnets = props.cluster.vpc.selectSubnets(props.runnerSubnets).subnetIds;
    const urls = (name: string, path: string, more: object[] = []) => ({
      Name: name,
      Environment: [{ Name: "LGTMOOSE_VERIFY_URLS", "Value.$": path }, ...more],
    });
    const start = new CustomState(this, "StartRunner", {
      stateJson: {
        Type: "Task",
        // Request-response: the workflow keeps the task's ARN, to stop it by.
        Resource: `arn:${Aws.PARTITION}:states:::ecs:runTask`,
        Parameters: {
          Cluster: props.cluster.clusterArn,
          "TaskDefinition.$": "$.runTask.arn",
          LaunchType: "FARGATE",
          NetworkConfiguration: {
            AwsvpcConfiguration: {
              Subnets: runnerSubnets,
              SecurityGroups: [props.runnerSecurityGroup.securityGroupId],
              // The sandbox subnets have no route out; never give the runner a public address.
              AssignPublicIp: "DISABLED",
            },
          },
          // The app container gets no URL and no secret's name.
          Overrides: {
            "TaskRoleArn.$": "$.runnerRole.arn",
            ContainerOverrides: [
              urls(VERIFY_CONTAINERS.fetch, "$.presigned.fetch", [
                { Name: "LGTMOOSE_VERIFY_SECRET", "Value.$": "$.prepared.secret" },
              ]),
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
    // The fixed map from base image to run task: a Choice on prepare's `image`, a Pass each.
    const pickTask = new Choice(this, "RunTask?");
    // The fixed map from repository to role: a Choice on prepare's `repo`, and a Pass per role.
    const pickRole = new Choice(this, "RunnerRole?");
    roles.forEach(({ repo, role }, index) => {
      pickRole.when(
        Condition.stringEquals("$.prepared.repo", repo),
        new Pass(this, `RunnerRole${index + 1}`, {
          comment: repo,
          parameters: { arn: role.roleArn },
          resultPath: "$.runnerRole",
        }).next(pickTask),
      );
    });
    pickRole.otherwise(
      new Pass(this, "NoRunnerRole", {
        parameters: { Error: "no runner role for this repository" },
        resultPath: "$.error",
      }).next(finishFailed),
    );
    props.runner.tasks.forEach(({ image, taskDefinition }, index) => {
      pickTask.when(
        Condition.stringEquals("$.prepared.image", image),
        new Pass(this, `RunTask${index + 1}`, {
          comment: image,
          parameters: { arn: taskDefinition.taskDefinitionArn },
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
        .when(Condition.booleanEquals("$.prepared.run", true), presign.next(pickRole))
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
    // The start runs only the run tasks, and may pass their execution role and the repositories'
    // task roles: never the task definitions' own task role, or any other. A policy of its own:
    // with 50 repositories the state machine's default policy would overflow into a managed
    // policy.
    new Policy(this, "StartRunnerPolicy", {
      roles: [this.stateMachine.role],
      statements: [
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["ecs:RunTask"],
          resources: props.runner.tasks.map(
            ({ taskDefinition }) => taskDefinition.taskDefinitionArn,
          ),
        }),
        new PolicyStatement({
          effect: Effect.ALLOW,
          actions: ["iam:PassRole"],
          resources: [props.runner.executionRole.roleArn, ...roles.map(({ role }) => role.roleArn)],
        }),
      ],
    });
    // Prepare reports through its task token, and checks whether its execution was stopped when
    // the token no longer counts. Prepare and finish price the run task's compute with the
    // Pricing API (NIC-1381), which has no resource-level permissions; they read the task's
    // times with the control role's own DescribeTasks. A policy of its own, so the control
    // role's own is as before.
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
      ],
    });
  }
}
