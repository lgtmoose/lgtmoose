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
  InstanceClass,
  InstanceSize,
  InstanceType,
  Port,
  SecurityGroup,
  type ISecurityGroup,
  type Vpc,
} from "aws-cdk-lib/aws-ec2";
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
import { lgtmooseFunction } from "./lambda.js";
import { POSTGRES_PORT, type Profile } from "./network-stack.js";
import {
  HANDOFF_PREFIX,
  PERSON_FLAGGED_PREFIX,
  PERSON_REFRESH_PREFIX,
  PERSON_WAITED_PREFIX,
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
} as const satisfies Record<
  Profile,
  { instanceSize: InstanceSize; multiAz: boolean; backupDays: number }
>;

/** Free storage below which the standard profile alarms (storage autoscales up to 100 GiB). */
export const FREE_STORAGE_ALARM_BYTES = 2 * 1024 ** 3;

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
}

/**
 * State for LGTMoose: Postgres with pgvector, the artifact bucket, and references to the
 * secrets that `lgtmoose setup` and `lgtmoose auth` create.
 *
 * - lean: RDS PostgreSQL 18 on db.t4g.micro, single AZ, 7 days of backups
 * - standard: RDS PostgreSQL 18 on db.t4g.small with a Multi-AZ standby, 14 days of backups,
 *   and alarms on CPU and free storage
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
  readonly githubAppSecret: ISecret;
  /** Provider id → its credential secret. Bedrock providers have none. */
  readonly providerSecrets: ReadonlyMap<string, ISecret>;
  readonly migrations: CustomResource;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const lean = props.profile === "lean";
    const purge = props.purge ?? false;
    const appSubnets = { subnetGroupName: "app" };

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
      cloudwatchLogsRetention: lean ? RetentionDays.ONE_WEEK : RetentionDays.ONE_MONTH,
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

    this.artifactBucket = new Bucket(this, "Artifacts", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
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
        // A release's "refusal flagged" markers, one per lease: only read by its own retries.
        { id: "PersonFlagMarkers", prefix: PERSON_FLAGGED_PREFIX, expiration: Duration.days(2) },
      ],
      removalPolicy: purge ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN,
      // CloudFormation can't delete a bucket with objects in it.
      autoDeleteObjects: purge,
    });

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
    const handler = lgtmooseFunction(this, "MigrateFunction", {
      entry: MIGRATE_HANDLER,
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
      bundling: {
        externalModules: ["pg-native"],
        commandHooks: {
          beforeBundling: () => [],
          beforeInstall: () => [],
          afterBundling: (_inputDir, outputDir) => [
            `cp -R "${MIGRATIONS_DIR}" "${outputDir}/migrations"`,
          ],
        },
      },
    });
    this.databaseSecret.grantRead(handler);

    const provider = new Provider(this, "MigrateProvider", { onEventHandler: handler });
    const migrations = new CustomResource(this, "Migrations", {
      serviceToken: provider.serviceToken,
      // Either value changing sends an Update event: new migrations, or a replaced (empty) database.
      properties: {
        migrationsHash: hashDirectory(MIGRATIONS_DIR),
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
