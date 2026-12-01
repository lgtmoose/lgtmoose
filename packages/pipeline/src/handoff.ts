import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import { assertRunId } from "./workflow.js";

/**
 * The one-time handoff of a PR author's own token to the one sandbox task that reviews a batch
 * on it (NIC-1230). The credential broker reads the person's secret when it takes the lease and
 * seals it here with a fresh AES-256-GCM key for that lease alone. The sealed object goes to
 * `handoffKey(runId, index)`, which the sandbox reads through a presigned GET and deletes at
 * once through a presigned DELETE (both in its `urls.json`); the key goes to the task in its
 * RunTask overrides. Neither holds the token: the object is ciphertext to whoever can read the
 * bucket, and the key opens nothing once the object is gone. The broker deletes the object when
 * the lease is given back or taken over, and the bucket expires the prefix after a day.
 *
 * The run and batch are the cipher's associated data, so an object can't be moved to another
 * batch's key and still open.
 */

/** Where handoffs live: outside `runs/`, so only the broker and the presigned URLs reach them. */
export const HANDOFF_PREFIX = "credentials/handoffs/";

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
