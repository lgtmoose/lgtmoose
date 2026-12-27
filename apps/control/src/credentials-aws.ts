import { log } from "./log.js";
import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  ListSecretVersionIdsCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { DescribeExecutionCommand, type SFNClient } from "@aws-sdk/client-sfn";
import { DecryptCommand, EncryptCommand } from "@aws-sdk/client-kms";
import {
  PERSONAL_PROVIDERS_ENV,
  PERSON_CREDENTIAL_TAGS,
  isCloudModeEnv,
  personAccountOrder,
  personStoredTag,
  personTokenFirstStored,
  readChainConfig,
} from "@lgtmoose/config";
import {
  byoHandoffContext,
  byoKmsHandoffBody,
  handoffContext,
  kmsHandoffBody,
  newHandoffKey,
  sealHandoff,
  tenantEncryptionContext,
} from "@lgtmoose/pipeline";
import { emitCommercialPoolMetric, type CommercialPoolMetricName } from "./commercial-pool.js";
import {
  assertCloudAllowedBrokerCredential,
  brokerCredentialsSchema,
  personalProvidersOf,
  type BrokerCredential,
  type CredentialSecrets,
  type PersonalProvider,
} from "./credentials.js";
import { errorName } from "./sfn.js";

/** The CloudWatch namespace of LGTMoose's own metrics. */
export const METRIC_NAMESPACE = "LGTMoose";
/** 1 while a provider's credential has a problem, 0 when a check finds none. */
export const CREDENTIAL_PROBLEM_METRIC = "CredentialProblem";

/** Reports a Cloud commercial pool EMF metric (Scope=commercial_pool) without secrets. */
export function reportCommercialPoolMetric(
  metricName: CommercialPoolMetricName,
  fields: Record<string, unknown> = {},
): void {
  emitCommercialPoolMetric(logLine, metricName, fields);
}

/** Provider credentials in Secrets Manager. Only `read` and `write` see a value. */
export function secretsManagerCredentials(client: SecretsManagerClient): CredentialSecrets {
  return {
    async describe(secretId, { dates = true } = {}) {
      let secret;
      try {
        secret = await client.send(new DescribeSecretCommand({ SecretId: secretId }));
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException") {
          return {
            exists: false,
            deleting: false,
            currentVersion: undefined,
            currentSince: undefined,
          };
        }
        throw error;
      }
      const currentVersion = Object.entries(secret.VersionIdsToStages ?? {}).find(([, stages]) =>
        stages.includes("AWSCURRENT"),
      )?.[0];
      let currentSince: Date | undefined;
      if (dates && currentVersion !== undefined) {
        const versions = await client.send(
          new ListSecretVersionIdsCommand({ SecretId: secretId, IncludeDeprecated: false }),
        );
        currentSince = versions.Versions?.find((v) => v.VersionId === currentVersion)?.CreatedDate;
      }
      // A person's token's `firstStored` tag, when it names the current version (NIC-1231).
      const firstStoredAt = personTokenFirstStored(secret.Tags, currentVersion, undefined);
      // A person's credential's auth method, as stored (`PERSON_CREDENTIAL_TAGS.auth`).
      const auth = secret.Tags?.find((tag) => tag.Key === PERSON_CREDENTIAL_TAGS.auth)?.Value;
      const order = personAccountOrder(
        secret.Tags?.find((tag) => tag.Key === PERSON_CREDENTIAL_TAGS.order)?.Value,
      );
      return {
        exists: true,
        deleting: secret.DeletedDate !== undefined,
        currentVersion,
        currentSince,
        ...(firstStoredAt === undefined ? {} : { firstStoredAt }),
        personStoredAt: personStoredTag(secret.Tags),
        ...(auth === undefined ? {} : { auth }),
        ...(order === undefined ? {} : { order }),
        // Any change, its tags included.
        ...(secret.LastChangedDate === undefined ? {} : { changedAt: secret.LastChangedDate }),
      };
    },
    async read(secretId) {
      const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
      if (SecretString === undefined) throw new Error(`Secret ${secretId} has no string value.`);
      return SecretString;
    },
    async readCurrent(secretId) {
      const { SecretString, VersionId } = await client.send(
        new GetSecretValueCommand({ SecretId: secretId }),
      );
      if (SecretString === undefined) throw new Error(`Secret ${secretId} has no string value.`);
      return { value: SecretString, ...(VersionId === undefined ? {} : { versionId: VersionId }) };
    },
    async write(secretId, value, requestToken) {
      const reply = await client.send(
        new PutSecretValueCommand({
          SecretId: secretId,
          SecretString: value,
          ClientRequestToken: requestToken,
        }),
      );
      if (reply.VersionId === undefined) throw new Error(`Secret ${secretId} got no version.`);
      return reply.VersionId;
    },
  };
}

/** Whether an execution is still running. One that doesn't exist (or isn't readable) isn't. */
export function executionRunning(client: SFNClient): (executionArn: string) => Promise<boolean> {
  return async (executionArn) => {
    try {
      const reply = await client.send(new DescribeExecutionCommand({ executionArn }));
      return reply.status === "RUNNING";
    } catch (error) {
      const name = errorName(error);
      if (name === "ExecutionDoesNotExist" || name === "InvalidArn") return false;
      throw error;
    }
  };
}

/** One JSON log line. Lines are the broker's audit log: they never hold a credential. */
export function logLine(message: string, fields: Record<string, unknown> = {}): void {
  log(message, fields);
}

/**
 * Reports `CredentialProblem` for a provider as a CloudWatch embedded metric: a log line that
 * CloudWatch turns into the metric, so the Lambda needs no PutMetricData permission.
 */
export function reportProblem(providerId: string, value: 0 | 1, reason?: string): void {
  logLine(value === 1 ? "credential problem" : "credential ok", {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: METRIC_NAMESPACE,
          Dimensions: [["Provider"]],
          Metrics: [{ Name: CREDENTIAL_PROBLEM_METRIC, Unit: "Count" }],
        },
      ],
    },
    Provider: providerId,
    [CREDENTIAL_PROBLEM_METRIC]: value,
    ...(reason === undefined ? {} : { reason }),
  });
}

/**
 * 1 when one person's own Claude token (NIC-1230) has a problem: refused for auth, not a Claude
 * token, or stored long enough ago to expire soon. Per person (`Person`, their GitHub user ID),
 * and never a provider's `CredentialProblem`, so it doesn't fire a provider's alarm.
 */
export const PERSON_CREDENTIAL_PROBLEM_METRIC = "PersonalCredentialProblem";

/** Reports a problem with one person's token, as an embedded metric and an audit line. */
export function reportPersonProblem(userId: number, providerId: string, reason: string): void {
  logLine("personal credential problem", {
    audit: true,
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: METRIC_NAMESPACE,
          Dimensions: [["Person", "Provider"]],
          Metrics: [{ Name: PERSON_CREDENTIAL_PROBLEM_METRIC, Unit: "Count" }],
        },
      ],
    },
    Person: String(userId),
    Provider: providerId,
    userId,
    [PERSON_CREDENTIAL_PROBLEM_METRIC]: 1,
    reason,
  });
}

/** The part of KMSClient the broker uses, so tests can fake `send`. */
export interface KmsEncrypter {
  send(command: EncryptCommand): Promise<{ CiphertextBlob?: Uint8Array | undefined }>;
}

/** The part of KMSClient tenant secret decryption uses. */
export interface KmsDecrypter {
  send(command: DecryptCommand): Promise<{ Plaintext?: Uint8Array | undefined }>;
}

/**
 * Seals a person's credential with KMS for one batch's handoff (NIC-1230): the payload under a
 * fresh AES key (`sealHandoff`), and that key with `Encrypt` under the handoff key, with the
 * encryption context `{ run, batch, person, provider }` (plus `tenant_id` for non-default
 * tenants). Only the personal sandbox task roles may decrypt with that key, and only with those
 * context keys; nothing that could open it travels with the task.
 */
export function kmsSeal(
  client: KmsEncrypter,
  keyId: string,
  tenantId?: string,
): (
  payload: string,
  batch: { runId: string; index: number; userId: number; providerId: string },
) => Promise<{ body: string }> {
  return async (payload, batch) => {
    const context = handoffContext(
      batch.runId,
      batch.index,
      batch.userId,
      batch.providerId,
      tenantId,
    );
    const encryptionContext: Record<string, string> = {
      run: context.run,
      batch: context.batch,
      person: context.person,
      provider: context.provider,
      ...(context.tenant_id === undefined ? {} : { tenant_id: context.tenant_id }),
    };
    const key = newHandoffKey();
    const sealed = sealHandoff(payload, key, batch);
    const reply = await client.send(
      new EncryptCommand({
        KeyId: keyId,
        Plaintext: Buffer.from(key, "utf8"),
        EncryptionContext: encryptionContext,
      }),
    );
    if (reply.CiphertextBlob === undefined) throw new Error("KMS returned no ciphertext.");
    return { body: kmsHandoffBody(reply.CiphertextBlob, context, sealed) };
  };
}

/**
 * Seals a tenant BYO credential (`byoHandoffPayload`) with KMS for one batch's handoff
 * (`NIC-1554`): the payload under a fresh AES key (`sealHandoff`), and that key with `Encrypt`
 * under the BYO handoff key, with the encryption context `{ run, batch, tenant, provider }`.
 */
export function kmsByoSeal(
  client: KmsEncrypter,
  keyId: string,
): (
  payload: string,
  batch: { runId: string; index: number; tenantId: string; providerId: string },
) => Promise<{ body: string }> {
  return async (payload, batch) => {
    const context = byoHandoffContext(batch.runId, batch.index, batch.tenantId, batch.providerId);
    const encryptionContext: Record<string, string> = {
      run: context.run,
      batch: context.batch,
      tenant: context.tenant,
      provider: context.provider,
    };
    const key = newHandoffKey();
    const sealed = sealHandoff(payload, key, {
      runId: batch.runId,
      index: batch.index,
      providerId: batch.providerId,
    });
    const reply = await client.send(
      new EncryptCommand({
        KeyId: keyId,
        Plaintext: Buffer.from(key, "utf8"),
        EncryptionContext: encryptionContext,
      }),
    );
    if (reply.CiphertextBlob === undefined) throw new Error("KMS returned no ciphertext.");
    return { body: byoKmsHandoffBody(reply.CiphertextBlob, context, sealed) };
  };
}

/**
 * Encrypts a tenant-scoped credential/secret payload with KMS, binding `EncryptionContext` to
 * `{ tenant_id: normalizedTenantId }` so another tenant's role or context cannot decrypt it.
 */
export async function kmsTenantEncrypt(
  client: KmsEncrypter,
  keyId: string,
  tenantId: string,
  plaintext: string | Uint8Array,
): Promise<Uint8Array> {
  const bytes = typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
  const reply = await client.send(
    new EncryptCommand({
      KeyId: keyId,
      Plaintext: bytes,
      EncryptionContext: tenantEncryptionContext(tenantId),
    }),
  );
  if (reply.CiphertextBlob === undefined) throw new Error("KMS returned no ciphertext.");
  return reply.CiphertextBlob;
}

/** Decrypts a ciphertext encrypted under `{ tenant_id: normalizedTenantId }` KMS context. */
export async function kmsTenantDecrypt(
  client: KmsDecrypter,
  tenantId: string,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const reply = await client.send(
    new DecryptCommand({
      CiphertextBlob: ciphertext,
      EncryptionContext: tenantEncryptionContext(tenantId),
    }),
  );
  if (reply.Plaintext === undefined) throw new Error("KMS returned no plaintext.");
  return reply.Plaintext;
}

/** The KMS key people's tokens are sealed with, from `LGTMOOSE_HANDOFF_KMS_KEY`. */
export function handoffKmsKeyFromEnv(env: Readonly<Record<string, string | undefined>>): string {
  const key = env.LGTMOOSE_HANDOFF_KMS_KEY?.trim();
  if (key === undefined || key === "") throw new Error("LGTMOOSE_HANDOFF_KMS_KEY is not set.");
  return key;
}

/** The KMS key tenant BYO credentials are sealed with, from `LGTMOOSE_BYO_HANDOFF_KMS_KEY`. */
export function byoHandoffKeyFromEnv(env: Readonly<Record<string, string | undefined>>): string {
  const key = env.LGTMOOSE_BYO_HANDOFF_KMS_KEY?.trim();
  if (key === undefined || key === "") {
    throw new Error("LGTMOOSE_BYO_HANDOFF_KMS_KEY is not set.");
  }
  return key;
}

/**
 * The personal providers the broker leases for, from `LGTMOOSE_PERSONAL_PROVIDERS` (set by the
 * stack when any provider is personal): each one's harness, auth methods and concurrency.
 * Undefined when it isn't set, or names none: personal credentials are off.
 */
export function personalProvidersFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, PersonalProvider> | undefined {
  const config = readChainConfig(env[PERSONAL_PROVIDERS_ENV], { cloud: isCloudModeEnv(env) });
  return config === undefined ? undefined : personalProvidersOf(config);
}

/** 1 while one of a provider's pinned models can't be called, 0 when a check finds all can. */
export const MODEL_UNAVAILABLE_METRIC = "ModelUnavailable";

/** Reports `ModelUnavailable` for a provider, as `reportProblem` does `CredentialProblem`. */
export function reportModel(providerId: string, value: 0 | 1, problems?: string[]): void {
  logLine(value === 1 ? "model unavailable" : "models ok", {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: METRIC_NAMESPACE,
          Dimensions: [["Provider"]],
          Metrics: [{ Name: MODEL_UNAVAILABLE_METRIC, Unit: "Count" }],
        },
      ],
    },
    Provider: providerId,
    [MODEL_UNAVAILABLE_METRIC]: value,
    ...(problems === undefined ? {} : { problems }),
  });
}

/** The credentials the broker Lambdas manage, from `LGTMOOSE_CREDENTIALS` (set by the stack). */
export function credentialsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, BrokerCredential> {
  const raw = env.LGTMOOSE_CREDENTIALS;
  if (raw === undefined || raw.trim() === "") throw new Error("LGTMOOSE_CREDENTIALS is not set.");
  const credentials = brokerCredentialsSchema.parse(JSON.parse(raw));
  if (isCloudModeEnv(env)) {
    for (const [providerId, credential] of Object.entries(credentials)) {
      assertCloudAllowedBrokerCredential(providerId, credential);
    }
  }
  return credentials;
}
