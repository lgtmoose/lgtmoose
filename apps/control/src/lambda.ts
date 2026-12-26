import {
  DeleteObjectCommand,
  PutObjectCommand,
  GetObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { DEFAULT_TENANT_ID, normalizeTenantId, scopeArtifactKey } from "@lgtmoose/pipeline";
import {
  checkOutcome,
  presignBatch,
  verifyRunUrls,
  verifySetupUrls,
  waitedOnAuthor,
  type OutcomeEvent,
  type WaitedOnAuthorEvent,
  type PresignEvent,
  type PresignResult,
  type VerifyRunUrlsEvent,
  type VerifySetupUrlsEvent,
} from "./presign.js";
import { getTagged, kmsPutEncryption } from "./s3-store.js";

/**
 * The presign Lambda: one invocation per batch attempt, from the review state machine's map.
 * It signs with the presigner role, assumed for a fixed session, never its own credentials:
 * a URL signed with temporary credentials stops working when they expire, and a warm
 * function's own may be minutes from that. The presigner role may read and write `runs/*` (or
 * `tenants/${aws:PrincipalTag/tenant_id}/*` in multi-tenant mode) in the artifact bucket and
 * nothing else.
 */
const sts = new STSClient({});

/** Time a URL needs beyond its TTL on the credentials it's signed with. */
const MARGIN_MS = 60_000;

/**
 * S3 SSE-KMS headers hoisted into query parameters on presigned PUTs so sandbox tasks can upload
 * with a plain `PUT` body while enforcing KMS key ID and `tenant_id` encryption context.
 */
const KMS_HOISTABLE_HEADERS = new Set([
  "x-amz-server-side-encryption",
  "x-amz-server-side-encryption-aws-kms-key-id",
  "x-amz-server-side-encryption-context",
]);

interface SessionCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
}

const cached = new Map<string, SessionCredentials>();

/**
 * Credentials that outlive a URL signed now with `ttlSeconds`, assuming the role when needed
 * and caching sessions per tenant ID so warm containers never share tenant session tags.
 */
export async function presignerCredentials(
  roleArn: string,
  sessionSeconds: number,
  ttlSeconds: number,
  assume: (input: {
    roleArn: string;
    sessionSeconds: number;
    tenantId?: string;
  }) => Promise<SessionCredentials> = (input) => assumeRole(input),
  now: () => number = Date.now,
  tenantId: string = DEFAULT_TENANT_ID,
): Promise<SessionCredentials> {
  if (ttlSeconds * 1000 + MARGIN_MS > sessionSeconds * 1000) {
    throw new Error(
      `A ${ttlSeconds} s URL can't be signed with a ${sessionSeconds} s session; lower the TTL.`,
    );
  }
  const normalizedTenant = normalizeTenantId(tenantId);
  const needed = now() + ttlSeconds * 1000 + MARGIN_MS;
  const entry = cached.get(normalizedTenant);
  if (entry === undefined || entry.expiration.getTime() < needed) {
    const next = await assume(
      normalizedTenant === DEFAULT_TENANT_ID
        ? { roleArn, sessionSeconds }
        : { roleArn, sessionSeconds, tenantId: normalizedTenant },
    );
    cached.set(normalizedTenant, next);
    return next;
  }
  return entry;
}

/** Forgets cached credentials; for tests. */
export function resetPresignerCredentials(): void {
  cached.clear();
}

async function assumeRole(input: {
  roleArn: string;
  sessionSeconds: number;
  tenantId?: string;
}): Promise<SessionCredentials> {
  const tenantId = input.tenantId === undefined ? undefined : normalizeTenantId(input.tenantId);
  const tagged = tenantId !== undefined && tenantId !== DEFAULT_TENANT_ID;
  const reply = await sts.send(
    new AssumeRoleCommand({
      RoleArn: input.roleArn,
      RoleSessionName: tagged ? `lgtmoose-presign-${tenantId.slice(0, 8)}` : "lgtmoose-presign",
      DurationSeconds: input.sessionSeconds,
      ...(tagged ? { Tags: [{ Key: "tenant_id", Value: tenantId }] } : {}),
    }),
  );
  const c = reply.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !c.Expiration) {
    throw new Error("AssumeRole returned no credentials for the presigner role.");
  }
  return {
    accessKeyId: c.AccessKeyId,
    secretAccessKey: c.SecretAccessKey,
    sessionToken: c.SessionToken,
    expiration: c.Expiration,
  };
}

/**
 * Signs one S3 request scoped to `tenantId`, hoisting SSE-KMS parameters (including
 * `SSEKMSEncryptionContext`) into query parameters on `PUT` when `kmsKeyId` is set.
 */
export function presignS3Url(
  client: S3Client,
  input: {
    bucket: string;
    key: string;
    method: "GET" | "PUT" | "DELETE";
    expiresIn: number;
    tenantId?: string;
    kmsKeyId?: string;
  },
): Promise<string> {
  const tenantId = normalizeTenantId(input.tenantId ?? DEFAULT_TENANT_ID);
  const scopedKey = scopeArtifactKey(tenantId, input.key);
  const base = { Bucket: input.bucket, Key: scopedKey };
  const kmsFields = kmsPutEncryption(tenantId, input.kmsKeyId);
  const command = {
    GET: () => new GetObjectCommand(base),
    PUT: () => new PutObjectCommand({ ...base, ...kmsFields }),
    // A PR author's sealed token, which its task deletes once read (NIC-1230).
    DELETE: () => new DeleteObjectCommand(base),
  }[input.method]();
  return getSignedUrl(client, command, {
    expiresIn: input.expiresIn,
    ...(input.method === "PUT" && Object.keys(kmsFields).length > 0
      ? { hoistableHeaders: KMS_HOISTABLE_HEADERS }
      : {}),
  });
}

function wholeSeconds(name: string): number {
  const value = Number(process.env[name]);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a whole number of seconds.`);
  }
  return value;
}

/** S3's "no such key", which a missing batch output is. */
function isMissing(error: unknown): boolean {
  return error instanceof Error && (error.name === "NoSuchKey" || error.name === "NotFound");
}

/**
 * Two calls per batch attempt from the map: presign its URLs (`presignBatch`), and after the
 * attempt, check its output for whether to try the next provider (`checkOutcome`). A third once
 * a batch on its author's credentials only ran out of them (`waitedOnAuthor`), and one per verify
 * run for its run task (`verifyRunUrls`), with one before it for a setup task (`verifySetupUrls`). All use the presigner role, which may read `runs/*`
 * (or `tenants/<id>/*` in multi-tenant mode).
 */
export async function handler(
  event:
    PresignEvent | OutcomeEvent | WaitedOnAuthorEvent | VerifyRunUrlsEvent | VerifySetupUrlsEvent,
): Promise<
  | PresignResult
  | { fallback: boolean }
  | { recorded: true }
  | { fetch: string; executor: string }
  | { fetch: string; carrier: string }
> {
  const bucket = process.env.ARTIFACT_BUCKET;
  const roleArn = process.env.LGTMOOSE_PRESIGNER_ROLE_ARN;
  if (!bucket) throw new Error("ARTIFACT_BUCKET is not set.");
  if (!roleArn) throw new Error("LGTMOOSE_PRESIGNER_ROLE_ARN is not set.");
  const kmsKeyId = process.env.ARTIFACT_KMS_KEY_ID?.trim() || undefined;
  const ttl = wholeSeconds("LGTMOOSE_URL_TTL_SECONDS");
  const session = wholeSeconds("LGTMOOSE_PRESIGNER_SESSION_SECONDS");
  const rawTenantId = "tenantId" in event ? event.tenantId : undefined;
  const tenantId = normalizeTenantId(rawTenantId ?? DEFAULT_TENANT_ID);
  const credentials = await presignerCredentials(
    roleArn,
    session,
    ttl,
    undefined,
    undefined,
    tenantId,
  );
  const client = new S3Client({ credentials });
  const kmsFields = kmsPutEncryption(tenantId, kmsKeyId);
  const putText = async (key: string, body: string) => {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: scopeArtifactKey(tenantId, key),
        Body: body,
        ContentType: "application/json",
        ...kmsFields,
      }),
    );
  };
  const log = (message: string, fields: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify({ message, ...fields })}\n`);
  };
  const presign = (method: "GET" | "PUT" | "DELETE", key: string, expiresIn: number) =>
    presignS3Url(client, {
      bucket,
      key,
      method,
      expiresIn,
      tenantId,
      ...(kmsKeyId === undefined ? {} : { kmsKeyId }),
    });
  // The verify workflow's run task (NIC-1357, NIC-1358).
  if ("action" in event && event.action === "verify-run") {
    return verifyRunUrls({ presign }, event, ttl);
  }
  // Its setup task (NIC-1382).
  if ("action" in event && event.action === "verify-setup") {
    return verifySetupUrls({ presign }, event, ttl);
  }
  if ("action" in event && event.action === "waited-on-author") {
    return waitedOnAuthor({ putText, log }, event);
  }
  if ("action" in event) {
    return checkOutcome(
      {
        getText: async (key) => {
          try {
            const reply = await client.send(
              new GetObjectCommand({ Bucket: bucket, Key: scopeArtifactKey(tenantId, key) }),
            );
            return await reply.Body?.transformToString("utf8");
          } catch (error) {
            // The presigner role may list the bucket, so a missing one (an attempt that wrote
            // no output) is NoSuchKey. AccessDenied is a real error.
            if (isMissing(error)) return undefined;
            throw error;
          }
        },
        getStored: (key) => getTagged(client, bucket, scopeArtifactKey(tenantId, key)),
        // The attempt's record (NIC-1230), under runs/ like everything it writes.
        putText,
        log,
      },
      event,
    );
  }
  return presignBatch({ presign, putText }, event, ttl);
}
