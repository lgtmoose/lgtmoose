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

/**
 * When every personal credential a PR author has is limited and the batch waits for them
 * (`access.whenLimited` of `next-personal` or `wait`): how long it waits between rounds, and how
 * many rounds it tries, the last one included, before the batch ends unreviewed (its author's
 * credentials or nothing). Sized so the wait
 * outlasts the longest default cooldown for a limit (a used-up plan's hour), with a round to spare:
 * a credential the broker still reads as limited gets at least one try once its cooldown ends.
 * The state machine and the docker compose runner both use these.
 */
export const PERSON_LIMITED_WAIT_MS = 5 * 60_000;
export const PERSON_LIMITED_ROUNDS =
  Math.ceil(
    Math.max(DEFAULT_COOLDOWN_MS.rate_limit, DEFAULT_COOLDOWN_MS.plan_limit) /
      PERSON_LIMITED_WAIT_MS,
  ) + 2;

/** Whether a failure kind is one a credential cools down for. */
export function isCooldownReason(kind: string): kind is CooldownReason {
  return (COOLDOWN_REASONS as readonly string[]).includes(kind);
}
