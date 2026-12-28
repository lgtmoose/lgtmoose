import { createHmac, timingSafeEqual } from "node:crypto";

/** Slack's limit: a request signed more than five minutes from now is refused, so it can't be replayed. */
export const MAX_SKEW_SECONDS = 300;

export interface SignedRequest {
  /** The `X-Slack-Request-Timestamp` header: Unix seconds. */
  readonly timestamp: string | undefined;
  /** The `X-Slack-Signature` header: `v0=` and a hex HMAC. */
  readonly signature: string | undefined;
  /** The body exactly as received. Parsing it first would change the bytes that were signed. */
  readonly rawBody: string;
  /** The `X-Slack-Retry-Num` header, on an event Slack sends again: "1" to "3". */
  readonly retry?: string | undefined;
}

export type VerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "missing-headers" | "stale" | "bad-signature" };

/** The least time between two log lines about refused requests of one kind: anyone can send one. */
const REFUSAL_LOG_MS = 60_000;
/** When each kind was last logged, so a stranger's old timestamp can't hide a wrong secret. */
const refusalLoggedAt = new Map<string, number>();

/**
 * Logs a refused request, at most once a minute for each `kind`. Callers keep the number of kinds
 * small, and put nothing from the request in `detail`.
 */
export function logRefusal(
  kind: string,
  now: Date,
  line: string,
  detail: Readonly<Record<string, string | number>>,
): void {
  if (Math.abs(now.getTime() - (refusalLoggedAt.get(kind) ?? -Infinity)) < REFUSAL_LOG_MS) return;
  refusalLoggedAt.set(kind, now.getTime());
  console.warn(line, detail);
}

/**
 * Whether Slack signed the request (`verifySlackRequest`). A refused request that carries a
 * signature is logged with the reason, at most once a minute for each reason: `bad-signature` when the signing
 * secret isn't the app's, `stale` when this machine's clock is wrong (NIC-2514). Nothing from the
 * request is logged. One with no signature isn't from Slack, and isn't logged.
 */
export function signedBySlack(request: SignedRequest, signingSecret: string, now: Date): boolean {
  const result = verifySlackRequest(request, signingSecret, now);
  if (result.ok) return true;
  if (result.reason !== "missing-headers") {
    logRefusal(result.reason, now, "coworker: refused a request with a Slack signature", {
      reason: result.reason,
    });
  }
  return false;
}

/**
 * Checks that Slack signed the request with the app's signing secret, as Slack's "verifying
 * requests" guide describes: `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<body>`.
 */
export function verifySlackRequest(
  request: SignedRequest,
  signingSecret: string,
  now: Date,
): VerifyResult {
  // With an empty secret anyone could sign a request, so a missing secret is a deploy error.
  if (signingSecret === "") {
    throw new Error("The Slack signing secret is empty.");
  }
  const { timestamp, signature, rawBody } = request;
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) {
    return { ok: false, reason: "missing-headers" };
  }
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) {
    return { ok: false, reason: "stale" };
  }
  const expected = Buffer.from(
    `v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`,
  );
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "bad-signature" };
  }
  return { ok: true };
}
