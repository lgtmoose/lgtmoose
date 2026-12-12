import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CfnOutput,
  CustomResource,
  Duration,
  RemovalPolicy,
  CfnResource,
  Stack,
  Tags,
  type StackProps,
} from "aws-cdk-lib";
import {
  GatewayVpcEndpoint,
  GatewayVpcEndpointAwsService,
  InstanceClass,
  InstanceSize,
  InstanceType,
  Port,
  SecurityGroup,
  type ISecurityGroup,
  type Vpc,
} from "aws-cdk-lib/aws-ec2";
import { Effect, PolicyStatement, StarPrincipal } from "aws-cdk-lib/aws-iam";
import { Key } from "aws-cdk-lib/aws-kms";
import { RetentionDays } from "aws-cdk-lib/aws-logs";
import { Alarm, ComparisonOperator, TreatMissingData } from "aws-cdk-lib/aws-cloudwatch";
import {
  Credentials,
  DatabaseInstance,
  DatabaseInstanceEngine,
  ParameterGroup,
  PostgresEngineVersion,
  StorageType,
} from "aws-cdk-lib/aws-rds";
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from "aws-cdk-lib/aws-s3";
import { CfnSecret, Secret, type ISecret } from "aws-cdk-lib/aws-secretsmanager";
import { Provider } from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import {
  SECRET_NAMES,
  STACK_OUTPUTS,
  providerNeedsSecret,
  type DeployConfig,
} from "@lgtmoose/config";
import { lgtmooseFunction, type LambdaEntry } from "./lambda.js";
import { POSTGRES_PORT, type Profile } from "./network-stack.js";
import {
  HANDOFF_PREFIX,
  PERSON_REFRESH_PREFIX,
  PERSON_WAITED_PREFIX,
  TENANT_PREFIX,
} from "@lgtmoose/pipeline";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const MIGRATIONS_DIR = join(REPO_ROOT, "packages/db/migrations");
const MIGRATE_HANDLER = fileURLToPath(new URL("../lambda/migrate.ts", import.meta.url));

export const DATABASE_NAME = "lgtmoose";
/** Batches, findings and transcripts are working files; nothing in the bucket is kept long. */
export const ARTIFACT_RETENTION_DAYS = 30;

/**
 * The database per profile. Only properties RDS changes in place differ between them: the
 * instance class, Multi-AZ and backup retention. Engine, version, storage type, encryption,
 * database name and subnets are the same, so CloudFormation never replaces the database when the
 * profile changes (data-stack.test.ts checks this).
 */
export const DATABASE_SIZES = {
  lean: { instanceSize: InstanceSize.MICRO, multiAz: false, backupDays: 7 },
  standard: { instanceSize: InstanceSize.SMALL, multiAz: true, backupDays: 14 },
  cloud: { instanceSize: InstanceSize.SMALL, multiAz: true, backupDays: 14 },
} as const satisfies Record<
  Profile,
  { instanceSize: InstanceSize; multiAz: boolean; backupDays: number }
>;

/**
 * The S3 bucket ECR keeps image layers in, which a task pulling its image from ECR reads through
 * the S3 gateway endpoint. Named by the ECR docs:
 * https://docs.aws.amazon.com/AmazonECR/latest/userguide/vpc-endpoints.html#ecr-minimum-s3-perms
 */
export function ecrLayerBucketObjects(stack: Stack): string {
  return `arn:${stack.partition}:s3:::prod-${stack.region}-starport-layer-bucket/*`;
}

/** Free storage below which the standard profile alarms (storage autoscales up to 100 GiB). */
export const FREE_STORAGE_ALARM_BYTES = 2 * 1024 ** 3;

const LOG_RETENTION_BY_DAYS: Readonly<Record<number, RetentionDays>> = {
  1: RetentionDays.ONE_DAY,
  3: RetentionDays.THREE_DAYS,
  5: RetentionDays.FIVE_DAYS,
  7: RetentionDays.ONE_WEEK,
  14: RetentionDays.TWO_WEEKS,
  30: RetentionDays.ONE_MONTH,
  60: RetentionDays.TWO_MONTHS,
  90: RetentionDays.THREE_MONTHS,
  120: RetentionDays.FOUR_MONTHS,
  150: RetentionDays.FIVE_MONTHS,
  180: RetentionDays.SIX_MONTHS,
  365: RetentionDays.ONE_YEAR,
  400: RetentionDays.THIRTEEN_MONTHS,
  545: RetentionDays.EIGHTEEN_MONTHS,
  731: RetentionDays.TWO_YEARS,
  1096: RetentionDays.THREE_YEARS,
  1827: RetentionDays.FIVE_YEARS,
  2192: RetentionDays.SIX_YEARS,
  2557: RetentionDays.SEVEN_YEARS,
  2922: RetentionDays.EIGHT_YEARS,
  3288: RetentionDays.NINE_YEARS,
  3653: RetentionDays.TEN_YEARS,
};

/** Maps a positive day count (`DeployConfig.logRetentionDays`) to CloudWatch `RetentionDays`. */
export function resolveLogRetention(
  days: number | undefined,
  fallback: RetentionDays,
): RetentionDays {
  if (days === undefined) return fallback;
  const mapped = LOG_RETENTION_BY_DAYS[days];
  if (mapped === undefined) {
    throw new Error(`Unsupported logRetentionDays: ${days}`);
  }
  return mapped;
}

export interface DataStackProps extends StackProps {
  profile: Profile;
  providers: DeployConfig["providers"];
  vpc: Vpc;
  /** Control tasks and Lambdas; the only callers allowed to reach Postgres. */
  controlSecurityGroup: ISecurityGroup;
  /**
   * Turns off deletion protection so the stack can be deleted (RDS refuses to delete a protected
   * database, which would leave the stack in DELETE_FAILED). `lgtmoose destroy` turns protection off
   * through the RDS API instead, and passes this so the template it synthesizes agrees; CloudFormation
   * still takes a final snapshot. Default false.
   */
  allowDatabaseDeletion?: boolean;
  /**
   * `lgtmoose destroy --purge`: delete the database without a final snapshot, its retained
   * credential, and the artifact bucket with everything in it. Implies allowDatabaseDeletion.
   * Default false.
   */
  purge?: boolean;
  /**
   * Multi-tenant Cloud mode: creates a KMS key for per-tenant S3 encryption context, enforces
   * SSE-KMS on `tenants/*` writes, and applies a 72h lifecycle expiration backstop on `tenants/`.
   * Default false (preserves self-hosted S3_MANAGED bucket).
   */
  multiTenant?: boolean;
  /** Per-environment CloudWatch Logs retention in days (`7` lean / `30` standard & cloud by default). */
  logRetentionDays?: number;
  /** Override the SQL migrations directory (defaults to `packages/db/migrations` in the workspace). */
  migrationsDir?: string;
  /** Override the database migration Lambda handler entry or prebuilt `Code` asset. */
  migrateHandler?: LambdaEntry;
}

/**
 * State for LGTMoose: Postgres with pgvector, the artifact bucket, the VPC's S3 gateway endpoint,
 * and references to the secrets that `lgtmoose setup` and `lgtmoose auth` create.
 *
 * - lean: RDS PostgreSQL 18 on db.t4g.micro, single AZ, 7 days of backups
 * - standard / cloud: RDS PostgreSQL 18 on db.t4g.small with a Multi-AZ standby, 14 days of
 *   backups, and alarms on CPU and free storage
 *
 * Both profiles use the same RDS instance, so switching profile is an in-place modification:
 * the database keeps its data. Aurora would mean a different resource type, which CloudFormation
 * can only replace.
 *
 * Migrations run as a custom resource whenever a migration file changes, before any stack that
 * depends on this one is updated.
 */
export class DataStack extends Stack {
  readonly database: DatabaseInstance;
  /** Writer endpoint hostname. Changes when CloudFormation replaces the database. */
  readonly databaseEndpoint: string;
  /** RDS instance or cluster identifier; final snapshots and the retained secret refer to it. */
  readonly databaseIdentifier: string;
  readonly databaseSecret: ISecret;
  readonly databaseSecurityGroup: ISecurityGroup;
  readonly artifactBucket: Bucket;
  /** Customer-managed KMS key when `multiTenant` is enabled; undefined otherwise. */
  readonly artifactEncryptionKey: Key | undefined;
  /** S3 for the sandbox and app subnets: the artifact bucket and ECR's image layers only. */
  readonly s3Endpoint: GatewayVpcEndpoint;
  readonly githubAppSecret: ISecret;
  /** Provider id → its credential secret. Bedrock providers have none. */
  readonly providerSecrets: ReadonlyMap<string, ISecret>;
  readonly migrations: CustomResource;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const lean = props.profile === "lean";
    const purge = props.purge ?? false;
    const appSubnets = { subnetGroupName: "app" };
    const logRetention = resolveLogRetention(
      props.logRetentionDays,
      lean ? RetentionDays.ONE_WEEK : RetentionDays.ONE_MONTH,
    );

    this.databaseSecurityGroup = new SecurityGroup(this, "DatabaseSg", {
      vpc: props.vpc,
      description: "LGTMoose Postgres",
      allowAllOutbound: false,
    });
    this.databaseSecurityGroup.addIngressRule(
      props.controlSecurityGroup,
      Port.tcp(POSTGRES_PORT),
      "Control tasks and Lambdas",
    );

    // CDK names this secret, so redeploying after `destroy` (while the old secret is still in its
    // recovery window) or running a second deployment in the same account doesn't collide.
    const credentials = Credentials.fromGeneratedSecret("lgtmoose");
    const common = {
      vpc: props.vpc,
      vpcSubnets: appSubnets,
      securityGroups: [this.databaseSecurityGroup],
      credentials,
      storageEncrypted: true,
      deletionProtection: !(props.allowDatabaseDeletion || purge),
      removalPolicy: purge ? RemovalPolicy.DESTROY : RemovalPolicy.SNAPSHOT,
      cloudwatchLogsExports: ["postgresql"],
      cloudwatchLogsRetention: logRetention,
    };

    // One resource for both profiles, so switching profile modifies the database in place
    // (class, Multi-AZ, backups) and never replaces it. See `DATABASE_SIZES`.
    const size = DATABASE_SIZES[props.profile];
    const engine = DatabaseInstanceEngine.postgres({ version: PostgresEngineVersion.VER_18 });
    const instance = new DatabaseInstance(this, "Database", {
      ...common,
      engine,
      databaseName: DATABASE_NAME,
      instanceType: InstanceType.of(InstanceClass.T4G, size.instanceSize),
      allocatedStorage: 20,
      maxAllocatedStorage: 100,
      storageType: StorageType.GP3,
      multiAz: size.multiAz,
      publiclyAccessible: false,
      backupRetention: Duration.days(size.backupDays),
      parameterGroup: new ParameterGroup(this, "DatabaseParams", {
        engine,
        parameters: { "rds.force_ssl": "1" },
      }),
    });
    this.database = instance;
    this.databaseEndpoint = instance.instanceEndpoint.hostname;
    this.databaseIdentifier = instance.instanceIdentifier;
    if (!lean) this.addDatabaseAlarms(instance);
    const secret = this.database.secret;
    if (!secret) throw new Error("database has no generated secret");
    this.databaseSecret = secret;
    // The database outlives the stack as a snapshot, so its credential must outlive it too.
    // `database.secret` is the target attachment, so retain the generated CfnSecret itself.
    const generatedSecret = this.database.node.findAll().find((c) => c instanceof CfnSecret);
    if (!(generatedSecret instanceof CfnSecret)) throw new Error("generated secret not found");
    // With --purge there's no snapshot left for it to unlock.
    generatedSecret.applyRemovalPolicy(purge ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN);
    Tags.of(generatedSecret).add("lgtmoose:stack", this.stackName);
    // Pair the database, and through copied tags its final snapshot, with the secret that unlocks
    // it. This uses the secret's own ARN: the attachment's ARN and the database identifier both
    // depend on the database, so either would make a dependency cycle.
    const databaseResource = this.database.node.defaultChild;
    if (databaseResource instanceof CfnResource) {
      Tags.of(databaseResource).add("lgtmoose:credentials-secret", generatedSecret.ref);
    }

    if (props.multiTenant === true) {
      this.artifactEncryptionKey = new Key(this, "ArtifactKey", {
        description: "Encrypts tenant-scoped LGTMoose S3 artifacts under per-tenant context.",
        enableKeyRotation: true,
        removalPolicy: purge ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
        pendingWindow: Duration.days(7),
      });
    }

    this.artifactBucket = new Bucket(this, "Artifacts", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      ...(this.artifactEncryptionKey === undefined
        ? { encryption: BucketEncryption.S3_MANAGED }
        : {
            encryption: BucketEncryption.KMS,
            encryptionKey: this.artifactEncryptionKey,
            bucketKeyEnabled: true,
          }),
      enforceSSL: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [
        {
          expiration: Duration.days(ARTIFACT_RETENTION_DAYS),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
        // A PR author's sealed token (NIC-1230) is deleted when its task reads it and when its
        // lease ends; this is the backstop for one nobody deleted (S3's shortest expiry).
        { id: "CredentialHandoffs", prefix: HANDOFF_PREFIX, expiration: Duration.days(1) },
        // A person's refreshed sign-in is kept as long as a run's own objects (the shared
        // providers' refreshes included): one the broker couldn't store at release waits for
        // the next lease on that slot, maybe days later. Only the broker may read it.
        {
          id: "CredentialRefreshes",
          prefix: PERSON_REFRESH_PREFIX,
          expiration: Duration.days(ARTIFACT_RETENTION_DAYS),
        },
        // A run's "waited out" markers on a person's credentials: read only while the run lasts
        // (a day at most). Their own prefix, so no lease or cooldown expires with them.
        { id: "PersonWaitMarkers", prefix: PERSON_WAITED_PREFIX, expiration: Duration.days(2) },
        // Cloud 72h maximum hard backstop across tenant-namespaced objects (`NIC-1070`).
        // The reconciler retention sweep enforces stricter per-plan cutoffs (24h/48h/72h) on
        // code-bearing artifacts while refreshing durable reports/exports separately.
        ...(props.multiTenant === true
          ? [
              {
                id: "TenantCodeArtifactsBackstop",
                prefix: TENANT_PREFIX,
                expiration: Duration.days(3),
              },
            ]
          : []),
      ],
      removalPolicy: purge ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      // CloudFormation can't delete a bucket with objects in it.
      autoDeleteObjects: purge,
    });
    if (props.multiTenant === true) {
      this.artifactBucket.addToResourcePolicy(
        new PolicyStatement({
          sid: "RequireKmsOnTenantObjects",
          effect: Effect.DENY,
          principals: [new StarPrincipal()],
          actions: ["s3:PutObject"],
          resources: [this.artifactBucket.arnForObjects(`${TENANT_PREFIX}*`)],
          conditions: {
            StringNotEquals: { "s3:x-amz-server-side-encryption": "aws:kms" },
          },
        }),
      );
    }

    this.s3Endpoint = this.addS3Endpoint(props.vpc, this.artifactBucket);

    this.githubAppSecret = Secret.fromSecretNameV2(this, "GithubAppSecret", SECRET_NAMES.githubApp);
    this.providerSecrets = new Map(
      props.providers
        .filter(providerNeedsSecret)
        .map((provider) => [
          provider.id,
          Secret.fromSecretNameV2(
            this,
            `ProviderSecret-${provider.id}`,
            SECRET_NAMES.provider(provider.id),
          ),
        ]),
    );

    this.migrations = this.addMigrations(props, appSubnets);

    new CfnOutput(this, STACK_OUTPUTS.data.artifactBucketName, {
      value: this.artifactBucket.bucketName,
    });
    new CfnOutput(this, STACK_OUTPUTS.data.databaseSecretArn, {
      value: this.databaseSecret.secretArn,
    });
    new CfnOutput(this, STACK_OUTPUTS.data.databaseIdentifier, { value: this.databaseIdentifier });
  }

  /**
   * The VPC's S3 gateway endpoint (NIC-1359), on the sandbox and app subnets' routes. Sandbox and
   * verify runner tasks have no other way to S3; control tasks and Lambdas reach it through here
   * too. Its policy allows the artifact bucket and ECR's layer bucket only, so nothing in those
   * subnets reaches another bucket in the region this way: not anonymously, and not with
   * another account's credentials or presigned URL. What each caller may do in the artifact
   * bucket is still up to its role. It's here rather than in the Network stack because the
   * policy names the bucket, and the Network stack can't refer to this one.
   */
  private addS3Endpoint(vpc: Vpc, bucket: Bucket): GatewayVpcEndpoint {
    const endpoint = new GatewayVpcEndpoint(this, "S3Endpoint", {
      vpc,
      service: GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnetGroupName: "sandbox" }, { subnetGroupName: "app" }],
    });
    endpoint.addToPolicy(
      new PolicyStatement({
        sid: "ArtifactBucket",
        principals: [new StarPrincipal()],
        actions: ["s3:*"],
        resources: [bucket.bucketArn, bucket.arnForObjects("*")],
      }),
    );
    endpoint.addToPolicy(
      new PolicyStatement({
        sid: "EcrImageLayers",
        principals: [new StarPrincipal()],
        actions: ["s3:GetObject"],
        resources: [ecrLayerBucketObjects(this)],
      }),
    );
    return endpoint;
  }

  /** Standard only: the database is busy or running out of room. */
  private addDatabaseAlarms(instance: DatabaseInstance): void {
    new Alarm(this, "DatabaseCpuAlarm", {
      alarmDescription: "LGTMoose's database has been above 80% CPU for 15 minutes.",
      metric: instance.metricCPUUtilization({ period: Duration.minutes(5) }),
      threshold: 80,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    new Alarm(this, "DatabaseStorageAlarm", {
      alarmDescription:
        "LGTMoose's database has under 2 GiB of free storage. Storage grows on its own up to 100 GiB; past that, raise maxAllocatedStorage.",
      metric: instance.metricFreeStorageSpace({ period: Duration.minutes(5) }),
      threshold: FREE_STORAGE_ALARM_BYTES,
      comparisonOperator: ComparisonOperator.LESS_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
  }

  private addMigrations(
    props: DataStackProps,
    appSubnets: { subnetGroupName: string },
  ): CustomResource {
    const migrationsDir = props.migrationsDir ?? MIGRATIONS_DIR;
    const migrateHandler = props.migrateHandler ?? MIGRATE_HANDLER;
    const isPrebuilt = typeof migrateHandler === "object" && "code" in migrateHandler;
    const handler = lgtmooseFunction(this, "MigrateFunction", {
      entry: migrateHandler,
      memorySize: 512,
      timeout: Duration.minutes(5),
      vpc: props.vpc,
      vpcSubnets: appSubnets,
      securityGroups: [props.controlSecurityGroup],
      environment: {
        DATABASE_SECRET_ARN: this.databaseSecret.secretArn,
        // The generated secret has no dbname field, so pass the database name explicitly.
        DATABASE_NAME,
        // Lets Node verify the RDS server certificate.
        NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem",
      },
      ...(isPrebuilt
        ? {}
        : {
            bundling: {
              externalModules: ["pg-native"],
              commandHooks: {
                beforeBundling: () => [],
                beforeInstall: () => [],
                afterBundling: (_inputDir, outputDir) => [
                  `cp -R "${migrationsDir}" "${outputDir}/migrations"`,
                ],
              },
            },
          }),
    });
    this.databaseSecret.grantRead(handler);

    const provider = new Provider(this, "MigrateProvider", { onEventHandler: handler });
    const migrations = new CustomResource(this, "Migrations", {
      serviceToken: provider.serviceToken,
      // Either value changing sends an Update event: new migrations, or a replaced (empty) database.
      properties: {
        migrationsHash: hashDirectory(migrationsDir),
        databaseEndpoint: this.databaseEndpoint,
      },
    });
    migrations.node.addDependency(this.database);
    return migrations;
  }
}

/** Hash of every file in a directory tree, so any migration change re-runs the custom resource. */
export function hashDirectory(dir: string): string {
  const hash = createHash("sha256");
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else {
        hash.update(path.slice(dir.length));
        hash.update(readFileSync(path));
      }
    }
  };
  walk(dir);
  return hash.digest("hex");
}
