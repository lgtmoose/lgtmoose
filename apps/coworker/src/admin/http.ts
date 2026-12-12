import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

// Copied from the reviewer's dashboard (`apps/control/src/dashboard-http.ts`), so a change there
// doesn't change the coworker.

/**
 * The admin session cookie. `__Host-` makes browsers refuse it unless it's Secure, has Path=/ and
 * no Domain, so only the coworker's own origin ever gets it.
 */
export const SESSION_COOKIE = "__Host-coworker_session";
/**
 * The start of a sign-in cookie's name. Each sign-in keeps its state and nonce, between leaving
 * for Slack and coming back, in its own cookie (`signInCookieName`).
 */
export const SIGN_IN_COOKIE = "__Host-coworker_signin";

/**
 * The cookie for the sign-in with this state: one per sign-in, so a second tab doesn't replace the
 * first one's (NIC-1652). The name carries a short hash of the state, which Slack sends back.
 */
export function signInCookieName(state: string): string {
  return `${SIGN_IN_COOKIE}_${createHash("sha256").update(state).digest("hex").slice(0, 16)}`;
}

/**
 * A cookie the page's scripts can't read (HttpOnly) and other sites' requests don't carry
 * (SameSite=Lax: sent on top-level navigation back from Slack, never on a cross-site POST).
 */
export function setCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCookie(name: string): string {
  return setCookie(name, "", 0);
}

/** Cookies from the event's `cookies` (HTTP API) or a `cookie` header. The first of a name wins. */
export function parseCookies(values: readonly string[]): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const value of values) {
    for (const part of value.split(";")) {
      const at = part.indexOf("=");
      if (at < 0) continue;
      const name = part.slice(0, at).trim();
      if (name === "" || Object.hasOwn(cookies, name)) continue;
      cookies[name] = part.slice(at + 1).trim();
    }
  }
  return cookies;
}

/** A random token: 32 bytes, base64url. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/**
 * The key that signs the admin cookies, derived from the Slack app's client secret, so the chat
 * secret needs no other field. A new client secret ends every session.
 */
export function cookieKey(clientSecret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", clientSecret, "", "lgtmoose coworker admin cookies", 32));
}

/** `payload.signature`, both base64url: tamper-evident, not secret. */
export function sign(key: Buffer, value: unknown): string {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  const signature = createHmac("sha256", key).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

/** The value `sign` signed with `key`, or undefined if it was changed or isn't one. */
export function verify(key: Buffer, signed: string | undefined): unknown {
  if (signed === undefined) return undefined;
  const dot = signed.indexOf(".");
  if (dot <= 0) return undefined;
  const payload = signed.slice(0, dot);
  const given = Buffer.from(signed.slice(dot + 1), "base64url");
  const expected = createHmac("sha256", key).update(payload).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** Whether two strings are equal, in time that doesn't depend on where they differ. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Text for an HTML page, with `& < > " '` escaped. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
