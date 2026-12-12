import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { MAX_PERSON_CREDENTIAL_BYTES } from "@lgtmoose/config";
import { z } from "zod";
import {
  DEFAULT_TENANT_ID,
  TENANT_ID_PATTERN,
  normalizeTenantId,
  tenantKeyPrefix,
} from "./tenant-keys.js";
import { assertRunId } from "./workflow.js";

/**
 * The one-time handoff of a PR author's own credential to the one sandbox task that reviews a
 * batch on it (NIC-1230), for one personal provider. What's sealed is `{ auth, value }`
 * (`handoffPayload`): the auth method the person stored, and its value. The credential broker reads the person's secret when it takes the lease and
 * seals it. The sealed object goes to `handoffKey(runId, index, providerId)`, which the sandbox reads through
 * a presigned GET and deletes at once through a presigned DELETE (both in its `urls.json`). The
 * broker deletes the object when the lease is given back or taken over, and the bucket expires
 * the prefix after a day.
 *
 * Two ways to seal it:
 *
 * - **On AWS, with KMS** (`kmsHandoffBody`): the broker seals the payload with AES-256-GCM under
 *   a fresh key, and encrypts that key with a KMS key only it may encrypt with and only the
 *   personal sandbox task roles may decrypt with, under the encryption context `{ run, batch,
 *   person, provider }`. (KMS encrypts at most 4 KB itself; a Codex sign-in can be more.) No
 *   key travels in the clear: the object and its URL are useless without that task role, and a
 *   ciphertext moved to another batch or provider doesn't decrypt.
 * - **Under docker compose, with AES-256-GCM** (`sealHandoff`): a fresh key for the lease, which
 *   the runner gives the container. The run, batch and provider are the associated data.
 */

/** Where handoffs live: outside `runs/`, so only the broker and the presigned URLs reach them. */
export const HANDOFF_PREFIX = "credentials/handoffs/";

/**
 * Where the credential broker keeps a person's leases and cooldown: apart from the providers'
 * (`LEASE_PREFIX` in @lgtmoose/control), so no provider id can name one. Here, beside the
 * handoffs, so the infrastructure grants and expires exactly what the broker writes.
 */
export const PERSON_LEASE_PREFIX = "credentials/person-leases/";

/**
 * Where a run records that its batches waited out a person's credential, under the leases'
 * prefix (so the broker's grants cover it) but apart from them: the bucket expires these after
 * two days, and never a lease. No user ID is `waited`, so it can't name a person's leases.
 */
export const PERSON_WAITED_PREFIX = `${PERSON_LEASE_PREFIX}waited/`;

/**
 * Where a PR author's own ChatGPT sign-in's refreshed `auth.json` is handed back: outside
 * `runs/`, so the control task (denied this prefix) never reads a person's tokens, and apart from
 * the shared providers' `batchCredential`, so a shared provider's release never reads it. Only
 * the presigner (a PUT for the task) and the broker reach it.
 */
export const PERSON_REFRESH_PREFIX = "credentials/refresh/";

/**
 * The S3 key of one batch's refreshed sign-in for one personal provider. Short, so its local
 * file name under docker compose fits one tar header, even for a 32-character provider ID.
 */
export function personRefreshKey(
  runId: string,
  index: number,
  providerId: string,
  tenantId?: string,
): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`Not a batch index: ${index}`);
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(providerId)) {
    throw new Error(`Not a provider ID: ${providerId}`);
  }
  return `${tenantKeyPrefix(tenantId)}${PERSON_REFRESH_PREFIX}${assertRunId(runId)}/${index}-${providerId}`;
}

/**
 * The S3 key of one batch's handoff for one personal provider. Each provider has its own, so a
 * stale lease taken over on one never deletes a handoff another provider's lease wrote. Short,
 * like `personRefreshKey`, so its local file name under docker compose fits one tar header.
 */
export function handoffKey(
  runId: string,
  index: number,
  providerId: string,
  tenantId?: string,
): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`Not a batch index: ${index}`);
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(providerId)) {
    throw new Error(`Not a provider ID: ${providerId}`);
  }
  return `${tenantKeyPrefix(tenantId)}${HANDOFF_PREFIX}${assertRunId(runId)}/${index}-${providerId}`;
}

/**
 * The largest payload a handoff seals, in bytes: the largest value a person may store with every
 * byte JSON-escaped at worst (`\u00XX`, six for one), and the auth method and the braces around
 * it.
 */
const MAX_PAYLOAD_BYTES = MAX_PERSON_CREDENTIAL_BYTES * 6 + 64;
/** That payload sealed, as base64url. */
const MAX_DATA_CHARS = Math.ceil(MAX_PAYLOAD_BYTES / 3) * 4;
/** A sealed body around it: the version, the IV and the tag, as JSON. */
const MAX_SEALED_CHARS = MAX_DATA_CHARS + 128;

const sealedSchema = z
  .object({
    version: z.literal(1),
    iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
    tag: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    data: z
      .string()
      .min(1)
      .max(MAX_DATA_CHARS)
      .regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();

const KEY = /^[A-Za-z0-9_-]{43}$/;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;

/** One batch's handoff, for one personal provider: the associated data names all three. */
export interface HandoffTarget {
  runId: string;
  index: number;
  providerId: string;
}

function associated({ runId, index, providerId }: HandoffTarget): Buffer {
  if (!PROVIDER_ID.test(providerId)) throw new Error("Not a provider id.");
  return Buffer.from(`lgtmoose-handoff:${assertRunId(runId)}:${index}:${providerId}`, "utf8");
}

/** A fresh key for one lease, as base64url (32 bytes). */
export function newHandoffKey(): string {
  return randomBytes(32).toString("base64url");
}

/** Seals `secret` for one batch and provider with `key`: the handoff object's body. */
export function sealHandoff(secret: string, key: string, batch: HandoffTarget): string {
  if (!KEY.test(key)) throw new Error("Not a handoff key.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64url"), iv);
  cipher.setAAD(associated(batch));
  const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return JSON.stringify({
    version: 1,
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    data: data.toString("base64url"),
  });
}

/**
 * Opens a handoff object with its key, for the batch it was sealed for. Throws a message that
 * never quotes the object or the key when either is wrong.
 */
export function openHandoff(body: string, key: string, batch: HandoffTarget): string {
  if (!KEY.test(key)) throw new Error("The credential handoff key isn't usable.");
  let sealed: z.infer<typeof sealedSchema>;
  try {
    sealed = sealedSchema.parse(JSON.parse(body));
  } catch {
    throw new Error("The credential handoff isn't a sealed handoff.");
  }
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(key, "base64url"),
      Buffer.from(sealed.iv, "base64url"),
    );
    decipher.setAAD(associated(batch));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(sealed.data, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("The credential handoff doesn't open with this task's key, or was altered.");
  }
}

/**
 * The KMS encryption context of one batch's handoff: names the run, the batch, the person and
 * the personal provider.
 */
export interface HandoffContext {
  run: string;
  batch: string;
  person: string;
  provider: string;
  tenant_id?: string | undefined;
}

/** The encryption context for a batch's handoff, as both the broker and the sandbox build it. */
export function handoffContext(
  runId: string,
  index: number,
  userId: number,
  providerId: string,
  tenantId?: string,
): HandoffContext {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`Not a batch index: ${index}`);
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error(`Not a user ID: ${userId}`);
  if (!PROVIDER_ID.test(providerId)) throw new Error("Not a provider id.");
  const normalizedTenant = tenantId === undefined ? DEFAULT_TENANT_ID : normalizeTenantId(tenantId);
  return {
    run: assertRunId(runId),
    batch: String(index),
    person: String(userId),
    provider: providerId,
    ...(normalizedTenant === DEFAULT_TENANT_ID ? {} : { tenant_id: normalizedTenant }),
  };
}

const kmsSealedSchema = z
  .object({
    version: z.literal(3),
    context: z
      .object({
        run: z.string(),
        batch: z.string().regex(/^\d{1,6}$/),
        person: z.string().regex(/^\d{1,16}$/),
        provider: z.string().regex(PROVIDER_ID),
        tenant_id: z.string().regex(TENANT_ID_PATTERN).optional(),
      })
      .strict(),
    /** The fresh AES key, encrypted with KMS under `context`. */
    ciphertext: z.string().regex(/^[A-Za-z0-9+/]{1,8192}={0,2}$/),
    /** The payload, sealed under that key (`sealHandoff`). */
    sealed: z.string().max(MAX_SEALED_CHARS),
  })
  .strict();

/**
 * A KMS-sealed handoff's body: the encrypted key, the context it decrypts under, and the payload
 * sealed under the key. Not secret.
 */
export function kmsHandoffBody(
  encryptedKey: Uint8Array,
  context: HandoffContext,
  sealed: string,
): string {
  return JSON.stringify({
    version: 3,
    context,
    ciphertext: Buffer.from(encryptedKey).toString("base64"),
    sealed,
  });
}

/** A KMS-sealed handoff, read: the encrypted key, its context and the sealed payload. */
export interface KmsHandoff {
  ciphertext: Uint8Array;
  context: HandoffContext;
  sealed: string;
}

/**
 * Reads a KMS-sealed handoff for one batch: the encrypted key, its context, which must name this
 * run and batch (the sandbox never decrypts another batch's), and the sealed payload. Throws
 * without quoting the body.
 */
export function parseKmsHandoff(body: string, batch: { runId: string; index: number }): KmsHandoff {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("The credential handoff isn't a KMS-sealed handoff.");
  }
  const current = kmsSealedSchema.safeParse(parsed);
  if (!current.success) throw new Error("The credential handoff isn't a KMS-sealed handoff.");
  const { context } = current.data;
  if (context.run !== batch.runId || context.batch !== String(batch.index)) {
    throw new Error("The credential handoff is for another batch.");
  }
  return {
    ciphertext: Buffer.from(current.data.ciphertext, "base64"),
    context,
    sealed: current.data.sealed,
  };
}

/** What a handoff carries: the auth method the person stored, and its value. */
export interface HandoffPayload {
  auth: string;
  value: string;
}

const payloadSchema = z
  .object({ auth: z.string().regex(/^[a-z][a-z-]{0,31}$/), value: z.string().min(1) })
  .strict();

/** The text a handoff seals. */
export function handoffPayload(payload: HandoffPayload): string {
  return JSON.stringify(payloadSchema.parse(payload));
}

/** A handoff's opened text, as `{ auth, value }`. Never quotes it. */
export function parseHandoffPayload(text: string): HandoffPayload {
  try {
    return payloadSchema.parse(JSON.parse(text));
  } catch {
    throw new Error("The credential handoff's contents aren't a credential.");
  }
}

/**
 * The KMS encryption context of one batch's BYO credential handoff (`NIC-1554`): names the
 * run, the batch, the tenant UUID, and the provider.
 */
export interface ByoHandoffContext {
  run: string;
  batch: string;
  tenant: string;
  provider: string;
}

/** Builds the canonical BYO KMS encryption context `{ run, batch, tenant, provider }`. */
export function byoHandoffContext(
  runId: string,
  index: number,
  tenantId: string,
  providerId: string,
): ByoHandoffContext {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`Not a batch index: ${index}`);
  if (!PROVIDER_ID.test(providerId)) throw new Error("Not a provider id.");
  return {
    run: assertRunId(runId),
    batch: String(index),
    tenant: normalizeTenantId(tenantId),
    provider: providerId,
  };
}

const byoKmsSealedSchema = z
  .object({
    version: z.literal(4),
    context: z
      .object({
        run: z.string(),
        batch: z.string().regex(/^\d{1,6}$/),
        tenant: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
        provider: z.string().regex(PROVIDER_ID),
      })
      .strict(),
    /** The fresh AES key, encrypted with KMS under `context`. */
    ciphertext: z.string().regex(/^[A-Za-z0-9+/]{1,8192}={0,2}$/),
    /** The payload, sealed under that key (`sealHandoff`). */
    sealed: z.string().max(MAX_SEALED_CHARS),
  })
  .strict();

/** A KMS-sealed BYO handoff's body (version 4): distinct from personal handoffs (version 3). */
export function byoKmsHandoffBody(
  encryptedKey: Uint8Array,
  context: ByoHandoffContext,
  sealed: string,
): string {
  return JSON.stringify({
    version: 4,
    context,
    ciphertext: Buffer.from(encryptedKey).toString("base64"),
    sealed,
  });
}

/** A KMS-sealed BYO handoff, read: the encrypted key, its context and the sealed payload. */
export interface ByoKmsHandoff {
  ciphertext: Uint8Array;
  context: ByoHandoffContext;
  sealed: string;
}

/** Reads a KMS-sealed BYO handoff for one batch without quoting the body in errors. */
export function parseByoKmsHandoff(
  body: string,
  batch: { runId: string; index: number },
): ByoKmsHandoff {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("The BYO credential handoff isn't a KMS-sealed handoff.");
  }
  const current = byoKmsSealedSchema.safeParse(parsed);
  if (!current.success) throw new Error("The BYO credential handoff isn't a KMS-sealed handoff.");
  const { context } = current.data;
  if (context.run !== batch.runId || context.batch !== String(batch.index)) {
    throw new Error("The BYO credential handoff is for another batch.");
  }
  return {
    ciphertext: Buffer.from(current.data.ciphertext, "base64"),
    context,
    sealed: current.data.sealed,
  };
}

/** Strictly typed BYO credential handoff payload (`api-key` or `bedrock-sts`). */
export const byoHandoffPayloadSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("api-key"),
      auth: z.literal("api-key"),
      value: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("bedrock-sts"),
      auth: z.literal("bedrock"),
      accessKeyId: z.string().min(1),
      secretAccessKey: z.string().min(1),
      sessionToken: z.string().min(1),
      region: z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-\d+$/),
    })
    .strict(),
]);

export type ByoHandoffPayload = z.infer<typeof byoHandoffPayloadSchema>;

/** Serializes a validated BYO handoff payload for AES-GCM sealing. */
export function byoHandoffPayload(payload: ByoHandoffPayload): string {
  return JSON.stringify(byoHandoffPayloadSchema.parse(payload));
}

/** Parses an opened BYO handoff payload without quoting secrets in errors. */
export function parseByoHandoffPayload(text: string): ByoHandoffPayload {
  try {
    return byoHandoffPayloadSchema.parse(JSON.parse(text));
  } catch {
    throw new Error("The BYO credential handoff's contents aren't a BYO credential.");
  }
}
