import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import { assertRunId } from "./workflow.js";

/**
 * The one-time handoff of a PR author's own token to the one sandbox task that reviews a batch
 * on it (NIC-1230). The credential broker reads the person's secret when it takes the lease and
 * seals it. The sealed object goes to `handoffKey(runId, index)`, which the sandbox reads through
 * a presigned GET and deletes at once through a presigned DELETE (both in its `urls.json`). The
 * broker deletes the object when the lease is given back or taken over, and the bucket expires
 * the prefix after a day.
 *
 * Two ways to seal it:
 *
 * - **On AWS, with KMS** (`kmsHandoffBody`): the broker encrypts the token with a key only it may
 *   encrypt with and only the personal sandbox task role may decrypt with, under the encryption
 *   context `{ run, batch, person }`. No key travels anywhere: the object and its URL are useless
 *   without that task role, and a ciphertext moved to another batch doesn't decrypt.
 * - **Under docker compose, with AES-256-GCM** (`sealHandoff`): a fresh key for the lease, which
 *   the runner gives the container. The run and batch are the associated data.
 */

/** Where handoffs live: outside `runs/`, so only the broker and the presigned URLs reach them. */
export const HANDOFF_PREFIX = "credentials/handoffs/";

/**
 * Where the credential broker keeps a person's leases and cooldown: apart from the providers'
 * (`LEASE_PREFIX` in @lgtmoose/control), so no provider id can name one. Here, beside the
 * handoffs, so the infrastructure grants and expires exactly what the broker writes.
 */
export const PERSON_LEASE_PREFIX = "credentials/person-leases/";

/** The S3 key of one batch's handoff. */
export function handoffKey(runId: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`Not a batch index: ${index}`);
  return `${HANDOFF_PREFIX}${assertRunId(runId)}/${index}.json`;
}

const sealedSchema = z
  .object({
    version: z.literal(1),
    iv: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
    tag: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    data: z.string().regex(/^[A-Za-z0-9_-]{1,4096}$/),
  })
  .strict();

const KEY = /^[A-Za-z0-9_-]{43}$/;

function associated(runId: string, index: number): Buffer {
  return Buffer.from(`lgtmoose-handoff:${assertRunId(runId)}:${index}`, "utf8");
}

/** A fresh key for one lease, as base64url (32 bytes). */
export function newHandoffKey(): string {
  return randomBytes(32).toString("base64url");
}

/** Seals `secret` for one batch with `key`: the handoff object's body. */
export function sealHandoff(
  secret: string,
  key: string,
  batch: { runId: string; index: number },
): string {
  if (!KEY.test(key)) throw new Error("Not a handoff key.");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "base64url"), iv);
  cipher.setAAD(associated(batch.runId, batch.index));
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
export function openHandoff(
  body: string,
  key: string,
  batch: { runId: string; index: number },
): string {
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
    decipher.setAAD(associated(batch.runId, batch.index));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(sealed.data, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("The credential handoff doesn't open with this task's key, or was altered.");
  }
}

/** The KMS encryption context of one batch's handoff: names the run, the batch and the person. */
export interface HandoffContext {
  run: string;
  batch: string;
  person: string;
}

/** The encryption context for a batch's handoff, as both the broker and the sandbox build it. */
export function handoffContext(runId: string, index: number, userId: number): HandoffContext {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error(`Not a batch index: ${index}`);
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error(`Not a user ID: ${userId}`);
  return { run: assertRunId(runId), batch: String(index), person: String(userId) };
}

const kmsSealedSchema = z
  .object({
    version: z.literal(2),
    context: z
      .object({
        run: z.string(),
        batch: z.string().regex(/^\d{1,6}$/),
        person: z.string().regex(/^\d{1,16}$/),
      })
      .strict(),
    ciphertext: z.string().regex(/^[A-Za-z0-9+/]{1,8192}={0,2}$/),
  })
  .strict();

/** A KMS-sealed handoff's body: the ciphertext, and the context it decrypts under. Not secret. */
export function kmsHandoffBody(ciphertext: Uint8Array, context: HandoffContext): string {
  return JSON.stringify({
    version: 2,
    context,
    ciphertext: Buffer.from(ciphertext).toString("base64"),
  });
}

/**
 * Reads a KMS-sealed handoff for one batch: the ciphertext and its context, which must name this
 * run and batch (the sandbox never decrypts another batch's). Throws without quoting the body.
 */
export function parseKmsHandoff(
  body: string,
  batch: { runId: string; index: number },
): { ciphertext: Uint8Array; context: HandoffContext } {
  let sealed: z.infer<typeof kmsSealedSchema>;
  try {
    sealed = kmsSealedSchema.parse(JSON.parse(body));
  } catch {
    throw new Error("The credential handoff isn't a KMS-sealed handoff.");
  }
  if (sealed.context.run !== batch.runId || sealed.context.batch !== String(batch.index)) {
    throw new Error("The credential handoff is for another batch.");
  }
  return { ciphertext: Buffer.from(sealed.ciphertext, "base64"), context: sealed.context };
}
