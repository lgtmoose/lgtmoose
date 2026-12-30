/**
 * Why a credential sits out for a while: a rate limit, a used-up plan, or a rejected credential.
 * The credential broker cools a PR author's own credential down for these (NIC-1230), and so does
 * `FallbackHarness` (`@lgtmoose/harness`) a provider, but only tests use that one: in a review, no
 * cooldown is stored for a self-hosted deployment's shared providers. Kept here, with no runtime
 * of its own, so both use the same numbers without the broker depending on the harness.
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
 * A person's Claude credential that hit its plan limit sits out until the reset its message
 * states, when it states one Claude Code's way, plus this margin, so it's tried just after the
 * reset rather than just before (NIC-1471).
 */
export const PLAN_RESET_MARGIN_MS = 2 * 60_000;

/** The longest a stated reset keeps a credential out: a weekly limit's week. */
export const MAX_PLAN_LIMIT_COOLDOWN_MS = 7 * 24 * 60 * 60_000;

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
 * batches run in an inline map, so their events count against it: what the batches spend on
 * personal credentials is bounded below (`personalBatchPlan`).
 */
export const EXECUTION_HISTORY_LIMIT = 25_000;

/**
 * The events a run's batches may spend on personal credentials between them, waiting or not: a
 * little over half the history, leaving the rest for prepare, the shared providers, verify and
 * post.
 */
export const PERSON_EVENT_BUDGET = 15_000;

/** How often a failed sandbox task is started (the first time included). */
export const SANDBOX_TRIES = 3;

/**
 * How long a harness may take to set up a run (its temporary home, and for grok-build the copy
 * of the checkout) before the run's time limit starts. A sandbox's outer limits (its task
 * timeout, presigned URLs, credential leases) allow for this on top of the batch's time limit.
 */
export const HARNESS_SETUP_TIMEOUT_MS = 5 * 60_000;

/**
 * At most how many events one personal provider's attempt makes: the steps around it, its lease
 * waiting for a slot (every retry), presign, the sandbox task (every retry) and release.
 * infra/cdk's tests check it against the state machine's longest such path.
 */
export const PERSON_ATTEMPT_EVENTS = 100;

/**
 * At most how many events a round's own steps make: its start, the broker's wait check (every
 * retry), the wait, and the count.
 */
export const PERSON_ROUND_EVENTS = 40;

/** At most how many events one batch makes trying each of `providers` personal credentials once. */
export function personChainEvents(providers: number): number {
  return providers * PERSON_ATTEMPT_EVENTS;
}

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
 * Of a run's `batches` with a personal chain of `providers`, how many keep it (`personal`) and
 * how many of those may wait when limited (`waiting`), so their events stay within `budget`
 * (`PERSON_EVENT_BUDGET` unless given). Every batch that can gets a personal chain first; what's left of the
 * budget lets some of them wait. The rest use the shared providers alone, or, when the access
 * policy keeps them off those, end waiting on the author (`capPersonalBatches`). `events` is the most
 * the plan's chains make. A run's review and verifier batches share one budget: prepare plans the
 * review batches out of `PERSON_EVENT_BUDGET` and the verifier's out of what's left. Prepare
 * decides, so AWS and docker compose agree.
 */
export function personalBatchPlan(
  providers: number,
  batches: number,
  budget: number = PERSON_EVENT_BUDGET,
): { personal: number; waiting: number; events: number } {
  if (providers <= 0 || batches <= 0 || budget <= 0) return { personal: 0, waiting: 0, events: 0 };
  const chain = personChainEvents(providers);
  const extra = personWaitEvents(providers) - chain;
  const personal = Math.min(batches, Math.floor(budget / chain));
  const left = budget - personal * chain;
  const waiting = Math.min(personal, Math.floor(left / extra));
  return { personal, waiting, events: personal * chain + waiting * extra };
}

/** Whether a failure kind is one a credential cools down for. */
export function isCooldownReason(kind: string): kind is CooldownReason {
  return (COOLDOWN_REASONS as readonly string[]).includes(kind);
}
