import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type { Context, SQSBatchResponse, SQSEvent } from "aws-lambda";
import pg from "pg";

import { wakeWorker, type WakeDeps } from "./turn/index.js";
import { composeWorker, readWorkerSettings, type WorkerSettings } from "./worker/index.js";

/** Builds a wake-up's deps for this invocation; `context` gives its remaining time. */
export type WakeDepsFor = (context: Pick<Context, "getRemainingTimeInMillis">) => WakeDeps;

/**
 * The turn worker's handler (NIC-1419). A message on the turn queue only wakes the worker; the
 * jobs are in Postgres. Each message runs one wake-up (`wakeWorker`). The message is reported
 * failed, so SQS delivers it again later, when the wake-up throws or says to come back (a retry, a
 * lost lease or too little time). After the queue's last attempt it goes to the dead-letter queue.
 */
export function createWorkerHandler(depsFor: WakeDepsFor) {
  return async (event: SQSEvent, context: Context): Promise<SQSBatchResponse> => {
    const failures: SQSBatchResponse["batchItemFailures"] = [];
    for (const record of event.Records) {
      try {
        if ((await wakeWorker(depsFor(context))) === "again") {
          failures.push({ itemIdentifier: record.messageId });
        }
      } catch (error) {
        console.error("coworker: a wake-up failed", error);
        failures.push({ itemIdentifier: record.messageId });
      }
    }
    return { batchItemFailures: failures };
  };
}

/** Time kept back after a turn's time cap, to post its reply and tell the queue how it ended. */
export const FINISH_MS = 30_000;

/** What the deployed worker loads once per Lambda container. */
export interface WorkerRuntime {
  readonly pool: pg.Pool;
  readonly settings: WorkerSettings;
}

export interface DeployedDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readSecret(arn: string): Promise<string | undefined>;
  makePool(config: pg.PoolConfig): pg.Pool;
}

/** The fields of CDK's generated RDS secret the worker uses. */
interface DatabaseSecret {
  host: string;
  port: number;
  username: string;
  password: string;
}

/**
 * The deployed worker (NIC-1419, NIC-1423). On its first message, a container reads the database
 * secret and the chat secret, opens a pool and reads its settings (`readWorkerSettings`, from the
 * deploy config in `COWORKER_CONFIG`). Each wake-up then builds its turn afresh (`composeWorker`),
 * so the Slack users cache lasts one wake-up (NIC-1627). If loading fails, every message in the
 * batch is reported failed and the next message tries again; the error never quotes a secret.
 *
 * A changed chat secret is read by new containers only.
 */
export function createDeployedHandler(deps: DeployedDeps) {
  let runtime: Promise<WorkerRuntime> | undefined;
  return async (event: SQSEvent, context: Context): Promise<SQSBatchResponse> => {
    runtime ??= loadRuntime(deps);
    let loaded: WorkerRuntime;
    try {
      loaded = await runtime;
    } catch (error) {
      runtime = undefined;
      console.error("coworker: the worker couldn't load its settings", errorText(error));
      return {
        batchItemFailures: event.Records.map((record) => ({ itemIdentifier: record.messageId })),
      };
    }
    const handle = createWorkerHandler((invocation) => ({
      ...composeWorker(loaded.pool, loaded.settings),
      remainingMs: () => invocation.getRemainingTimeInMillis(),
      minRemainingMs: loaded.settings.caps.maxMs + FINISH_MS,
    }));
    return handle(event, context);
  };
}

async function loadRuntime(deps: DeployedDeps): Promise<WorkerRuntime> {
  const env = deps.env;
  const databaseArn = env.COWORKER_DATABASE_SECRET_ARN;
  const database = env.COWORKER_DATABASE_NAME;
  const chatArn = env.COWORKER_CHAT_SECRET_ARN;
  const config = env.COWORKER_CONFIG;
  const region = env.AWS_REGION;
  if (!databaseArn || !database || !chatArn || !config || !region) {
    throw new Error(
      "COWORKER_DATABASE_SECRET_ARN, COWORKER_DATABASE_NAME, COWORKER_CHAT_SECRET_ARN, COWORKER_CONFIG and AWS_REGION must be set",
    );
  }
  const [databaseValue, chatValue] = await Promise.all([
    deps.readSecret(databaseArn),
    deps.readSecret(chatArn),
  ]);
  if (!databaseValue) throw new Error("the coworker database secret has no value");
  if (!chatValue) throw new Error("the coworker's chat secret has no value");
  const settings = readWorkerSettings(config, chatValue, region);
  let secret: DatabaseSecret;
  try {
    secret = JSON.parse(databaseValue) as DatabaseSecret;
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
  return { pool, settings };
}

/** An error's message, without its cause or stack. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/** The Lambda entry point. */
export const handler = createDeployedHandler({
  env: process.env,
  readSecret: async (arn) => {
    const client = new SecretsManagerClient({});
    const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: arn }));
    return SecretString;
  },
  makePool: (config) => new pg.Pool(config),
});
