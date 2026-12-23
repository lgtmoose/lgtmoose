import { ArnFormat, RemovalPolicy, Stack } from "aws-cdk-lib";
import { CfnPullThroughCacheRule } from "aws-cdk-lib/aws-ecr";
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
import { VERIFY_IMAGE_REGISTRY, VERIFY_RUNNER_TASK_SIZE } from "@lgtmoose/config";
import { Construct } from "constructs";

/** The run task's containers, by name: the workflow's overrides name them. */
export const VERIFY_CONTAINERS = { fetch: "fetch", app: "app", executor: "executor" } as const;

/**
 * Where the ECR pull-through cache keeps `verify.images` in the deployment's registry:
 * `<registry>/lgtmoose-verify/<path on public.ecr.aws>`. One deployment per account and region,
 * as the stack names are.
 */
export const VERIFY_IMAGE_CACHE_PREFIX = "lgtmoose-verify";

/** The home of the app and of the setup commands (NIC-1382): on /work, which setup's carrier packs. */
const HOME = "/work/home";

/**
 * Put before the script the setup and app containers run, so its commands also find what `pip`
 * installed without root (NIC-2107). After the image's own PATH: a file setup wrote never takes
 * the place of one of the image's programs. In the command, because a task definition's
 * environment can't refer to the image's PATH.
 */
export const VERIFY_SCRIPT_PATH = `PATH="$PATH:${HOME}/.local/bin"`;

/**
 * The app container's command, under `/bin/sh -c`: the start script fetch wrote, its output in a
 * log the executor reads, then its exit status (`APP_DIR` and `APP_FILES` in
 * apps/verify-runner/src/app-container.ts). The script sets the run's environment, so a PATH there
 * replaces this one.
 */
export const VERIFY_APP_COMMAND = `${VERIFY_SCRIPT_PATH} /bin/sh /work/run/start.sh > /work/run/app.log 2>&1; echo $? > /work/run/app.exit`;

/** The app's user: not root, and the same uid as the runner's, which owns the checkout. */
export const VERIFY_APP_USER = "10001:10001";

/**
 * The home and the caches that base images otherwise keep on their read-only root filesystem
 * (the Go image's `/go`, the Rust image's `/usr/local/cargo`), for the setup container and the
 * app alike (NIC-1382): what setup downloads is in /work, reaches the run, and is where the app
 * looks for it.
 */
export const VERIFY_CACHE_ENV = {
  HOME,
  XDG_CACHE_HOME: `${HOME}/.cache`,
  GOPATH: `${HOME}/go`,
  GOMODCACHE: `${HOME}/go/pkg/mod`,
  CARGO_HOME: `${HOME}/.cargo`,
  GRADLE_USER_HOME: `${HOME}/.gradle`,
} as const;

/** The volumes, which go with the task, and where each container mounts them. */
const VOLUMES = ["work", "input", "fetch-tmp", "app-tmp", "executor-tmp"] as const;

/** A base image as the pull-through cache serves it: its path under the prefix, by digest. */
export function pullThroughUri(stack: Stack, ref: string): string {
  const [name = "", digest = ""] = ref.split("@");
  const path = name.slice(`${VERIFY_IMAGE_REGISTRY}/`.length);
  const tag = path.lastIndexOf(":");
  const repository = tag > path.lastIndexOf("/") ? path.slice(0, tag) : path;
  return `${stack.account}.dkr.ecr.${stack.region}.${stack.urlSuffix}/${VERIFY_IMAGE_CACHE_PREFIX}/${repository}@${digest}`;
}

/**
 * The runner image's containers' Linux settings: no init (tini is the entrypoint's), and every
 * default capability dropped but those the entrypoint needs to become uid 10001 and clear its
 * capabilities (SETUID, SETGID, SETPCAP), which it then drops (apps/verify-runner/entrypoint.sh).
 */
export function runnerLinuxParameters(scope: Construct, id: string): LinuxParameters {
  const linux = new LinuxParameters(scope, id, { initProcessEnabled: false });
  linux.dropCapabilities(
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
  return linux;
}

export interface VerifyRunTasksProps {
  /** `verify.images`: one task definition each. */
  images: readonly { name: string; ref: string }[];
  /** The verify runner's image, for fetch and the executor. */
  runnerImage: ContainerImage;
  /** Fetch's and the executor's proxy settings. */
  environment: Record<string, string>;
  retention: RetentionDays;
}

/**
 * The verify run tasks (NIC-1358): one task definition per base image in `verify.images`, made
 * at deploy, never at run time. Each has three containers on the task's localhost:
 *
 * - **fetch** (the runner image, not essential) downloads the input and the checkout with its
 *   presigned GETs and writes the app's start script into /work.
 * - **app** (the base image, uid 10001, no capabilities, not essential) starts once fetch
 *   succeeded and runs the script with `/bin/sh`, logging to /work. It gets no presigned URL and
 *   no log driver: its output reaches the run's result only through the executor's redaction.
 * - **executor** (the runner image, essential) waits for the app to be ready, carries out the
 *   scenarios and uploads the result with its presigned PUT. Its end ends the task.
 *
 * The task has no task role (NIC-1398): no container gets AWS credentials, the app included,
 * since ECS would give every container in a task its role's. The environment's values come in
 * the input, which prepare wrote. They share one execution role, which pulls the images (the base
 * images through the ECR pull-through cache for ECR Public) and writes fetch's and the
 * executor's logs. Every root filesystem is read-only; the volumes go with the task. The app
 * mounts /work and its own /tmp, and never the input's volume.
 */
export class VerifyRunTasks extends Construct {
  readonly executionRole: Role;
  readonly tasks: { image: string; taskDefinition: FargateTaskDefinition }[];

  constructor(scope: Construct, id: string, props: VerifyRunTasksProps) {
    super(scope, id);
    const stack = Stack.of(this);
    // Docker Hub's pull-through cache needs a stored credential, so only ECR Public's.
    new CfnPullThroughCacheRule(this, "ImageCache", {
      ecrRepositoryPrefix: VERIFY_IMAGE_CACHE_PREFIX,
      upstreamRegistryUrl: VERIFY_IMAGE_REGISTRY,
    });
    this.executionRole = new Role(this, "ExecutionRole", {
      assumedBy: new ServicePrincipal("ecs-tasks.amazonaws.com"),
    });
    // A base image's first pull makes its repository under the prefix and imports it.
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
    props: VerifyRunTasksProps,
    logs: LogGroup,
  ): FargateTaskDefinition {
    const definition = new FargateTaskDefinition(this, `Task-${name}`, {
      // The control task prices a run's compute by this size (NIC-1381).
      cpu: VERIFY_RUNNER_TASK_SIZE.cpu,
      memoryLimitMiB: VERIFY_RUNNER_TASK_SIZE.memoryMiB,
      // The app's own install and build, and Chromium's profile.
      ephemeralStorageGiB: 30,
      // Images are built for ARM64; a base image needs an arm64 variant.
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

    // Fetch and the executor start as root, open their volumes and become uid 10001 with no
    // capabilities (apps/verify-runner/entrypoint.sh), as the other tasks' entrypoints do.
    const runner = (part: "fetch" | "executor", essential: boolean) => {
      const linux = runnerLinuxParameters(this, `${name}-${part}-linux`);
      return definition.addContainer(VERIFY_CONTAINERS[part], {
        image: props.runnerImage,
        essential,
        readonlyRootFilesystem: true,
        user: "0",
        linuxParameters: linux,
        environment: { ...props.environment, LGTMOOSE_VERIFY_PART: part },
        logging: LogDrivers.awsLogs({ streamPrefix: `${name}-${part}`, logGroup: logs }),
      });
    };

    const fetch = runner("fetch", false);
    mount(fetch, [
      ["work", "/work", false],
      ["input", "/verify-input", false],
      ["fetch-tmp", "/tmp", false],
      // Only so its entrypoint can open the app's /tmp to uid 10001.
      ["app-tmp", "/app-tmp", false],
    ]);

    const appLinux = new LinuxParameters(this, `${name}-app-linux`, {
      // An init as pid 1 reaps what the app's commands leave behind.
      initProcessEnabled: true,
    });
    appLinux.dropCapabilities(Capability.ALL);
    const app = definition.addContainer(VERIFY_CONTAINERS.app, {
      image: ContainerImage.fromRegistry(baseImage),
      essential: false,
      readonlyRootFilesystem: true,
      user: VERIFY_APP_USER,
      linuxParameters: appLinux,
      entryPoint: ["/bin/sh", "-c"],
      command: [VERIFY_APP_COMMAND],
      // The home and caches setup filled, which fetch makes when there was none.
      environment: { ...VERIFY_CACHE_ENV },
    });
    mount(app, [
      ["work", "/work", false],
      ["app-tmp", "/tmp", false],
    ]);
    app.addContainerDependencies({
      container: fetch,
      condition: ContainerDependencyCondition.SUCCESS,
    });

    const executor = runner("executor", true);
    mount(executor, [
      ["work", "/work", true],
      ["input", "/verify-input", true],
      ["executor-tmp", "/tmp", false],
    ]);
    executor.addContainerDependencies(
      { container: fetch, condition: ContainerDependencyCondition.SUCCESS },
      { container: app, condition: ContainerDependencyCondition.START },
    );
    return definition;
  }
}
