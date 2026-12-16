import { hkdfSync } from "node:crypto";

import { GRANT_KEY_BYTES } from "./seal.js";

/** The shortest grant key secret taken: the stack generates 64 letters and digits. */
export const MIN_GRANT_SECRET_CHARS = 32;

/**
 * The key that seals people's grants (NIC-1871), derived from the grant key secret the stack
 * generates (`GrantKeySecret`). A new secret value makes every stored grant fail to open, so each
 * person connects again.
 */
export function grantKeyFrom(secret: string): Buffer {
  if (secret.length < MIN_GRANT_SECRET_CHARS) {
    throw new Error("the coworker's grant key secret is too short");
  }
  return Buffer.from(hkdfSync("sha256", secret, "", "lgtmoose coworker grants", GRANT_KEY_BYTES));
}
