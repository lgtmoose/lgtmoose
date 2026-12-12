import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import pg from "pg";

/** What a deployed coworker Lambda takes from its environment. */
export interface DeployedDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readSecret(arn: string): Promise<string | undefined>;
  makePool(config: pg.PoolConfig): pg.Pool;
}

/** The fields of CDK's generated RDS secret the coworker uses. */
interface DatabaseSecret {
  host: string;
  port: number;
  username: string;
  password: string;
}

/** Reads a secret that must have a value, by the environment variable that holds its ARN. */
export async function readRequiredSecret(
  deps: DeployedDeps,
  arn: string,
  name: string,
): Promise<string> {
  const value = await deps.readSecret(arn);
  if (!value) throw new Error(`the coworker's ${name} has no value`);
  return value;
}

/**
 * Opens a pool on the coworker's database from the database secret's value. The error never quotes
 * the secret.
 */
export function openDatabase(
  deps: DeployedDeps,
  databaseSecretValue: string,
  database: string,
): pg.Pool {
  let secret: DatabaseSecret;
  try {
    secret = JSON.parse(databaseSecretValue) as DatabaseSecret;
  } catch {
    throw new Error("the coworker database secret is not JSON");
  }
  const pool = deps.makePool({
    host: secret.host,
    port: secret.port,
    user: secret.username,
    password: secret.password,
    database,
    // RDS forces TLS; NODE_EXTRA_CA_CERTS lets Node check its certificate.
    ssl: { rejectUnauthorized: true },
    max: 5,
  });
  // An idle connection can drop while the container is frozen. Without a listener, the pool's
  // error event would crash the process; the next query reconnects instead.
  pool.on("error", (error) => {
    console.error("coworker: a database connection dropped", errorText(error));
  });
  return pool;
}

/** An error's message, without its cause or stack. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/**
 * The longest one secret read may take, retries included. Without it, a connection left open when
 * Lambda froze a container can hang the read for minutes once the container thaws (NIC-1631).
 */
export const SECRET_READ_TIMEOUT_MS = 5000;

/** What `secretReader` needs of a Secrets Manager client. */
export interface SecretsClient {
  send(
    command: GetSecretValueCommand,
    options: { abortSignal: AbortSignal },
  ): Promise<{ SecretString?: string | undefined }>;
}

/** Reads a secret's value by its ARN, giving up after `timeoutMs`. */
export function secretReader(
  client: SecretsClient,
  timeoutMs = SECRET_READ_TIMEOUT_MS,
): DeployedDeps["readSecret"] {
  return async (arn) => {
    const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: arn }), {
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    return SecretString;
  };
}

/** The deps a deployed Lambda uses: Secrets Manager and a real pool. */
export function awsDeps(): DeployedDeps {
  return {
    env: process.env,
    readSecret: secretReader(new SecretsManagerClient({})),
    makePool: (config) => new pg.Pool(config),
  };
}
