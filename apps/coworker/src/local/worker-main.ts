import { coworkerSchema, coworkerWarnings } from "@lgtmoose/config";
import pg from "pg";

import { createSlackCall, SlackApiError } from "../chat/slack/index.js";
import {
  DATABASE_POOL_MAX,
  databaseTls,
  openDatabase,
  readRequiredSecret,
  type DeployedDeps,
} from "../deployed.js";
import { createPruneHandler } from "../prune-lambda.js";
import { MIGRATIONS_FOLDER, runMigrations } from "../queue/index.js";
import { createRoutineHandler } from "../routine-lambda.js";
import { createSummaryHandler } from "../summary-lambda.js";
import { wakeWorker } from "../turn/index.js";
import { readWorkerSettings, workerNames, workerUsers } from "../worker/index.js";
import { deployedWakeDeps, FINISH_MS, type WorkerRuntime } from "../worker-lambda.js";
import { DEFAULT_SECRETS_DIR } from "./chat-main.js";
import { fileSecretReader } from "./secrets.js";
import { listenForWakes } from "./wake.js";
import { createReachable, MAX_WAKES, startSchedules, startWorkerLoop } from "./worker-loop.js";

/**
 * How long one wake-up may run, as the worker Lambda's timeout bounds it there: it starts no
 * drain with less than a turn's time cap and `FINISH_MS` left, and then wakes itself again.
 */
export const WAKE_BUDGET_MS = 15 * 60 * 1000;

/** The fields of the database secret the worker connects with, as the stack's RDS secret has. */
interface DatabaseSecret {
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface WorkerService {
  /**
   * Stops listening, the poll and the timers; the wake-up under way finishes the turn it runs and
   * starts no other. Waits for it and closes. Give the service a `stop_grace_period` longer than a
   * turn's time cap plus `FINISH_MS`; a turn cut short anyway runs again once its lease runs out.
   * A second call waits for the first.
   */
  stop(): Promise<void>;
}

/**
 * Starts the worker service under Docker Compose (NIC-1927). It reads its settings and secrets
 * from files as the chat service does (`fileSecretReader`), applies the database migrations, and
 * then runs the turn worker's wake-ups (`deployedWakeDeps`, unchanged) on each Postgres
 * notification on `coworker_wake`, on a poll, and again after a wake-up that asks to come back.
 * The daily prune and the weekly summary run on timers (`startSchedules`). Turns, approved writes
 * and due routines wait while Slack can't be reached (`createReachable`, NIC-2698).
 *
 * Settings and the chat secret are read once, at start, as a Lambda container reads them once:
 * restart the service to take a change. One worker service runs per database; several would each
 * run wake-ups, which the turn queue's leases allow, but none is tested.
 */
export async function startWorkerService(
  env: Readonly<Record<string, string | undefined>>,
): Promise<WorkerService> {
  const databaseArn = env.COWORKER_DATABASE_SECRET_ARN;
  const database = env.COWORKER_DATABASE_NAME;
  const chatArn = env.COWORKER_CHAT_SECRET_ARN;
  const config = env.COWORKER_CONFIG;
  if (!databaseArn || !database || !chatArn || !config) {
    throw new Error(
      "COWORKER_DATABASE_SECRET_ARN, COWORKER_DATABASE_NAME, COWORKER_CHAT_SECRET_ARN and COWORKER_CONFIG must be set",
    );
  }
  const base: DeployedDeps = {
    env,
    readSecret: fileSecretReader(env.COWORKER_SECRETS_DIR ?? DEFAULT_SECRETS_DIR),
    makePool: (poolConfig) => new pg.Pool(poolConfig),
  };
  const grantArn = env.COWORKER_GRANT_KEY_SECRET_ARN;
  const [databaseValue, chatValue, grantValue] = await Promise.all([
    readRequiredSecret(base, databaseArn, "database secret"),
    readRequiredSecret(base, chatArn, "chat secret"),
    grantArn ? readRequiredSecret(base, grantArn, "grant key secret") : undefined,
  ]);
  // Bedrock needs an AWS region and credentials; under Compose the model is usually the team key.
  const region = env.AWS_REGION ?? "";
  const settings = readWorkerSettings(config, chatValue, region, grantValue);
  if (settings.model.provider.kind === "bedrock" && region === "") {
    throw new Error("a config whose model runs on Bedrock needs AWS_REGION set");
  }

  // On AWS the deploy gives these warnings.
  for (const warning of coworkerWarnings(coworkerSchema.parse(JSON.parse(config)))) {
    console.warn(`coworker: ${warning}`);
  }

  const connection = databaseConnection(env, databaseValue, database);
  await runMigrations(connection, env.COWORKER_MIGRATIONS_DIR ?? MIGRATIONS_FOLDER);
  console.log("coworker: the worker applied the database migrations");

  const runtime: WorkerRuntime = {
    // A pool's worth of connections for each wake-up that may run at once.
    pool: openDatabase(base, databaseValue, database, {
      maxConnections: DATABASE_POOL_MAX * MAX_WAKES,
    }),
    settings,
    names: workerNames(settings),
    users: workerUsers(settings),
    functionName: "TurnWorker",
    queueUrl: "",
  };
  // Once stopping, a wake-up finishes the turn or the approved write under way and starts no other.
  let stopping = false;
  const slack = createSlackCall({ token: settings.slack.botToken, timeoutMs: 10_000 });
  const reachable = createReachable(() =>
    slack("auth.test", {}).then(
      () => true,
      (error: unknown) =>
        !(error instanceof SlackApiError && ["network", "timeout"].includes(error.code)),
    ),
  );
  const loop = startWorkerLoop({
    wake: async () => {
      if (!(await reachable.check())) return "again";
      const deadline = Date.now() + Math.max(WAKE_BUDGET_MS, settings.caps.maxMs + FINISH_MS);
      // A wake-up short of time asks for another here, not on a queue.
      const deps = deployedWakeDeps(
        runtime,
        { sendWake: async () => loop.kick() },
        {
          getRemainingTimeInMillis: () => deadline - Date.now(),
          // After a long turn, a fresh wake-up starts the rest: it asks whether Slack answers first.
          stopping: () => stopping || !reachable.answeredLately(),
        },
      );
      return wakeWorker({
        ...deps,
        // The turns before them may have taken long. The poll looks again for writes that wait.
        actions: async () => {
          if (await reachable.check()) await deps.actions?.();
        },
      });
    },
  });
  const listening = listenForWakes(async () => {
    const client = new pg.Client(connection);
    await client.connect();
    return client;
  }, loop.kick);
  // Due routines (NIC-1961): a run queued here wakes this worker's loop.
  const runRoutines = createRoutineHandler({
    ...base,
    slackCall: (token) => createSlackCall({ token, timeoutMs: 10_000 }),
    wake: async () => loop.kick(),
    now: () => new Date(),
  });
  const schedules = startSchedules({
    prune: createPruneHandler({ ...base, now: () => new Date() }),
    summary: createSummaryHandler({
      ...base,
      slackCall: (token) => createSlackCall({ token, timeoutMs: 10_000 }),
    }),
    routines: async () => ((await reachable.check()) ? runRoutines() : undefined),
  });
  // Turns queued while the worker was down run now.
  loop.kick();
  console.log("coworker: the worker service is running");

  // A stop runs once; a second call waits for the first.
  let stopped: Promise<void> | undefined;
  const stop = async (): Promise<void> => {
    stopping = true;
    await Promise.all([schedules.stop(), listening.stop(), loop.stop()]);
    await runtime.pool.end();
  };
  return {
    stop: () => (stopped ??= stop()),
  };
}

/** The connection for the migrations and the listener, from the database secret. */
function databaseConnection(
  env: Readonly<Record<string, string | undefined>>,
  secretValue: string,
  database: string,
): pg.ClientConfig {
  let secret: DatabaseSecret;
  try {
    secret = JSON.parse(secretValue) as DatabaseSecret;
  } catch {
    throw new Error("the coworker database secret is not JSON");
  }
  return {
    host: secret.host,
    port: secret.port,
    user: secret.username,
    password: secret.password,
    database,
    ssl: databaseTls(env),
  };
}
