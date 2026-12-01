/**
 * Why a credential sits out for a while: a rate limit, a used-up plan, or a rejected credential.
 * The fallback chain (`@lgtmoose/harness`) cools a provider down for these, and the credential
 * broker a PR author's own token (NIC-1230). Kept here, with no runtime of its own, so both use
 * the same numbers without the broker depending on the harness.
 */
export const COOLDOWN_REASONS = ["rate_limit", "plan_limit", "auth"] as const;

export type CooldownReason = (typeof COOLDOWN_REASONS)[number];

/**
 * Defaults when the CLI gives no reset time: a minute for a rate limit, an hour for a used-up
 * plan (they reset on the plan's own schedule, often hours away), ten minutes for a rejected
 * credential (it won't fix itself, but the broker may replace it).
 */
export const DEFAULT_COOLDOWN_MS: Readonly<Record<CooldownReason, number>> = {
  rate_limit: 60_000,
  plan_limit: 60 * 60_000,
  auth: 10 * 60_000,
};

/** Whether a failure kind is one a credential cools down for. */
export function isCooldownReason(kind: string): kind is CooldownReason {
  return (COOLDOWN_REASONS as readonly string[]).includes(kind);
}
