import { randomUUID } from "node:crypto";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { SFNClient } from "@aws-sdk/client-sfn";
import { isCloudModeEnv } from "@lgtmoose/config";
import { runKeys } from "@lgtmoose/pipeline";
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
  kmsSeal,
  logLine,
  personalProvidersFromEnv,
  reportPersonProblem,
  reportProblem,
  secretsManagerCredentials,
} from "./credentials-aws.js";
import { s3ArtifactStore } from "./s3-store.js";

const s3 = new S3Client({});
const secrets = new SecretsManagerClient({});
const sfn = new SFNClient({});
const kms = new KMSClient({});

function deps(tenantId?: string): BrokerDeps {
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
  return {
    cloud,
    store: s3ArtifactStore(s3, bucket, {
      ...(tenantId === undefined ? {} : { tenantId }),
      ...(kmsKeyId === undefined ? {} : { kmsKeyId }),
    }),
    secrets: secretsManagerCredentials(secrets),
    executionRunning: executionRunning(sfn),
    credentials: credentialsFromEnv(process.env),
    leaseTtlMs: ttl * 1000,
    now: Date.now,
    newToken: randomUUID,
    random: Math.random,
    audit: (event, fields) => logLine(event, { audit: true, ...fields }),
    problem: reportProblem,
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
export async function handler(
  event: unknown,
): Promise<
  | HeldLease
  | PersonLeaseResult
  | { released: true }
  | { fallback: boolean; reason: string }
  | { wait: boolean }
> {
  const parsed = brokerEventSchema.parse(event);
  const broker = deps(parsed.tenantId);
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
      // A failed attempt left nothing to judge. A missing output is NoSuchKey (the broker may
      // list the bucket), and reads as no output, which falls back; any other error is real.
      // Read by the release, so a read that fails is a failed release (its lease handed over).
      const output = async () =>
        (
          await broker.store.getTagged(
            runKeys(parsed.runId, parsed.tenantId).batchOutput(parsed.index),
          )
        )?.text;
      return releasePersonLease(broker, parsed, output);
    }
    case "release": {
      const output = await broker.store.getTagged(
        runKeys(parsed.runId, parsed.tenantId).batchOutput(parsed.index),
      );
      await releaseLease(broker, parsed, output?.text);
      return { released: true };
    }
  }
}
