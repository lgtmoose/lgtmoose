import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** What one person's sign-in to one source holds. */
export interface Grant {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  /** ISO-8601, when the access token expires, if the server said. */
  readonly expiresAt?: string | undefined;
}

/** The grant key's length: AES-256. */
export const GRANT_KEY_BYTES = 32;

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Binds a sealed grant to its person and source, so a row copied to another person or source
 * fails to open.
 */
function boundTo(personId: string, source: string): Buffer {
  return Buffer.from(`${personId}\n${source}`, "utf8");
}

function checkKey(key: Buffer): void {
  if (key.length !== GRANT_KEY_BYTES) {
    throw new RangeError(`The grant key must be ${GRANT_KEY_BYTES} bytes.`);
  }
}

/**
 * Seals a grant with AES-256-GCM, bound to the person and the source. The result is a version
 * byte, the IV, the tag and the ciphertext.
 */
export function sealGrant(key: Buffer, personId: string, source: string, grant: Grant): Buffer {
  checkKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(boundTo(personId, source));
  const body = Buffer.concat([cipher.update(JSON.stringify(grant), "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

/**
 * Opens a sealed grant. Undefined when it doesn't open: another key, another person or source, a
 * changed byte, or a version this code doesn't know.
 */
export function openGrant(
  key: Buffer,
  personId: string,
  source: string,
  sealed: Buffer,
): Grant | undefined {
  checkKey(key);
  if (sealed.length < 1 + IV_BYTES + TAG_BYTES || sealed[0] !== VERSION) return undefined;
  const iv = sealed.subarray(1, 1 + IV_BYTES);
  const tag = sealed.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
  const body = sealed.subarray(1 + IV_BYTES + TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(boundTo(personId, source));
    decipher.setAuthTag(tag);
    const text = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
    return asGrant(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function asGrant(value: unknown): Grant | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { accessToken, refreshToken, expiresAt } = value as Record<string, unknown>;
  if (typeof accessToken !== "string" || accessToken === "") return undefined;
  return {
    accessToken,
    ...(typeof refreshToken === "string" ? { refreshToken } : {}),
    ...(typeof expiresAt === "string" ? { expiresAt } : {}),
  };
}
