import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** What one person's sign-in to one source holds. */
export interface Grant {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  /** ISO-8601, when the access token expires, if the server said. */
  readonly expiresAt?: string | undefined;
  /**
   * The registration it was made with (NIC-2088): its client id, at this authorization server.
   * Undefined for a grant stored before it was kept. `resource` is the one it was asked for with
   * (NIC-2282), sent again on refresh.
   */
  readonly client?:
    | { readonly id: string; readonly server: string; readonly resource?: string | undefined }
    | undefined;
}

/** The grant key's length: AES-256. */
export const GRANT_KEY_BYTES = 32;

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The bytes a sealed value is bound to: a row moved to another binding fails to open. */
function bindingBytes(binding: string): Buffer {
  return Buffer.from(binding, "utf8");
}

/**
 * What a person's grant for a source is bound to: the person, the source's name and its MCP
 * server's URL, so a grant for one server never opens for a source pointed at another. A person
 * id is a uuid, so never `client`.
 */
function grantBinding(personId: string, source: string, serverUrl: string): string {
  return `${personId}\n${source}\n${serverUrl}`;
}

function checkKey(key: Buffer): void {
  if (key.length !== GRANT_KEY_BYTES) {
    throw new RangeError(`The grant key must be ${GRANT_KEY_BYTES} bytes.`);
  }
}

/**
 * Seals a JSON value with AES-256-GCM, bound to `binding`. The result is a version byte, the IV,
 * the tag and the ciphertext.
 */
export function sealValue(key: Buffer, binding: string, value: unknown): Buffer {
  checkKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(bindingBytes(binding));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
}

/**
 * Opens a sealed value. Undefined when it doesn't open: another key, another binding, a changed
 * byte, or a version this code doesn't know.
 */
export function openValue(key: Buffer, binding: string, sealed: Buffer): unknown {
  checkKey(key);
  if (sealed.length < 1 + IV_BYTES + TAG_BYTES || sealed[0] !== VERSION) return undefined;
  const iv = sealed.subarray(1, 1 + IV_BYTES);
  const tag = sealed.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
  const body = sealed.subarray(1 + IV_BYTES + TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(bindingBytes(binding));
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"));
  } catch {
    return undefined;
  }
}

/** Seals a grant, bound to the person, the source and the source's server URL. */
export function sealGrant(
  key: Buffer,
  personId: string,
  source: string,
  serverUrl: string,
  grant: Grant,
): Buffer {
  return sealValue(key, grantBinding(personId, source, serverUrl), grant);
}

/**
 * Opens a sealed grant. Undefined when it doesn't open (`openValue`) or isn't a grant.
 */
export function openGrant(
  key: Buffer,
  personId: string,
  source: string,
  serverUrl: string,
  sealed: Buffer,
): Grant | undefined {
  return asGrant(openValue(key, grantBinding(personId, source, serverUrl), sealed));
}

function asGrant(value: unknown): Grant | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { accessToken, refreshToken, expiresAt, client } = value as Record<string, unknown>;
  if (typeof accessToken !== "string" || accessToken === "") return undefined;
  return {
    accessToken,
    ...(typeof refreshToken === "string" ? { refreshToken } : {}),
    ...(typeof expiresAt === "string" ? { expiresAt } : {}),
    ...(client === undefined ? {} : { client: client as NonNullable<Grant["client"]> }),
  };
}
