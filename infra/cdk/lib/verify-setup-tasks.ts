import { ArnFormat, RemovalPolicy, Stack } from "aws-cdk-lib";
import {
  Capability,
  type CfnTaskDefinition,
  ContainerDependencyCondition,
  ContainerImage,
  type ContainerDefinition,
  CpuArchitecture,
  FargateTaskDefinition,
  LinuxParameters,
  LogDrivers,
  OperatingSystemFamily,
} from "aws-cdk-lib/aws-ecs";
import { Effect, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { LogGroup, type RetentionDays } from "aws-cdk-lib/aws-logs";
import { VERIFY_RUNNER_TASK_SIZE } from "@lgtmoose/config";
import { Construct } from "constructs";
import {
  VERIFY_APP_USER,
  VERIFY_IMAGE_CACHE_PREFIX,
  pullThroughUri,
  runnerLinuxParameters,
} from "./verify-run-tasks.js";

/** The setup task's containers, by name: the workflow's overrides will name them. */
export const VERIFY_SETUP_CONTAINERS = {
  fetch: "setup-fetch",
  setup: "setup",
  carrier: "carrier",
} as const;

/**
 * The setup container's command, under `/bin/sh -c`: the setup script setup-fetch wrote, its
 * output in the task's log, then its exit status, which the carrier reads (`SETUP_PATHS` in
 * apps/verify-runner/src/setup-container.ts).
 */
export const VERIFY_SETUP_COMMAND =
  "/bin/sh /work/run/setup.sh 2>&1; echo $? > /work/run/setup.exit";

/** Where the setup container's home and caches are: under /work, which the carrier packs. */
const HOME = "/work/home";

/**
 * The setup container's home and the caches that base images otherwise keep on their read-only
 * root filesystem (the Go image's `/go`, the Rust image's `/usr/local/cargo`), so that what
 * setup downloads is in /work and reaches the run.
 */
export const VERIFY_SETUP_CACHE_ENV = {
  HOME,
  XDG_CACHE_HOME: `${HOME}/.cache`,
  GOPATH: `${HOME}/go`,
  GOMODCACHE: `${HOME}/go/pkg/mod`,
  CARGO_HOME: `${HOME}/.cargo`,
  GRADLE_USER_HOME: `${HOME}/.gradle`,
} as const;

/** The setup container's proxy settings: the variables most package managers read, and the JVM's. */
export function setupProxyEnv(proxyUrl: string): Record<string, string> {
  const { hostname, port } = new URL(proxyUrl);
  return {
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    JAVA_TOOL_OPTIONS: `-Dhttps.proxyHost=${hostname} -Dhttps.proxyPort=${port}`,
  };
}

/** The volumes, which go with the task. */
const VOLUMES = ["work", "fetch-tmp", "setup-tmp", "carrier-tmp"] as const;

export interface VerifySetupTasksProps {
  /** `verify.images`: one task definition each. */
  images: readonly { name: string; ref: string }[];
  /** The verify runner's image, for setup-fetch and the carrier. */
  runnerImage: ContainerImage;
  /** The verify setup proxy's URL (`VERIFY_SETUP_PROXY_URL`). */
  proxyUrl: string;
  retention: RetentionDays;
}

/**
 * The verify setup tasks (NIC-1382): one task definition per base image in `verify.images`,
 * made at deploy. Before a run, a repository's `verify.setup` commands run in one, with the
 * package registries and nothing of the run. Each has three containers that share a /work
 * volume:
 *
 * - **setup-fetch** (the runner image, not essential) downloads the checkout and the setup input
 *   with its presigned GETs, and writes the setup script into /work.
 * - **setup** (the base image, uid 10001, no capabilities, not essential) starts once
 *   setup-fetch succeeded and runs the script with `/bin/sh`. It reaches the internet only
 *   through the verify setup proxy, which allows the package registries and `verify.setupHosts`.
 *   Its home and caches are under /work. It gets no URL and no environment value; its output
 *   goes to the task's log.
 * - **carrier** (the runner image, essential) starts once setup has stopped, so its presigned
 *   PUT (signed before the task starts, given only to it) is never in a process beside setup's
 *   code. It packs the checkout and home from /work (read-only
 *   to it) and uploads them. Its end ends the task.
 *
 * The task has no task role: no container gets AWS credentials. Its own execution role pulls the
 * images, the base images through the run tasks' ECR pull-through cache, and writes its logs.
 * Every root filesystem is read-only; the volumes go with the task. Nothing starts these tasks
 * yet: the verify workflow will, before a run task.
 */
export class VerifySetupTasks extends Construct {
  readonly executionRole: Role;
  readonly tasks: { image: string; taskDefinition: FargateTaskDefinition }[];

  constructor(scope: Construct, id: string, props: VerifySetupTasksProps) {
    super(scope, id);
    const stack = Stack.of(this);
    this.executionRole = new Role(this, "ExecutionRole", {
      assumedBy: new ServicePrincipal("ecs-tasks.amazonaws.com"),
    });
    // The run tasks' pull-through cache rule (VerifyRunTasks): a base image's first pull makes
    // its repository under the prefix and imports it.
    this.executionRole.addToPolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: [
          "ecr:BatchCheckLayerAvailability",
          "ecr:BatchGetImage",
          "ecr:BatchImportUpstreamImage",
          "ecr:CreateRepository",
          "ecr:GetDownloadUrlForLayer",
        ],
        resources: [
          stack.formatArn({
            service: "ecr",
            resource: "repository",
            resourceName: `${VERIFY_IMAGE_CACHE_PREFIX}/*`,
            arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
          }),
        ],
      }),
    );
    const logs = new LogGroup(this, "Logs", {
      retention: props.retention,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.tasks = props.images.map(({ name, ref }) => ({
      image: name,
      taskDefinition: this.task(name, pullThroughUri(stack, ref), props, logs),
    }));
  }

  private task(
    name: string,
    baseImage: string,
    props: VerifySetupTasksProps,
    logs: LogGroup,
  ): FargateTaskDefinition {
    const definition = new FargateTaskDefinition(this, `Task-${name}`, {
      cpu: VERIFY_RUNNER_TASK_SIZE.cpu,
      memoryLimitMiB: VERIFY_RUNNER_TASK_SIZE.memoryMiB,
      // The installs, and the packed /work beside them.
      ephemeralStorageGiB: 30,
      runtimePlatform: {
        cpuArchitecture: CpuArchitecture.ARM64,
        operatingSystemFamily: OperatingSystemFamily.LINUX,
      },
      executionRole: this.executionRole,
    });
    // CDK gives every task definition a task role; this one has none.
    definition.node.tryRemoveChild("TaskRole");
    (definition.node.defaultChild as CfnTaskDefinition).addPropertyDeletionOverride("TaskRoleArn");
    for (const volume of VOLUMES) definition.addVolume({ name: volume });
    const mount = (container: ContainerDefinition, points: [string, string, boolean][]) => {
      for (const [sourceVolume, containerPath, readOnly] of points) {
        container.addMountPoints({ sourceVolume, containerPath, readOnly });
      }
    };

    // setup-fetch and the carrier start as root, open their volumes and become uid 10001 with no
    // capabilities (apps/verify-runner/entrypoint.sh). Neither gets a proxy setting: they reach
    // only S3, through the gateway endpoint.
    const runner = (part: "fetch" | "carrier", essential: boolean) =>
      definition.addContainer(VERIFY_SETUP_CONTAINERS[part], {
        image: props.runnerImage,
        essential,
        readonlyRootFilesystem: true,
        user: "0",
        linuxParameters: runnerLinuxParameters(this, `${name}-${part}-linux`),
        environment: { LGTMOOSE_VERIFY_PART: VERIFY_SETUP_CONTAINERS[part] },
        logging: LogDrivers.awsLogs({ streamPrefix: `${name}-${part}`, logGroup: logs }),
      });

    const fetch = runner("fetch", false);
    mount(fetch, [
      ["work", "/work", false],
      ["fetch-tmp", "/tmp", false],
      // Only so its entrypoint can open setup's /tmp to uid 10001.
      ["setup-tmp", "/app-tmp", false],
    ]);

    const setupLinux = new LinuxParameters(this, `${name}-setup-linux`, {
      // An init as pid 1 reaps what the setup commands leave behind, and they end with it.
      initProcessEnabled: true,
    });
    setupLinux.dropCapabilities(Capability.ALL);
    const setup = definition.addContainer(VERIFY_SETUP_CONTAINERS.setup, {
      image: ContainerImage.fromRegistry(baseImage),
      essential: false,
      readonlyRootFilesystem: true,
      user: VERIFY_APP_USER,
      linuxParameters: setupLinux,
      entryPoint: ["/bin/sh", "-c"],
      command: [VERIFY_SETUP_COMMAND],
      // The image's PATH, its caches under /work, and the setup proxy. No environment value.
      environment: { ...VERIFY_SETUP_CACHE_ENV, ...setupProxyEnv(props.proxyUrl) },
      // No secrets in it: the operator reads why a setup failed here, and the PR only a reason.
      logging: LogDrivers.awsLogs({ streamPrefix: `${name}-setup`, logGroup: logs }),
    });
    mount(setup, [
      ["work", "/work", false],
      ["setup-tmp", "/tmp", false],
    ]);
    setup.addContainerDependencies({
      container: fetch,
      condition: ContainerDependencyCondition.SUCCESS,
    });

    const carrier = runner("carrier", true);
    mount(carrier, [
      ["work", "/work", true],
      ["carrier-tmp", "/tmp", false],
    ]);
    carrier.addContainerDependencies(
      { container: fetch, condition: ContainerDependencyCondition.SUCCESS },
      { container: setup, condition: ContainerDependencyCondition.COMPLETE },
    );
    return definition;
  }
}
