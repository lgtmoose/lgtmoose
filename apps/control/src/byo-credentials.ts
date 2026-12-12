import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  TagResourceCommand,
  type SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { AssumeRoleCommand, type STSClient } from "@aws-sdk/client-sts";
import type { Harness } from "@lgtmoose/config";
import {
  DEFAULT_BYO_AWS_REGION,
  buildByoSecretName,
  deleteByoCredential,
  getByoCredentialByKind,
  markByoCredentialError,
  markByoCredentialVerified,
  maskApiKey,
  maskRoleArn,
  redactByoError,
  toPublicByoCredential,
  upsertByoCredential,
  validateByoRegion,
  validateByoRoleArn,
  type ByoProviderKind,
  type PublicByoCredentialView,
  type TenantByoCredentialRow,
} from "@lgtmoose/db";
import { normalizeTenantId } from "@lgtmoose/pipeline";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  kmsTenantDecrypt,
  kmsTenantEncrypt,
  type KmsDecrypter,
  type KmsEncrypter,
} from "./credentials-aws.js";
import { errorName } from "./sfn.js";

type AnyPgDb = PgDatabase<PgQueryResultHKT, Record<string, unknown>>;

export const DEFAULT_BYO_CONCURRENCY = 8;
export const DEFAULT_BYO_STS_DURATION_SECONDS = 900;
export const MIN_BYO_STS_DURATION_SECONDS = 900;
export const MAX_BYO_STS_DURATION_SECONDS = 3600;

export interface ByoSecretPayload {
  kind: ByoProviderKind;
  apiKey?: string | undefined;
  roleArn?: string | undefined;
  externalId?: string | undefined;
  region?: string | undefined;
}

export interface ByoSecretStore {
  store(input: {
    tenantId: string;
    secretName: string;
    payload: ByoSecretPayload;
  }): Promise<{ versionId: string | undefined }>;
  read(input: {
    tenantId: string;
    secretName: string;
  }): Promise<{ payload: ByoSecretPayload; versionId: string | undefined }>;
  remove(secretName: string): Promise<void>;
}

export interface ByoAssumedAwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date | undefined;
  region: string;
}

export type ByoMaterializedCredential =
  | {
      kind: "api_key";
      providerKind: "anthropic_api_key" | "openai_api_key";
      apiKey: string;
      versionId: string | undefined;
    }
  | {
      kind: "aws_credentials";
      providerKind: "bedrock_assume_role";
      credentials: ByoAssumedAwsCredentials;
      versionId: string | undefined;
    };

export interface ByoAdminAlert {
  tenantId: string;
  credentialId: string;
  kind: ByoProviderKind;
  reason: string;
  fallbackToPool: boolean;
  paused: boolean;
  occurredAt: string;
}

/** Email-ready admin alert port emitted when a tenant BYO credential fails authentication or STS AssumeRole. */
export interface ByoAlertSink {
  notifyAdmin(alert: ByoAdminAlert): Promise<void> | void;
}

/**
 * Maps a shared provider ID / harness onto the corresponding BYO credential kind (`NIC-1554`).
 * Consumer/subscription auth methods (`oauth-token`, `chatgpt-login`, `access-token`,
 * `grok-build` `api-key`) never map to BYO and remain disallowed in Cloud mode.
 */
export function resolveByoKindForProvider(
  providerId: string,
  credential?: { harness?: Harness | undefined; auth?: string | undefined },
): ByoProviderKind | undefined {
  if (credential?.auth === "bedrock" || providerId === "bedrock") return "bedrock_assume_role";
  if (credential?.harness === "codex" || providerId === "codex" || providerId === "openai") {
    return "openai_api_key";
  }
  if (
    credential?.harness === "claude-code" ||
    credential?.harness === "agent-sdk" ||
    providerId === "claude" ||
    providerId === "anthropic"
  ) {
    return "anthropic_api_key";
  }
  return undefined;
}

/**
 * Stores and reads tenant BYO credentials in Secrets Manager, double-sealed under the tenant's
 * KMS encryption context (`{ tenant_id: normalizedTenantId }`) when KMS is configured and tagged
 * `tenant_id` for automatic DSAR deletion (`NIC-1559`).
 */
export function awsByoSecretStore(input: {
  secrets: Pick<SecretsManagerClient, "send">;
  kms?: (KmsEncrypter & KmsDecrypter) | undefined;
  kmsKeyId?: string | undefined;
}): ByoSecretStore {
  return {
    async store({ tenantId, secretName, payload }) {
      const normalized = normalizeTenantId(tenantId);
      const serialized = JSON.stringify(payload);
      let secretString = serialized;
      if (input.kms !== undefined && input.kmsKeyId !== undefined) {
        const cipher = await kmsTenantEncrypt(input.kms, input.kmsKeyId, normalized, serialized);
        secretString = JSON.stringify({
          encoding: "kms-tenant-v1",
          kind: payload.kind,
          tenantId: normalized,
          ciphertext: Buffer.from(cipher).toString("base64"),
        });
      }

      const tags = [
        { Key: "tenant_id", Value: normalized },
        { Key: "lgtmoose:byo", Value: "true" },
      ];
      try {
        // Payload is already sealed via kmsTenantEncrypt under { tenant_id }; leave Secrets Manager's
        // envelope key as aws/secretsmanager because ArtifactKey denies calls without tenant_id context.
        const created = await input.secrets.send(
          new CreateSecretCommand({
            Name: secretName,
            SecretString: secretString,
            Tags: tags,
          }),
        );
        return { versionId: created.VersionId };
      } catch (error) {
        if (errorName(error) !== "ResourceExistsException") throw error;
        const put = await input.secrets.send(
          new PutSecretValueCommand({
            SecretId: secretName,
            SecretString: secretString,
          }),
        );
        await input.secrets.send(new TagResourceCommand({ SecretId: secretName, Tags: tags }));
        return { versionId: put.VersionId };
      }
    },

    async read({ tenantId, secretName }) {
      const normalized = normalizeTenantId(tenantId);
      const reply = await input.secrets.send(new GetSecretValueCommand({ SecretId: secretName }));
      if (reply.SecretString === undefined) {
        throw new Error(`BYO secret ${secretName} has no string value.`);
      }
      const parsed = JSON.parse(reply.SecretString) as Record<string, unknown>;
      if (parsed.encoding === "kms-tenant-v1" && typeof parsed.ciphertext === "string") {
        if (parsed.tenantId !== undefined && parsed.tenantId !== normalized) {
          throw new Error("BYO secret tenant mismatch.");
        }
        if (input.kms === undefined) {
          throw new Error("KMS client is required to decrypt tenant BYO secret.");
        }
        const plaintextBytes = await kmsTenantDecrypt(
          input.kms,
          normalized,
          Buffer.from(parsed.ciphertext, "base64"),
        );
        const decoded = JSON.parse(
          Buffer.from(plaintextBytes).toString("utf8"),
        ) as ByoSecretPayload;
        return { payload: decoded, versionId: reply.VersionId };
      }
      return {
        payload: parsed as unknown as ByoSecretPayload,
        versionId: reply.VersionId,
      };
    },

    async remove(secretName) {
      try {
        await input.secrets.send(
          new DeleteSecretCommand({
            SecretId: secretName,
            ForceDeleteWithoutRecovery: true,
          }),
        );
      } catch (error) {
        if (errorName(error) !== "ResourceNotFoundException") throw error;
      }
    },
  };
}

/**
 * Assumes a customer's cross-account Bedrock IAM Role with the tenant's stored `ExternalId` and
 * returns bounded temporary AWS credentials. Never logs or returns long-lived secrets.
 */
export async function assumeByoBedrockRole(input: {
  sts: Pick<STSClient, "send">;
  tenantId: string;
  roleArn: string;
  externalId: string;
  region?: string | null;
  durationSeconds?: number;
}): Promise<ByoAssumedAwsCredentials> {
  const normalized = normalizeTenantId(input.tenantId);
  const roleArn = validateByoRoleArn(input.roleArn);
  const externalId = input.externalId.trim();
  if (externalId === "") {
    throw new Error("Bedrock BYO ExternalId is missing.");
  }
  const region = validateByoRegion(input.region ?? DEFAULT_BYO_AWS_REGION);
  const rawDuration = input.durationSeconds ?? DEFAULT_BYO_STS_DURATION_SECONDS;
  const boundedDuration = Number.isFinite(rawDuration)
    ? Math.min(
        MAX_BYO_STS_DURATION_SECONDS,
        Math.max(MIN_BYO_STS_DURATION_SECONDS, Math.floor(rawDuration)),
      )
    : DEFAULT_BYO_STS_DURATION_SECONDS;

  const reply = await input.sts.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      ExternalId: externalId,
      RoleSessionName: `lgtmoose-byo-${normalized.slice(0, 12)}`,
      DurationSeconds: boundedDuration,
    }),
  );
  const creds = reply.Credentials;
  if (
    creds?.AccessKeyId === undefined ||
    creds.SecretAccessKey === undefined ||
    creds.SessionToken === undefined
  ) {
    throw new Error("STS AssumeRole returned incomplete credentials.");
  }
  return {
    accessKeyId: creds.AccessKeyId,
    secretAccessKey: creds.SecretAccessKey,
    sessionToken: creds.SessionToken,
    expiration: creds.Expiration,
    region,
  };
}

export function isValidByoExternalIdForTenant(tenantId: string, externalId: string): boolean {
  const normalized = normalizeTenantId(tenantId);
  const trimmed = externalId.trim().toLowerCase();
  return new RegExp(`^lgtmoose-${normalized.slice(0, 8)}-[0-9a-f]{32}$`).test(trimmed);
}

/** Registers or rotates a tenant's encrypted BYO API key or Bedrock AssumeRole config. */
export async function registerByoCredential(input: {
  db: AnyPgDb;
  secretStore: ByoSecretStore;
  tenantId: string;
  kind: ByoProviderKind;
  apiKey?: string;
  roleArn?: string;
  externalId?: string;
  region?: string;
  fallbackToPool?: boolean;
  now?: Date;
}): Promise<PublicByoCredentialView> {
  const now = input.now ?? new Date();
  let fingerprint: string;
  let validatedRoleArn: string | null = null;
  let validatedRegion: string | null = null;

  if (input.kind === "bedrock_assume_role") {
    validatedRoleArn = validateByoRoleArn(input.roleArn ?? "");
    validatedRegion = validateByoRegion(input.region ?? DEFAULT_BYO_AWS_REGION);
    fingerprint = maskRoleArn(validatedRoleArn);
  } else {
    const key = input.apiKey?.trim() ?? "";
    if (key.length < 8) throw new Error("BYO API key must be at least 8 characters.");
    fingerprint = maskApiKey(key);
  }

  const existing = await getByoCredentialByKind(input.db, input.tenantId, input.kind);
  let resolvedExternalId: string | undefined;
  if (input.kind === "bedrock_assume_role") {
    if (existing?.externalId !== undefined && existing.externalId !== null) {
      resolvedExternalId = existing.externalId;
    } else if (input.externalId !== undefined) {
      const candidate = input.externalId.trim().toLowerCase();
      if (!isValidByoExternalIdForTenant(input.tenantId, candidate)) {
        throw new Error("Invalid Bedrock ExternalId for active tenant.");
      }
      resolvedExternalId = candidate;
    }
  }
  const row = await upsertByoCredential(input.db, input.tenantId, {
    kind: input.kind,
    fingerprint,
    roleArn: validatedRoleArn,
    ...(resolvedExternalId === undefined ? {} : { externalId: resolvedExternalId }),
    region: validatedRegion,
    ...(input.fallbackToPool === undefined ? {} : { fallbackToPool: input.fallbackToPool }),
    now,
  });

  const payload: ByoSecretPayload =
    input.kind === "bedrock_assume_role"
      ? {
          kind: "bedrock_assume_role",
          ...(row.roleArn === null ? {} : { roleArn: row.roleArn }),
          ...(row.externalId === null ? {} : { externalId: row.externalId }),
          ...(row.region === null ? {} : { region: row.region }),
        }
      : {
          kind: input.kind,
          apiKey: input.apiKey?.trim(),
        };

  try {
    await input.secretStore.store({
      tenantId: input.tenantId,
      secretName: buildByoSecretName(input.tenantId, row.id),
      payload,
    });
  } catch (error) {
    if (existing === undefined) {
      await deleteByoCredential(input.db, input.tenantId, row.id).catch(() => undefined);
    } else {
      const reason = error instanceof Error ? error.message : String(error);
      await markByoCredentialError(input.db, input.tenantId, row.id, reason, now).catch(
        () => undefined,
      );
    }
    throw error;
  }

  return toPublicByoCredential(row);
}

export interface ByoVerifierDeps {
  secretStore: ByoSecretStore;
  sts?: Pick<STSClient, "send"> | undefined;
  fetch?: typeof fetch | undefined;
  checkBedrock?: ((credentials: ByoAssumedAwsCredentials) => Promise<void>) | undefined;
}

/**
 * Verifies a stored tenant BYO credential end to end:
 * - API keys: validates provider key format and (when `fetch` is supplied) checks `/v1/models`.
 * - Bedrock AssumeRole: executes STS `AssumeRole` with the tenant's `ExternalId` and optional
 *   `checkBedrock` availability check.
 * Updates `status` / `lastVerifiedAt` / redacted `lastError` in DB and never leaks key bytes.
 */
export async function verifyByoConnection(input: {
  db: AnyPgDb;
  verifier: ByoVerifierDeps;
  tenantId: string;
  credential: TenantByoCredentialRow;
  now?: Date;
}): Promise<{ ok: boolean; credential: PublicByoCredentialView; message: string }> {
  const now = input.now ?? new Date();
  try {
    const { payload } = await input.verifier.secretStore.read({
      tenantId: input.tenantId,
      secretName: input.credential.secretName,
    });
    let message: string;
    if (input.credential.kind === "anthropic_api_key") {
      const apiKey = payload.apiKey?.trim() ?? "";
      if (!apiKey.startsWith("sk-ant-") || apiKey.length < 12) {
        throw new Error("Invalid Anthropic API key format (expected sk-ant-...).");
      }
      if (input.verifier.fetch !== undefined) {
        const res = await input.verifier.fetch("https://api.anthropic.com/v1/models", {
          method: "GET",
          headers: {
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          throw new Error(
            res.status === 401 || res.status === 403
              ? `Anthropic rejected the API key (HTTP ${res.status}).`
              : `Anthropic verification failed (HTTP ${res.status}).`,
          );
        }
      }
      message = "Anthropic API key verified.";
    } else if (input.credential.kind === "openai_api_key") {
      const apiKey = payload.apiKey?.trim() ?? "";
      if (!apiKey.startsWith("sk-") || apiKey.startsWith("sk-ant-") || apiKey.length < 12) {
        throw new Error("Invalid OpenAI API key format (expected sk-...).");
      }
      if (input.verifier.fetch !== undefined) {
        const res = await input.verifier.fetch("https://api.openai.com/v1/models", {
          method: "GET",
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          throw new Error(
            res.status === 401 || res.status === 403
              ? `OpenAI rejected the API key (HTTP ${res.status}).`
              : `OpenAI verification failed (HTTP ${res.status}).`,
          );
        }
      }
      message = "OpenAI API key verified.";
    } else {
      if (input.verifier.sts === undefined) {
        throw new Error("STS client is not configured for Bedrock role verification.");
      }
      const roleArn = payload.roleArn ?? input.credential.roleArn;
      const externalId = payload.externalId ?? input.credential.externalId;
      if (!roleArn || !externalId) {
        throw new Error("Bedrock role ARN or ExternalId is missing.");
      }
      const creds = await assumeByoBedrockRole({
        sts: input.verifier.sts,
        tenantId: input.tenantId,
        roleArn,
        externalId,
        region: payload.region ?? input.credential.region,
      });
      if (input.verifier.checkBedrock !== undefined) {
        await input.verifier.checkBedrock(creds);
      }
      message = `Amazon Bedrock role verified in ${creds.region}.`;
    }
    const updated = await markByoCredentialVerified(
      input.db,
      input.tenantId,
      input.credential.id,
      now,
    );
    return {
      ok: true,
      credential: toPublicByoCredential(updated ?? input.credential),
      message,
    };
  } catch (error) {
    const reason = redactByoError(error instanceof Error ? error.message : String(error));
    const updated = await markByoCredentialError(
      input.db,
      input.tenantId,
      input.credential.id,
      reason,
      now,
    );
    const fallbackRow: TenantByoCredentialRow = {
      ...input.credential,
      status: "error",
      lastError: reason,
      updatedAt: now,
    };
    return {
      ok: false,
      credential: toPublicByoCredential(updated ?? fallbackRow),
      message: reason,
    };
  }
}

/** Removes BYO credential metadata and its encrypted secret from Secrets Manager. */
export async function removeByoCredential(input: {
  db: AnyPgDb;
  secretStore: ByoSecretStore;
  tenantId: string;
  credentialId: string;
  secretName?: string;
}): Promise<boolean> {
  const rows = await deleteByoCredential(input.db, input.tenantId, input.credentialId);
  if (input.secretName !== undefined) {
    await input.secretStore.remove(input.secretName);
  }
  return rows;
}

export interface ByoBrokerDeps {
  resolveForProvider(
    tenantId: string,
    providerId: string,
    credential?: { harness?: Harness | undefined; auth?: string | undefined },
  ): Promise<TenantByoCredentialRow | undefined>;
  materialize(
    tenantId: string,
    credential: TenantByoCredentialRow,
  ): Promise<ByoMaterializedCredential>;
  recordVerified(tenantId: string, credentialId: string): Promise<void>;
  recordFailure(input: {
    tenantId: string;
    credential: TenantByoCredentialRow;
    reason: string;
    paused: boolean;
  }): Promise<void>;
  seal?: (
    payload: string,
    batch: { runId: string; index: number; tenantId: string; providerId: string },
  ) => Promise<{ body: string }>;
  defaultConcurrency?: number;
}

/** Creates the live DB + Secrets Manager + STS + admin-alert BYO adapter for the credential broker. */
export function drizzleByoBrokerDeps(input: {
  db: AnyPgDb;
  secretStore: ByoSecretStore;
  sts?: Pick<STSClient, "send"> | undefined;
  alertSink?: ByoAlertSink | undefined;
  seal?: ByoBrokerDeps["seal"];
  log?: ((message: string, fields?: Record<string, unknown>) => void) | undefined;
  now?: (() => Date) | undefined;
  defaultConcurrency?: number;
}): ByoBrokerDeps {
  const now = input.now ?? (() => new Date());
  return {
    defaultConcurrency: input.defaultConcurrency ?? DEFAULT_BYO_CONCURRENCY,
    ...(input.seal === undefined ? {} : { seal: input.seal }),
    async resolveForProvider(tenantId, providerId, credential) {
      const kind = resolveByoKindForProvider(providerId, credential);
      if (kind === undefined) return undefined;
      const row = await getByoCredentialByKind(input.db, tenantId, kind);
      if (row === undefined || row.status === "disabled") return undefined;
      return row;
    },
    async materialize(tenantId, credential) {
      const { payload, versionId } = await input.secretStore.read({
        tenantId,
        secretName: credential.secretName,
      });
      if (credential.kind === "bedrock_assume_role") {
        if (input.sts === undefined) {
          throw new Error("STS client is required for Bedrock AssumeRole BYO credentials.");
        }
        const roleArn = payload.roleArn ?? credential.roleArn;
        const externalId = payload.externalId ?? credential.externalId;
        if (!roleArn || !externalId) {
          throw new Error("Bedrock BYO role ARN or ExternalId is missing.");
        }
        const credentials = await assumeByoBedrockRole({
          sts: input.sts,
          tenantId,
          roleArn,
          externalId,
          region: payload.region ?? credential.region,
        });
        return {
          kind: "aws_credentials",
          providerKind: "bedrock_assume_role",
          credentials,
          versionId,
        };
      }
      if (!payload.apiKey) {
        throw new Error(`BYO secret ${credential.secretName} holds no API key.`);
      }
      return {
        kind: "api_key",
        providerKind: credential.kind,
        apiKey: payload.apiKey,
        versionId,
      };
    },
    async recordVerified(tenantId, credentialId) {
      await markByoCredentialVerified(input.db, tenantId, credentialId, now());
    },
    async recordFailure({ tenantId, credential, reason, paused }) {
      const occurredAt = now();
      const redacted = redactByoError(reason);
      await markByoCredentialError(input.db, tenantId, credential.id, redacted, occurredAt);
      const alert: ByoAdminAlert = {
        tenantId,
        credentialId: credential.id,
        kind: credential.kind,
        reason: redacted,
        fallbackToPool: credential.fallbackToPool,
        paused,
        occurredAt: occurredAt.toISOString(),
      };
      input.log?.("byo credential admin alert", { ...alert });
      await input.alertSink?.notifyAdmin(alert);
    },
  };
}
