import { createHmac } from "node:crypto";
import {
  MAX_PERSON_CREDENTIAL_BYTES,
  isClaudeOauthToken,
  type AuthMethod,
  type Harness,
} from "@lgtmoose/config";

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

/**
 * Which credential a person stores, and for what: one personal provider (`credentials:
 * "personal"` in lgtmoose.config.ts), its harness, and the auth method they chose among the
 * provider's `authMethods`.
 */
export interface PersonCredential {
  providerId: string;
  harness: Harness;
  auth: AuthMethod;
}

/**
 * The auth methods a person may store for each harness: their own plan's sign-in or token, or
 * their own API key. Bedrock, Vertex and a Grok Build service account are the deployment's own
 * accounts, never a person's.
 */
export const PERSONAL_AUTH: Readonly<Record<Harness, readonly AuthMethod[]>> = {
  "claude-code": ["oauth-token", "api-key"],
  codex: ["chatgpt-login", "access-token", "api-key"],
  "grok-build": ["api-key"],
  "agent-sdk": ["api-key"],
};

/** The largest value a person may store; a Codex `auth.json` is a few KB. */
const MAX_VALUE_BYTES = MAX_PERSON_CREDENTIAL_BYTES;

/** One value on one line, without spaces, or why not. */
function oneValue(value: string, what: string): true | string {
  if (value === "") return `Paste the ${what}, or press Ctrl+C to stop.`;
  if (/\s/.test(value)) return `That has spaces or line breaks in it. Paste just the ${what}.`;
  return true;
}

/** A Codex ChatGPT sign-in's `auth.json`, or why not. Never quotes it. */
function checkAuthJson(value: string): true | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return "That isn't an auth.json from codex login: it isn't JSON.";
  }
  const tokens = (parsed as { tokens?: Record<string, unknown> } | null)?.tokens;
  const has = (key: string) => {
    const field = tokens?.[key];
    return typeof field === "string" && field.trim() !== "";
  };
  if (!has("refresh_token") || !has("access_token")) {
    return "That isn't a ChatGPT sign-in's auth.json: it has no tokens.refresh_token or access_token.";
  }
  // Refreshed tokens are stored back only for the same account (the broker's rule), so a sign-in
  // without one would stop working at its first refresh.
  if (!has("account_id")) {
    return "That auth.json has no tokens.account_id, so its refreshed tokens couldn't be kept. Sign in again with codex login.";
  }
  return true;
}

/**
 * Why `value` can't be stored as a person's credential for `harness` with `auth`, or true when it
 * can. The value is trimmed first, as it's stored. Never quotes the value.
 */
export function checkPersonCredential(
  harness: Harness,
  auth: AuthMethod,
  value: string,
): true | string {
  if (!PERSONAL_AUTH[harness].includes(auth)) {
    return `${harness} with ${auth} can't be a person's own credential.`;
  }
  const trimmed = value.trim();
  if (Buffer.byteLength(trimmed) > MAX_VALUE_BYTES) return "That's too long to be a credential.";
  if (harness === "claude-code" && auth === "oauth-token") return checkPersonToken(trimmed);
  if (auth === "chatgpt-login") {
    if (trimmed === "") return "Paste the auth.json, or press Ctrl+C to stop.";
    return checkAuthJson(trimmed);
  }
  if ((harness === "claude-code" || harness === "agent-sdk") && auth === "api-key") {
    const plain = oneValue(trimmed, "key");
    if (plain !== true) return plain;
    if (isClaudeOauthToken(trimmed)) {
      return "That's a Claude Code OAuth token, not an Anthropic API key (sk-ant-api…).";
    }
    return trimmed.startsWith("sk-ant-api")
      ? true
      : "That doesn't look like an Anthropic API key (sk-ant-api…).";
  }
  if (harness === "codex" && auth === "api-key") {
    const plain = oneValue(trimmed, "key");
    if (plain !== true) return plain;
    if (trimmed.startsWith("sk-ant-")) return "That's an Anthropic key, not an OpenAI API key.";
    return trimmed.startsWith("sk-") ? true : "That doesn't look like an OpenAI API key (sk-…).";
  }
  if (harness === "codex" && auth === "access-token") {
    const plain = oneValue(trimmed, "token");
    if (plain !== true) return plain;
    if (trimmed.startsWith("{")) return "That's an auth.json, not a Codex access token.";
    if (trimmed.startsWith("sk-")) return "That's an API key, not a Codex access token.";
    return true;
  }
  // A Grok Build user API key: no known prefix to check.
  return oneValue(trimmed, "key");
}

/** The value as it's stored: trimmed, and checked (`checkPersonCredential`). */
export function normalizePersonCredential(
  harness: Harness,
  auth: AuthMethod,
  value: string,
): string {
  const check = checkPersonCredential(harness, auth, value);
  if (check !== true) throw new PersonTokenError(check);
  return value.trim();
}
