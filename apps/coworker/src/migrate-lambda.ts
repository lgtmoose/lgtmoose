import { fileURLToPath } from "node:url";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type {
  CloudFormationCustomResourceEvent,
  CloudFormationCustomResourceResponse,
} from "aws-lambda";
import { runMigrations } from "./queue/migrate.js";

/** The bundler copies apps/coworker/migrations next to this handler. */
const MIGRATIONS_FOLDER = fileURLToPath(new URL("./migrations", import.meta.url));

/** The fields CDK's generated RDS secret provides. */
interface DatabaseSecret {
  host: string;
  port: number;
  username: string;
  password: string;
}

type Response = Pick<CloudFormationCustomResourceResponse, "PhysicalResourceId" | "Data">;

export interface MigrateDeps {
  readSecret(arn: string): Promise<string | undefined>;
  migrate: typeof runMigrations;
  migrationsFolder: string;
}

const defaultDeps: MigrateDeps = {
  readSecret: async (arn) => {
    const client = new SecretsManagerClient({});
    const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: arn }));
    return SecretString;
  },
  migrate: runMigrations,
  migrationsFolder: MIGRATIONS_FOLDER,
};

/**
 * The coworker's migrations as a deploy step (NIC-1419): a custom resource handler, as the
 * reviewer's (`infra/cdk/lambda/migrate.ts`). It applies pending migrations, forward only, on
 * every create and update. CloudFormation sends an update when a migration file changes or the
 * database is replaced. Deleting the resource leaves the database alone. A failure fails the
 * deploy, before the worker that needs the tables changes.
 */
export function createMigrateHandler(deps: MigrateDeps) {
  return (event: CloudFormationCustomResourceEvent) => migrateOnDeploy(event, deps);
}

/** The Lambda entry point. Lambda passes its context second, so the deps are bound here. */
export const handler = createMigrateHandler(defaultDeps);

async function migrateOnDeploy(
  event: CloudFormationCustomResourceEvent,
  deps: MigrateDeps,
): Promise<Response> {
  const physicalResourceId = "lgtmoose-coworker-migrations";
  if (event.RequestType === "Delete") return { PhysicalResourceId: physicalResourceId };

  const secretArn = process.env.COWORKER_DATABASE_SECRET_ARN;
  const database = process.env.COWORKER_DATABASE_NAME;
  if (!secretArn || !database) {
    throw new Error("COWORKER_DATABASE_SECRET_ARN and COWORKER_DATABASE_NAME must be set");
  }
  const value = await deps.readSecret(secretArn);
  if (!value) throw new Error("the coworker database secret has no value");
  const secret = JSON.parse(value) as DatabaseSecret;

  await deps.migrate(
    {
      host: secret.host,
      port: secret.port,
      user: secret.username,
      password: secret.password,
      database,
      // RDS forces TLS; NODE_EXTRA_CA_CERTS lets Node check its certificate.
      ssl: { rejectUnauthorized: true },
    },
    deps.migrationsFolder,
  );
  return {
    PhysicalResourceId: physicalResourceId,
    Data: { MigrationsHash: String(event.ResourceProperties.migrationsHash ?? "") },
  };
}
