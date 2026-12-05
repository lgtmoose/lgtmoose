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

/**
 * Step Functions keeps at most this many events in one execution's history. The review's
 * batches run in an inline map, so their events count against it: the personal wait loop is
 * bounded below (`maxWaitingBatches`).
 */
export const EXECUTION_HISTORY_LIMIT = 25_000;

/**
 * The events the batches that wait on personal credentials may use between them: a little over
 * half the history, leaving the rest for prepare, the batches that don't wait, the shared
 * providers, verify and post.
 */
export const PERSON_WAIT_EVENT_BUDGET = 15_000;

/** How often a failed sandbox task is started (the first time included). */
export const SANDBOX_TRIES = 3;

/**
 * At most how many events one personal provider's attempt makes in a round that goes on waiting:
 * the steps around it, its lease waiting for a slot (every retry), presign, the sandbox task and
 * release. infra/cdk's tests check it against the state machine's longest such path.
 */
export const PERSON_ATTEMPT_EVENTS = 100;

/** At most how many events a round's own steps make: its start, the wait, and the count. */
export const PERSON_ROUND_EVENTS = 12;

/**
 * At most how many events one batch makes waiting on `providers` personal credentials: every
 * round tries each, and a sandbox that fails is started again (`SANDBOX_TRIES`), which ends the
 * wait, so once per provider.
 */
export function personWaitEvents(providers: number, rounds = PERSON_LIMITED_ROUNDS): number {
  return (
    rounds * (providers * PERSON_ATTEMPT_EVENTS + PERSON_ROUND_EVENTS) +
    providers * PERSON_ATTEMPT_EVENTS * (SANDBOX_TRIES - 1)
  );
}

/**
 * How many of a run's batches may wait on personal credentials (`waitWhenLimited`) without their
 * events passing `PERSON_WAIT_EVENT_BUDGET`; at least one. The rest try each personal credential
 * once, then the shared providers. Prepare decides, so AWS and docker compose agree.
 */
export function maxWaitingBatches(providers: number): number {
  if (providers <= 0) return 0;
  return Math.max(1, Math.floor(PERSON_WAIT_EVENT_BUDGET / personWaitEvents(providers)));
}

/** Whether a failure kind is one a credential cools down for. */
export function isCooldownReason(kind: string): kind is CooldownReason {
  return (COOLDOWN_REASONS as readonly string[]).includes(kind);
}
