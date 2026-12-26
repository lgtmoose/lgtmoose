import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  type PutObjectCommandInput,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { AssumeRoleCommand, type STSClient } from "@aws-sdk/client-sts";
import {
  DEFAULT_TENANT_ID,
  encodeKmsEncryptionContext,
  normalizeTenantId,
  scopeArtifactKey,
  tenantEncryptionContext,
} from "@lgtmoose/pipeline";
import type { ArtifactStore } from "./ports.js";
import { errorName } from "./sfn.js";

export interface S3ArtifactStoreOptions {
  /**
   * Tenant UUID scoping all artifact keys under `tenants/<id>/` (except `DEFAULT_TENANT_ID`,
   * which preserves self-hosted root keys while still rejecting `tenants/` and traversal).
   */
  tenantId?: string;
  /**
   * KMS key ID/ARN for S3 SSE-KMS. When set, every PutObject sends `ServerSideEncryption:
   * "aws:kms"`, `SSEKMSKeyId`, and `SSEKMSEncryptionContext` binding `{ tenant_id }`.
   */
  kmsKeyId?: string;
}

export type KmsPutFields = Pick<
  PutObjectCommandInput,
  "ServerSideEncryption" | "SSEKMSKeyId" | "SSEKMSEncryptionContext"
>;

/** Builds S3 SSE-KMS fields with per-tenant `tenant_id` encryption context when `kmsKeyId` is set. */
export function kmsPutEncryption(tenantId: string, kmsKeyId: string | undefined): KmsPutFields {
  const key = kmsKeyId?.trim();
  if (key === undefined || key === "") return {};
  const normalized = normalizeTenantId(tenantId);
  return {
    ServerSideEncryption: "aws:kms",
    SSEKMSKeyId: key,
    SSEKMSEncryptionContext: encodeKmsEncryptionContext(tenantEncryptionContext(normalized)),
  };
}

export interface TenantAssumedCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
}

/**
 * Assumes an IAM role with an STS `tenant_id` session tag so IAM policies restricting
 * `tenants/${aws:PrincipalTag/tenant_id}/*` and `kms:EncryptionContext:tenant_id` enforce tenant
 * boundaries at the AWS IAM layer (NIC-1549). Rejects invalid or default tenant IDs.
 */
export async function assumeTenantRole(
  sts: Pick<STSClient, "send">,
  input: {
    roleArn: string;
    tenantId: string;
    sessionName?: string;
    durationSeconds?: number;
  },
): Promise<TenantAssumedCredentials> {
  const tenantId = normalizeTenantId(input.tenantId);
  if (tenantId === DEFAULT_TENANT_ID) {
    throw new Error("Cannot assume a tenant-scoped role with DEFAULT_TENANT_ID.");
  }
  const reply = await sts.send(
    new AssumeRoleCommand({
      RoleArn: input.roleArn,
      RoleSessionName: input.sessionName ?? `lgtmoose-tenant-${tenantId.slice(0, 8)}`,
      Tags: [{ Key: "tenant_id", Value: tenantId }],
      ...(input.durationSeconds === undefined ? {} : { DurationSeconds: input.durationSeconds }),
    }),
  );
  const creds = reply.Credentials;
  if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken || !creds.Expiration) {
    throw new Error("AssumeRole returned no credentials for tenant-scoped role.");
  }
  return {
    accessKeyId: creds.AccessKeyId,
    secretAccessKey: creds.SecretAccessKey,
    sessionToken: creds.SessionToken,
    expiration: creds.Expiration,
  };
}

/**
 * A conditional PutObject: the new ETag, or undefined when the condition failed (412). A 409
 * (another conditional write of the key in flight) throws, for the caller to retry.
 *
 * A 412 can also answer the SDK's own retry of a write S3 already applied. So on a 412 the
 * object is read back: if it holds exactly our body, the write was ours. Callers make bodies
 * unique to the writer (an attempt ID, a write count), so another writer's can't match.
 */
async function conditionalPut(
  client: Pick<S3Client, "send">,
  input: {
    Bucket: string;
    Key: string;
    Body: string;
    IfNoneMatch?: string;
    IfMatch?: string;
  } & KmsPutFields,
): Promise<string | undefined> {
  try {
    const reply = await client.send(
      new PutObjectCommand({ ...input, ContentType: "application/json" }),
    );
    if (reply.ETag === undefined) throw new Error(`S3 returned no ETag for ${input.Key}.`);
    return reply.ETag;
  } catch (error) {
    if (errorName(error) !== "PreconditionFailed") throw error;
    const stored = await getTagged(client, input.Bucket, input.Key);
    return stored?.text === input.Body ? stored.etag : undefined;
  }
}

export async function getTagged(
  client: Pick<S3Client, "send">,
  bucket: string,
  key: string,
): Promise<{ text: string; etag: string; modifiedAt?: number } | undefined> {
  try {
    const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    if (object.ETag === undefined) throw new Error(`S3 returned no ETag for ${key}.`);
    return {
      text: (await object.Body?.transformToString("utf8")) ?? "",
      etag: object.ETag,
      ...(object.LastModified === undefined ? {} : { modifiedAt: object.LastModified.getTime() }),
    };
  } catch (error) {
    if (errorName(error) === "NoSuchKey") return undefined;
    throw error;
  }
}

/**
 * The artifact bucket over S3. In a module of its own so the credential broker's Lambda can use
 * it without bundling the control task's database and GitHub code.
 */
export function s3ArtifactStore(
  client: Pick<S3Client, "send">,
  bucket: string,
  options: S3ArtifactStoreOptions = {},
): ArtifactStore {
  const tenantId = normalizeTenantId(options.tenantId ?? DEFAULT_TENANT_ID);
  const kmsFields = kmsPutEncryption(tenantId, options.kmsKeyId);
  const resolveKey = (key: string) => scopeArtifactKey(tenantId, key);

  return {
    /** Deletes the object with no condition; S3 answers the same whether it was there or not. */
    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: resolveKey(key) }));
    },
    async putText(key, body) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: resolveKey(key),
          Body: body,
          ContentType: "application/json",
          ...kmsFields,
        }),
      );
    },
    async createText(key, body) {
      return conditionalPut(client, {
        Bucket: bucket,
        Key: resolveKey(key),
        Body: body,
        IfNoneMatch: "*",
        ...kmsFields,
      });
    },
    async replaceText(key, body, etag) {
      return conditionalPut(client, {
        Bucket: bucket,
        Key: resolveKey(key),
        Body: body,
        IfMatch: etag,
        ...kmsFields,
      });
    },
    async getTagged(key) {
      return getTagged(client, bucket, resolveKey(key));
    },
    async deleteIfMatch(key, etag) {
      try {
        await client.send(
          new DeleteObjectCommand({ Bucket: bucket, Key: resolveKey(key), IfMatch: etag }),
        );
      } catch (error) {
        // Changed or gone since: someone else's now, or no one's.
        const name = errorName(error);
        if (name !== "PreconditionFailed" && name !== "NoSuchKey") throw error;
      }
    },
    async putFile(key, path, contentType) {
      const resolved = resolveKey(key);
      const { size } = await stat(path);
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: resolved,
          Body: createReadStream(path),
          ContentLength: size,
          ContentType: contentType,
          ...kmsFields,
        }),
      );
    },
    async getText(key) {
      try {
        const object = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: resolveKey(key) }),
        );
        return (await object.Body?.transformToString("utf8")) ?? "";
      } catch (error) {
        if (errorName(error) === "NoSuchKey") return undefined;
        throw error;
      }
    },
  };
}

export const DEFAULT_EXPORT_URL_EXPIRES_SECONDS = 900;
export const MIN_EXPORT_URL_EXPIRES_SECONDS = 60;
export const MAX_EXPORT_URL_EXPIRES_SECONDS = 3600;

const EXPORT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/i;

export interface TenantExportArtifactStore {
  exportKey(exportId: string): string;
  putExportJson(exportId: string, body: string): Promise<{ s3Key: string }>;
  presignDownload(
    s3Key: string,
    expiresInSeconds?: number,
  ): Promise<{ url: string; expiresInSeconds: number }>;
}

/**
 * Tenant-scoped S3 writer & expiring presigned-GET signer for async exports (`NIC-1558`).
 * Stores JSON under `tenants/<tenantId>/exports/<exportId>.json` (or `exports/<exportId>.json`
 * for `DEFAULT_TENANT_ID`) with SSE-KMS `tenant_id` encryption context (`NIC-1549`).
 */
export function s3TenantExports(
  client: S3Client,
  bucket: string,
  options: S3ArtifactStoreOptions & {
    signUrl?: typeof getSignedUrl;
  } = {},
): TenantExportArtifactStore {
  const tenantId = normalizeTenantId(options.tenantId ?? DEFAULT_TENANT_ID);
  const kmsFields = kmsPutEncryption(tenantId, options.kmsKeyId);

  const exportKey = (exportId: string): string => {
    if (!EXPORT_ID_PATTERN.test(exportId)) {
      throw new Error(`Invalid export ID: ${JSON.stringify(exportId)}`);
    }
    return scopeArtifactKey(tenantId, `exports/${exportId}.json`);
  };

  return {
    exportKey,
    async putExportJson(exportId, body) {
      const s3Key = exportKey(exportId);
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: s3Key,
          Body: body,
          ContentType: "application/json; charset=utf-8",
          ...kmsFields,
        }),
      );
      return { s3Key };
    },
    async presignDownload(s3Key, requestedExpiry = DEFAULT_EXPORT_URL_EXPIRES_SECONDS) {
      const scopedKey = scopeArtifactKey(tenantId, s3Key);
      const safeExpiry = Number.isFinite(requestedExpiry)
        ? requestedExpiry
        : DEFAULT_EXPORT_URL_EXPIRES_SECONDS;
      const bounded = Math.min(
        MAX_EXPORT_URL_EXPIRES_SECONDS,
        Math.max(MIN_EXPORT_URL_EXPIRES_SECONDS, Math.floor(safeExpiry)),
      );
      const signFn = options.signUrl ?? getSignedUrl;
      const url = await signFn(client, new GetObjectCommand({ Bucket: bucket, Key: scopedKey }), {
        expiresIn: bounded,
      });
      return { url, expiresInSeconds: bounded };
    },
  };
}
