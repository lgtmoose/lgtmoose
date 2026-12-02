import { createHmac } from "node:crypto";
import { isClaudeOauthToken } from "@lgtmoose/config";

/**
 * A short fingerprint of a token, for the secret `secretName`: the first 12 hex characters (48
 * bits) of an HMAC-SHA256 of the token keyed with the secret's name. It tells whether the same
 * token is stored again under that secret. Keyed per secret, the same token under two secrets
 * gives two unrelated fingerprints. It can't give the token back: a setup-token token has far
 * more randomness than 48 bits could narrow down. Someone holding a candidate token can confirm
 * it's the one stored under that secret.
 */
export function personTokenFingerprint(token: string, secretName: string): string {
  return createHmac("sha256", secretName).update(token, "utf8").digest("hex").slice(0, 12);
}

/** A person's token was refused before anything was stored. The message never quotes it. */
export class PersonTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonTokenError";
  }
}

/**
 * Why a pasted value can't be stored as a person's own token, or true when it can: a Claude
 * Code OAuth token from `claude setup-token` (`sk-ant-oat…`), on one line. The value is trimmed
 * first, as it's stored. Never quotes the value.
 */
export function checkPersonToken(value: string): true | string {
  const token = value.trim();
  if (token === "") return "Paste the token, or press Ctrl+C to stop.";
  if (/\s/.test(token)) return "That has spaces or line breaks in it. Paste just the token.";
  if (token.startsWith("sk-ant-api")) {
    return "That's an Anthropic API key, not a token from claude setup-token (sk-ant-oat…).";
  }
  if (!isClaudeOauthToken(token)) {
    return "That doesn't look like a token from claude setup-token (sk-ant-oat…).";
  }
  return true;
}

/** The token as it's stored: trimmed, and checked (`checkPersonToken`). */
export function normalizePersonToken(value: string): string {
  const check = checkPersonToken(value);
  if (check !== true) throw new PersonTokenError(check);
  return value.trim();
}
