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

/** How long opening a database connection, or waiting for one from the pool, may take. */
export const DATABASE_CONNECT_TIMEOUT_MS = 3000;
/** How long one statement may run, unless a function asks for longer (NIC-1651). */
export const DATABASE_QUERY_TIMEOUT_MS = 5000;
/**
 * How much longer the client waits than the server's statement limit before it gives up on its
 * own, for a server that stopped answering.
 */
export const CLIENT_QUERY_GRACE_MS = 1000;
/**
 * How long a connection may sit idle inside a transaction before the server ends it (NIC-1656).
 * The coworker's transactions send their statements back to back, so only a client that is gone
 * (a partition, or a function killed mid-transaction) waits this long, and its locks go with it.
 */
export const DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS = 10_000;

/**
 * How the coworker's database connections use TLS, from `COWORKER_DATABASE_TLS` (NIC-1920). Unset
 * or `verify`: TLS with the server's certificate checked, as RDS needs (`NODE_EXTRA_CA_CERTS` lets
 * Node check it). `off`: no TLS, for a Postgres reached only on a private network, as under Docker
 * Compose. Any other value throws, so a mistyped setting never weakens the connection.
 */
export function databaseTls(
  env: Readonly<Record<string, string | undefined>>,
): { readonly rejectUnauthorized: true } | false {
  const value = env.COWORKER_DATABASE_TLS;
  if (value === undefined || value === "verify") return { rejectUnauthorized: true };
  if (value === "off") return false;
  throw new Error("COWORKER_DATABASE_TLS must be verify or off");
}

/** A function's own database limits, where the defaults don't suit it. */
export interface DatabaseLimits {
  /** How long one statement may run. */
  readonly queryMs?: number | undefined;
  /** How long a connection may sit idle inside a transaction. */
  readonly idleInTransactionMs?: number | undefined;
  /** The most connections the pool opens (`DATABASE_POOL_MAX` unless given). */
  readonly maxConnections?: number | undefined;
}

/** The most connections one function's pool opens: one wake-up's or one request's needs. */
export const DATABASE_POOL_MAX = 5;

/**
 * Opens a pool on the coworker's database from the database secret's value. The error never quotes
 * the secret.
 *
 * A connection that takes `DATABASE_CONNECT_TIMEOUT_MS` to open fails, and so does a statement
 * that runs `queryMs` (`DATABASE_QUERY_TIMEOUT_MS` unless given): the server cancels it
 * (`statement_timeout`), and the client stops waiting a second later in case the server is gone
 * (`query_timeout`). So a database that reboots or fails over fails a query with an error the
 * function handles, well before the function's own time limit ends the run (NIC-1651).
 *
 * A connection idle inside a transaction for `idleInTransactionMs`
 * (`DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` unless given) is ended by the server, which rolls the
 * transaction back and frees its advisory locks. So a client that vanishes mid-transaction holds
 * the spend and schedule locks for at most its running statement's limit plus this, not until the
 * server notices the connection is dead (NIC-1656). Not covered: a server blocked writing a reply
 * to a dead connection, which waits for TCP to give up.
 *
 * TLS is as `databaseTls` reads it from the deploy's environment.
 */
export function openDatabase(
  deps: DeployedDeps,
  databaseSecretValue: string,
  database: string,
  limits: DatabaseLimits = {},
): pg.Pool {
  const queryMs = limits.queryMs ?? DATABASE_QUERY_TIMEOUT_MS;
  const ssl = databaseTls(deps.env);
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
    ssl,
    max: limits.maxConnections ?? DATABASE_POOL_MAX,
    connectionTimeoutMillis: DATABASE_CONNECT_TIMEOUT_MS,
    statement_timeout: queryMs,
    query_timeout: queryMs + CLIENT_QUERY_GRACE_MS,
    idle_in_transaction_session_timeout:
      limits.idleInTransactionMs ?? DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  });
  // An idle connection can drop while the container is frozen. Without a listener, the pool's
  // error event would crash the process; the next query reconnects instead.
  pool.on("error", (error) => {
    console.error("coworker: a database connection dropped", errorText(error));
  });
  // The pool stops listening to a client while it is checked out for a transaction, so a connection
  // that dropped then would crash the process too (NIC-1992). The transaction's own query rejects,
  // which is how its caller learns of it.
  pool.on("connect", (client) => {
    client.on("error", () => undefined);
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
