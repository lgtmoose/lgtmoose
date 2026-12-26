import { randomUUID } from "node:crypto";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SFNClient } from "@aws-sdk/client-sfn";
import { STSClient } from "@aws-sdk/client-sts";
import { isCloudModeEnv } from "@lgtmoose/config";
import { onDroppedConnection, withPrintableErrors } from "@lgtmoose/db/errors";
import { runKeys } from "@lgtmoose/pipeline";
import { drizzle } from "drizzle-orm/node-postgres";
import { awsByoSecretStore, drizzleByoBrokerDeps, type ByoBrokerDeps } from "./byo-credentials.js";
import {
  awsCommercialPoolMaterializer,
  commercialPoolFromEnv,
  type CommercialPoolBrokerDeps,
} from "./commercial-pool.js";
import { poolTokenPricer } from "./commercial-pool-price.js";
import { databasePool } from "./database.js";
import {
  CloudBrokerAuthError,
  acquireLease,
  acquirePersonLease,
  brokerEventSchema,
  releaseLease,
  releasePersonLease,
  skipPerson,
  personWaitCheck,
  type BrokerDeps,
  type HeldLease,
  type PersonLeaseResult,
} from "./credentials.js";
import {
  credentialsFromEnv,
  executionRunning,
  handoffKmsKeyFromEnv,
  kmsByoSeal,
  kmsSeal,
  logLine,
  personalProvidersFromEnv,
  reportCommercialPoolMetric,
  reportPersonProblem,
  reportProblem,
  secretsManagerCredentials,
} from "./credentials-aws.js";
import { s3ArtifactStore } from "./s3-store.js";

const s3 = new S3Client({});
const secrets = new SecretsManagerClient({});
const sfn = new SFNClient({});
const kms = new KMSClient({});
const sts = new STSClient({});

let cachedDb: Promise<ReturnType<typeof drizzle>> | undefined;

/** The database, when the broker is given one: in Cloud mode. */
async function optionalDb(): Promise<ReturnType<typeof drizzle> | undefined> {
  const secretArn = process.env.DATABASE_SECRET_ARN?.trim();
  const dbName = process.env.DATABASE_NAME?.trim();
  if (!secretArn || !dbName) return undefined;
  cachedDb ??= databasePool(secrets, secretArn, dbName, 1)
    .then((pool) => {
      onDroppedConnection(pool, (error) =>
        logLine("byo database connection dropped", { audit: true, error: error.message }),
      );
      return drizzle({ client: pool });
    })
    .catch((error: unknown) => {
      cachedDb = undefined;
      throw error;
    });
  return cachedDb;
}

function byoDeps(db: ReturnType<typeof drizzle>, kmsKeyId: string | undefined): ByoBrokerDeps {
  const byoHandoffKeyId = process.env.LGTMOOSE_BYO_HANDOFF_KMS_KEY?.trim() || undefined;
  const secretStore = awsByoSecretStore({
    secrets,
    kms,
    ...(kmsKeyId === undefined ? {} : { kmsKeyId }),
  });
  return drizzleByoBrokerDeps({
    db,
    secretStore,
    sts,
    ...(byoHandoffKeyId === undefined ? {} : { seal: kmsByoSeal(kms, byoHandoffKeyId) }),
    log: (message, fields) => logLine(message, { audit: true, ...fields }),
  });
}

async function deps(tenantId?: string): Promise<BrokerDeps> {
  const bucket = process.env.ARTIFACT_BUCKET;
  if (!bucket) throw new Error("ARTIFACT_BUCKET is not set.");
  const kmsKeyId = process.env.ARTIFACT_KMS_KEY_ID?.trim() || undefined;
  const ttl = Number(process.env.LGTMOOSE_LEASE_TTL_SECONDS);
  if (!Number.isSafeInteger(ttl) || ttl <= 0) {
    throw new Error("LGTMOOSE_LEASE_TTL_SECONDS must be a whole number of seconds.");
  }
  const cloud = isCloudModeEnv(process.env);
  const personalProviders = personalProvidersFromEnv(process.env);
  if (cloud && personalProviders !== undefined) {
    throw new CloudBrokerAuthError(
      "Cloud mode disallows personal providers in the credential broker.",
    );
  }
  const db = cloud ? await optionalDb() : undefined;
  const byo = db === undefined ? undefined : byoDeps(db, kmsKeyId);
  const secretStore = secretsManagerCredentials(secrets);
  const poolKeys = cloud ? commercialPoolFromEnv(process.env) : undefined;
  const byoHandoffKeyId = process.env.LGTMOOSE_BYO_HANDOFF_KMS_KEY?.trim() || undefined;
  const commercialPool: CommercialPoolBrokerDeps | undefined =
    poolKeys === undefined
      ? undefined
      : {
          keys: poolKeys,
          materialize: awsCommercialPoolMaterializer({
            readSecret: (secretId) => secretStore.readCurrent!(secretId),
            sts,
          }),
          ...(byoHandoffKeyId === undefined ? {} : { seal: kmsByoSeal(kms, byoHandoffKeyId) }),
          ...(db === undefined ? {} : { priceTokens: poolTokenPricer(db, process.env) }),
          emitMetric: reportCommercialPoolMetric,
        };
  const poolStore =
    commercialPool === undefined
      ? undefined
      : s3ArtifactStore(s3, bucket, kmsKeyId === undefined ? undefined : { kmsKeyId });
  return {
    cloud,
    store: s3ArtifactStore(s3, bucket, {
      ...(tenantId === undefined ? {} : { tenantId }),
      ...(kmsKeyId === undefined ? {} : { kmsKeyId }),
    }),
    ...(poolStore === undefined ? {} : { poolStore }),
    secrets: secretStore,
    executionRunning: executionRunning(sfn),
    credentials: credentialsFromEnv(process.env),
    leaseTtlMs: ttl * 1000,
    now: Date.now,
    newToken: randomUUID,
    random: Math.random,
    audit: (event, fields) => logLine(event, { audit: true, ...fields }),
    problem: reportProblem,
    ...(byo === undefined ? {} : { byo }),
    ...(commercialPool === undefined ? {} : { commercialPool }),
    ...(personalProviders === undefined
      ? {}
      : {
          personal: {
            providers: personalProviders,
            problem: reportPersonProblem,
            // KMS, so nothing that opens the handoff travels with the task (NIC-1230).
            seal: kmsSeal(kms, handoffKmsKeyFromEnv(process.env), tenantId),
          },
        }),
  };
}

/**
 * The credential broker Lambda, called by the review state machine around each sandbox task:
 * `acquire` before it (a lease, or `Lgtmoose.CredentialBusy` to wait), `release` after it,
 * whether it worked or not. For a PR author's own token (NIC-1230): `acquire-person` (a lease,
 * its token sealed with KMS into the batch's handoff, or `none`), `release-person` (whether to fall back to the provider chain)
 * `skip-person` (no slot came free) and `wait-check` (whether a batch waits for another round).
 * See credentials.ts.
 */
async function handle(
  event: unknown,
): Promise<
  | HeldLease
  | PersonLeaseResult
  | { released: true }
  | { fallback: boolean; reason: string }
  | { wait: boolean }
> {
  const parsed = brokerEventSchema.parse(event);
  const broker = await deps(parsed.tenantId);
  switch (parsed.action) {
    case "acquire":
      return acquireLease(broker, parsed);
    case "acquire-person":
      return acquirePersonLease(broker, parsed);
    case "skip-person":
      await skipPerson(broker, parsed);
      return { released: true };
    case "wait-check":
      return personWaitCheck(broker, parsed);
    case "release-person": {
      // A missing output is NoSuchKey (the broker may list the bucket), and reads as no output,
      // which falls back; any other error is real. Read by the release: when the read fails, a
      // finished task's release fails and its lease is held for the retries
      // (`PERSON_UNSETTLED_HOLD_MS`), and a failed task's lease is given back with no cooldown.
      // With its write time: a failed attempt may have left an earlier one's (`ownOutput`).
      const output = () =>
        broker.store.getTagged(runKeys(parsed.runId, parsed.tenantId).batchOutput(parsed.index));
      return releasePersonLease(broker, parsed, output);
    }
    case "release": {
      const output = await broker.store.getTagged(
        runKeys(parsed.runId, parsed.tenantId).batchOutput(parsed.index),
      );
      // With its write time: a failed attempt may have left an earlier one's (`ownOutput`).
      await releaseLease(broker, parsed, output);
      return { released: true };
    }
  }
}

export const handler = withPrintableErrors(handle);
