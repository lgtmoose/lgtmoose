import { fileURLToPath } from "node:url";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import type {
  CloudFormationCustomResourceEvent,
  CloudFormationCustomResourceResponse,
} from "aws-lambda";
import pg from "pg";
import { z } from "zod";

import { createSlackCall } from "./chat/slack/index.js";
import {
  CLIENT_QUERY_GRACE_MS,
  DATABASE_CONNECT_TIMEOUT_MS,
  DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  DATABASE_QUERY_TIMEOUT_MS,
} from "./deployed.js";
import { pauseForRestore, type RestorePauseResult } from "./pause/store.js";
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
  /**
   * Pauses the whole coworker on this database for a restore from `snapshot`, keeping an earlier
   * pause (NIC-1739), unless the database was already paused for that snapshot (NIC-1803).
   */
  pause(connection: pg.ClientConfig, snapshot: string): Promise<RestorePauseResult>;
  /**
   * Posts `text` to `coworker.alertChannel` with the chat secret's bot token (NIC-1798), or only
   * logs it when the stack gives no channel. The handler logs a failure and goes on.
   */
  announce(text: string): Promise<void>;
}

/** The log line for each outcome of a restore's pause. */
const RESTORE_PAUSE_LOG: Readonly<Record<RestorePauseResult, string>> = {
  paused: "coworker: paused the database restored from a snapshot",
  kept: "coworker: the database restored from a snapshot was already paused, by the snapshot or an earlier run; kept that pause (the admin page says whose)",
  handled:
    "coworker: this database was already paused for this snapshot, so it isn't a new restore (a rollback onto it, or a rerun); left its pause as it is",
};

/** How long the deploy waits for Slack to take the restore notice. */
export const ANNOUNCE_TIMEOUT_MS = 5_000;

/** The part of the chat secret the notice reads: the bot token it posts with. */
const BotTokenSchema = z.object({ slack: z.object({ botToken: z.string().min(1) }) });

/** What the alert channel is told when a deploy pauses the coworker for a restore (NIC-1798). */
export function restorePauseText(snapshot: string): string {
  return `A deploy built the coworker's database from the snapshot \`${snapshot}\` and paused the coworker. Once the deploy finishes, it starts no new turn until an admin runs \`/coworker resume\`. If the deploy rolls back, the coworker keeps its earlier database.`;
}

/**
 * Posts to the alert channel the stack names (`COWORKER_ALERT_CHANNEL`), with the bot token in
 * the chat secret (`COWORKER_CHAT_SECRET_ARN`). The stack sets both only on a restore with an
 * alert channel; without them it logs the text and posts nothing.
 */
export async function announceToAlertChannel(
  text: string,
  readSecret: MigrateDeps["readSecret"],
  env: NodeJS.ProcessEnv = process.env,
  doFetch: typeof fetch = fetch,
): Promise<void> {
  const channel = env.COWORKER_ALERT_CHANNEL;
  const chatArn = env.COWORKER_CHAT_SECRET_ARN;
  if (!channel || !chatArn) {
    console.log("coworker: no alert channel to tell about the restore pause", { text });
    return;
  }
  const value = await readSecret(chatArn);
  let json: unknown;
  try {
    json = JSON.parse(value ?? "");
  } catch {
    throw new Error("the coworker's chat secret is not JSON");
  }
  const parsed = BotTokenSchema.safeParse(json);
  if (!parsed.success) throw new Error("the coworker's chat secret has no slack.botToken");
  const call = createSlackCall({
    token: parsed.data.slack.botToken,
    timeoutMs: ANNOUNCE_TIMEOUT_MS,
    fetch: doFetch,
  });
  await call("chat.postMessage", { channel, text });
}

/**
 * Pauses the whole coworker on the database `connection` names for a restore from `snapshot`, as
 * `/coworker pause` does, and keeps an earlier pause and who set it (`pauseForRestore`). Leaves a
 * database it already paused for that snapshot alone (NIC-1803).
 */
export async function pauseDatabase(
  connection: pg.ClientConfig,
  snapshot: string,
): Promise<RestorePauseResult> {
  // The same limits as the coworker's other pools (`openDatabase`), so a database that stalls
  // fails the deploy with an error, not the function's timeout.
  const pool = new pg.Pool({
    ...connection,
    max: 1,
    connectionTimeoutMillis: DATABASE_CONNECT_TIMEOUT_MS,
    statement_timeout: DATABASE_QUERY_TIMEOUT_MS,
    query_timeout: DATABASE_QUERY_TIMEOUT_MS + CLIENT_QUERY_GRACE_MS,
    idle_in_transaction_session_timeout: DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  });
  // An idle client that drops would otherwise crash the function after the pause is written.
  pool.on("error", (error) => console.warn("coworker: pause connection error", error.message));
  try {
    return await pauseForRestore(pool, snapshot);
  } finally {
    await pool.end();
  }
}

async function readSecretValue(arn: string): Promise<string | undefined> {
  const client = new SecretsManagerClient({});
  const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: arn }));
  return SecretString;
}

const defaultDeps: MigrateDeps = {
  readSecret: readSecretValue,
  migrate: runMigrations,
  migrationsFolder: MIGRATIONS_FOLDER,
  pause: pauseDatabase,
  announce: (text) => announceToAlertChannel(text, readSecretValue),
};

/**
 * The coworker's migrations as a deploy step (NIC-1419): a custom resource handler, as the
 * reviewer's (`infra/cdk/lambda/migrate.ts`). It applies pending migrations, forward only, on
 * every create and update. CloudFormation sends an update when a migration file changes or the
 * database is replaced. Deleting the resource leaves the database alone. A failure fails the
 * deploy, before the worker that needs the tables changes.
 *
 * A database restored from a snapshot (`restoredFromSnapshot` is set, and this is a Create or the
 * database endpoint differs from the one in this resource's previous properties) is paused once
 * migrated, before any function moves to it (NIC-1739): it holds the snapshot's pause state,
 * usually none, and rows forgotten since. The pause is the same one `/coworker pause` sets, so an
 * admin lifts it with `/coworker resume`. When the deploy paused it, rather than keeping a pause
 * the database held, it says so in the alert channel (NIC-1798); a post that fails is logged and
 * the deploy goes on, since the pause is already written.
 *
 * A rollback deploys the earlier properties again, so it reaches the earlier, live database when
 * those name a snapshot and its endpoint differs from the failed deploy's. The properties alone
 * can't tell that from a restore, so the database says: each pause is recorded with its snapshot,
 * and a database already paused for the snapshot is left as it is, unpaused if an admin resumed
 * it (NIC-1803). A database restored before that record existed has none, so a rollback onto it
 * still pauses it.
 *
 * A Create counts as a new database, as it is on a first deploy or after the coworker's stack was
 * deleted, by `lgtmoose destroy` or by hand. Renaming or moving this resource also makes a
 * Create, and pauses an install that still names a snapshot.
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

  const connection: pg.ClientConfig = {
    host: secret.host,
    port: secret.port,
    user: secret.username,
    password: secret.password,
    database,
    // RDS forces TLS; NODE_EXTRA_CA_CERTS lets Node check its certificate.
    ssl: { rejectUnauthorized: true },
  };
  await deps.migrate(connection, deps.migrationsFolder);
  const snapshot = event.ResourceProperties.restoredFromSnapshot;
  const newDatabase =
    event.RequestType === "Create" ||
    event.OldResourceProperties.databaseEndpoint !== event.ResourceProperties.databaseEndpoint;
  if (typeof snapshot === "string" && snapshot !== "" && newDatabase) {
    const result = await deps.pause(connection, snapshot);
    // What the deploy did is recorded here; only a new pause is posted.
    console.log(RESTORE_PAUSE_LOG[result], { snapshot });
    if (result === "paused") {
      try {
        await deps.announce(restorePauseText(snapshot));
      } catch (error) {
        // The error's kind and message only: Slack's errors name the method and its error code.
        console.warn("coworker: couldn't post the restore pause to the alert channel", {
          error: error instanceof Error ? `${error.name}: ${error.message}` : typeof error,
        });
      }
    }
  }
  return {
    PhysicalResourceId: physicalResourceId,
    Data: { MigrationsHash: String(event.ResourceProperties.migrationsHash ?? "") },
  };
}
