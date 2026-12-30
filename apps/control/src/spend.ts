import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_TIER_PRICES,
  FIRST_REVIEW_BATCH_TOKENS,
  LEGACY_PERSONAL_PROVIDER_ID,
  applyRuntimeSettingsTo,
  budgetsSchema,
  effectiveCaps,
  estimateCost,
  repoBudgetsSchema,
  tierPrices,
  type Budgets,
  type RepoConfig,
  type RuntimeProvider,
  type SpendCaps,
  type Tier,
  type TierPrice,
} from "@lgtmoose/config";
import {
  MAX_ATTEMPT_POSITION,
  batchOutputSchema,
  onOwnKey,
  outputAttempt,
  outputOnOwnKey,
  paidByPerson,
  readAttempts,
  replacedAttempts,
  runKeys,
  type BatchAttempt,
  type BatchOutput,
  type ReportedUsage,
} from "@lgtmoose/pipeline";
import type { SettleFacts, TenantBudgetBounds } from "@lgtmoose/db";
import { z } from "zod";
import type { ArtifactStore, ControlDeps } from "./ports.js";
import type { RunManifest } from "./prepare.js";

/**
 * Spend caps (NIC-1079). The prepare step reads what's been spent, keeps the batches that fit
 * under every cap that applies, and reserves their estimated cost in the spend ledger in one
 * locked transaction. Batches that don't fit aren't dispatched: the review is posted incomplete,
 * with a summary saying which cap and when it resets. Post settles the run at what its batches
 * reported, and raises an alert as a monthly cap passes 50%, 80% and 100%.
 *
 * Caps are checked before any model call, never during one: a batch already running finishes.
 * Costs are estimates (see `batchEstimate`), so a run can end past a cap, by the difference
 * between its estimate and what it used.
 *
 * The ledger is locked and read per tenant. The deployment's monthly cap also counts what the
 * other tenants spent (`otherTenantsUsd`), read just before the lock, so runs of different
 * tenants prepared at the same moment can pass it by what they reserved (NIC-2435). It leaves out
 * what ran on a tenant's own key, once the run settles (NIC-2447); every other cap counts it.
 */

export type CapKind =
  "pr_runs" | "pr_cost" | "repo_monthly" | "monthly" | "tenant_daily" | "tenant_monthly";

/** Per-tenant daily & monthly caps (`NIC-1552`), and its monthly cap per repository (NIC-2420). */
export interface TenantBudgetCaps {
  dailyUsd?: number | undefined;
  monthlyUsd?: number | undefined;
  perRepoMonthlyUsd?: number | undefined;
  dailyReviewUnits?: number | undefined;
  monthlyReviewUnits?: number | undefined;
}

/** Combined spend caps checked by `planSpend`. */
export interface SpendPlanCaps extends SpendCaps {
  /** `repoMonthlyUsd` is the tenant's own cap: only its owners can raise it (NIC-2420). */
  repoMonthlyByTenant?: true;
  /** `repoMonthlyUsd` is the repository's own, `budgets.monthly_usd` in its config (NIC-2427). */
  repoMonthlyByRepo?: true;
  tenantDailyUsd?: number | undefined;
  tenantMonthlyUsd?: number | undefined;
  tenantDailyReviewUnits?: number | undefined;
  tenantMonthlyReviewUnits?: number | undefined;
}

/** What's been spent, as the ledger has it (`SpendSnapshot` in @lgtmoose/db). */
export interface SpendSnapshot {
  prDayRuns: number;
  prDayUsd: number;
  /** Total model cost spent by this tenant during the current UTC day. */
  dayUsd?: number;
  repoMonthUsd: number;
  /** This tenant's month. The deployment's cap adds `otherTenantsMonthUsd` to it. */
  monthUsd: number;
  /** The part of `monthUsd` on the tenant's own key, which the deployment's cap leaves out. */
  monthOwnKeyUsd?: number;
  averageBatchUsd: number | undefined;
}

/** The spend ledger, in the database. */
export interface SpendStore {
  /** What's spent, without what an earlier try of `runId`, the run being prepared, reserved. */
  snapshot(
    target: { repo: string; prNumber: number },
    now: Date,
    runId: string,
  ): Promise<SpendSnapshot>;
  /**
   * Adds a later reservation onto the run's row, under the same lock (`extend` in
   * @lgtmoose/db). The verifier is planned after the review, so its cost is reserved then.
   */
  extend(
    runId: string,
    target: { repo: string; prNumber: number },
    now: Date,
    decide: (
      snapshot: SpendSnapshot,
      existing:
        | {
            costUsd: number;
            batches: number;
            dispatched: DispatchedBatch[];
            settled: boolean;
            /** UTC day the row was reserved, `YYYY-MM-DD`. */
            day: string;
          }
        | undefined,
    ) =>
      | {
          costUsd: number;
          batches: number;
          dispatched?: readonly DispatchedBatch[];
          /** The run's `settleFactsOf` with these batches: replaces the row's, if it has any. */
          settleFacts?: SettleFacts;
        }
      | undefined,
  ): Promise<{
    /** The run was already settled, so nothing was added. */
    settled: boolean;
    /** The row's batches after this call. Empty when there is no row. */
    dispatched: readonly DispatchedBatch[];
    added?: { costUsd: number; batches: number; dispatched?: readonly DispatchedBatch[] };
  }>;
  /**
   * Reads the snapshot and records `decide`'s reservation, under one lock. The snapshot leaves
   * out the run's own row, which an earlier try of prepare made. The reservation replaces that
   * one, unless a try has finished (`recordFacts`) or the row is settled (NIC-2475).
   */
  reserve<
    T extends
      { costUsd: number; batches: number; dispatched?: readonly DispatchedBatch[] } | undefined,
  >(
    runId: string,
    target: { repo: string; prNumber: number },
    now: Date,
    decide: (snapshot: SpendSnapshot) => T,
  ): Promise<{ snapshot: SpendSnapshot; decision: T }>;
  /** Drops what an earlier try of prepare reserved, as `reserve` replaces it: nothing runs. */
  release(runId: string): Promise<void>;
  /**
   * Keeps on the run's row what the reconciler settles it by (`settleFactsOf`), once prepare has
   * decided which of `dispatched`, the batches it reserved, run. A bootstrap has none. From then
   * on no try replaces the row, so it's prepare's last write: its batches may start. On a row
   * that reserves other batches, it clears the facts if a try had finished (NIC-2472), or else
   * throws: an overlapping try reserved it (NIC-2475).
   */
  recordFacts(
    runId: string,
    dispatched: readonly DispatchedBatch[],
    facts: SettleFacts | undefined,
  ): Promise<void>;
  /**
   * Reserves a verify run's runner compute (NIC-1381) if the repository's month stays within
   * `capUsd` with it, under the same lock (`reserveVerify` in @lgtmoose/db). Only the verify
   * cap counts these rows.
   */
  reserveVerify(
    runId: string,
    target: { repo: string; prNumber: number },
    costUsd: number,
    capUsd: number,
    now: Date,
  ): Promise<{ reserved: boolean; repoMonthUsd: number }>;
  /**
   * Settles the run at `costUsd`, what the caps count. `review` is its review batches' share,
   * which the average a review batch is estimated at is taken from (NIC-1672); without it, the run
   * isn't in the average. `ownKeyUsd` is the part of `costUsd` on the tenant's own key, which the
   * deployment's cap leaves out (NIC-2447).
   */
  settle(
    runId: string,
    costUsd: number,
    review?: { costUsd: number; batches: number },
    ownKeyUsd?: number,
  ): Promise<{ repo: string; month: string; reservedUsd: number; wasSettled: boolean } | undefined>;
  /** Reservations made before `before` that no post settled, oldest first; of `runIds`, if given. */
  unsettled(
    before: Date,
    limit: number,
    runIds?: readonly string[],
  ): Promise<
    {
      runId: string;
      costUsd: number;
      batches: number;
      dispatched: DispatchedBatch[];
      /** As stored, unchecked (`settleFactsSchema`). */
      settleFacts?: unknown;
      /** No try of its prepare step has finished, so nothing of it has started (NIC-2486). */
      preparing?: boolean;
      /** When the row was made. Left out, the run never waits for a record (`UNREAD_WAIT_MS`). */
      reservedAt?: Date;
    }[]
  >;
  markCapped(runId: string, kind: CapKind): Promise<void>;
  lastCapped(
    pullRequestId: string,
    headSha: string,
    exceptRunId: string,
  ): Promise<string | undefined>;
  /** What the deployment paid for every other tenant this month. Never shown to a tenant. */
  otherTenantsMonthUsd(now: Date): Promise<number>;
  /** This month's spend for the ledger's tenant (`ownKeyUsd` of it on its own key) and `repos`. */
  monthTotals(
    repos: readonly string[],
    now: Date,
  ): Promise<{ monthUsd: number; ownKeyUsd?: number; repos: Map<string, number> }>;
}

/**
 * `LGTMOOSE_BUDGETS`: the deploy config's `budgets`, as JSON, set by the Workflow stack and by
 * docker compose. Unset or empty: no caps, default prices. Invalid JSON fails the task at start,
 * rather than running without the caps someone set.
 */
export function readBudgets(env: Readonly<Record<string, string | undefined>>): Budgets {
  const text = env.LGTMOOSE_BUDGETS?.trim() ?? "";
  if (text === "") return budgetsSchema.parse({});
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("LGTMOOSE_BUDGETS isn't valid JSON.");
  }
  const parsed = budgetsSchema.safeParse(value);
  if (!parsed.success) throw new Error(`LGTMOOSE_BUDGETS is invalid: ${parsed.error.message}`);
  return parsed.data;
}

/** What a batch's price comes from (`tierPrices`): the prices set, and each provider's models. */
export interface SpendPrices {
  budgets: Budgets;
  /** The runtime settings' providers, by id. Left out, every batch is at its tier's price. */
  providers?: Readonly<Record<string, RuntimeProvider>>;
  /** Several tenants share the deployment's cap: no model costs less than its tier's price. */
  multiTenant?: boolean;
}

/** The caps in force, and what bounds the tenant's own budget (`budgetsWithOverrides`). */
export interface ResolvedBudgets {
  /** `monthlyUsd` here is the deployment's cap, compared with every tenant's spend. */
  budgets: Budgets;
  /** For `getTenantBudgetConfig`: compared with the tenant's own spend only. */
  tenantBounds: TenantBudgetBounds;
  /** For `tierPrices`. */
  multiTenant: boolean;
}

/**
 * The budgets a task runs with (NIC-1408): the deploy file's (`readBudgets`) with the runtime
 * setting overrides from the database on top, read when the task starts. Invalid overrides fail
 * the task, as an invalid `LGTMOOSE_BUDGETS` does, rather than running without caps an owner set.
 *
 * Overrides are stored per tenant. So with several tenants, one of `monthlyUsd` caps its own
 * tenant's spend, and only the file sets the deployment's cap (NIC-2435). The prices are the
 * file's too, a tenant's stored ones ignored: every tenant's spend counts toward that cap.
 */
export function budgetsWithOverrides(
  file: Budgets,
  overrides: Readonly<Record<string, unknown>>,
  multiTenant: boolean,
): ResolvedBudgets {
  const applied = applyRuntimeSettingsTo(
    { budgets: file },
    Object.fromEntries(Object.entries(overrides).filter(([key]) => key.startsWith("budgets."))),
    { cloud: multiTenant },
  );
  if (!applied.success) throw new Error(`The runtime settings are invalid: ${applied.message}`);
  const { budgets } = applied.config;
  if (!multiTenant) {
    return { budgets, tenantBounds: { monthlyUsd: budgets.monthlyUsd }, multiTenant };
  }
  const overridden = overrides["budgets.monthlyUsd"] !== undefined;
  return {
    budgets: { ...budgets, monthlyUsd: file.monthlyUsd },
    tenantBounds: overridden ? { ownMonthlyUsd: budgets.monthlyUsd } : {},
    multiTenant,
  };
}

/** One batch the run would dispatch, in the order it's kept. */
export interface PlannedBatch {
  index: number;
  kind:
    | "review"
    | "judge"
    | "ticket"
    | "checks"
    | "explain"
    | "bootstrap"
    | "recheck"
    | "verify"
    | "plan"
    | "walkthrough";
  tier: Tier;
}

/** The cap a run ran into, for its summary and the ledger. */
export interface ReachedCap {
  kind: CapKind;
  /** USD, for a cost cap. */
  limitUsd?: number;
  /** Runs, for `pr_runs`. */
  limitRuns?: number;
  /** Review units, for a tenant unit cap. */
  limitReviewUnits?: number;
  /** For `repo_monthly`: the tenant's own cap per repository (NIC-2420). */
  byTenant?: true;
  /** For `repo_monthly`: the repository's own cap, from `.lgtmoose.yaml` (NIC-2427). */
  byRepo?: true;
  resetsAt: Date;
}

export interface SpendPlan {
  /** Indices of the batches that run. */
  keep: Set<number>;
  dropped: PlannedBatch[];
  /** The kept batches' estimated cost: what's reserved. */
  reserveUsd: number;
  /** Set when any batch was dropped. */
  cap?: ReachedCap;
}

/**
 * A batch's estimated cost before it runs: a review batch at the deployment's average review
 * batch, or `FIRST_REVIEW_BATCH_TOKENS` before it has one; any other batch at the default tokens.
 * The average is over review batches only (NIC-1672), so it says nothing about the small fast-tier
 * ones (judge, explain, ticket, plan, walkthrough) or the verifier.
 */
export function batchEstimate(
  batch: Pick<PlannedBatch, "kind" | "tier">,
  prices: Readonly<Record<Tier, TierPrice>>,
  averageBatchUsd: number | undefined,
): number {
  if (batch.kind !== "review") return estimateCost(undefined, prices[batch.tier]);
  return averageBatchUsd ?? estimateCost(FIRST_REVIEW_BATCH_TOKENS, prices[batch.tier]);
}

const DAY_MS = 24 * 3600 * 1000;

export function nextUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + DAY_MS);
}

export function nextUtcMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

export function isTenantBudgetCap(kind: CapKind): kind is "tenant_daily" | "tenant_monthly" {
  return kind === "tenant_daily" || kind === "tenant_monthly";
}

function tenantBudgetCapsFrom(
  tenant: TenantBudgetCaps | undefined,
): Pick<
  SpendPlanCaps,
  "tenantDailyUsd" | "tenantMonthlyUsd" | "tenantDailyReviewUnits" | "tenantMonthlyReviewUnits"
> {
  if (tenant === undefined) return {};
  return {
    ...(tenant.dailyUsd === undefined ? {} : { tenantDailyUsd: tenant.dailyUsd }),
    ...(tenant.monthlyUsd === undefined ? {} : { tenantMonthlyUsd: tenant.monthlyUsd }),
    ...(tenant.dailyReviewUnits === undefined
      ? {}
      : { tenantDailyReviewUnits: tenant.dailyReviewUnits }),
    ...(tenant.monthlyReviewUnits === undefined
      ? {}
      : { tenantMonthlyReviewUnits: tenant.monthlyReviewUnits }),
  };
}

/**
 * The caps a reservation is checked against: the deployment's, the repository's own (`repo`) and
 * the tenant's budgets, when it has any. The per-PR ones apply unless `planSpend` overrides them.
 * The tenant's cap per repository (NIC-2420) takes the place of a higher repository cap, and is
 * handled as one: it stops one repository's reviews, where a tenant's budget stops them all.
 */
export function capsFor(
  budgets: Budgets,
  tenant: TenantBudgetCaps | undefined,
  repo?: RepoConfig["budgets"],
): SpendPlanCaps {
  const caps = { ...effectiveCaps(budgets, repo), ...tenantBudgetCapsFrom(tenant) };
  const perRepo = tenant?.perRepoMonthlyUsd;
  if (perRepo !== undefined && perRepo < (caps.repoMonthlyUsd ?? Infinity)) {
    return { ...caps, repoMonthlyUsd: perRepo, repoMonthlyByTenant: true };
  }
  const own = repo?.monthly_usd;
  if (own === undefined || own >= (budgets.perRepoMonthlyUsd ?? Infinity)) return caps;
  return { ...caps, repoMonthlyByRepo: true };
}

/**
 * The caps `spendAlerts` compares with: `capsFor`, so a tenant's cap per repository counts
 * (NIC-2421). Read it before settling: only the attempt that settles a run alerts. It never
 * throws: when the tenant's budgets can't be read, that's logged and the other caps are used.
 */
export async function alertCaps(
  spend: Pick<NonNullable<ControlDeps["spend"]>, "budgets" | "tenantBudgets">,
  log: (message: string, fields?: Record<string, unknown>) => void,
  repo?: RepoConfig["budgets"],
): Promise<SpendPlanCaps> {
  let tenant: TenantBudgetCaps | undefined;
  try {
    tenant = await spend.tenantBudgets?.();
  } catch (error) {
    log("tenant budgets unread, spend alerts use the other caps", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return capsFor(spend.budgets, tenant, repo);
}

/**
 * What the deployment paid for the other tenants this month (NIC-2435), for its monthly cap: with
 * no such cap it's 0, unread, since it takes a query per tenant. Read it before the ledger's lock.
 */
export async function otherTenantsUsd(
  store: Pick<SpendStore, "otherTenantsMonthUsd">,
  caps: Pick<SpendCaps, "monthlyUsd">,
  now: Date,
): Promise<number> {
  return caps.monthlyUsd === undefined ? 0 : store.otherTenantsMonthUsd(now);
}

/** Checks pre-call tenant daily & monthly review-unit caps when configured. */
export function checkTenantReviewUnitsCap(
  caps: TenantBudgetCaps | undefined,
  usage: { dayReviewUnits: number; monthReviewUnits: number },
  now: Date,
): ReachedCap | undefined {
  if (caps === undefined) return undefined;
  if (caps.dailyReviewUnits !== undefined && usage.dayReviewUnits >= caps.dailyReviewUnits) {
    return {
      kind: "tenant_daily",
      limitReviewUnits: caps.dailyReviewUnits,
      resetsAt: nextUtcDay(now),
    };
  }
  if (caps.monthlyReviewUnits !== undefined && usage.monthReviewUnits >= caps.monthlyReviewUnits) {
    return {
      kind: "tenant_monthly",
      limitReviewUnits: caps.monthlyReviewUnits,
      resetsAt: nextUtcMonth(now),
    };
  }
  return undefined;
}

/**
 * Which of `wanted` fit under the caps, in order, and what they're estimated to cost. With
 * `override` (a person with write access asked for the review), the per-PR caps don't apply;
 * the monthly and tenant-wide ones always do. A batch that doesn't fit is dropped, and so is
 * every one after it of the same kind, so the review batches that run are always the plan's
 * first, riskiest ones.
 */
export function planSpend(input: {
  caps: SpendPlanCaps;
  snapshot: SpendSnapshot;
  /** `otherTenantsUsd`: only the deployment's monthly cap counts it. */
  otherTenantsUsd: number;
  override: boolean;
  wanted: readonly PlannedBatch[];
  prices: Readonly<Record<Tier, TierPrice>>;
  now: Date;
}): SpendPlan {
  const { caps, snapshot, override, wanted, prices, now } = input;
  if (wanted.length === 0) return { keep: new Set(), dropped: [], reserveUsd: 0 };
  const runsCap = override ? undefined : caps.runsPerPrPerDay;
  if (runsCap !== undefined && snapshot.prDayRuns >= runsCap) {
    return {
      keep: new Set(),
      dropped: [...wanted],
      reserveUsd: 0,
      cap: { kind: "pr_runs", limitRuns: runsCap, resetsAt: nextUtcDay(now) },
    };
  }
  const headroom: { cap: ReachedCap; left: number }[] = [];
  if (!override && caps.prCostPerDayUsd !== undefined) {
    headroom.push({
      cap: { kind: "pr_cost", limitUsd: caps.prCostPerDayUsd, resetsAt: nextUtcDay(now) },
      left: caps.prCostPerDayUsd - snapshot.prDayUsd,
    });
  }
  if (caps.tenantDailyUsd !== undefined) {
    headroom.push({
      cap: { kind: "tenant_daily", limitUsd: caps.tenantDailyUsd, resetsAt: nextUtcDay(now) },
      left: caps.tenantDailyUsd - (snapshot.dayUsd ?? 0),
    });
  }
  if (caps.repoMonthlyUsd !== undefined) {
    headroom.push({
      cap: {
        kind: "repo_monthly",
        limitUsd: caps.repoMonthlyUsd,
        ...(caps.repoMonthlyByTenant === true ? { byTenant: true as const } : {}),
        ...(caps.repoMonthlyByRepo === true ? { byRepo: true as const } : {}),
        resetsAt: nextUtcMonth(now),
      },
      left: caps.repoMonthlyUsd - snapshot.repoMonthUsd,
    });
  }
  if (caps.tenantMonthlyUsd !== undefined) {
    headroom.push({
      cap: {
        kind: "tenant_monthly",
        limitUsd: caps.tenantMonthlyUsd,
        resetsAt: nextUtcMonth(now),
      },
      left: caps.tenantMonthlyUsd - snapshot.monthUsd,
    });
  }
  if (caps.monthlyUsd !== undefined) {
    headroom.push({
      cap: { kind: "monthly", limitUsd: caps.monthlyUsd, resetsAt: nextUtcMonth(now) },
      left:
        caps.monthlyUsd -
        (snapshot.monthUsd - (snapshot.monthOwnKeyUsd ?? 0)) -
        input.otherTenantsUsd,
    });
  }
  // The tightest cap decides; on a tie, the widest scope (it can't be lifted from a PR).
  const binding = headroom.reduce<(typeof headroom)[number] | undefined>(
    (tightest, entry) => (tightest === undefined || entry.left <= tightest.left ? entry : tightest),
    undefined,
  );
  const keep = new Set<number>();
  const dropped: PlannedBatch[] = [];
  const stopped = new Set<PlannedBatch["kind"]>();
  let reserveUsd = 0;
  for (const batch of wanted) {
    const estimate = batchEstimate(batch, prices, snapshot.averageBatchUsd);
    const fits =
      binding === undefined || (binding.left > 0 && reserveUsd + estimate <= binding.left);
    // The recheck relies on the review having read every file it was to (NIC-1120): with a
    // review batch cut, it's dropped too, and nothing is reserved for it. So is the verification
    // plan (NIC-1242) and the walkthrough (NIC-1641): a capped run never pays for advice.
    const orphaned =
      (batch.kind === "recheck" || batch.kind === "plan" || batch.kind === "walkthrough") &&
      stopped.has("review");
    if (!fits || orphaned || stopped.has(batch.kind)) {
      stopped.add(batch.kind);
      dropped.push(batch);
      continue;
    }
    keep.add(batch.index);
    reserveUsd += estimate;
  }
  return {
    keep,
    dropped,
    reserveUsd,
    ...(dropped.length > 0 && binding !== undefined ? { cap: binding.cap } : {}),
  };
}

const dollars = (usd: number) => `$${usd.toFixed(2)}`;
const day = (at: Date) => at.toISOString().slice(0, 10);

/**
 * What the summary says about a cap: which one, what didn't run, when it resets, and what can
 * lift it. Kept under the summary's 200-character bullet. Plain text; the summary escapes it,
 * all but the `$` of its one amount (NIC-1756), so it must hold no text from users or GitHub.
 * With several tenants, the deployment's cap is named without its amount: an organization could
 * take its own spend off it and know what the others spent (NIC-2446).
 */
export function capReason(cap: ReachedCap, notRun: number, multiTenant: boolean): string {
  const what = notRun === 1 ? "1 batch wasn't run" : `${notRun} batches weren't run`;
  switch (cap.kind) {
    case "pr_runs":
      return `this PR reached its spend cap of ${cap.limitRuns ?? 0} runs a day, so ${what}. It resets ${day(cap.resetsAt)} 00:00 UTC; a review command from someone with write access runs once past it`;
    case "pr_cost":
      return `this PR reached its spend cap of ${dollars(cap.limitUsd ?? 0)} a day, so ${what}. It resets ${day(cap.resetsAt)} 00:00 UTC; a review command from someone with write access runs once past it`;
    case "repo_monthly":
      if (cap.byTenant === true) {
        return `this repository reached its organization's monthly cap of ${dollars(cap.limitUsd ?? 0)} per repository, so ${what}. It resets ${day(cap.resetsAt)} UTC; an organization owner can raise it in the dashboard`;
      }
      if (cap.byRepo === true) {
        return `this repository reached its own monthly cap of ${dollars(cap.limitUsd ?? 0)}, so ${what}. It resets ${day(cap.resetsAt)} UTC; raise budgets.monthly_usd in .lgtmoose.yaml, up to any other cap per repository`;
      }
      return `this repository reached its monthly spend cap of ${dollars(cap.limitUsd ?? 0)}, so ${what}. It resets ${day(cap.resetsAt)} UTC; only the deployment's config can raise it`;
    case "monthly":
      return `the deployment reached its monthly spend cap${multiTenant ? "" : ` of ${dollars(cap.limitUsd ?? 0)}`}, so ${what}. It resets ${day(cap.resetsAt)} UTC; only the deployment's config can raise it`;
    case "tenant_daily":
      return `this workspace reached its daily review budget${cap.limitUsd === undefined ? "" : ` (${dollars(cap.limitUsd)})`}, so ${what}. It resets ${day(cap.resetsAt)} 00:00 UTC`;
    case "tenant_monthly":
      return `this workspace reached its monthly review budget${cap.limitUsd === undefined ? "" : ` (${dollars(cap.limitUsd)})`}, so ${what}. It resets ${day(cap.resetsAt)} 00:00 UTC`;
  }
}

/** Hidden comment marker used to post at most one polite tenant budget notice per PR. */
export const TENANT_BUDGET_COMMENT_MARKER = "lgtmoose:tenant-budget";

/** Artifact key tracking the last tenant budget window announced on a PR. */
export function tenantBudgetNoticeKey(repo: string, prNumber: number): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !Number.isSafeInteger(prNumber)) {
    throw new Error(`Not a pull request: ${JSON.stringify(repo)}#${prNumber}`);
  }
  return `pulls/${repo.toLowerCase()}/${prNumber}/tenant-budget-notice.json`;
}

/** Polite PR comment explaining which workspace review budget window was reached and when it resets. */
export function tenantBudgetCommentBody(cap: ReachedCap): string {
  const windowName = cap.kind === "tenant_daily" ? "daily review budget" : "monthly review budget";
  let limitDetail = "";
  if (cap.limitUsd !== undefined) {
    limitDetail = ` (${dollars(cap.limitUsd)})`;
  } else if (cap.limitReviewUnits !== undefined) {
    limitDetail = ` (${cap.limitReviewUnits} review units)`;
  }
  const resetAt = `${cap.resetsAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return [
    `**LGTMoose paused automated reviews for this pull request.** Your workspace has reached its ${windowName}${limitDetail}.`,
    "",
    `No model calls were run for this update. Automated reviews will resume after the budget window resets at **${resetAt}**.`,
  ].join("\n");
}

/** The check run's title for a run a cap kept batches from. */
export const SPEND_CAP_TITLE = "Spend cap reached";

/** A dispatched batch's index and tier, and what ran it, to price what it reported. */
export interface DispatchedBatch {
  index: number;
  tier: string;
  /** The provider its output came from (`attemptSpend`). Left out: no attempt says. */
  providerId?: string;
  /** That output ran on the tenant's own key (`outputOnOwnKey`, NIC-2447). */
  ownKey?: true;
  /**
   * The usage of the batch's attempts that fell back and whose output a later attempt replaced
   * (`attemptSpend`), each at its own provider's price on top of its output's (NIC-1467).
   */
  replaced?: readonly { providerId: string; usage: ReportedUsage; ownKey?: true }[];
  /**
   * What the PR author's own attempt reported, when its output is the last one the attempts'
   * records know of (`attemptSpend`, NIC-2596), and the shared provider that ran after it, when
   * recorded. Their plan paid for that output, so it says nothing about what the shared one cost.
   */
  author?: { usage: ReportedUsage; ranAfter?: string };
}

/**
 * What a batch's attempts say about its spend: the provider that wrote its output (with no
 * output, the last one tried), and the usage of its attempts on shared providers whose output a
 * later attempt replaced (`replacedAttempts`, NIC-1467), which spend counts too. An attempt on a
 * PR author's own credential was paid for by their plan, so it's left out of that. One on the
 * tenant's own key counts, marked `ownKey` (NIC-2447). When the PR author's attempt wrote the
 * output, `author` says what it reported, so it isn't charged to the deployment (NIC-2596). All of it from the attempts' records, which
 * only our own code writes.
 */
export function attemptSpend(
  attempts: readonly BatchAttempt[],
): Pick<DispatchedBatch, "providerId" | "ownKey" | "replaced" | "author"> {
  const wrote = attempts[outputAttempt(attempts)] ?? attempts.at(-1);
  const replaced = replacedAttempts(attempts).flatMap((attempt) =>
    attempt.credential.kind === "provider"
      ? [
          {
            providerId: attempt.credential.providerId,
            usage: attempt.usage,
            ...(onOwnKey(attempt) ? { ownKey: true as const } : {}),
          },
        ]
      : [],
  );
  const last = attempts.at(-1)?.credential;
  return {
    ...(wrote?.credential.kind === "person" && wrote.usage !== undefined
      ? {
          author: {
            usage: wrote.usage,
            ...(last?.kind === "provider" ? { ranAfter: last.providerId } : {}),
          },
        }
      : {}),
    ...(wrote === undefined
      ? {}
      : { providerId: wrote.credential.providerId ?? LEGACY_PERSONAL_PROVIDER_ID }),
    ...(outputOnOwnKey(attempts) ? { ownKey: true as const } : {}),
    ...(replaced.length === 0 ? {} : { replaced }),
  };
}

const tierOf = (tier: string): Tier => (tier === "fast" || tier === "deep" ? tier : "standard");

/**
 * A batch's output object, or undefined when there's none or it isn't valid. A read that fails
 * throws: the output may be there, so its cost isn't known.
 */
async function readBatchOutput(
  store: Pick<ArtifactStore, "getText">,
  runId: string,
  index: number,
): Promise<BatchOutput | undefined> {
  let text: string | undefined;
  try {
    text = await store.getText(runKeys(runId).batchOutput(index));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Batch ${index}'s output couldn't be read: ${reason}`, { cause: error });
  }
  try {
    const parsed = text === undefined ? undefined : batchOutputSchema.safeParse(JSON.parse(text));
    return parsed?.success === true ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** What a batch reported in its output: its tokens, and its cost (`tierPrices`). */
export interface BatchUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
  /** For the record only (`HarnessUsage`): they cost nothing here. */
  modelCalls?: number;
  firstRequestTokens?: number;
  largestContextTokens?: number;
}

/**
 * The usage a dispatched batch reported in its output object, priced as `runCost` prices it.
 * Undefined when the batch left no readable output, its output reports no usage, or the read
 * fails.
 */
export async function batchUsage(
  store: Pick<ArtifactStore, "getText">,
  runId: string,
  batch: DispatchedBatch,
  spend: SpendPrices | undefined,
): Promise<BatchUsage | undefined> {
  const output = await readBatchOutput(store, runId, batch.index).catch(() => undefined);
  const usage = output?.usage;
  return usage === undefined ? undefined : pricedUsage(usage, batch.tier, spend, batch.providerId);
}

/** Reported usage with its cost on the provider that ran it, as `runCost` prices it. */
export function pricedUsage(
  usage: ReportedUsage,
  tier: string,
  spend: SpendPrices | undefined,
  providerId: string | undefined,
): BatchUsage {
  const prices = spend === undefined ? DEFAULT_TIER_PRICES : tierPrices(spend, providerId);
  return {
    ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
    ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
    costUsd: estimateCost(usage, prices[tierOf(tier)]),
    ...(usage.modelCalls === undefined ? {} : { modelCalls: usage.modelCalls }),
    ...(usage.firstRequestTokens === undefined
      ? {}
      : { firstRequestTokens: usage.firstRequestTokens }),
    ...(usage.largestContextTokens === undefined
      ? {}
      : { largestContextTokens: usage.largestContextTokens }),
  };
}

/** What batches cost, and the part of it that ran on the tenant's own key (NIC-2447). */
export interface RunCost {
  costUsd: number;
  ownKeyUsd: number;
}

const sumCosts = (costs: readonly RunCost[]): RunCost => ({
  costUsd: costs.reduce((sum, cost) => sum + cost.costUsd, 0),
  ownKeyUsd: costs.reduce((sum, cost) => sum + cost.ownKeyUsd, 0),
});

/**
 * What the run's dispatched batches cost, from their output objects: each one's reported usage
 * at the price of its tier on the provider that ran it (`tierPrices`), plus the usage of its
 * attempts whose output a later attempt replaced (`DispatchedBatch.replaced`, NIC-1467). A batch
 * with no readable output (it never finished) counts at `missingUsd` when given (the run's
 * reserved estimate per batch), or else the default tokens. An output read that fails throws, so
 * post leaves the run to the reconciler (NIC-2479). It reads only stored objects, so
 * settling a run again on the same settings comes to the same total and the same split.
 */
export async function runCost(
  store: Pick<ArtifactStore, "getText">,
  runId: string,
  batches: readonly DispatchedBatch[],
  spend: SpendPrices,
  missingUsd?: number,
): Promise<RunCost> {
  return sumCosts(await batchCosts(store, runId, batches, spend, missingUsd));
}

/**
 * `runCost` for each batch. `measured`: the batch finished and its output reported tokens or a
 * cost, so its cost is what a whole one used. One with an error isn't, whatever it reported: it may
 * have failed after a cheap turn (NIC-2596).
 *
 * `batches` are ones the PR author's plan didn't pay for (`paidByPerson`). When the output there is
 * still the author's own attempt's, what ran after it left none, so it counts as one that reported
 * nothing. An output with other usage than that attempt's was written by what ran after it.
 */
async function batchCosts(
  store: Pick<ArtifactStore, "getText">,
  runId: string,
  batches: readonly DispatchedBatch[],
  spend: SpendPrices,
  missingUsd: number | undefined,
): Promise<(RunCost & { measured: boolean })[]> {
  return Promise.all(
    batches.map(async (batch) => {
      const tier = tierOf(batch.tier);
      const paid = (costUsd: number, ownKey: true | undefined): RunCost => ({
        costUsd,
        ownKeyUsd: ownKey === true ? costUsd : 0,
      });
      const replaced = (batch.replaced ?? []).map(({ providerId, usage, ownKey }) =>
        paid(estimateCost(usage, tierPrices(spend, providerId)[tier]), ownKey),
      );
      const output = await readBatchOutput(store, runId, batch.index);
      const authors =
        batch.author !== undefined && isDeepStrictEqual(output?.usage, batch.author.usage);
      const usage = authors ? undefined : output?.usage;
      const providerId = authors ? batch.author?.ranAfter : batch.providerId;
      const outputUsd =
        output === undefined && missingUsd !== undefined
          ? missingUsd
          : estimateCost(usage, tierPrices(spend, providerId)[tier]);
      const measured =
        output?.error === undefined && Object.values(usage ?? {}).some((value) => (value ?? 0) > 0);
      return { ...sumCosts([paid(outputUsd, batch.ownKey), ...replaced]), measured };
    }),
  );
}

/**
 * What a run settles at: the whole cost, and its review batches' share apart (NIC-1672). A review
 * batch's estimate is averaged from the share, so the cheap fast-tier batches don't pull it down.
 * Nor does a review batch that failed or reported no usage (NIC-2593): it's in the whole, at what it
 * reported or else at what `runCost` assumes, not in the share. The caps count the whole, and the
 * deployment's monthly cap the whole less `ownKeyUsd` (NIC-2447). `batches` leave out the ones a PR
 * author's own credentials paid for, so a run on those adds nothing to any of them.
 */
export async function settledCost(
  store: Pick<ArtifactStore, "getText">,
  runId: string,
  batches: readonly DispatchedBatch[],
  reviewIndices: ReadonlySet<unknown>,
  spend: SpendPrices,
  missingUsd?: number,
): Promise<RunCost & { review: { costUsd: number; batches: number } }> {
  const reviewed = batches.filter((batch) => reviewIndices.has(batch.index));
  const others = batches.filter((batch) => !reviewIndices.has(batch.index));
  const [review, other] = await Promise.all([
    batchCosts(store, runId, reviewed, spend, missingUsd),
    batchCosts(store, runId, others, spend, missingUsd),
  ]);
  const measured = review.filter((batch) => batch.measured);
  return {
    ...sumCosts([...review, ...other]),
    review: { costUsd: sumCosts(measured).costUsd, batches: measured.length },
  };
}

/** The thresholds that alert, as a share of a monthly cap. */
export const ALERT_THRESHOLDS = [0.5, 0.8, 1] as const;

/** The thresholds a total passed going from `before` to `after` of `cap`. */
export function crossed(before: number, after: number, cap: number): number[] {
  if (cap <= 0) return after > before ? [1] : [];
  return ALERT_THRESHOLDS.filter((share) => before < share * cap && after >= share * cap);
}

/**
 * After a run is settled: the `BudgetUsed` metric (what the deployment paid for all its tenants,
 * as a percent of its monthly cap, in CloudWatch's embedded metric format, which the Workflow
 * stack alarms on at 50, 80 and 100), and a log line for each monthly cap, the deployment's or the
 * repository's (the lowest that applies, `alertCaps`), that the run took past 50%, 80% or 100%. A tenant's monthly budget has
 * none: these reach whoever runs the deployment, and it's the tenant's own setting. What ran on a
 * tenant's own key (`ownKeyUsd` of this run's) counts for the repository's cap only. No cost is
 * logged with anything secret: only totals, caps and the repo. It never throws: the run is
 * settled by now, so a failure is logged as the alerts' own (NIC-2436).
 */
export async function spendAlerts(
  spend: Pick<SpendStore, "monthTotals" | "otherTenantsMonthUsd">,
  settled: { repo: string; addedUsd: number; ownKeyUsd?: number },
  caps: Pick<SpendCaps, "monthlyUsd" | "repoMonthlyUsd">,
  now: Date,
  log: (message: string, fields?: Record<string, unknown>) => void,
): Promise<void> {
  if (caps.monthlyUsd === undefined && caps.repoMonthlyUsd === undefined) return;
  let totals: Awaited<ReturnType<SpendStore["monthTotals"]>>;
  let deploymentUsd: number;
  try {
    totals = await spend.monthTotals([settled.repo], now);
    deploymentUsd =
      totals.monthUsd - (totals.ownKeyUsd ?? 0) + (await otherTenantsUsd(spend, caps, now));
  } catch (error) {
    log("spend alerts not checked: this month's totals unread", {
      repo: settled.repo,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  const repoUsd = totals.repos.get(settled.repo.toLowerCase()) ?? 0;
  const checks: { scope: string; total: number; added: number; cap: number }[] = [];
  if (caps.monthlyUsd !== undefined) {
    const added = settled.addedUsd - (settled.ownKeyUsd ?? 0);
    checks.push({ scope: "deployment", total: deploymentUsd, added, cap: caps.monthlyUsd });
    log("spend", {
      _aws: {
        Timestamp: now.getTime(),
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [[]],
            Metrics: [{ Name: "BudgetUsed", Unit: "Percent" }],
          },
        ],
      },
      BudgetUsed: caps.monthlyUsd > 0 ? (100 * deploymentUsd) / caps.monthlyUsd : 100,
    });
  }
  if (caps.repoMonthlyUsd !== undefined) {
    const added = settled.addedUsd;
    checks.push({ scope: `repo ${settled.repo}`, total: repoUsd, added, cap: caps.repoMonthlyUsd });
  }
  for (const check of checks) {
    for (const share of crossed(check.total - check.added, check.total, check.cap)) {
      log("spend cap alert", {
        scope: check.scope,
        percent: Math.round(share * 100),
        spentUsd: Number(check.total.toFixed(2)),
        capUsd: check.cap,
      });
    }
  }
}

/** How many days before today the average a rise is measured against is taken from. */
export const SPEND_RISE_DAYS = 7;
/** Today's spend is never a rise at or below this, in USD, whatever the average. */
const SPEND_RISE_FLOOR_USD = 50;
/** How many times the average today's spend has to pass. */
const SPEND_RISE_FACTOR = 3;

/**
 * Today's spend against what makes it a sudden rise (NIC-2606): the larger of $50 and three times
 * the daily average. `percent` is of that limit, so a rise is over 100. `days` is what was paid on
 * each UTC day. The average is over the 7 days before today, from the first of them with any spend:
 * a day with none after that counts as $0, and a deployment younger than 7 days has only its own.
 */
export function spendRise(
  days: ReadonlyMap<string, number>,
  now: Date,
): { spentUsd: number; averageUsd: number; limitUsd: number; percent: number } {
  const paidOn = (daysAgo: number) =>
    days.get(new Date(now.getTime() - daysAgo * DAY_MS).toISOString().slice(0, 10)) ?? 0;
  let total = 0;
  let counted = 0;
  for (let daysAgo = SPEND_RISE_DAYS; daysAgo > 0; daysAgo -= 1) {
    total += paidOn(daysAgo);
    if (total > 0) counted += 1;
  }
  const averageUsd = counted === 0 ? 0 : total / counted;
  // In whole cents, so spend that equals the limit is exactly 100 percent.
  const spentCents = Math.round(100 * paidOn(0));
  const limitCents = Math.round(
    100 * Math.max(SPEND_RISE_FLOOR_USD, SPEND_RISE_FACTOR * averageUsd),
  );
  return {
    spentUsd: spentCents / 100,
    averageUsd: Math.round(100 * averageUsd) / 100,
    limitUsd: limitCents / 100,
    percent: (100 * spentCents) / limitCents,
  };
}

/**
 * Logs `spendRise` on each reconciler run as the `DailySpendRise` metric, which the Workflow stack
 * alarms on above 100, with a monthly cap or without. The figures are the whole deployment's, so
 * they go to this log only. It stops no review and never throws: when the days can't be read,
 * that's logged, and without a metric the alarm stays as it is.
 */
export async function reportSpendRise(
  readDays: (now: Date, days: number) => Promise<ReadonlyMap<string, number>>,
  now: Date,
  log: (message: string, fields?: Record<string, unknown>) => void,
): Promise<void> {
  try {
    const { percent, ...figures } = spendRise(await readDays(now, SPEND_RISE_DAYS), now);
    log("daily spend", {
      _aws: {
        Timestamp: now.getTime(),
        CloudWatchMetrics: [
          {
            Namespace: "LGTMoose",
            Dimensions: [[]],
            Metrics: [{ Name: "DailySpendRise", Unit: "Percent" }],
          },
        ],
      },
      DailySpendRise: percent,
      ...figures,
    });
  } catch (error) {
    log("daily spend not read", { error: error instanceof Error ? error.message : String(error) });
  }
}

/** Permissions that may lift a PR's caps with a review command. */
const LIFTS_PR_CAPS: ReadonlySet<string> = new Set(["admin", "maintain", "write"]);

/**
 * Whether this run may go past the PR's own caps: a review someone asked for with a command,
 * when GitHub says that person has write access now. The job only names who asked; their access
 * is never taken from it. Each command lifts them for its one run. Monthly caps always apply.
 * A verify run's decision (`verifySettled`, NIC-1396) never lifts them.
 */
export async function liftsPrCaps(
  job: {
    requested?: string | undefined;
    actor?: string | undefined;
    verifySettled?: true | undefined;
    overrideDecision?: true | undefined;
  },
  permission: ((login: string) => Promise<string>) | undefined,
  log: (message: string, fields?: Record<string, unknown>) => void,
): Promise<boolean> {
  if (job.requested !== "review" && job.requested !== "full_review") return false;
  // A verify run's decision (NIC-1396) is nobody's command, nor an override's (NIC-2197).
  if (job.verifySettled === true || job.overrideDecision === true) return false;
  if (job.actor === undefined || permission === undefined) return false;
  try {
    return LIFTS_PR_CAPS.has(await permission(job.actor));
  } catch (error) {
    log("permission unread, PR spend caps stay", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Whether a run that a cap stops entirely should post nothing: a run for replies or an explain
 * (it would only replace the PR's review with a capped one), or one whose head's latest posted
 * run was stopped by the same cap (it was said already). A push or a person's review command
 * on a new head still posts, so the PR says why it wasn't reviewed.
 */
export async function quietlyCapped(
  spend: Pick<SpendStore, "lastCapped">,
  run: { runId: string; pullRequestId: string },
  requested: string | undefined,
  headSha: string,
  cap: ReachedCap,
): Promise<boolean> {
  if (requested === "replies" || requested === "explain") return true;
  return (await spend.lastCapped(run.pullRequestId, headSha, run.runId)) === cap.kind;
}

/** What prepare does about spend: which batches run, and the cap that stopped the rest. */
export interface SpendDecision {
  /** Whether batch `index` runs. */
  runs(index: number): boolean;
  /** Set when a cap kept any batch from running. */
  cap?: ReachedCap;
}

/** Every batch runs: no ledger, or nothing to dispatch. */
export const RUN_ALL: SpendDecision = { runs: () => true };

/**
 * The caps check for a run about to dispatch `wanted`: reads the ledger, plans which batches fit
 * and reserves their estimate, under the ledger's lock, in place of an earlier try's.
 */
export async function reserveSpend(
  spend: SpendPrices & { store: SpendStore },
  run: { runId: string; repo: string; prNumber: number },
  input: { caps: SpendPlanCaps; override: boolean; wanted: readonly PlannedBatch[]; now: Date },
  log: (message: string, fields?: Record<string, unknown>) => void,
): Promise<SpendDecision> {
  if (input.wanted.length === 0) {
    await spend.store.release(run.runId);
    return RUN_ALL;
  }
  const prices = tierPrices(spend);
  const others = await otherTenantsUsd(spend.store, input.caps, input.now);
  const { decision } = await spend.store.reserve(
    run.runId,
    { repo: run.repo, prNumber: run.prNumber },
    input.now,
    (snapshot) => {
      const plan = planSpend({ ...input, snapshot, otherTenantsUsd: others, prices });
      return {
        costUsd: plan.reserveUsd,
        batches: plan.keep.size,
        dispatched: input.wanted
          .filter((batch) => plan.keep.has(batch.index))
          .map((batch) => ({ index: batch.index, tier: batch.tier })),
        plan,
      };
    },
  );
  const { plan } = decision;
  log("spend reserved", {
    runId: run.runId,
    estimateUsd: Number(plan.reserveUsd.toFixed(4)),
    batches: plan.keep.size,
    ...(plan.cap === undefined ? {} : { cap: plan.cap.kind, notRun: plan.dropped.length }),
    ...(input.override ? { prCapsLifted: true } : {}),
  });
  return {
    runs: (index) => plan.keep.has(index),
    ...(plan.cap === undefined ? {} : { cap: plan.cap }),
  };
}

/** What `settleStaleSpend` needs of the ledger: nothing that checks a cap or reserves. */
export type SettleStore = Pick<
  SpendStore,
  "unsettled" | "release" | "settle" | "monthTotals" | "otherTenantsMonthUsd"
>;

/**
 * Each tenant's `SettleStore` for one reconciler sweep over all of them (NIC-2445), with
 * `otherTenantsMonthUsd` from one reading of every tenant's month (`tenantMonthsUsd` in
 * @lgtmoose/db) instead of one per run settled. It's read when the first alert needs it, and
 * again if the month turns. A tenant's own month is still read after each of its runs settles, and
 * takes its place in the reading, so the next tenants' totals have what the sweep settled. What
 * others spend or settle meanwhile isn't in it. Make one per sweep, never one that outlives it.
 */
export function sweepStores(
  readMonths: (now: Date) => Promise<Map<string, number>>,
): (tenantId: string, store: SettleStore) => SettleStore {
  let reading: { month: string; usd: Map<string, number> } | undefined;
  const monthOf = (now: Date) => now.toISOString().slice(0, 7);
  return (tenantId, store) => ({
    unsettled: (...which) => store.unsettled(...which),
    release: (runId) => store.release(runId),
    settle: (...run) => store.settle(...run),
    async monthTotals(repos, now) {
      const totals = await store.monthTotals(repos, now);
      if (reading?.month === monthOf(now)) {
        reading.usd.set(tenantId, totals.monthUsd - (totals.ownKeyUsd ?? 0));
      }
      return totals;
    },
    async otherTenantsMonthUsd(now) {
      if (reading?.month !== monthOf(now)) {
        reading = { month: monthOf(now), usd: await readMonths(now) };
      }
      let total = 0;
      for (const [id, usd] of reading.usd) if (id !== tenantId) total += usd;
      return total;
    },
  });
}

/** How many stale reservations one reconcile settles. */
export const SETTLE_BATCH = 50;
/**
 * How many it looks at to settle that many: the oldest come first, and the ones it leaves waiting
 * mustn't keep the rest out. Bounded, since each one's reads can fail slowly.
 */
const LOOK_BATCH = 4 * SETTLE_BATCH;
/**
 * How old a run is before it's settled without the outputs, or manifest, that couldn't be read
 * (NIC-2474). Settling starts at 6 hours (`STALE_RESERVATION_MS`), so a brief storage error has
 * another 6 to pass.
 */
export const UNREAD_WAIT_MS = 12 * 3600 * 1000;

/** The run's prepared manifest as stored, unchecked; none when it's missing or unreadable. */
async function recordedManifest(
  artifacts: Pick<ArtifactStore, "getText">,
  runId: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await artifacts.getText(runKeys(runId).prepared);
    if (text === undefined) return undefined;
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function firstSharedOf(manifest: Record<string, unknown> | undefined): number | undefined {
  const value = manifest?.firstShared;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/**
 * The batches of a run the access gate keeps off the shared providers (`RunManifest.authorOnly`):
 * its review batches, and its verifier's when they run on the author's credentials
 * (`authorOnly.person`). Nothing shared runs after their last personal attempt, so one that
 * fell back there was still the author's plan's (`paidByPerson`). Read from the manifest as
 * stored, so anything malformed counts as none.
 */
export function authorOnlyBatches(manifest: unknown): Set<number> {
  const indices = new Set<number>();
  if (typeof manifest !== "object" || manifest === null) return indices;
  const { authorOnly, verification } = manifest as {
    authorOnly?: { batches?: unknown; person?: unknown };
    verification?: { runs?: unknown };
  };
  if (typeof authorOnly !== "object" || authorOnly === null) return indices;
  const add = (index: unknown) => {
    if (typeof index === "number" && Number.isSafeInteger(index)) indices.add(index);
  };
  if (Array.isArray(authorOnly.batches)) authorOnly.batches.forEach(add);
  if (authorOnly.person !== undefined && Array.isArray(verification?.runs)) {
    for (const run of verification.runs as unknown[]) {
      if (typeof run === "object" && run !== null) add((run as { index?: unknown }).index);
    }
  }
  return indices;
}

/**
 * The batches prepare reserved and then left out for the author's budget
 * (`RunManifest.authorBudgetLeftOut`, NIC-1671). Read as stored: malformed counts as none.
 */
function leftOutBatches(manifest: Record<string, unknown> | undefined): ReadonlySet<unknown> {
  const indices = manifest?.authorBudgetLeftOut;
  return new Set<unknown>(Array.isArray(indices) ? indices : []);
}

/** What `runKeys().batchNeverStarted` holds (NIC-2469). */
export const NEVER_STARTED = JSON.stringify({ version: 1, neverStarted: true });

/**
 * The run's review batches (`RunManifest.review.jobs`). Read as stored: undefined when the
 * manifest is missing or malformed, and nothing says which batches were the review's.
 */
function reviewBatches(
  manifest: Record<string, unknown> | undefined,
): ReadonlySet<unknown> | undefined {
  const jobs = (manifest?.review as { jobs?: unknown } | null | undefined)?.jobs;
  if (!Array.isArray(jobs)) return undefined;
  return new Set((jobs as ({ index?: unknown } | null)[]).map((job) => job?.index));
}

const batchIndices = z.array(z.number().int().min(0));

/** `SettleFacts`, checked when read: one that doesn't match counts as no facts. */
const settleFactsSchema = z
  .object({
    version: z.literal(1),
    firstShared: z.number().int().min(1).max(MAX_ATTEMPT_POSITION),
    review: batchIndices,
    authorOnly: batchIndices,
    leftOut: batchIndices,
    repoMonthlyUsd: z.number().min(0).exactOptional(),
  })
  .strict();

/**
 * What the reconciler needs of a run's manifest to settle it (NIC-2472), kept on its spend row
 * because the reconciler's role may not read the manifest. `verifier`: the batches the verifier
 * step adds.
 */
export function settleFactsOf(
  manifest: Pick<RunManifest, "authorOnly" | "authorBudgetLeftOut"> & {
    firstShared: number;
    review: Pick<RunManifest["review"], "jobs" | "config">;
  },
  verifier: readonly number[] = [],
): SettleFacts {
  const { authorOnly, review } = manifest;
  const repoMonthlyUsd = review.config.budgets.monthly_usd;
  return {
    version: 1,
    firstShared: manifest.firstShared,
    review: review.jobs.map((job) => job.index),
    authorOnly: [
      ...authorOnlyBatches({
        authorOnly,
        verification: { runs: verifier.map((index) => ({ index })) },
      }),
    ],
    leftOut: manifest.authorBudgetLeftOut ?? [],
    ...(repoMonthlyUsd === undefined ? {} : { repoMonthlyUsd }),
  };
}

/** The repository's own caps the run was planned with. Read as stored: malformed counts as none. */
function recordedRepoBudgets(
  manifest: Record<string, unknown> | undefined,
): RepoConfig["budgets"] | undefined {
  const review = manifest?.review as { config?: { budgets?: unknown } | null } | null | undefined;
  return repoBudgetsSchema.safeParse(review?.config?.budgets).data;
}

/**
 * What a stale run is settled by: its row's facts, or, with none, its manifest where `manifests`
 * says it can be read (docker compose). With neither, every batch the row reserves
 * counts, unless its attempts show the author paid for it.
 */
async function settlingFacts(
  run: { runId: string; settleFacts?: unknown },
  artifacts: Pick<ArtifactStore, "getText">,
  manifests: boolean,
  unread: Set<string>,
): Promise<{
  known: boolean;
  firstShared: number | undefined;
  authorOnly: ReadonlySet<number>;
  leftOut: ReadonlySet<unknown>;
  reviews: ReadonlySet<unknown> | undefined;
  budgets: RepoConfig["budgets"] | undefined;
}> {
  if (run.settleFacts !== undefined && run.settleFacts !== null) {
    const facts: SettleFacts | undefined = settleFactsSchema.safeParse(run.settleFacts).data;
    if (facts !== undefined) {
      return {
        known: true,
        firstShared: facts.firstShared,
        authorOnly: new Set(facts.authorOnly),
        leftOut: new Set(facts.leftOut),
        reviews: new Set(facts.review),
        budgets: repoBudgetsSchema.safeParse({ monthly_usd: facts.repoMonthlyUsd }).data,
      };
    }
    unread.add("settle_facts");
  }
  const manifest = manifests ? await recordedManifest(artifacts, run.runId) : undefined;
  return {
    known: manifest !== undefined,
    firstShared: firstSharedOf(manifest),
    authorOnly: authorOnlyBatches(manifest),
    leftOut: leftOutBatches(manifest),
    reviews: reviewBatches(manifest),
    budgets: recordedRepoBudgets(manifest),
  };
}

/**
 * Settles reservations the post step never did (NIC-1079): runs a newer push stopped, and runs
 * that failed after their batches ran. Each is priced from its batches' outputs as post would,
 * with a batch that left no output kept at the run's estimate, so the ledger comes to what was
 * spent. A batch prepare left out after reserving it (`leftOutBatches`), or the fail step recorded
 * as never started (`runKeys().batchNeverStarted`), never ran: it's nothing. A run no try of prepare
 * finished on (`preparing`) has started nothing, so its reservation is dropped, as `fail` does
 * (NIC-2486). It isn't settled at nothing: a try that still finishes then fails at its last write,
 * where a settled row would let its batches start.
 * Until then a reservation counts at its estimate. The review batches' share is settled apart, as
 * post does (`settledCost`), unless nothing says which they were (`settlingFacts`). A run with an
 * output or manifest it couldn't read waits for the next pass until it's `UNREAD_WAIT_MS` old, then
 * settles without (NIC-2474); a missing or damaged one won't read better, so it doesn't wait. Batch
 * outputs and facts it couldn't read are logged by name, once per run it settles or leaves; a
 * failed read of an attempt or never-started record always leaves the run. A run it settles
 * raises the alerts post would have (`spendAlerts`, NIC-2436), unless its cost is an earlier
 * month's, which this month's totals don't count. Runs from the reconciler; a failure is logged,
 * never thrown, and the rest wait for the next run. Returns how many it settled or dropped.
 */
export async function settleStaleSpend(
  spend: SpendPrices & {
    store: SettleStore;
    /** The tenant's budgets, for the alerts' caps (`alertCaps`). */
    tenantBudgets?: () => Promise<TenantBudgetCaps>;
    /** Where a batch's shared attempts start (`firstSharedFor`); left out, 1. */
    firstShared?: number;
    /** `artifacts` may read runs' manifests: docker compose, never the reconciler's role on AWS. */
    manifests?: boolean;
  },
  artifacts: Pick<ArtifactStore, "getText">,
  now: Date,
  log: (message: string, fields?: Record<string, unknown>) => void,
  staleMs: number,
): Promise<number> {
  let settled = 0;
  try {
    const stale = await spend.store.unsettled(new Date(now.getTime() - staleMs), LOOK_BATCH);
    for (const run of stale) {
      if (settled >= SETTLE_BATCH) break;
      try {
        if (run.preparing === true) {
          await spend.store.release(run.runId);
          settled += 1;
          log("reservation dropped, prepare never finished", {
            runId: run.runId,
            estimateUsd: Number(run.costUsd.toFixed(4)),
          });
          continue;
        }
        const perBatch = run.batches > 0 ? run.costUsd / run.batches : 0;
        // Batches a PR author's own plan paid for (NIC-1230) aren't the deployment's spend.
        const ours: DispatchedBatch[] = [];
        // What was refused or failed, by name: a missing object isn't, a batch may leave none.
        const unread = new Set<string>();
        let readFailed = false;
        const stored: Pick<ArtifactStore, "getText"> = {
          getText: async (key) => {
            try {
              return await artifacts.getText(key);
            } catch (error) {
              readFailed = true;
              unread.add(key.slice(key.indexOf(run.runId) + run.runId.length + 1));
              throw error;
            }
          },
        };
        const facts = await settlingFacts(run, stored, spend.manifests === true, unread);
        const { authorOnly, leftOut, reviews } = facts;
        const firstShared = facts.firstShared ?? spend.firstShared;
        const dispatched = run.dispatched.filter((batch) => !leftOut.has(batch.index));
        let neverStarted = 0;
        for (const batch of dispatched) {
          // Only the exact record our own code writes: missing or damaged, the batch counts.
          const record = runKeys(run.runId).batchNeverStarted(batch.index);
          if ((await stored.getText(record)) === NEVER_STARTED) {
            neverStarted += 1;
            continue;
          }
          const attempts = await readAttempts(
            (key) => stored.getText(key),
            run.runId,
            batch.index,
            firstShared,
          );
          if (paidByPerson(attempts, authorOnly.has(batch.index))) continue;
          ours.push({ ...batch, ...attemptSpend(attempts) });
        }
        const personal = dispatched.length - ours.length - neverStarted;
        let { costUsd } = run;
        let review: { costUsd: number; batches: number } | undefined;
        let ownKeyUsd: number | undefined;
        if (run.dispatched.length > 0) {
          const cost = await settledCost(
            // One that can't be read, noted above, counts as missing once the run can't wait.
            { getText: (key) => stored.getText(key).catch(() => undefined) },
            run.runId,
            ours,
            reviews ?? new Set(),
            spend,
            perBatch,
          );
          ({ costUsd, ownKeyUsd } = cost);
          // With every batch on a person's plan, no review batch counts either. When nothing says
          // which are the review's, the run has no share, so it isn't in the average.
          if (reviews !== undefined || ours.length === 0) review = cost.review;
        }
        const age = run.reservedAt === undefined ? Infinity : now.getTime() - +run.reservedAt;
        if (readFailed && age < UNREAD_WAIT_MS) {
          const records = [...unread];
          log("stale spend waits for records it couldn't read", { runId: run.runId, records });
          continue;
        }
        const caps = await alertCaps(
          spend,
          (message, fields) => log(message, { runId: run.runId, ...fields }),
          facts.budgets,
        );
        const row = await spend.store.settle(run.runId, costUsd, review, ownKeyUsd);
        settled += 1;
        log("spend settled without a post", {
          runId: run.runId,
          costUsd: Number(costUsd.toFixed(4)),
          estimateUsd: Number(run.costUsd.toFixed(4)),
          ...(personal === 0 ? {} : { paidByAuthor: personal }),
          // Nothing says which batches were left out or the author's, so it usually counts high.
          // Always so for a bootstrap, which has neither.
          ...(facts.known ? {} : { noFacts: true }),
        });
        if (unread.size > 0) {
          log("stale spend records not read", { runId: run.runId, records: [...unread] });
        }
        if (row !== undefined && !row.wasSettled && row.month === now.toISOString().slice(0, 7)) {
          const added = { repo: row.repo, addedUsd: costUsd, ownKeyUsd: ownKeyUsd ?? 0 };
          await spendAlerts(spend.store, added, caps, now, log);
        }
      } catch (error) {
        log("stale spend not settled", {
          runId: run.runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  } catch (error) {
    log("stale spend not read", { error: error instanceof Error ? error.message : String(error) });
  }
  return settled;
}
