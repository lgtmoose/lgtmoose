import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { coworkerWarnings, type CoworkerConfig, type DeployConfig } from "@lgtmoose/config";
import {
  Annotations,
  CfnOutput,
  CfnResource,
  CustomResource,
  Duration,
  RemovalPolicy,
  Stack,
  Tags,
  type StackProps,
} from "aws-cdk-lib";
import { Alarm, ComparisonOperator, Metric, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import { SnsAction } from "aws-cdk-lib/aws-cloudwatch-actions";
import {
  AmazonLinuxCpuType,
  InstanceClass,
  InstanceSize,
  InstanceType,
  IpAddresses,
  MachineImage,
  NatProvider,
  NatTrafficDirection,
  Peer,
  Port,
  SecurityGroup,
  SubnetType,
  UserData,
  Vpc,
} from "aws-cdk-lib/aws-ec2";
import { HttpApi, HttpMethod, HttpStage } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { LogGroup, type RetentionDays } from "aws-cdk-lib/aws-logs";
import {
  Credentials,
  DatabaseInstance,
  DatabaseInstanceEngine,
  DatabaseInstanceFromSnapshot,
  ParameterGroup,
  PostgresEngineVersion,
  SnapshotCredentials,
  StorageType,
} from "aws-cdk-lib/aws-rds";
import { Schedule, ScheduleExpression } from "aws-cdk-lib/aws-scheduler";
import { LambdaInvoke } from "aws-cdk-lib/aws-scheduler-targets";
import { CfnSecret, Secret } from "aws-cdk-lib/aws-secretsmanager";
import { RecursiveLoop, type IFunction } from "aws-cdk-lib/aws-lambda";
import { Topic, type ITopic } from "aws-cdk-lib/aws-sns";
import { EmailSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import { Queue, QueueEncryption } from "aws-cdk-lib/aws-sqs";
import { Provider } from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import { FREE_STORAGE_ALARM_BYTES, hashDirectory } from "./data-stack.js";
import { lgtmooseFunction } from "./lambda.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WORKER_HANDLER = join(REPO_ROOT, "apps/coworker/src/worker-lambda.ts");
const MIGRATE_HANDLER = join(REPO_ROOT, "apps/coworker/src/migrate-lambda.ts");
const RESTORE_GUARD_HANDLER = join(REPO_ROOT, "apps/coworker/src/restore-guard-lambda.ts");
const CHAT_HANDLER = join(REPO_ROOT, "apps/coworker/src/chat-lambda.ts");
const PRUNE_HANDLER = join(REPO_ROOT, "apps/coworker/src/prune-lambda.ts");
const SUMMARY_HANDLER = join(REPO_ROOT, "apps/coworker/src/summary-lambda.ts");
const ROUTINE_HANDLER = join(REPO_ROOT, "apps/coworker/src/routine-lambda.ts");
const EXPORT_HANDLER = join(REPO_ROOT, "apps/coworker/src/export-lambda.ts");
/** The paths Slack calls (`CHAT_ROUTES` in apps/coworker/src/chat-lambda.ts). */
const SLACK_ROUTES = {
  events: "/slack/events",
  interactions: "/slack/interactions",
  commands: "/slack/commands",
} as const;
/** Where the chat endpoint serves the Slack app's manifest (`MANIFEST_ROUTE` in chat-lambda.ts). */
const SLACK_MANIFEST_ROUTE = "/slack/manifest";
/** A routine's webhook (`routineWebhookPath` in apps/coworker/src/routines/webhook.ts). */
const ROUTINE_WEBHOOK_ROUTE = "/routines/{id}/webhook";
/**
 * The worker's own metrics (`METRICS_NAMESPACE` and `METRIC_NAMES` in
 * apps/coworker/src/metrics/emf.ts), with the dimension `Function`, the worker's name.
 */
const COWORKER_METRICS = {
  namespace: "LGTMoose/Coworker",
  replySeconds: "ReplySeconds",
  turnSeconds: "TurnSeconds",
  oldestQueuedSeconds: "OldestQueuedSeconds",
  failedTurns: "FailedTurns",
  spendAlertPercent: "SpendAlertPercent",
} as const;
/** How many turns may fail in an hour before it alarms: one or two may be a passing hiccup. */
const FAILED_TURNS_ALLOWED = 2;
/**
 * The spend alert percent that pages (`SPEND_ALERT_PERCENTS` in apps/coworker/src/model/spend.ts):
 * the last alert before the monthly cap, where the coworker refuses new questions.
 */
const SPEND_PAGE_PERCENT = 90;
/** How much longer than the turn time cap a reply may take, at the 90th percentile, before it alarms. */
const REPLY_TIME_MARGIN_SECONDS = 60;
/** The share of the turn time cap that turns may run, at the 90th percentile, before it alarms. */
const TURN_LENGTH_SHARE = 0.8;
/** The admin page's paths (`ADMIN_ROUTES` in apps/coworker/src/admin/handler.ts). */
const ADMIN_ROUTES = {
  page: "/admin",
  signIn: "/admin/sign-in",
  callback: "/admin/callback",
  signOut: "/admin/sign-out",
  exportCsv: "/admin/export",
  pause: "/admin/pause",
  resume: "/admin/resume",
} as const;
/** The connect pages' paths (`CONNECT_ROUTES` in apps/coworker/src/connect/handler.ts). */
const CONNECT_ROUTES = {
  start: "/connect",
  slack: "/connect/slack",
  callback: "/connect/callback",
} as const;
/** The coworker's own migrations (the turn queue's tables), apart from the reviewer's. */
export const COWORKER_MIGRATIONS_DIR = join(REPO_ROOT, "apps/coworker/migrations");

/**
 * Time the worker keeps after a turn's time cap, to post its reply and tell the queue how it ended.
 * The worker starts no turn with less left than the cap plus 45 seconds (`FINISH_MS`).
 */
const WORKER_TIMEOUT_MARGIN_SECONDS = 60;
/**
 * The least time, in seconds, a worker needs to claim an approved write (`ACTION_RESERVE_MS` in
 * apps/coworker/src/approvals/drain.ts). The worker's timeout leaves at least this after its margin,
 * so a short turn cap doesn't stop writes from running (NIC-1899).
 */
const APPROVED_WRITE_SECONDS = 120;
/** The turn queue's lease, in seconds (`leaseSeconds` in apps/coworker/src/worker/settings.ts). */
const TURN_LEASE_SECONDS = 60;
/** Attempts before a job moves to the dead-letter queue. */
const MAX_TURN_ATTEMPTS = 3;
const POSTGRES_PORT = 5432;
/** The coworker's database name: the turn queue's tables (NIC-1419). */
export const COWORKER_DATABASE_NAME = "coworker";
/** Apart from the reviewer's VPC (10.0.0.0/16), so the two could be peered later. */
export const COWORKER_VPC_CIDR = "10.1.0.0/16";

/**
 * The start of every restored database's construct id. The restore guard gets it as a property.
 * `lgtmoose destroy --purge` keeps a copy (apps/cli/src/deploy/restored-database.ts).
 */
export const RESTORED_DATABASE_PREFIX = "RestoredDatabase";

/**
 * The construct id of a database restored from `snapshot`: a new one for each snapshot. The
 * restore guard gets the one `replaceRestoredDatabase` names as a property, so it never works
 * the id out itself. `lgtmoose destroy --purge` keeps a copy, to tell whether its redeploy would
 * change the database (apps/cli/src/deploy/restored-database.ts); both tests pin the same id.
 */
export function restoredDatabaseId(snapshot: string): string {
  return `${RESTORED_DATABASE_PREFIX}${createHash("sha256").update(snapshot).digest("hex").slice(0, 8)}`;
}

/**
 * The most bytes `COWORKER_CONFIG` may take as JSON (NIC-2058): Lambda's 4 KB for a function's whole
 * environment, less 900 for the rest. The turn worker and the chat endpoint have the most beside it,
 * at most about 865 bytes: keys, punctuation, and five ARNs and names in the longest region name.
 */
const COWORKER_CONFIG_MAX_BYTES = 4096 - 900;

export interface CoworkerStackProps extends StackProps {
  /**
   * The deploy config's `coworker` section. The functions get it as `COWORKER_CONFIG`, without
   * `restoreFromSnapshot` and `replaceRestoredDatabase`, which only the stack reads.
   */
  config: CoworkerConfig;
  /** How long the functions' log groups keep logs. */
  logRetention: RetentionDays;
  /**
   * How long the database's postgresql log export keeps logs: a week unless `logRetentionDays` is
   * set.
   */
  databaseLogRetention: RetentionDays;
  /**
   * Where the coworker's alarms notify (`alarms` in the deploy config, NIC-1663): the topic ARN
   * itself, or, for an email, the coworker's own topic subscribed to it.
   */
  alarms?: DeployConfig["alarms"];
  /** Allow deleting the database with the stack (`lgtmoose destroy`); it leaves a snapshot. */
  allowDatabaseDeletion?: boolean;
  /** Delete the database with no snapshot (`lgtmoose destroy --purge`). */
  purge?: boolean;
}

/**
 * The coworker (NIC-1490), only with `coworker.enabled`. It takes nothing from another stack and
 * gives nothing to one, so turning it on leaves the reviewer's templates as they were, and a copy
 * left deployed after it's turned off blocks no other stack's update or delete. Its alarms (NIC-1663)
 * notify `alarms.topicArn` by its ARN, or its own topic subscribed to `alarms.email`, never Meta's
 * topic, which it would have to import. It holds a turn queue, its dead-letter queue, the chat
 * credentials secret, the worker that answers turns, the
 * chat endpoint Slack calls, behind its own HTTP API, and a daily prune of old records.
 *
 * Its Postgres (NIC-1419) is its own too, in its own VPC: the database in isolated subnets, which
 * only the worker may reach, and the worker in private subnets that reach the internet (Slack, the
 * tools, the model API) through one NAT instance, as the reviewer's lean profile does.
 */
export class CoworkerStack extends Stack {
  readonly turnQueue: Queue;
  readonly deadLetterQueue: Queue;
  readonly chatSecret: Secret;
  /** Seals people's sign-ins to custom sources (NIC-1871), generated by the stack. */
  readonly grantKeySecret: Secret;
  readonly vpc: Vpc;
  readonly database: DatabaseInstance | DatabaseInstanceFromSnapshot;
  /** Applies the coworker's migrations on each deploy that changes one (NIC-1419). */
  readonly migrations: CustomResource;

  constructor(scope: Construct, id: string, props: CoworkerStackProps) {
    super(scope, id, props);

    // The worker's batch outlasts the longest turn, and an approved write's run (NIC-1899), and a
    // message comes back only once the batch and a lost turn's lease are over (the limits on
    // `wakeWorker`). At most 15 minutes: `caps.maxSeconds` is at most 840.
    const workerTimeout = Duration.seconds(
      Math.max(props.config.caps.maxSeconds, APPROVED_WRITE_SECONDS) +
        WORKER_TIMEOUT_MARGIN_SECONDS,
    );

    this.deadLetterQueue = new Queue(this, "TurnDeadLetterQueue", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    this.turnQueue = new Queue(this, "TurnQueue", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      // Past the worker's timeout and a lease, so a lost turn is recoverable when its message
      // comes back, and short enough that it comes back within minutes.
      visibilityTimeout: workerTimeout.plus(Duration.seconds(TURN_LEASE_SECONDS * 2)),
      retentionPeriod: Duration.days(4),
      deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: MAX_TURN_ATTEMPTS },
    });
    new Alarm(this, "TurnDeadLetterAlarm", {
      alarmDescription:
        "Wake-ups of the coworker's turn worker failed every attempt and are in the dead-letter queue, so questions may wait or have failed: read the turn worker's log. The alarm stays on until the queue is empty. Its messages only wake the worker, so once the cause is fixed, purge the queue in the stack's TurnDeadLetterQueueUrl output; no question is lost.",
      metric: this.deadLetterQueue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
      }),
      threshold: 0,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    new CfnOutput(this, "TurnDeadLetterQueueUrl", {
      value: this.deadLetterQueue.queueUrl,
      description:
        "The queue behind TurnDeadLetterAlarm. Purge it once the cause is fixed: its messages only wake the worker.",
    });

    // Created with a random value; the chat app's credentials replace it when one is connected.
    // The worker reads it (`ChatSecretSchema` in apps/coworker/src/worker/settings.ts), and the
    // chat endpoint reads `slack.signingSecret`; both fail every request until it holds them.
    this.chatSecret = new Secret(this, "ChatSecret", {
      description: "LGTMoose coworker: the chat app's credentials",
    });

    // The key that seals each person's sign-ins to custom MCP sources (`grantKeyFrom` in
    // apps/coworker/src/grants/key.ts): 64 random letters and digits, which no one needs to set
    // or read. A new value, as when the stack is built again, makes every stored sign-in fail to
    // open, so each person connects again.
    this.grantKeySecret = new Secret(this, "GrantKeySecret", {
      description: "LGTMoose coworker: the key that seals people's sign-ins to custom sources",
      generateSecretString: { passwordLength: 64, excludePunctuation: true, includeSpace: false },
    });

    const nat = NatProvider.instanceV2({
      // As the reviewer's lean NAT (network-stack.ts): nano is too small to install iptables.
      instanceType: InstanceType.of(InstanceClass.T4G, InstanceSize.MICRO),
      machineImage: MachineImage.latestAmazonLinux2023({ cpuType: AmazonLinuxCpuType.ARM_64 }),
      defaultAllowedTraffic: NatTrafficDirection.OUTBOUND_ONLY,
      userData: natUserData(),
    });
    // Two AZs, because an RDS subnet group needs two; one NAT for both.
    this.vpc = new Vpc(this, "Vpc", {
      ipAddresses: IpAddresses.cidr(COWORKER_VPC_CIDR),
      maxAzs: 2,
      natGateways: 1,
      natGatewayProvider: nat,
      subnetConfiguration: [
        { name: "public", subnetType: SubnetType.PUBLIC, cidrMask: 24 },
        { name: "app", subnetType: SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
        { name: "data", subnetType: SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    // The NAT instance accepts traffic from inside the VPC only, never from the internet.
    nat.connections.allowFrom(Peer.ipv4(this.vpc.vpcCidrBlock), Port.allTraffic());

    const workerSecurityGroup = new SecurityGroup(this, "WorkerSg", {
      vpc: this.vpc,
      description: "LGTMoose coworker: the turn worker",
      allowAllOutbound: false,
    });
    workerSecurityGroup.addEgressRule(
      Peer.anyIpv4(),
      Port.tcp(443),
      "HTTPS to chat, tools and AWS",
    );
    // That rule is why a source on another port can never be read here (NIC-2057). A warning, not an
    // error, so it never blocks the redeploys of `lgtmoose destroy --purge`.
    for (const { name, url } of props.config.sources) {
      if (new URL(url).port === "") continue;
      Annotations.of(this).addWarning(
        `coworker.sources: the coworker can't reach "${name}" (${url}). On AWS it can only reach port 443.`,
      );
    }
    for (const warning of coworkerWarnings(props.config)) {
      Annotations.of(this).addWarning(warning);
    }
    const databaseSecurityGroup = new SecurityGroup(this, "DatabaseSg", {
      vpc: this.vpc,
      description: "LGTMoose coworker: Postgres",
      allowAllOutbound: false,
    });
    workerSecurityGroup.connections.allowTo(
      databaseSecurityGroup,
      Port.tcp(POSTGRES_PORT),
      "The turn worker",
    );

    const purge = props.purge ?? false;
    const engine = DatabaseInstanceEngine.postgres({ version: PostgresEngineVersion.VER_18 });
    const databaseProps = {
      engine,
      vpc: this.vpc,
      vpcSubnets: { subnetGroupName: "data" },
      securityGroups: [databaseSecurityGroup],
      instanceType: InstanceType.of(InstanceClass.T4G, InstanceSize.MICRO),
      allocatedStorage: 20,
      // A restored snapshot's size can be near the maximum, which RDS needs 10% above it (NIC-1797).
      maxAllocatedStorage: props.config.databaseMaxStorageGiB,
      storageType: StorageType.GP3,
      multiAz: false,
      publiclyAccessible: false,
      backupRetention: Duration.days(7),
      deletionProtection: !(props.allowDatabaseDeletion || purge),
      removalPolicy: purge ? RemovalPolicy.DESTROY : RemovalPolicy.SNAPSHOT,
      cloudwatchLogsExports: ["postgresql"],
      cloudwatchLogsRetention: props.databaseLogRetention,
      parameterGroup: new ParameterGroup(this, "DatabaseParams", {
        engine,
        parameters: { "rds.force_ssl": "1" },
      }),
    };
    // A restore (NIC-1665) builds the database from a snapshot under a new id, one for each
    // snapshot, so CloudFormation creates it, moves every function to its new secret and endpoint,
    // and then deletes the current one, keeping a final snapshot of it. The snapshot holds the
    // database name and its encryption; the new secret's password replaces the one it holds.
    const snapshot = props.config.restoreFromSnapshot;
    // The functions don't use the snapshot or the storage maximum, and Lambda caps a function's
    // environment at 4 KB.
    const functionConfig = JSON.stringify({
      ...props.config,
      restoreFromSnapshot: undefined,
      replaceRestoredDatabase: undefined,
      databaseMaxStorageGiB: undefined,
    });
    // Counted as JSON, as Lambda's own error shows the environment it measured. An annotation stops
    // `cdk deploy` but not `cdk destroy`, and the redeploy `lgtmoose destroy --purge` makes skips it.
    const configBytes = Buffer.byteLength(JSON.stringify(functionConfig), "utf8");
    if (configBytes > COWORKER_CONFIG_MAX_BYTES && !props.purge) {
      Annotations.of(this).addError(
        `The coworker section takes ${configBytes} bytes, past ${COWORKER_CONFIG_MAX_BYTES}: each coworker function gets it in its environment, which Lambda holds to 4 KB. Fewer entries in coworker.allowedTools, coworker.writes, coworker.admins, coworker.linkHosts or coworker.sources in lgtmoose.config.ts bring it under.`,
      );
    }
    this.database =
      snapshot === undefined
        ? new DatabaseInstance(this, "Database", {
            ...databaseProps,
            credentials: Credentials.fromGeneratedSecret("coworker"),
            storageEncrypted: true,
            databaseName: COWORKER_DATABASE_NAME,
          })
        : new DatabaseInstanceFromSnapshot(this, restoredDatabaseId(snapshot), {
            ...databaseProps,
            snapshotIdentifier: snapshot,
            credentials: SnapshotCredentials.fromGeneratedSecret("coworker"),
          });
    // CDK's LogRetention function, which sets the database's log retention, logs here, not to a
    // log group Lambda would make on first invoke, which keeps its logs forever and outlives the
    // stack (NIC-1808).
    const logRetentionFunction = this.node
      .tryFindChild("LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8a")
      ?.node.tryFindChild("Resource");
    if (!(logRetentionFunction instanceof CfnResource)) {
      throw new Error("LogRetention function not found");
    }
    logRetentionFunction.addPropertyOverride("LoggingConfig", {
      LogGroup: new LogGroup(this, "LogRetentionLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }).logGroupName,
    });
    // The restore guard (NIC-1730) reads which database instances the stack holds, and fails a
    // deploy that would replace a restored one, with an empty database or another restore, unless
    // `replaceRestoredDatabase` confirms it. The database depends on it, so the deploy fails before
    // CloudFormation builds the new one; a rollback goes back to a database the stack holds.
    const databaseResource = this.database.node.defaultChild;
    if (!(databaseResource instanceof CfnResource)) throw new Error("database resource not found");
    // A restored database takes its storage size from the snapshot when the template sets none
    // (NIC-1740). The live one can grow past 20 GiB, and a smaller size fails the restore.
    if (snapshot !== undefined) databaseResource.addPropertyDeletionOverride("AllocatedStorage");
    const restoreGuardFunction = lgtmooseFunction(this, "RestoreGuardFunction", {
      entry: RESTORE_GUARD_HANDLER,
      memorySize: 128,
      timeout: Duration.seconds(30),
      logGroup: new LogGroup(this, "RestoreGuardLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    restoreGuardFunction.addToRolePolicy(
      new PolicyStatement({
        actions: ["cloudformation:ListStackResources"],
        // This stack by name, in any of its incarnations.
        resources: [
          this.formatArn({
            service: "cloudformation",
            resource: "stack",
            resourceName: `${this.stackName}/*`,
          }),
        ],
      }),
    );
    const replaceRestored = props.config.replaceRestoredDatabase;
    const restoreGuard = new CustomResource(this, "RestoreGuard", {
      serviceToken: new Provider(this, "RestoreGuardProvider", {
        onEventHandler: restoreGuardFunction,
        // The framework's own function logs here, not to a log group Lambda would make on first
        // invoke, which keeps its logs forever and outlives the stack (NIC-1773).
        logGroup: new LogGroup(this, "RestoreGuardProviderLogs", {
          retention: props.logRetention,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      }).serviceToken,
      properties: {
        databaseId: this.getLogicalId(databaseResource),
        restoredPrefix: RESTORED_DATABASE_PREFIX,
        ...(snapshot === undefined ? {} : { restoredFromSnapshot: snapshot }),
        ...(replaceRestored === undefined
          ? {}
          : {
              replaceRestoredDatabase: replaceRestored,
              replaceRestoredId: restoredDatabaseId(replaceRestored),
            }),
      },
    });
    this.database.node.addDependency(restoreGuard);
    const databaseSecret = this.database.secret;
    if (databaseSecret === undefined) throw new Error("the coworker database has no secret");
    // The database outlives the stack as a snapshot, so its credential must too, as the
    // reviewer's does (data-stack.ts). `database.secret` is the target attachment, so retain the
    // generated CfnSecret itself. With --purge there's no snapshot left for it to unlock.
    const generatedSecret = this.database.node.findAll().find((c) => c instanceof CfnSecret);
    if (!(generatedSecret instanceof CfnSecret)) throw new Error("generated secret not found");
    generatedSecret.applyRemovalPolicy(purge ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN);
    Tags.of(generatedSecret).add("lgtmoose:stack", this.stackName);
    // Pair the database, and through copied tags its final snapshot, with the secret that
    // unlocks it, by the secret's own ARN (the attachment's would make a dependency cycle).
    Tags.of(databaseResource).add("lgtmoose:credentials-secret", generatedSecret.ref);
    new Alarm(this, "DatabaseStorageAlarm", {
      alarmDescription: `The coworker's database has under 2 GiB of free storage. Storage grows on its own up to ${String(props.config.databaseMaxStorageGiB)} GiB; past that, raise coworker.databaseMaxStorageGiB.`,
      metric: this.database.metricFreeStorageSpace({ period: Duration.minutes(5) }),
      threshold: FREE_STORAGE_ALARM_BYTES,
      comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });

    const databaseEnvironment = {
      COWORKER_DATABASE_NAME,
      COWORKER_DATABASE_SECRET_ARN: databaseSecret.secretArn,
      // Lets Node check the RDS server certificate.
      NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
    };

    // The migrations run as a custom resource, as the reviewer's do (data-stack.ts): on create
    // and whenever a migration file changes or the database is replaced. The worker depends on
    // it, so it never changes before the tables it needs exist.
    const announceRestore = snapshot === undefined ? undefined : props.config.alertChannel;
    const migrate = lgtmooseFunction(this, "MigrateFunction", {
      entry: MIGRATE_HANDLER,
      memorySize: 512,
      timeout: Duration.minutes(5),
      vpc: this.vpc,
      vpcSubnets: { subnetGroupName: "app" },
      securityGroups: [workerSecurityGroup],
      // On a restore with an alert channel, it posts there when it pauses the restored database
      // (NIC-1798), with the chat secret's bot token, through the NAT as the summary does. Other
      // installs' migrations read no chat secret.
      environment:
        announceRestore === undefined
          ? databaseEnvironment
          : {
              ...databaseEnvironment,
              COWORKER_ALERT_CHANNEL: announceRestore,
              COWORKER_CHAT_SECRET_ARN: this.chatSecret.secretArn,
            },
      bundling: {
        externalModules: ["pg-native"],
        commandHooks: {
          beforeBundling: () => [],
          beforeInstall: () => [],
          afterBundling: (_inputDir, outputDir) => [
            `cp -R "${COWORKER_MIGRATIONS_DIR}" "${outputDir}/migrations"`,
          ],
        },
      },
      logGroup: new LogGroup(this, "MigrateLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    databaseSecret.grantRead(migrate);
    if (announceRestore !== undefined) this.chatSecret.grantRead(migrate);
    this.migrations = new CustomResource(this, "Migrations", {
      serviceToken: new Provider(this, "MigrateProvider", {
        onEventHandler: migrate,
        logGroup: new LogGroup(this, "MigrateProviderLogs", {
          retention: props.logRetention,
          removalPolicy: RemovalPolicy.DESTROY,
        }),
      }).serviceToken,
      properties: {
        migrationsHash: hashDirectory(COWORKER_MIGRATIONS_DIR),
        databaseEndpoint: this.database.instanceEndpoint.hostname,
        // Only on a restore, so other installs' resource is unchanged: the handler pauses a new
        // database restored from this snapshot (NIC-1739).
        ...(snapshot === undefined ? {} : { restoredFromSnapshot: snapshot }),
      },
    });
    this.migrations.node.addDependency(this.database);

    const worker = lgtmooseFunction(this, "TurnWorker", {
      entry: WORKER_HANDLER,
      memorySize: 256,
      timeout: workerTimeout,
      // A worker short of time wakes the next one through its own queue (NIC-1676). Lambda would
      // take a long backlog for a runaway loop and drop the wake-up after about 16 (NIC-2208).
      recursiveLoop: RecursiveLoop.ALLOW,
      vpc: this.vpc,
      vpcSubnets: { subnetGroupName: "app" },
      securityGroups: [workerSecurityGroup],
      environment: {
        COWORKER_DATABASE_HOST: this.database.instanceEndpoint.hostname,
        ...databaseEnvironment,
        COWORKER_CHAT_SECRET_ARN: this.chatSecret.secretArn,
        COWORKER_GRANT_KEY_SECRET_ARN: this.grantKeySecret.secretArn,
        COWORKER_CONFIG: functionConfig,
        // Where a worker short of time sends a fresh wake-up (NIC-1676).
        COWORKER_TURN_QUEUE_URL: this.turnQueue.queueUrl,
      },
      logGroup: new LogGroup(this, "TurnWorkerLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    worker.addEventSource(
      new SqsEventSource(this.turnQueue, { batchSize: 1, reportBatchItemFailures: true }),
    );
    databaseSecret.grantRead(worker);
    this.chatSecret.grantRead(worker);
    this.grantKeySecret.grantRead(worker);
    this.turnQueue.grantSendMessages(worker);
    if (props.config.model?.provider === "bedrock") {
      // Claude in Amazon Bedrock (the `bedrock-mantle` endpoint the worker's client calls).
      worker.addToRolePolicy(
        new PolicyStatement({ actions: ["bedrock-mantle:CreateInference"], resources: ["*"] }),
      );
    }
    worker.node.addDependency(this.migrations);

    // The spend CSV export (NIC-1635): `/coworker spend csv` queues a request here, and the export
    // function sends the CSV by DM. It throws only on missing settings, or
    // when a forget failed and its admin couldn't be told; an hour's retention caps those retries.
    // A forget scans two tables that grow, for up to a minute each (`EXPORT_QUERY_TIMEOUT_MS`).
    const exportTimeout = Duration.minutes(5);
    const exportQueue = new Queue(this, "ExportQueue", {
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      visibilityTimeout: exportTimeout.plus(Duration.minutes(1)),
      retentionPeriod: Duration.hours(1),
    });
    const exporter = lgtmooseFunction(this, "ExportFunction", {
      entry: EXPORT_HANDLER,
      // It holds the whole CSV (198 MB at 50,000 turns, NIC-2210) or a person's whole export:
      // 777 MB with 270,000 spend rows and 250,000 tool calls, as of 28 hourly routines one admin made.
      // All 50 routines a workspace may have would need about 1.4 GB (NIC-2715). Measured locally.
      memorySize: 2048,
      timeout: exportTimeout,
      vpc: this.vpc,
      vpcSubnets: { subnetGroupName: "app" },
      securityGroups: [workerSecurityGroup],
      environment: {
        ...databaseEnvironment,
        COWORKER_CHAT_SECRET_ARN: this.chatSecret.secretArn,
        COWORKER_CONFIG: functionConfig,
      },
      logGroup: new LogGroup(this, "ExportLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    exporter.addEventSource(new SqsEventSource(exportQueue, { batchSize: 1 }));
    databaseSecret.grantRead(exporter);
    this.chatSecret.grantRead(exporter);
    exporter.node.addDependency(this.migrations);

    // The chat endpoint (NIC-1418): Slack's events and button clicks. To answer within Slack's
    // three seconds once warm, it only verifies, queues the job in Postgres and wakes the worker; a
    // slower cold start gets Slack's retry, which the queue dedupes. It also serves the admin page
    // (NIC-1636), whose sign-in calls Slack's token endpoint, and the pages that connect a person to
    // a custom MCP source (NIC-1871), which call the source's own sign-in and seal the grant with
    // the grant key. It runs beside the worker, in its subnets and security group, so it reaches
    // the database, Slack and the sources the same way.
    const chatEndpoint = lgtmooseFunction(this, "ChatEndpoint", {
      entry: CHAT_HANDLER,
      memorySize: 512,
      // Just under API Gateway's 30 seconds, so a slow source's sign-in ends in the connect page's
      // own error, not a bare 503 (NIC-2209).
      timeout: Duration.seconds(29),
      vpc: this.vpc,
      vpcSubnets: { subnetGroupName: "app" },
      securityGroups: [workerSecurityGroup],
      environment: {
        ...databaseEnvironment,
        COWORKER_CHAT_SECRET_ARN: this.chatSecret.secretArn,
        COWORKER_TURN_QUEUE_URL: this.turnQueue.queueUrl,
        COWORKER_CONFIG: functionConfig,
        COWORKER_EXPORT_QUEUE_URL: exportQueue.queueUrl,
        COWORKER_GRANT_KEY_SECRET_ARN: this.grantKeySecret.secretArn,
      },
      logGroup: new LogGroup(this, "ChatEndpointLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    databaseSecret.grantRead(chatEndpoint);
    this.chatSecret.grantRead(chatEndpoint);
    this.grantKeySecret.grantRead(chatEndpoint);
    this.turnQueue.grantSendMessages(chatEndpoint);
    exportQueue.grantSendMessages(chatEndpoint);
    chatEndpoint.node.addDependency(this.migrations);

    // The daily prune (NIC-1425, NIC-1629): the tool gateway's expired runs, audit rows past
    // `coworker.auditRetentionDays`, and the turn queue's finished jobs and old dedupe keys; and it
    // blanks the asker on spend rows older than 13 months (NIC-1696). It works in batches, so it
    // can run while turns do.
    const prune = lgtmooseFunction(this, "PruneFunction", {
      entry: PRUNE_HANDLER,
      memorySize: 256,
      timeout: Duration.minutes(5),
      vpc: this.vpc,
      vpcSubnets: { subnetGroupName: "app" },
      securityGroups: [workerSecurityGroup],
      environment: {
        ...databaseEnvironment,
        COWORKER_CONFIG: functionConfig,
      },
      logGroup: new LogGroup(this, "PruneLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    databaseSecret.grantRead(prune);
    prune.node.addDependency(this.migrations);
    new Schedule(this, "PruneSchedule", {
      description: "Prunes the coworker's old records.",
      schedule: ScheduleExpression.rate(Duration.days(1)),
      // These retries cover a failed hand-off to Lambda, such as a throttle. The scheduler
      // invokes it asynchronously, so Lambda retries a run that throws, twice by default.
      // Tomorrow's run deletes what a failed one left.
      target: new LambdaInvoke(prune, { retryAttempts: 2 }),
    });

    // The weekly spend summary (NIC-1634): the month's spend report, with the top channels and
    // people, posted to `coworker.alertChannel` each Monday morning (UTC). It runs beside the
    // worker, which reaches Slack through the NAT. A run that throws is retried by Lambda.
    const summary = lgtmooseFunction(this, "SummaryFunction", {
      entry: SUMMARY_HANDLER,
      memorySize: 256,
      timeout: Duration.minutes(1),
      vpc: this.vpc,
      vpcSubnets: { subnetGroupName: "app" },
      securityGroups: [workerSecurityGroup],
      environment: {
        ...databaseEnvironment,
        COWORKER_CHAT_SECRET_ARN: this.chatSecret.secretArn,
        COWORKER_CONFIG: functionConfig,
      },
      logGroup: new LogGroup(this, "SummaryLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    databaseSecret.grantRead(summary);
    this.chatSecret.grantRead(summary);
    summary.node.addDependency(this.migrations);
    new Schedule(this, "SummarySchedule", {
      description: "Posts the coworker's weekly spend summary.",
      schedule: ScheduleExpression.cron({ minute: "0", hour: "9", weekDay: "MON" }),
      target: new LambdaInvoke(summary, { retryAttempts: 2 }),
    });

    // The routine scheduler (NIC-1961): once a minute, it claims the routines that are due, posts
    // each one's header in its channel and queues its run on the turn queue, which wakes a worker.
    // It reaches Slack through the NAT, as the worker does. A routine it has claimed doesn't run
    // twice, so Lambda's retry of a run that throws only starts what is still due.
    const routines = lgtmooseFunction(this, "RoutineFunction", {
      entry: ROUTINE_HANDLER,
      memorySize: 256,
      timeout: Duration.minutes(1),
      vpc: this.vpc,
      vpcSubnets: { subnetGroupName: "app" },
      securityGroups: [workerSecurityGroup],
      environment: {
        ...databaseEnvironment,
        COWORKER_CHAT_SECRET_ARN: this.chatSecret.secretArn,
        COWORKER_TURN_QUEUE_URL: this.turnQueue.queueUrl,
        // The cap on each routine's spend (NIC-1978).
        COWORKER_CONFIG: functionConfig,
      },
      logGroup: new LogGroup(this, "RoutineLogs", {
        retention: props.logRetention,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    databaseSecret.grantRead(routines);
    this.chatSecret.grantRead(routines);
    this.turnQueue.grantSendMessages(routines);
    routines.node.addDependency(this.migrations);
    new Schedule(this, "RoutineSchedule", {
      description: "Starts the coworker's routines that are due.",
      schedule: ScheduleExpression.rate(Duration.minutes(1)),
      // No hand-off retries: a late run would start what the next minute's run starts anyway.
      target: new LambdaInvoke(routines, { retryAttempts: 0 }),
    });

    // Slack signs each request, as does whatever calls a routine's webhook, and the endpoint refuses
    // any it can't verify; the admin page needs a session from signing in with Slack. The throttle caps what other traffic can cost.
    const api = new HttpApi(this, "ChatApi", {
      description:
        "LGTMoose coworker: Slack events, interactivity and commands, and the admin page",
      createDefaultStage: false,
    });
    new HttpStage(this, "ChatApiStage", {
      httpApi: api,
      stageName: "$default",
      autoDeploy: true,
      throttle: { rateLimit: 20, burstLimit: 40 },
    });
    const integration = new HttpLambdaIntegration("ChatIntegration", chatEndpoint);
    for (const path of Object.values(SLACK_ROUTES)) {
      api.addRoutes({ path, methods: [HttpMethod.POST], integration });
    }
    // The Slack app's manifest (NIC-1691), with this API's URLs, for creating the app.
    api.addRoutes({ path: SLACK_MANIFEST_ROUTE, methods: [HttpMethod.GET], integration });
    // Routine webhooks (NIC-1973): each request is signed with its routine's own secret.
    api.addRoutes({ path: ROUTINE_WEBHOOK_ROUTE, methods: [HttpMethod.POST], integration });
    // The admin page (NIC-1636): sign-in with Slack, then only `coworker.admins` get a session.
    for (const path of [ADMIN_ROUTES.page, ADMIN_ROUTES.signIn, ADMIN_ROUTES.callback]) {
      api.addRoutes({ path, methods: [HttpMethod.GET], integration });
    }
    for (const path of [
      ADMIN_ROUTES.signOut,
      ADMIN_ROUTES.exportCsv,
      ADMIN_ROUTES.pause,
      ADMIN_ROUTES.resume,
    ]) {
      api.addRoutes({ path, methods: [HttpMethod.POST], integration });
    }
    // The connect pages (NIC-1871): a `/coworker connect` link, Sign in with Slack, then the
    // custom source's own sign-in. All three are GET: each is a browser following a redirect.
    for (const path of Object.values(CONNECT_ROUTES)) {
      api.addRoutes({ path, methods: [HttpMethod.GET], integration });
    }
    new CfnOutput(this, "SlackAppManifestUrl", {
      value: `${api.apiEndpoint}${SLACK_MANIFEST_ROUTE}`,
      description: "Open it and paste the JSON into Slack's Create an app from a manifest.",
    });
    new CfnOutput(this, "SlackEventsUrl", {
      value: `${api.apiEndpoint}${SLACK_ROUTES.events}`,
      description: "The Slack app's Event Subscriptions request URL.",
    });
    new CfnOutput(this, "SlackInteractionsUrl", {
      value: `${api.apiEndpoint}${SLACK_ROUTES.interactions}`,
      description: "The Slack app's Interactivity request URL.",
    });
    new CfnOutput(this, "SlackCommandsUrl", {
      value: `${api.apiEndpoint}${SLACK_ROUTES.commands}`,
      description: "The request URL of the Slack app's /coworker slash command.",
    });
    new CfnOutput(this, "AdminPageUrl", {
      value: `${api.apiEndpoint}${ADMIN_ROUTES.page}`,
      description: "The coworker's admin page, for the people in coworker.admins.",
    });
    new CfnOutput(this, "AdminRedirectUrl", {
      value: `${api.apiEndpoint}${ADMIN_ROUTES.callback}`,
      description: "Add to the Slack app's OAuth redirect URLs, for the admin page's sign-in.",
    });
    new CfnOutput(this, "ConnectRedirectUrl", {
      value: `${api.apiEndpoint}${CONNECT_ROUTES.slack}`,
      description:
        "Add to the Slack app's OAuth redirect URLs, for the sign-in before /coworker connect.",
    });

    this.addAlarms({
      functions: {
        TurnWorker: worker,
        ChatEndpoint: chatEndpoint,
        Export: exporter,
        Prune: prune,
        Summary: summary,
        Routine: routines,
      },
      api,
      worker,
      maxSeconds: props.config.caps.maxSeconds,
    });
    notifyAlarms(this, alarmTopic(this, props.alarms));
  }

  /**
   * The coworker's alarms from AWS's own metrics (NIC-1663). Each fires on one bad period, as the
   * dead-letter alarm does, except the backlog, which needs a sustained problem. Reply time and turn
   * length come from the worker's own metrics (NIC-1669), since one worker run can answer several
   * turns. Each alarms on the 90th percentile of answered turns in three 5-minute periods in a row;
   * with only a few turns in a period, that is close to the slowest one. The worker's metrics also
   * page on turns waiting in Postgres, on turns that failed and on spend near the monthly cap.
   */
  private addAlarms(parts: {
    functions: Record<string, IFunction>;
    api: HttpApi;
    worker: IFunction;
    maxSeconds: number;
  }): void {
    for (const [name, fn] of Object.entries(parts.functions)) {
      // A failed turn is reported to SQS, not thrown, so the worker's errors are crashes and
      // timeouts; the other functions throw only when they can't do their job.
      new Alarm(this, `${name}ErrorAlarm`, {
        alarmDescription: `The coworker's ${name} function threw or timed out.`,
        metric: fn.metricErrors({ period: Duration.minutes(5) }),
        threshold: 0,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      });
    }
    new Alarm(this, "ChatApiServerErrorAlarm", {
      alarmDescription:
        "The coworker's chat endpoint answered with a 5xx: a Slack event is retried or dropped, or a request to the admin page, a connect page or a routine's webhook failed. The chat endpoint's log says why.",
      metric: parts.api.metricServerError({ period: Duration.minutes(5) }),
      threshold: 0,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    // The worker takes a wake-up within seconds, so one in view for 15 minutes means nothing is
    // receiving the queue: its event source is off or gone. A throttled worker's wake-ups stay in
    // flight, unseen here, and reach the dead-letter queue and its alarm. Turns themselves wait in
    // Postgres (NIC-1669).
    new Alarm(this, "TurnBacklogAlarm", {
      alarmDescription:
        "A coworker wake-up has waited 15 minutes in the turn queue: nothing is receiving it, so check the worker's event source.",
      metric: this.turnQueue.metricApproximateNumberOfMessagesVisible({
        period: Duration.minutes(5),
        statistic: "Minimum",
      }),
      threshold: 0,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    const workerMetric = (metricName: string) =>
      new Metric({
        namespace: COWORKER_METRICS.namespace,
        metricName,
        dimensionsMap: { Function: parts.worker.functionName },
        period: Duration.minutes(5),
        statistic: "p90",
      });
    // A reply that takes much longer than a turn may run waited in the queue: the workspace's turn
    // limit is too low for its traffic, or the worker is short of capacity.
    new Alarm(this, "ReplyTimeAlarm", {
      alarmDescription: `In three 5-minute periods in a row, the slowest tenth of the coworker's answers (with only a few, the slowest one) took more than ${String(parts.maxSeconds + REPLY_TIME_MARGIN_SECONDS)} seconds from the message to the reply: turns may be waiting in the queue.`,
      metric: workerMetric(COWORKER_METRICS.replySeconds),
      threshold: parts.maxSeconds + REPLY_TIME_MARGIN_SECONDS,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    new Alarm(this, "TurnLengthAlarm", {
      alarmDescription: `In three 5-minute periods in a row, the slowest tenth of the coworker's answered turns (with only a few, the slowest one) ran more than ${String(Math.round(parts.maxSeconds * TURN_LENGTH_SHARE))} seconds, close to caps.maxSeconds, where a turn is cut off: the model or a tool is slow.`,
      metric: workerMetric(COWORKER_METRICS.turnSeconds),
      threshold: parts.maxSeconds * TURN_LENGTH_SHARE,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    // Each time the worker looks for turns it writes how long the oldest turn that could start has
    // waited in Postgres since it was first queued. Waiting longer than a turn may run, for 15
    // minutes, means turns don't start: the workspace's turn limit is too low for its traffic, or
    // the worker is short of capacity.
    new Alarm(this, "TurnQueueWaitAlarm", {
      alarmDescription: `In three 5-minute periods in a row, a turn the coworker could start had been queued more than ${String(parts.maxSeconds + REPLY_TIME_MARGIN_SECONDS)} seconds, counted from its first try: the turn limit is too low for the traffic, or the worker is short of capacity.`,
      metric: workerMetric(COWORKER_METRICS.oldestQueuedSeconds).with({ statistic: "Maximum" }),
      threshold: parts.maxSeconds + REPLY_TIME_MARGIN_SECONDS,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    // A turn that failed told its asker so and ended, so it raises no function error and leaves
    // nothing in the dead-letter queue (NIC-2513). An hour, so that a quiet workspace's failures
    // still add up.
    new Alarm(this, "FailedTurnsAlarm", {
      alarmDescription: `More than ${String(FAILED_TURNS_ALLOWED)} of the coworker's turns failed within an hour, so their askers got no answer. The turn worker's log says why, in lines that start with "coworker: a turn failed", "coworker: the model call failed" or "coworker: a turn stopped".`,
      metric: workerMetric(COWORKER_METRICS.failedTurns).with({
        statistic: "Sum",
        period: Duration.hours(1),
      }),
      threshold: FAILED_TURNS_ALLOWED,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    // The worker writes the highest percent of the monthly cap a turn's spend passed, when a turn
    // first passes an alert's percent in a month.
    new Alarm(this, "SpendNearCapAlarm", {
      alarmDescription: `The coworker has spent at least ${String(SPEND_PAGE_PERCENT)}% of this month's spending limit. At or past the limit, it refuses new questions until next month (UTC), unless an admin raises the limit.`,
      metric: workerMetric(COWORKER_METRICS.spendAlertPercent).with({ statistic: "Maximum" }),
      threshold: SPEND_PAGE_PERCENT,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
  }
}

/** The topic the coworker's alarms notify: `topicArn` by its ARN, or its own for an email. */
function alarmTopic(stack: Stack, alarms: DeployConfig["alarms"] | undefined): ITopic | undefined {
  if (alarms?.topicArn !== undefined) {
    return Topic.fromTopicArn(stack, "AlarmTopic", alarms.topicArn);
  }
  if (alarms?.email === undefined) return undefined;
  // As Meta's topic: not encrypted with the AWS-managed SNS key, which CloudWatch can't publish
  // to. A notification carries the alarm's name and state, nothing from a chat.
  const topic = new Topic(stack, "AlarmTopic", { displayName: "LGTMoose coworker alarms" });
  topic.addSubscription(new EmailSubscription(alarms.email));
  return topic;
}

/** Every alarm in `stack` notifies `topic` when it goes into ALARM. */
function notifyAlarms(stack: Stack, topic: ITopic | undefined): void {
  if (topic === undefined) return;
  const action = new SnsAction(topic);
  for (const construct of stack.node.findAll()) {
    if (construct instanceof Alarm) construct.addAlarmAction(action);
  }
}

/**
 * Boot script for the NAT instance. Copied from the reviewer's lean NAT (`leanNatUserData` in
 * network-stack.ts), so a change there doesn't change the coworker: Amazon Linux 2023 has no
 * `route` command, so CDK's default script never adds the masquerade rule.
 */
function natUserData(): UserData {
  const userData = UserData.forLinux();
  userData.addCommands(
    "set -euo pipefail",
    // The root volume is XFS, where a fallocate'd file has holes and cannot be swap.
    "dd if=/dev/zero of=/swapfile bs=1M count=512",
    "chmod 600 /swapfile",
    "mkswap /swapfile",
    "swapon /swapfile",
    // cloud-init also runs dnf, and that can delete this install's cache mid-transaction.
    "installed=0",
    "for attempt in 1 2 3 4 5; do",
    "  if yum install iptables-services -y; then installed=1; break; fi",
    "  sleep 5",
    "done",
    'test "$installed" = 1',
    'echo "net.ipv4.ip_forward=1" > /etc/sysctl.d/custom-ip-forwarding.conf',
    "sysctl -p /etc/sysctl.d/custom-ip-forwarding.conf",
    "nic=$(/sbin/ip -4 route show default | awk '{print $5; exit}')",
    'test -n "$nic"',
    '/sbin/iptables -t nat -A POSTROUTING -o "$nic" -j MASQUERADE',
    "/sbin/iptables -P FORWARD ACCEPT",
    "/sbin/iptables -F FORWARD",
    "/sbin/iptables-save > /etc/sysconfig/iptables",
    "systemctl enable iptables",
    "systemctl start iptables",
  );
  return userData;
}
