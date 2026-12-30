import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { budgetsSchema, tierPrices } from "@lgtmoose/config";
import { APP_ROLE, DEFAULT_TENANT_ID, ensureAppRole, postgresSpend, tenants } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { runKeys, type BatchAttempt } from "@lgtmoose/pipeline";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it, vi } from "vitest";
import { settleSpend } from "./post.js";
import type { ControlDeps } from "./ports.js";
import {
  attemptSpend,
  batchEstimate,
  budgetsWithOverrides,
  capReason,
  capsFor,
  crossed,
  liftsPrCaps,
  NEVER_STARTED,
  planSpend as planSpendWith,
  quietlyCapped,
  readBudgets,
  reportSpendRise,
  reserveSpend,
  runCost,
  settledCost,
  settleStaleSpend,
  spendAlerts,
  spendRise,
  sweepStores,
  type PlannedBatch,
  type SpendSnapshot,
  type SpendStore,
  type TenantBudgetCaps,
} from "./spend.js";

const NOW = new Date("2026-11-15T13:00:00Z");
const prices = tierPrices({ budgets: budgetsSchema.parse({}) });
const nothingSpent: SpendSnapshot = {
  prDayRuns: 0,
  prDayUsd: 0,
  repoMonthUsd: 0,
  monthUsd: 0,
  averageBatchUsd: 1,
};
/** `planSpend` for a deployment's only tenant, unless a test says what the others spent. */
const planSpend = (
  input: Omit<Parameters<typeof planSpendWith>[0], "otherTenantsUsd"> & {
    otherTenantsUsd?: number;
  },
) => planSpendWith({ otherTenantsUsd: 0, ...input });
/** This month's totals, for stores whose test isn't about them. */
const noTotals = {
  release: async () => undefined,
  monthTotals: async () => ({ monthUsd: 0, repos: new Map<string, number>() }),
  otherTenantsMonthUsd: async () => 0,
};
const review = (index: number): PlannedBatch => ({ index, kind: "review", tier: "standard" });
const judge = (index: number): PlannedBatch => ({ index, kind: "judge", tier: "fast" });

describe("planSpend", () => {
  it("runs everything without caps, reserving each batch's estimate", () => {
    const plan = planSpend({
      caps: {},
      snapshot: nothingSpent,
      override: false,
      wanted: [review(0), review(1)],
      prices,
      now: NOW,
    });
    expect([...plan.keep]).toEqual([0, 1]);
    expect(plan.reserveUsd).toBe(2);
    expect(plan.cap).toBeUndefined();
  });

  it("keeps the first batches that fit under the tightest cap", () => {
    const plan = planSpend({
      caps: { prCostPerDayUsd: 10, monthlyUsd: 100 },
      snapshot: { ...nothingSpent, prDayUsd: 7.5 },
      override: false,
      wanted: [review(0), review(1), review(2), review(3)],
      prices,
      now: NOW,
    });
    expect([...plan.keep]).toEqual([0, 1]);
    expect(plan.dropped.map((batch) => batch.index)).toEqual([2, 3]);
    expect(plan.cap).toEqual({
      kind: "pr_cost",
      limitUsd: 10,
      resetsAt: new Date("2026-11-16T00:00:00Z"),
    });
  });

  it("drops the recheck, reserving nothing for it, when a review batch is cut", () => {
    const recheck: PlannedBatch = { index: 9, kind: "recheck", tier: "fast" };
    const plan = planSpend({
      caps: { prCostPerDayUsd: 1.5 },
      snapshot: nothingSpent,
      override: false,
      wanted: [review(0), review(1), recheck],
      prices,
      now: NOW,
    });
    expect([...plan.keep]).toEqual([0]);
    expect(plan.dropped.map((batch) => batch.index)).toEqual([1, 9]);
    expect(plan.reserveUsd).toBe(1);
  });

  it("drops the verification plan, however cheap, when a review batch is cut (NIC-1242)", () => {
    const plan: PlannedBatch = { index: 9, kind: "plan", tier: "fast" };
    const capped = planSpend({
      caps: { prCostPerDayUsd: 1.5 },
      snapshot: nothingSpent,
      override: false,
      wanted: [review(0), review(1), plan],
      prices,
      now: NOW,
    });
    expect([...capped.keep]).toEqual([0]);
    expect(capped.dropped.map((batch) => batch.index)).toEqual([1, 9]);
    expect(capped.reserveUsd).toBe(1);
    // With every review batch kept, a plan that fits runs.
    const kept = planSpend({
      caps: { prCostPerDayUsd: 3 },
      snapshot: nothingSpent,
      override: false,
      wanted: [review(0), plan],
      prices,
      now: NOW,
    });
    expect([...kept.keep]).toEqual([0, 9]);
  });

  it("drops the walkthrough when a review batch is cut, and runs it when it fits (NIC-1641)", () => {
    const walkthrough: PlannedBatch = { index: 9, kind: "walkthrough", tier: "fast" };
    const wanted = [review(0), review(1), walkthrough];
    const plan = (prCostPerDayUsd: number) =>
      planSpend({
        caps: { prCostPerDayUsd },
        snapshot: nothingSpent,
        override: false,
        wanted,
        prices,
        now: NOW,
      });
    expect(plan(1.5).dropped.map((batch) => batch.index)).toEqual([1, 9]);
    expect(plan(1.5).reserveUsd).toBe(1);
    expect([...plan(3).keep]).toEqual([0, 1, 9]);
  });

  it("stops a PR at its runs per day", () => {
    const plan = planSpend({
      caps: { runsPerPrPerDay: 3 },
      snapshot: { ...nothingSpent, prDayRuns: 3 },
      override: false,
      wanted: [judge(5), review(0)],
      prices,
      now: NOW,
    });
    expect(plan.keep.size).toBe(0);
    expect(plan.cap?.kind).toBe("pr_runs");
    expect(plan.reserveUsd).toBe(0);
  });

  it("lifts only the PR's caps for a review someone with write access asked for", () => {
    const input = {
      caps: { runsPerPrPerDay: 1, prCostPerDayUsd: 1, monthlyUsd: 50 },
      snapshot: { ...nothingSpent, prDayRuns: 5, prDayUsd: 30, monthUsd: 49.5 },
      wanted: [review(0)],
      prices,
      now: NOW,
    };
    expect(planSpend({ ...input, override: false }).cap?.kind).toBe("pr_runs");
    // Past the PR's caps, but the deployment's monthly cap still has $0.50: not a $1 batch.
    const lifted = planSpend({ ...input, override: true });
    expect(lifted.keep.size).toBe(0);
    expect(lifted.cap).toEqual({
      kind: "monthly",
      limitUsd: 50,
      resetsAt: new Date("2026-12-01T00:00:00Z"),
    });
    expect(
      planSpend({ ...input, snapshot: { ...input.snapshot, monthUsd: 10 }, override: true }).keep,
    ).toEqual(new Set([0]));
  });

  it("names the monthly cap when it ties with the PR's, since a PR can't lift it", () => {
    const plan = planSpend({
      caps: { prCostPerDayUsd: 5, repoMonthlyUsd: 5, monthlyUsd: 5 },
      snapshot: nothingSpent,
      override: false,
      wanted: Array.from({ length: 6 }, (_, i) => review(i)),
      prices,
      now: NOW,
    });
    expect(plan.keep.size).toBe(5);
    expect(plan.cap?.kind).toBe("monthly");
  });

  it("drops every later batch of a kind once one doesn't fit", () => {
    const plan = planSpend({
      caps: { monthlyUsd: 1.1 },
      snapshot: { ...nothingSpent, averageBatchUsd: 0.5 },
      override: false,
      // The judge's default estimate is under the average, so it fits after two reviews.
      wanted: [review(0), review(1), review(2), judge(3)],
      prices,
      now: NOW,
    });
    expect([...plan.keep].sort((a, b) => a - b)).toEqual([0, 1, 3]);
    expect(plan.dropped.map((batch) => batch.index)).toEqual([2]);
  });

  it("estimates only review batches at the average, others at their tier's default (NIC-1672)", () => {
    // An average under a judge's default no longer prices the judge: it's a review batch's.
    const fastDefault = (60_000 * 1 + 6_000 * 5) / 1e6;
    expect(batchEstimate(review(0), prices, 0.05)).toBe(0.05);
    expect(batchEstimate(judge(1), prices, 0.05)).toBeCloseTo(fastDefault);
    expect(batchEstimate(judge(1), prices, 5)).toBeCloseTo(fastDefault);
    for (const kind of ["walkthrough", "plan", "checks"] as const) {
      expect(batchEstimate({ kind, tier: "fast" }, prices, 0.05)).toBeCloseTo(fastDefault);
    }
  });

  it("estimates from its first tokens, or the tier's default, without history (NIC-2593)", () => {
    const plan = planSpend({
      caps: {},
      snapshot: { ...nothingSpent, averageBatchUsd: undefined },
      override: false,
      wanted: [review(0), judge(1)],
      prices,
      now: NOW,
    });
    expect(plan.reserveUsd).toBeCloseTo((100_000 * 3 + 20_000 * 15 + 60_000 * 1 + 6_000 * 5) / 1e6);
  });

  it("starts no review batch under a cap below one's estimate", () => {
    const capped = (prCostPerDayUsd: number) =>
      planSpend({
        caps: { prCostPerDayUsd },
        snapshot: { ...nothingSpent, averageBatchUsd: undefined },
        override: false,
        wanted: [review(0), review(1)],
        prices,
        now: NOW,
      });
    expect(capped(0.59)).toMatchObject({
      keep: new Set(),
      reserveUsd: 0,
      cap: { kind: "pr_cost" },
    });
    expect(capped(0.61).keep).toEqual(new Set([0]));
  });
});

describe("capReason", () => {
  it("says which cap, what didn't run and when it resets, within a summary bullet", () => {
    const reasons = [
      capReason(
        { kind: "pr_runs", limitRuns: 5, resetsAt: new Date("2026-11-16T00:00:00Z") },
        1,
        true,
      ),
      capReason(
        { kind: "pr_cost", limitUsd: 2, resetsAt: new Date("2026-11-16T00:00:00Z") },
        4,
        true,
      ),
      capReason(
        { kind: "repo_monthly", limitUsd: 150, resetsAt: new Date("2026-12-01T00:00:00Z") },
        12,
        true,
      ),
      capReason(
        { kind: "monthly", limitUsd: 1000, resetsAt: new Date("2026-12-01T00:00:00Z") },
        3,
        false,
      ),
    ];
    expect(reasons[0]).toContain("5 runs a day, so 1 batch wasn't run");
    expect(reasons[0]).toContain("2026-11-16 00:00 UTC");
    expect(reasons[0]).toContain("someone with write access runs once past it");
    expect(reasons[1]).toContain("$2.00 a day, so 4 batches weren't run");
    expect(reasons[2]).toContain("monthly spend cap of $150.00");
    expect(reasons[2]).toContain("only the deployment's config can raise it");
    expect(reasons[3]).toContain("the deployment reached its monthly spend cap of $1000.00");
    for (const reason of reasons) expect(reason.length).toBeLessThanOrEqual(200);
  });
});

describe("the deployment's monthly cap with several tenants (NIC-2435)", () => {
  const input = {
    caps: { monthlyUsd: 50, tenantMonthlyUsd: 30 },
    snapshot: { ...nothingSpent, monthUsd: 10 },
    override: true,
    wanted: [review(0), review(1)],
    prices,
    now: NOW,
  };

  it("counts what the other tenants spent, and the summary doesn't say what that is, or the cap's amount", () => {
    const partly = planSpend({ ...input, otherTenantsUsd: 38.5 });
    expect([...partly.keep]).toEqual([0]);
    const { keep, cap } = planSpend({ ...input, otherTenantsUsd: 41.25 });
    expect(keep.size).toBe(0);
    expect(cap).toEqual({
      kind: "monthly",
      limitUsd: 50,
      resetsAt: new Date("2026-12-01T00:00:00Z"),
    });
    const reason = cap === undefined ? "" : capReason(cap, 2, true);
    expect(reason).toBe(
      "the deployment reached its monthly spend cap, so 2 batches weren't run. It resets 2026-12-01 UTC; only the deployment's config can raise it",
    );
  });

  it("holds a tenant's own budget to its own spend", () => {
    const caps = { tenantMonthlyUsd: 30 };
    expect(planSpend({ ...input, caps, otherTenantsUsd: 1000 }).cap).toBeUndefined();
  });

  it("names the deployment's cap when a tenant's budget, lowered to it, is reached too", () => {
    const caps = { monthlyUsd: 50, tenantMonthlyUsd: 50 };
    const snapshot = { ...nothingSpent, monthUsd: 50 };
    for (const otherTenantsUsd of [0, 20]) {
      expect(planSpend({ ...input, caps, snapshot, otherTenantsUsd }).cap?.kind).toBe("monthly");
    }
  });

  it("reads the others before the ledger's lock, and only for the deployment's cap", async () => {
    const calls: string[] = [];
    const store = {
      otherTenantsMonthUsd: async () => {
        calls.push("others");
        return 41;
      },
      reserve: async (_run, _target, _now, decide) => {
        calls.push("reserve");
        const snapshot = { ...nothingSpent, monthUsd: 10 };
        return { snapshot, decision: decide(snapshot) };
      },
    } as Partial<SpendStore> as SpendStore;
    const reserve = (budgets: { monthlyUsd?: number }) =>
      reserveSpend(
        { store, budgets: budgetsSchema.parse(budgets) },
        { runId: "r", repo: "acme/web", prNumber: 1 },
        { caps: budgets, override: false, wanted: [review(0)], now: NOW },
        () => undefined,
      );
    expect((await reserve({ monthlyUsd: 50 })).cap?.kind).toBe("monthly");
    expect((await reserve({})).cap).toBeUndefined();
    expect(calls).toEqual(["others", "reserve", "reserve"]);
  });
});

describe("two tenants that reach the deployment's cap together (NIC-2435)", () => {
  it("are both stopped, reading the ledger as the app's login", async () => {
    const client = new PGlite({ extensions: { vector } });
    try {
      const db = drizzle(client);
      await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      const query = async (text: string, values?: unknown[]) => {
        const result = await client.query(text, values);
        return { ...result, rowCount: result.rows.length };
      };
      await ensureAppRole({ query } as never, "a-password-for-this-test");
      await client.exec(`set role ${APP_ROLE}`);
      const other = randomUUID();
      const tenant = { login: "other", accountType: "Organization" as const, plan: "pro" as const };
      await db.insert(tenants).values({ id: other, ...tenant });

      const budgets = budgetsSchema.parse({ monthlyUsd: 10 });
      const reserve = async (tenantId: string, batches: number, tenantCap?: number) => {
        const wanted = Array.from({ length: batches }, (_, index) => judge(index));
        const decision = await reserveSpend(
          { store: postgresSpend(db, tenantId), budgets },
          { runId: randomUUID(), repo: "acme/web", prNumber: 1 },
          { caps: capsFor(budgets, { monthlyUsd: tenantCap }), override: false, wanted, now: NOW },
          () => undefined,
        );
        return {
          ran: wanted.filter((batch) => decision.runs(batch.index)).length,
          cap: decision.cap?.kind,
        };
      };
      // Each judge batch is estimated at $0.09, so $10 is room for 111 of them.
      expect(await reserve(DEFAULT_TENANT_ID, 60)).toEqual({ ran: 60, cap: undefined });
      expect(await reserve(other, 60)).toEqual({ ran: 51, cap: "monthly" });
      expect(await reserve(DEFAULT_TENANT_ID, 1)).toEqual({ ran: 0, cap: "monthly" });
      expect(await reserve(other, 1)).toEqual({ ran: 0, cap: "monthly" });
      // A tenant's own budget still counts its own $4.59 only.
      budgets.monthlyUsd = 100;
      expect(await reserve(other, 1, 5)).toEqual({ ran: 1, cap: undefined });
      expect(await reserve(other, 10, 5)).toEqual({ ran: 3, cap: "tenant_monthly" });
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("a tenant's cap per repository (NIC-2420)", () => {
  const deploy = budgetsSchema.parse({ perRepoMonthlyUsd: 50, monthlyUsd: 500 });
  const repo = { per_pull_request: {}, monthly_usd: 30 };

  it("counts only when it's lower than the repository cap that applies", () => {
    const own = { repoMonthlyUsd: 20, repoMonthlyByTenant: true };
    expect(capsFor(deploy, { perRepoMonthlyUsd: 20 }, repo)).toEqual({ ...own, monthlyUsd: 500 });
    expect(capsFor(budgetsSchema.parse({}), { perRepoMonthlyUsd: 20 })).toEqual(own);
    for (const perRepoMonthlyUsd of [30, 40, undefined]) {
      expect(capsFor(deploy, { perRepoMonthlyUsd }, repo)).toEqual({
        repoMonthlyUsd: 30,
        repoMonthlyByRepo: true,
        monthlyUsd: 500,
      });
    }
    expect(capsFor(deploy, undefined)).toEqual({ repoMonthlyUsd: 50, monthlyUsd: 500 });
  });

  it("is checked against the repository's month, and says who can raise it", () => {
    const { cap } = planSpend({
      caps: capsFor(budgetsSchema.parse({}), { perRepoMonthlyUsd: 1_000_000 }),
      snapshot: { ...nothingSpent, repoMonthUsd: 1_000_000, monthUsd: 1_000_000 },
      override: true,
      wanted: [review(0)],
      prices,
      now: NOW,
    });
    expect(cap).toEqual({
      kind: "repo_monthly",
      limitUsd: 1_000_000,
      byTenant: true,
      resetsAt: new Date("2026-12-01T00:00:00Z"),
    });
    const reason = cap === undefined ? "" : capReason(cap, 100, false);
    expect(reason).toBe(
      "this repository reached its organization's monthly cap of $1000000.00 per repository, so 100 batches weren't run. It resets 2026-12-01 UTC; an organization owner can raise it in the dashboard",
    );
    // The most a summary bullet holds.
    expect(reason.length).toBeLessThanOrEqual(200);
  });
});

describe("a repository's own monthly cap (NIC-2427)", () => {
  const own = (monthly_usd: number) => ({ per_pull_request: {}, monthly_usd });

  it("is the repository's only when it's lower than the deployment's", () => {
    const deploy = budgetsSchema.parse({ perRepoMonthlyUsd: 50 });
    expect(capsFor(deploy, undefined, own(30))).toEqual({
      repoMonthlyUsd: 30,
      repoMonthlyByRepo: true,
    });
    for (const usd of [50, 60]) {
      expect(capsFor(deploy, undefined, own(usd))).toEqual({ repoMonthlyUsd: 50 });
    }
  });

  it("says where to raise it, within a summary bullet", () => {
    const { cap } = planSpend({
      caps: capsFor(budgetsSchema.parse({}), undefined, own(1_000_000)),
      snapshot: { ...nothingSpent, repoMonthUsd: 1_000_000, monthUsd: 1_000_000 },
      override: true,
      wanted: [review(0)],
      prices,
      now: NOW,
    });
    const reason = cap === undefined ? "" : capReason(cap, 100, false);
    expect(reason).toBe(
      "this repository reached its own monthly cap of $1000000.00, so 100 batches weren't run. It resets 2026-12-01 UTC; raise budgets.monthly_usd in .lgtmoose.yaml, up to any other cap per repository",
    );
    expect(reason.length).toBeLessThanOrEqual(200);
  });
});

describe("liftsPrCaps", () => {
  const log = () => undefined;

  it("lifts for a review command from someone GitHub says can write", async () => {
    const permission = vi.fn(async () => "write");
    expect(await liftsPrCaps({ requested: "review", actor: "dana" }, permission, log)).toBe(true);
    expect(await liftsPrCaps({ requested: "full_review", actor: "dana" }, permission, log)).toBe(
      true,
    );
    expect(permission).toHaveBeenCalledWith("dana");
  });

  it("doesn't lift for read or triage access, a push, a replies run or a failed lookup", async () => {
    expect(await liftsPrCaps({ requested: "review", actor: "eve" }, async () => "read", log)).toBe(
      false,
    );
    expect(
      await liftsPrCaps({ requested: "review", actor: "eve" }, async () => "triage", log),
    ).toBe(false);
    expect(await liftsPrCaps({ actor: "dana" }, async () => "admin", log)).toBe(false);
    expect(
      await liftsPrCaps({ requested: "replies", actor: "dana" }, async () => "admin", log),
    ).toBe(false);
    expect(await liftsPrCaps({ requested: "review" }, async () => "admin", log)).toBe(false);
    // A verify run's decision (NIC-1396), queued as the PR's author, or an override's (NIC-2197):
    // nobody asked for a review.
    for (const mark of [{ verifySettled: true }, { overrideDecision: true }] as const) {
      const decision = { requested: "review", actor: "dana", ...mark };
      expect(await liftsPrCaps(decision, async () => "admin", log)).toBe(false);
    }
    expect(
      await liftsPrCaps(
        { requested: "review", actor: "dana" },
        async () => {
          throw new Error("GitHub is down");
        },
        log,
      ),
    ).toBe(false);
    expect(await liftsPrCaps({ requested: "review", actor: "dana" }, undefined, log)).toBe(false);
  });
});

describe("quietlyCapped", () => {
  const cap = { kind: "monthly" as const, limitUsd: 10, resetsAt: NOW };
  const run = { runId: "r2", pullRequestId: "p1" };

  it("is quiet for runs for replies and explains", async () => {
    const spend = { lastCapped: vi.fn(async () => undefined) };
    expect(await quietlyCapped(spend, run, "replies", "abc", cap)).toBe(true);
    expect(await quietlyCapped(spend, run, "explain", "abc", cap)).toBe(true);
  });

  it("is quiet when the head's latest posted run was stopped by the same cap", async () => {
    expect(
      await quietlyCapped({ lastCapped: async () => "monthly" }, run, undefined, "abc", cap),
    ).toBe(true);
    expect(
      await quietlyCapped({ lastCapped: async () => "pr_cost" }, run, "review", "abc", cap),
    ).toBe(false);
    expect(
      await quietlyCapped({ lastCapped: async () => undefined }, run, undefined, "abc", cap),
    ).toBe(false);
  });
});

describe("runCost", () => {
  it("prices each dispatched batch's reported tokens by its tier", async () => {
    const keys = runKeys("11111111-2222-4333-8444-555555555555");
    const objects = new Map<string, string>([
      [
        keys.batchOutput(0),
        JSON.stringify({
          version: 1,
          index: 0,
          findings: [],
          transcriptKeys: [],
          usage: { inputTokens: 1_000_000, outputTokens: 0 },
        }),
      ],
      [
        keys.batchOutput(1),
        JSON.stringify({
          version: 1,
          index: 1,
          error: "timed out",
          transcriptKeys: [],
          usage: { inputTokens: 1_000_000 },
        }),
      ],
      [keys.batchOutput(2), "not json"],
    ]);
    const store = { getText: async (key: string) => objects.get(key) } as never;
    const { costUsd, ownKeyUsd } = await runCost(
      store,
      "11111111-2222-4333-8444-555555555555",
      [
        { index: 0, tier: "standard" },
        { index: 1, tier: "fast" },
        { index: 2, tier: "fast" },
      ],
      { budgets: budgetsSchema.parse({}) },
    );
    // 3 (standard) + 1 (fast) + the fast default for the unreadable one.
    expect(costUsd).toBeCloseTo(3 + 1 + (60_000 * 1 + 6_000 * 5) / 1e6, 6);
    expect(ownKeyUsd).toBe(0);
  });

  it("prices each attempt by the model of the provider that ran it (NIC-2449)", async () => {
    const RUN = "11111111-2222-4333-8444-555555555555";
    const usage = { inputTokens: 1_000_000 };
    const output = JSON.stringify({
      version: 1,
      index: 0,
      findings: [],
      transcriptKeys: [],
      usage,
    });
    const store = { getText: async () => output } as never;
    const shared = {
      harness: "claude-code",
      auth: "api-key",
      credentials: "shared",
    } as const;
    const spend = {
      budgets: budgetsSchema.parse({}),
      providers: {
        dear: { ...shared, models: { standard: "opus" } },
        cheap: { ...shared, models: { standard: "haiku" } },
        codex: { ...shared, harness: "codex", models: { standard: "gpt-5-codex" } } as const,
      },
    };
    const attempt = (position: number, providerId: string, reason: string) => ({
      position,
      credential: { kind: "provider" as const, providerId },
      outcome: reason === "reviewed" ? ("reviewed" as const) : ("fell_back" as const),
      reason,
      usage,
      at: NOW.toISOString(),
    });
    const split = (attempts: Parameters<typeof attemptSpend>[0]) =>
      runCost(store, RUN, [{ index: 0, tier: "standard", ...attemptSpend(attempts) }], spend);
    const cost = async (attempts: Parameters<typeof attemptSpend>[0]) =>
      (await split(attempts)).costUsd;
    expect(await cost([attempt(1, "dear", "reviewed")])).toBe(5);
    expect(await cost([attempt(1, "cheap", "reviewed")])).toBe(1);
    expect(await cost([attempt(1, "codex", "reviewed")])).toBe(3);
    // The one it fell back from, at its own model, and the one that reviewed at its own.
    expect(await cost([attempt(1, "dear", "shallow"), attempt(2, "cheap", "reviewed")])).toBe(6);
    // A provider the config no longer has: the tier's price. No record: as it was estimated.
    expect(await cost([attempt(1, "gone", "reviewed")])).toBe(3);
    expect(await cost([])).toBe(5);
    expect(batchEstimate({ kind: "review", tier: "standard" }, tierPrices(spend), undefined)).toBe(
      (100_000 * 5 + 20_000 * 25) / 1e6,
    );

    // The same costs, with what the tenant's own key paid for apart (NIC-2447).
    const own = (position: number, providerId: string, reason: string) => {
      const { credential, ...rest } = attempt(position, providerId, reason);
      return { ...rest, credential: { ...credential, isByo: true } };
    };
    const paid = (costUsd: number, ownKeyUsd: number) => ({ costUsd, ownKeyUsd });
    expect(await split([own(1, "dear", "reviewed")])).toEqual(paid(5, 5));
    const fellBack = [own(1, "dear", "shallow"), attempt(2, "cheap", "reviewed")];
    expect(await split(fellBack)).toEqual(paid(6, 5));
    const ontoOwn = [attempt(1, "dear", "shallow"), own(2, "cheap", "reviewed")];
    expect(await split(ontoOwn)).toEqual(paid(6, 1));
    // Stopped after its own key's limit: the output may be a shared provider's by now.
    expect(await split([own(1, "dear", "shallow")])).toEqual(paid(5, 0));
  });
});

describe("an output the PR author's own plan paid for (NIC-2596)", () => {
  const RUN = "11111111-2222-4333-8444-555555555555";
  const spend = { budgets: budgetsSchema.parse({}) };
  const usage = { inputTokens: 200_000, outputTokens: 20_000, costUsd: 0.8 };
  const person = (reason: string): BatchAttempt => ({
    position: 0,
    credential: { kind: "person", userId: 7, providerId: "claude" },
    outcome: "fell_back",
    reason,
    usage,
    at: NOW.toISOString(),
  });
  /** A shared provider's task that died: no output was found that it wrote. */
  const died = (isByo = false): BatchAttempt => ({
    position: 1,
    credential: { kind: "provider", providerId: "shared", ...(isByo ? { isByo } : {}) },
    outcome: "failed",
    reason: "attempt failed",
    at: NOW.toISOString(),
  });
  const settle = (attempts: BatchAttempt[], left: object) => {
    const text = JSON.stringify({ version: 1, index: 0, transcriptKeys: [], ...left });
    const batches = [{ index: 0, tier: "standard", ...attemptSpend(attempts) }];
    const store = { getText: async () => text };
    return settledCost(store, RUN, batches, new Set([0]), spend);
  };

  it.each(["plan_limit", "shallow"])(
    "isn't charged to the deployment when a shared provider's task after its %s left none",
    async (reason) => {
      // The person's output still stands: the shared attempt counts at the default, not at $0.90.
      const cost = await settle([person(reason), died()], { error: `${reason}: no`, usage });
      expect(cost.costUsd).toBeCloseTo(0.27);
      expect(cost.review).toEqual({ costUsd: 0, batches: 0 });
      // Nor when that attempt was never recorded, as on a run that was stopped.
      const stopped = await settle([person(reason)], { error: `${reason}: no`, usage });
      expect(stopped.costUsd).toBeCloseTo(0.27);
    },
  );

  it("prices the default at the shared provider that ran", async () => {
    const shared = { harness: "claude-code", auth: "api-key", credentials: "shared" } as const;
    const providers = { shared: { ...shared, models: { standard: "opus" } } };
    const text = JSON.stringify({
      version: 1,
      index: 0,
      transcriptKeys: [],
      error: "plan_limit: no",
      usage,
    });
    const { costUsd } = await runCost(
      { getText: async () => text },
      RUN,
      [{ index: 0, tier: "standard", ...attemptSpend([person("plan_limit"), died()]) }],
      { ...spend, providers },
    );
    expect(costUsd).toBeCloseTo((60_000 * 5 + 6_000 * 25) / 1e6);
  });

  it("still counts an output a shared provider wrote over it without a record of its usage", async () => {
    const own = { inputTokens: 400_000 };
    for (const attempts of [[person("plan_limit"), died()], [person("plan_limit")]]) {
      expect((await settle(attempts, { findings: [], usage: own })).costUsd).toBeCloseTo(1.2);
    }
  });
});

describe("the tenant's own key after the PR author's credential (NIC-2605)", () => {
  const RUN = "11111111-2222-4333-8444-555555555555";
  const usage = { inputTokens: 200_000, outputTokens: 20_000 };
  type Attempt = Omit<BatchAttempt, "position" | "at">;
  const author = (reason: string): Attempt => ({
    credential: { kind: "person", userId: 7, providerId: "mine" },
    outcome: "fell_back",
    reason,
    ...(reason === "busy" ? {} : { usage }),
  });
  const own = { kind: "provider" as const, providerId: "own", isByo: true };
  const shared = { kind: "provider" as const, providerId: "shared" };
  const died = (credential: Attempt["credential"]): Attempt => ({
    credential,
    outcome: "failed",
    reason: "attempt failed",
  });
  const limited = author("plan_limit");
  const noOutput: Attempt = { credential: shared, outcome: "fell_back", reason: "no output" };
  const sharedLimit: Attempt = { ...noOutput, reason: "rate_limit", usage };

  // $0.27 is the default price; $0.90 is what `usage` costs.
  it.each<[string, Attempt[], boolean, number, number]>([
    ["the author hit a limit, then the own key died", [limited, died(own)], true, 0.27, 0.27],
    ["the author was busy, then the own key died", [author("busy"), died(own)], false, 0.27, 0.27],
    ["the own key died, without the author", [died(own)], false, 0.27, 0.27],
    ["the author hit a limit, then a shared one died", [limited, died(shared)], true, 0.27, 0],
    ["a shared one left none between", [limited, noOutput, died(own)], true, 0.27, 0],
    ["a shared one's output stands", [limited, sharedLimit, died(own)], true, 0.9, 0],
    ["only the author's fallback is recorded", [limited], true, 0.27, 0],
    [
      "the author's own plan ran it",
      [{ ...limited, outcome: "failed", reason: "failed (no fallback for this failure)" }],
      true,
      0,
      0,
    ],
  ])(
    "splits it the same in post and the reconciler: %s",
    async (_, attempts, wrote, usd, ownUsd) => {
      const keys = runKeys(RUN);
      const objects = new Map(
        attempts.map((attempt, position) => [
          keys.batchAttempt(0, position),
          JSON.stringify({ ...attempt, position, at: NOW.toISOString() }),
        ]),
      );
      const error = "plan_limit: no";
      if (wrote) {
        const text = { version: 1, index: 0, transcriptKeys: [], error, usage };
        objects.set(keys.batchOutput(0), JSON.stringify(text));
      }
      const getText = async (key: string) => objects.get(key);
      const settled: [string, number, unknown, number?][] = [];
      const settle = async (...args: [string, number, unknown, number?]) => {
        settled.push(args);
        return undefined;
      };
      const budgets = budgetsSchema.parse({});
      const deps = {
        store: { getText },
        runs: { recordBatchCredentials: async () => undefined },
        spend: { budgets, store: { settle } },
        log: () => undefined,
      } as unknown as ControlDeps;
      const manifest = { review: { jobs: [{ index: 0, prompt: "p" }], config: {} } };
      await settleSpend(deps, RUN, manifest as never, "acme/shop");
      await settleStaleSpend(
        {
          store: {
            ...noTotals,
            unsettled: async () => [
              {
                runId: RUN,
                costUsd: 0.27,
                batches: 1,
                dispatched: [{ index: 0, tier: "standard" as const }],
              },
            ],
            settle: settle as never,
          },
          budgets,
        },
        { getText },
        NOW,
        () => undefined,
        6 * 3600 * 1000,
      );
      expect(settled).toHaveLength(2);
      for (const [, costUsd, , ownKeyUsd] of settled) {
        expect(costUsd).toBeCloseTo(usd, 6);
        expect(ownKeyUsd ?? 0).toBeCloseTo(ownUsd, 6);
      }
    },
  );
});

describe("crossed and spendAlerts", () => {
  it("finds the thresholds a total passed", () => {
    expect(crossed(40, 60, 100)).toEqual([0.5]);
    expect(crossed(40, 100, 100)).toEqual([0.5, 0.8, 1]);
    expect(crossed(85, 90, 100)).toEqual([]);
    expect(crossed(0, 1, 0)).toEqual([1]);
  });

  it("logs BudgetUsed and one alert per threshold passed, with no more than totals", async () => {
    const log = vi.fn();
    await spendAlerts(
      {
        monthTotals: async () => ({ monthUsd: 12, repos: new Map([["acme/web", 55]]) }),
        otherTenantsMonthUsd: async () => 70,
      },
      { repo: "acme/web", addedUsd: 10 },
      { monthlyUsd: 100, repoMonthlyUsd: 100 },
      NOW,
      log,
    );
    const metric = log.mock.calls.find(([message]) => message === "spend");
    expect(metric?.[1]).toMatchObject({ BudgetUsed: 82 });
    const alerts = log.mock.calls.filter(([message]) => message === "spend cap alert");
    expect(alerts.map(([, fields]) => fields)).toEqual([
      { scope: "deployment", percent: 80, spentUsd: 82, capUsd: 100 },
      { scope: "repo acme/web", percent: 50, spentUsd: 55, capUsd: 100 },
    ]);
  });

  it("leaves a tenant's own key out of the deployment's total only (NIC-2447)", async () => {
    const alerts = async (ownKeyUsd: number, added: number) => {
      const log = vi.fn();
      await spendAlerts(
        {
          monthTotals: async () => ({
            monthUsd: 60,
            ownKeyUsd,
            repos: new Map([["acme/web", 55]]),
          }),
          otherTenantsMonthUsd: async () => 30,
        },
        { repo: "acme/web", addedUsd: 20, ownKeyUsd: added },
        { monthlyUsd: 100, repoMonthlyUsd: 100 },
        NOW,
        log,
      );
      return log.mock.calls.map(([, fields]) => fields as unknown);
    };
    const repo = { scope: "repo acme/web", percent: 50, spentUsd: 55, capUsd: 100 };
    // $90 of $100 with it, $52 without: this run took the deployment there by $5, not $20.
    expect(await alerts(38, 15)).toEqual([
      expect.objectContaining({ BudgetUsed: 52 }),
      { scope: "deployment", percent: 50, spentUsd: 52, capUsd: 100 },
      repo,
    ]);
    expect(await alerts(38, 20)).toEqual([expect.objectContaining({ BudgetUsed: 52 }), repo]);
  });

  it("does nothing without a monthly cap", async () => {
    const monthTotals = vi.fn();
    const otherTenantsMonthUsd = vi.fn();
    const store = { monthTotals, otherTenantsMonthUsd };
    await spendAlerts(store, { repo: "acme/web", addedUsd: 1 }, {}, NOW, () => undefined);
    expect(monthTotals).not.toHaveBeenCalled();
    expect(otherTenantsMonthUsd).not.toHaveBeenCalled();
  });

  it("reads no other tenant's spend for a repository's cap alone (NIC-2435)", async () => {
    const otherTenantsMonthUsd = vi.fn();
    const store = { ...noTotals, otherTenantsMonthUsd };
    const caps = { repoMonthlyUsd: 5 };
    await spendAlerts(store, { repo: "acme/web", addedUsd: 1 }, caps, NOW, () => undefined);
    expect(otherTenantsMonthUsd).not.toHaveBeenCalled();
  });
});

describe("readBudgets", () => {
  it("reads LGTMOOSE_BUDGETS, or no caps when it's unset", () => {
    expect(readBudgets({}).monthlyUsd).toBeUndefined();
    expect(readBudgets({ LGTMOOSE_BUDGETS: '{"monthlyUsd":250}' }).monthlyUsd).toBe(250);
  });

  it("fails rather than run without caps someone set", () => {
    expect(() => readBudgets({ LGTMOOSE_BUDGETS: "{monthly" })).toThrow(/valid JSON/);
    expect(() => readBudgets({ LGTMOOSE_BUDGETS: '{"monthlyUsd":-5}' })).toThrow(/invalid/);
  });
});

describe("budgetsWithOverrides", () => {
  it("puts the runtime setting overrides over the file's budgets (NIC-1408)", () => {
    const file = readBudgets({ LGTMOOSE_BUDGETS: '{"monthlyUsd":100,"perRepoMonthlyUsd":40}' });
    const { budgets, tenantBounds, multiTenant } = budgetsWithOverrides(
      file,
      { "budgets.monthlyUsd": 250 },
      false,
    );
    expect(budgets.monthlyUsd).toBe(250);
    expect(budgets.perRepoMonthlyUsd).toBe(40);
    expect(tenantBounds).toEqual({ monthlyUsd: 250 });
    expect(multiTenant).toBe(false);
    const own = budgetsWithOverrides(file, { "budgets.prices.fast.input": 2 }, false);
    expect(own.budgets.prices).toEqual({ fast: { input: 2 } });
    expect(budgetsWithOverrides(file, {}, false).budgets).toEqual(file);
  });

  it("keeps the file's monthly cap for the deployment with several tenants (NIC-2435)", () => {
    const file = readBudgets({ LGTMOOSE_BUDGETS: '{"monthlyUsd":100}' });
    const overrides = { "budgets.monthlyUsd": 50, "budgets.perRepoMonthlyUsd": 40 };
    // The file's prices, even over a stored one that a later release would refuse.
    const priced = { ...overrides, "budgets.prices.fast.input": -1 };
    expect(budgetsWithOverrides(file, priced, true)).toEqual({
      budgets: { ...file, perRepoMonthlyUsd: 40 },
      tenantBounds: { ownMonthlyUsd: 50 },
      multiTenant: true,
    });
    expect(budgetsWithOverrides(file, {}, true)).toEqual({
      budgets: file,
      tenantBounds: {},
      multiTenant: true,
    });
    const uncapped = budgetsWithOverrides(readBudgets({}), overrides, true);
    expect(uncapped.budgets.monthlyUsd).toBeUndefined();
    expect(uncapped.tenantBounds).toEqual({ ownMonthlyUsd: 50 });
  });

  it("fails rather than run without the caps an owner set, when they're invalid", () => {
    for (const multiTenant of [true, false]) {
      expect(() =>
        budgetsWithOverrides(readBudgets({}), { "budgets.monthlyUsd": -1 }, multiTenant),
      ).toThrow(/runtime settings are invalid/);
    }
  });
});

describe("settleStaleSpend", () => {
  const RUN = "11111111-2222-4333-8444-555555555555";

  it("keeps a batch that left no output at the run's estimate per batch", async () => {
    const settle = vi.fn(async () => undefined);
    const output = JSON.stringify({
      version: 1,
      index: 0,
      findings: [],
      transcriptKeys: [],
      usage: { inputTokens: 1_000_000 },
    });
    const settled = await settleStaleSpend(
      {
        store: {
          ...noTotals,
          unsettled: async () => [
            {
              runId: RUN,
              costUsd: 2,
              batches: 2,
              dispatched: [
                { index: 0, tier: "standard" },
                { index: 1, tier: "standard" },
              ],
            },
          ],
          settle,
        },
        budgets: budgetsSchema.parse({}),
      },
      { getText: async (key) => (key === runKeys(RUN).batchOutput(0) ? output : undefined) },
      NOW,
      () => undefined,
      6 * 3600 * 1000,
    );
    expect(settled).toBe(1);
    // $3 for the batch that reported, $1 (the estimate) for the one that didn't.
    expect(settle).toHaveBeenCalledWith(RUN, 4, undefined, 0);
  });

  it("counts nothing for a batch prepare reserved and then left out (NIC-1671)", async () => {
    const settledAt = async (authorBudgetLeftOut: unknown, settleFacts?: unknown) => {
      const settle = vi.fn(async (_runId: string, _costUsd: number) => undefined);
      const dispatched = [0, 1].map((index) => ({ index, tier: "standard" }));
      await settleStaleSpend(
        {
          store: {
            ...noTotals,
            unsettled: async () => [
              { runId: RUN, costUsd: 2, batches: 2, dispatched, settleFacts },
            ],
            settle,
          },
          budgets: budgetsSchema.parse({}),
          manifests: true,
        },
        {
          getText: async (key) =>
            key === runKeys(RUN).prepared ? JSON.stringify({ authorBudgetLeftOut }) : undefined,
        },
        NOW,
        () => undefined,
        6 * 3600 * 1000,
      );
      return settle.mock.calls[0]?.[1];
    };
    // Batch 0 ran and left no output, so it keeps its $1 estimate; batch 1 never ran.
    expect(await settledAt([1])).toBe(1);
    // A manifest from before, or a malformed one: every reserved batch counts.
    expect(await settledAt(undefined)).toBe(2);
    expect(await settledAt("1")).toBe(2);
    // The row's facts come first (NIC-2472). Damaged, the manifest docker compose can read does.
    const facts = { version: 1, firstShared: 1, review: [0], authorOnly: [], leftOut: [] };
    expect(await settledAt([1], facts)).toBe(2);
    expect(await settledAt([1], { ...facts, leftOut: [-1] })).toBe(1);
  });

  it("leaves out a superseded run's batches its PR author's own plan paid for (NIC-1230)", async () => {
    const settle = vi.fn(async () => undefined);
    const keys = runKeys(RUN);
    const at = "2026-12-01T10:00:00.000Z";
    const output = (index: number) =>
      JSON.stringify({
        version: 1,
        index,
        findings: [],
        transcriptKeys: [],
        usage: { costUsd: 1 },
      });
    const objects = new Map<string, string>([
      // Batch 0: reviewed on the author's token. Batch 1: failed there (a timeout), nothing after.
      // Batch 2: fell back from it to Bedrock, which reviewed it. Batch 3: no attempts recorded.
      // Batch 4: never started (NIC-2469).
      [keys.batchNeverStarted(4), NEVER_STARTED],
      [
        keys.batchAttempt(0, 0),
        JSON.stringify({
          position: 0,
          credential: { kind: "person", userId: 42 },
          outcome: "reviewed",
          reason: "reviewed",
          at,
        }),
      ],
      [
        keys.batchAttempt(1, 0),
        JSON.stringify({
          position: 0,
          credential: { kind: "person", userId: 42 },
          outcome: "failed",
          reason: "failed (no fallback for this failure)",
          at,
        }),
      ],
      [
        keys.batchAttempt(2, 0),
        JSON.stringify({
          position: 0,
          credential: { kind: "person", userId: 42 },
          outcome: "fell_back",
          reason: "plan_limit",
          at,
        }),
      ],
      [
        keys.batchAttempt(2, 1),
        JSON.stringify({
          position: 1,
          credential: { kind: "provider", providerId: "bedrock" },
          outcome: "reviewed",
          reason: "reviewed",
          at,
        }),
      ],
      ...[0, 1, 2, 3].map((index) => [keys.batchOutput(index), output(index)] as [string, string]),
    ]);
    const log = vi.fn();
    await settleStaleSpend(
      {
        store: {
          ...noTotals,
          unsettled: async () => [
            {
              runId: RUN,
              costUsd: 5,
              batches: 5,
              dispatched: [0, 1, 2, 3, 4].map((index) => ({ index, tier: "standard" as const })),
            },
          ],
          settle,
        },
        budgets: budgetsSchema.parse({}),
      },
      { getText: async (key) => objects.get(key) },
      NOW,
      log,
      6 * 3600 * 1000,
    );
    // Only batches 2 and 3, at $1 each. With no manifest, nothing says they're the review's, so
    // the run has no share for the average. The one that never started isn't the author's.
    expect(settle).toHaveBeenCalledWith(RUN, 2, undefined, 0);
    expect(log).toHaveBeenCalledWith(
      "spend settled without a post",
      expect.objectContaining({ paidByAuthor: 2 }),
    );
    // A run whose every batch ran on the author's plan settles at nothing.
    settle.mockClear();
    await settleStaleSpend(
      {
        store: {
          ...noTotals,
          unsettled: async () => [
            { runId: RUN, costUsd: 2, batches: 2, dispatched: [{ index: 0, tier: "standard" }] },
          ],
          settle,
        },
        budgets: budgetsSchema.parse({}),
      },
      { getText: async (key) => objects.get(key) },
      NOW,
      () => undefined,
      6 * 3600 * 1000,
    );
    expect(settle).toHaveBeenCalledWith(RUN, 0, { costUsd: 0, batches: 0 }, 0);
  });

  it("settles the review batches' share apart, only those the deployment paid for (NIC-2109)", async () => {
    const keys = runKeys(RUN);
    const attempt = (credential: object) =>
      JSON.stringify({
        position: 0,
        credential,
        outcome: "reviewed",
        reason: "reviewed",
        at: "2026-12-01T10:00:00.000Z",
      });
    const settledAs = async (input: {
      byAuthor: number[];
      dispatched: { index: number; tier: string }[];
      reviews?: number[];
      manifest?: string;
    }) => {
      const { byAuthor, dispatched, reviews } = input;
      const objects = new Map<string, string>();
      if (reviews !== undefined) {
        const jobs = reviews.map((index) => ({ index }));
        objects.set(keys.prepared, JSON.stringify({ review: { jobs } }));
      }
      if (input.manifest !== undefined) objects.set(keys.prepared, input.manifest);
      for (const { index } of dispatched) {
        const credential = byAuthor.includes(index)
          ? { kind: "person", userId: 42 }
          : { kind: "provider", providerId: "bedrock" };
        objects.set(keys.batchAttempt(index, 0), attempt(credential));
        // $1 a review batch, $0.10 a fast one.
        const costUsd = reviews?.includes(index) === false ? 0.1 : 1;
        objects.set(
          keys.batchOutput(index),
          JSON.stringify({
            version: 1,
            index,
            findings: [],
            transcriptKeys: [],
            usage: { costUsd },
          }),
        );
      }
      const settle = vi.fn(async (..._args: Parameters<SpendStore["settle"]>) => undefined);
      await settleStaleSpend(
        {
          store: {
            ...noTotals,
            unsettled: async () => [
              { runId: RUN, costUsd: 9, batches: dispatched.length, dispatched },
            ],
            settle,
          },
          budgets: budgetsSchema.parse({}),
          manifests: true,
        },
        { getText: async (key) => objects.get(key) },
        NOW,
        () => undefined,
        0,
      );
      expect(settle).toHaveBeenCalledOnce();
      const [, costUsd, review] = settle.mock.calls[0]!;
      return { costUsd, review };
    };
    const standard = (index: number) => ({ index, tier: "standard" });
    const fast = (index: number) => ({ index, tier: "fast" });

    // The author paid for every review batch, or for the whole run: nothing for the average.
    expect(
      await settledAs({
        byAuthor: [0, 1],
        dispatched: [standard(0), standard(1)],
        reviews: [0, 1],
      }),
    ).toEqual({ costUsd: 0, review: { costUsd: 0, batches: 0 } });
    expect(
      await settledAs({ byAuthor: [0], dispatched: [standard(0), fast(1)], reviews: [0] }),
    ).toEqual({ costUsd: 0.1, review: { costUsd: 0, batches: 0 } });
    // Mixed payers: the deployment's review batch alone.
    expect(
      await settledAs({
        byAuthor: [0],
        dispatched: [standard(0), standard(1), fast(2)],
        reviews: [0, 1],
      }),
    ).toEqual({ costUsd: 1.1, review: { costUsd: 1, batches: 1 } });
    // A run that only judged replies has no review batch.
    expect(await settledAs({ byAuthor: [], dispatched: [fast(0)], reviews: [] })).toEqual({
      costUsd: 0.1,
      review: { costUsd: 0, batches: 0 },
    });
    // No readable manifest says which are the review's: no share, unless the author paid for all.
    for (const manifest of [undefined, "{}", '{"review":{"jobs":7}}']) {
      const unknown = {
        dispatched: [standard(0)],
        ...(manifest === undefined ? {} : { manifest }),
      };
      expect(await settledAs({ byAuthor: [], ...unknown })).toEqual({ costUsd: 1 });
      expect(await settledAs({ byAuthor: [0], ...unknown })).toEqual({
        costUsd: 0,
        review: { costUsd: 0, batches: 0 },
      });
    }
  });

  it("asks only for reservations older than the cut-off, and logs a failure", async () => {
    const unsettled = vi.fn(async () => [
      { runId: RUN, costUsd: 1, batches: 1, dispatched: [{ index: 0, tier: "fast" }] },
    ]);
    const log = vi.fn();
    const settled = await settleStaleSpend(
      {
        store: {
          ...noTotals,
          unsettled,
          settle: async () => {
            throw new Error("database down");
          },
        },
        budgets: budgetsSchema.parse({}),
      },
      { getText: async () => undefined },
      NOW,
      log,
      60_000,
    );
    expect(unsettled).toHaveBeenCalledWith(new Date(NOW.getTime() - 60_000), expect.any(Number));
    expect(settled).toBe(0);
    expect(log).toHaveBeenCalledWith("stale spend not settled", expect.anything());
  });
});

describe("a stale run whose records can't be read for now (NIC-2474)", () => {
  const HOUR = 3600 * 1000;
  const runOf = (n: number) => `11111111-2222-4333-8444-${String(n).padStart(12, "0")}`;
  const facts = { version: 1, firstShared: 1, review: [0], authorOnly: [], leftOut: [] };
  const output = JSON.stringify({
    version: 1,
    index: 0,
    findings: [],
    transcriptKeys: [],
    usage: { costUsd: 3 },
  });

  /** One pass over runs reserved at $1 and `hours` old; `read` gives an object, or throws. */
  async function pass(
    hours: readonly number[],
    read: (key: string) => string | undefined,
    options: { settleFacts?: unknown; manifests?: boolean } = { settleFacts: facts },
  ) {
    const settled: [string, number][] = [];
    const log = vi.fn();
    const count = await settleStaleSpend(
      {
        store: {
          ...noTotals,
          unsettled: async (_before, limit) =>
            hours
              .map((age, n) => ({
                runId: runOf(n),
                costUsd: 1,
                batches: 1,
                dispatched: [{ index: 0, tier: "standard" }],
                settleFacts: options.settleFacts,
                reservedAt: new Date(NOW.getTime() - age * HOUR),
              }))
              .slice(0, limit),
          settle: async (runId, costUsd) => void settled.push([runId, costUsd]),
        },
        budgets: budgetsSchema.parse({}),
        ...(options.manifests === undefined ? {} : { manifests: options.manifests }),
      },
      { getText: async (key) => read(key) },
      NOW,
      log,
      6 * HOUR,
    );
    expect(count).toBe(settled.length);
    return { settled, messages: log.mock.calls.map(([message]) => String(message)) };
  }
  const throttled = (name: string) => (key: string) => {
    if (key.endsWith(name)) throw new Error("SlowDown");
    return undefined;
  };
  const WAITS = "stale spend waits for records it couldn't read";
  const SETTLED = ["spend settled without a post", "stale spend records not read"];

  it("waits until the run is 12 hours old, then settles it as it can", async () => {
    const read = throttled("output.json");
    expect(await pass([11.9], read)).toEqual({ settled: [], messages: [WAITS] });
    expect(await pass([12], read)).toEqual({ settled: [[runOf(0), 1]], messages: SETTLED });
  });

  it.each([
    ["missing", undefined],
    ["damaged", "{"],
    ["not an output", "{}"],
  ])("settles at once with an output that's %s", async (_, text) => {
    const read = (key: string) => (key.endsWith("output.json") ? text : undefined);
    expect((await pass([7], read)).settled).toEqual([[runOf(0), 1]]);
  });

  it("waits for a manifest too, where it's read for want of facts", async () => {
    const read = throttled("prepared.json");
    const waiting = { settled: [], messages: [WAITS] };
    const now = { settled: [[runOf(0), 1]] };
    expect(await pass([7], read, { manifests: true })).toEqual(waiting);
    expect(await pass([12], read, { manifests: true })).toMatchObject(now);
    // With facts, or on AWS, it isn't read. Damaged facts won't read better later.
    expect(await pass([7], read, { manifests: true, settleFacts: facts })).toMatchObject(now);
    expect(await pass([7], read, {})).toMatchObject(now);
    expect(await pass([7], read, { settleFacts: "damaged" })).toMatchObject(now);
  });

  it("settles the runs behind those that wait, 50 a pass", async () => {
    const waiting = 120;
    const read = (key: string) => {
      if (!key.endsWith("output.json")) return undefined;
      const n = Number(/-(\d{12})\//.exec(key)?.[1]);
      if (n < waiting) throw new Error("SlowDown");
      return output;
    };
    const { settled, messages } = await pass(Array<number>(waiting + 60).fill(7), read);
    expect(settled).toEqual(Array.from({ length: 50 }, (_, n) => [runOf(waiting + n), 3]));
    // Each that waits is logged once.
    expect(messages.filter((message) => message === WAITS)).toHaveLength(waiting);
  });
});

describe("sweepStores (NIC-2445)", () => {
  const own = (monthUsd: number, ownKeyUsd = 0) => ({
    unsettled: async () => [],
    release: async () => undefined,
    settle: async () => undefined,
    monthTotals: async () => ({ monthUsd, ownKeyUsd, repos: new Map<string, number>() }),
    otherTenantsMonthUsd: async (): Promise<number> => {
      throw new Error("read per run");
    },
  });
  const months = () =>
    new Map([
      ["a", 10],
      ["b", 20],
      ["c", 30],
    ]);

  it("reads every tenant's month once, and keeps it right with each tenant's own", async () => {
    const read = vi.fn(async () => months());
    const storeOf = sweepStores(read);
    const a = storeOf("a", own(17, 5));
    await a.monthTotals([], NOW);
    expect(read).not.toHaveBeenCalled();
    expect(await a.otherTenantsMonthUsd(NOW)).toBe(50);
    // A run of a's settles: $12 of its month is the deployment's.
    await a.monthTotals([], NOW);
    expect(await a.otherTenantsMonthUsd(NOW)).toBe(50);
    expect(await storeOf("b", own(20)).otherTenantsMonthUsd(NOW)).toBe(42);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads again when the month turns during the sweep", async () => {
    const DECEMBER = new Date("2026-12-01T00:00:01Z");
    const read = vi.fn(async (now: Date) => (now === DECEMBER ? new Map([["b", 1]]) : months()));
    const storeOf = sweepStores(read);
    expect(await storeOf("a", own(10)).otherTenantsMonthUsd(NOW)).toBe(50);
    const b = storeOf("b", own(3));
    // December's own month doesn't go into November's reading.
    await b.monthTotals([], DECEMBER);
    expect(await storeOf("a", own(10)).otherTenantsMonthUsd(DECEMBER)).toBe(1);
    await b.monthTotals([], DECEMBER);
    expect(await storeOf("a", own(10)).otherTenantsMonthUsd(DECEMBER)).toBe(3);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("tries a failed read again for the next run", async () => {
    const read = vi.fn(async () => months()).mockRejectedValueOnce(new Error("timeout"));
    const storeOf = sweepStores(read);
    await expect(storeOf("a", own(10)).otherTenantsMonthUsd(NOW)).rejects.toThrow("timeout");
    expect(await storeOf("b", own(20)).otherTenantsMonthUsd(NOW)).toBe(40);
  });
});

describe("settleStaleSpend's alerts (NIC-2436)", () => {
  const RUN = "11111111-2222-4333-8444-555555555555";

  // A $5 run that takes its repository to $20 this month, and the deployment to $80 of $100.
  async function settle(options: {
    row?: { month?: string; wasSettled?: boolean };
    config?: unknown;
    totals?: () => Promise<number>;
  }) {
    const log = vi.fn();
    const settled = await settleStaleSpend(
      {
        store: {
          unsettled: async () => [{ runId: RUN, costUsd: 5, batches: 1, dispatched: [] }],
          release: async () => undefined,
          settle: async () => ({
            repo: "acme/shop",
            month: "2026-11",
            reservedUsd: 5,
            wasSettled: false,
            ...options.row,
          }),
          monthTotals: async () => ({ monthUsd: 20, repos: new Map([["acme/shop", 20]]) }),
          otherTenantsMonthUsd: options.totals ?? (async () => 60),
        },
        budgets: budgetsSchema.parse({ monthlyUsd: 100, perRepoMonthlyUsd: 40 }),
        tenantBudgets: async () => ({ perRepoMonthlyUsd: 25 }),
        manifests: true,
      },
      { getText: async () => JSON.stringify({ review: { config: options.config } }) },
      NOW,
      log,
      0,
    );
    const alerts = log.mock.calls
      .filter(([message]) => message === "spend cap alert")
      .map(([, fields]) => fields as unknown);
    const metric = log.mock.calls.find(([message]) => message === "spend")?.[1] as unknown;
    return {
      settled,
      alerts,
      metric,
      messages: log.mock.calls.map(([message]) => String(message)),
    };
  }
  const deployment = { scope: "deployment", percent: 80, spentUsd: 80, capUsd: 100 };

  it("alerts at the lowest caps, as post does", async () => {
    const tenants = await settle({});
    expect(tenants.metric).toMatchObject({ BudgetUsed: 80 });
    const repo = { scope: "repo acme/shop", spentUsd: 20 };
    expect(tenants.alerts).toEqual([deployment, { ...repo, percent: 80, capUsd: 25 }]);
    // The repository's own cap, as the run's manifest has it. A malformed one is no cap.
    const own = await settle({ config: { budgets: { monthly_usd: 20 } } });
    expect(own.alerts).toEqual([
      deployment,
      { ...repo, percent: 80, capUsd: 20 },
      { ...repo, percent: 100, capUsd: 20 },
    ]);
    const malformed = await settle({ config: { budgets: { monthly_usd: "20" } } });
    expect(malformed.alerts).toEqual(tenants.alerts);
  });

  it("leaves a run post settled first, or one of an earlier month, without alerts", async () => {
    for (const row of [{ wasSettled: true }, { month: "2026-10" }]) {
      const { settled, alerts, metric } = await settle({ row });
      expect(settled).toBe(1);
      expect(alerts).toEqual([]);
      expect(metric).toBeUndefined();
    }
  });

  it("counts the run as settled when the totals can't be read", async () => {
    const { settled, messages } = await settle({
      totals: async () => {
        throw new Error("timeout");
      },
    });
    expect(settled).toBe(1);
    expect(messages).toEqual([
      "spend settled without a post",
      "spend alerts not checked: this month's totals unread",
    ]);
  });
});

describe("tenant daily and monthly review budgets (NIC-1552)", () => {
  it("enforces tenantDailyUsd and tenantMonthlyUsd in planSpend even when PR caps are lifted", async () => {
    const { checkTenantReviewUnitsCap, tenantBudgetCommentBody } = await import("./spend.js");

    const dailyHit = planSpend({
      caps: { tenantDailyUsd: 5, tenantMonthlyUsd: 25 },
      snapshot: { ...nothingSpent, dayUsd: 5.1, monthUsd: 5.1 },
      override: true,
      wanted: [{ index: 0, kind: "review", tier: "standard" }],
      prices,
      now: NOW,
    });
    expect(dailyHit.keep.size).toBe(0);
    expect(dailyHit.cap).toEqual({
      kind: "tenant_daily",
      limitUsd: 5,
      resetsAt: new Date("2026-11-16T00:00:00Z"),
    });
    expect(capReason(dailyHit.cap!, 1, true)).toContain("daily review budget ($5.00)");
    expect(tenantBudgetCommentBody(dailyHit.cap!)).toContain("daily review budget ($5.00)");
    expect(tenantBudgetCommentBody(dailyHit.cap!)).toContain("2026-11-16 00:00 UTC");

    const monthlyHit = planSpend({
      caps: { tenantDailyUsd: 10, tenantMonthlyUsd: 25 },
      snapshot: { ...nothingSpent, dayUsd: 0, monthUsd: 25 },
      override: true,
      wanted: [{ index: 0, kind: "review", tier: "standard" }],
      prices,
      now: NOW,
    });
    expect(monthlyHit.keep.size).toBe(0);
    expect(monthlyHit.cap).toEqual({
      kind: "tenant_monthly",
      limitUsd: 25,
      resetsAt: new Date("2026-12-01T00:00:00Z"),
    });
    expect(capReason(monthlyHit.cap!, 1, true)).toContain("monthly review budget ($25.00)");
    expect(tenantBudgetCommentBody(monthlyHit.cap!)).toContain("monthly review budget ($25.00)");
    expect(tenantBudgetCommentBody(monthlyHit.cap!)).toContain("2026-12-01 00:00 UTC");

    expect(
      checkTenantReviewUnitsCap(
        { dailyReviewUnits: 10, monthlyReviewUnits: 100 },
        { dayReviewUnits: 10, monthReviewUnits: 15 },
        NOW,
      ),
    ).toMatchObject({ kind: "tenant_daily", limitReviewUnits: 10 });
    expect(
      checkTenantReviewUnitsCap(
        { dailyReviewUnits: 20, monthlyReviewUnits: 100 },
        { dayReviewUnits: 5, monthReviewUnits: 100 },
        NOW,
      ),
    ).toMatchObject({ kind: "tenant_monthly", limitReviewUnits: 100 });

    const tieMonthly = planSpend({
      caps: { monthlyUsd: 50, tenantMonthlyUsd: 50 },
      snapshot: { ...nothingSpent, monthUsd: 50 },
      override: false,
      wanted: [{ index: 0, kind: "review", tier: "standard" }],
      prices,
      now: NOW,
    });
    expect(tieMonthly.cap?.kind).toBe("monthly");

    const stricterTenant = planSpend({
      caps: { monthlyUsd: 50, tenantMonthlyUsd: 25 },
      snapshot: { ...nothingSpent, monthUsd: 25 },
      override: false,
      wanted: [{ index: 0, kind: "review", tier: "standard" }],
      prices,
      now: NOW,
    });
    expect(stricterTenant.cap?.kind).toBe("tenant_monthly");
  });
});

describe("settleSpend (NIC-1672)", () => {
  const RUN = "11111111-2222-4333-8444-555555555555";

  it("settles the run's total and its review batches' share apart", async () => {
    const outputs = new Map(
      [
        [0, 2],
        [1, 3],
        [4, 0.25],
        [5, 0.125],
      ].map(([index, costUsd]) => [
        runKeys(RUN).batchOutput(index!),
        JSON.stringify({ version: 1, index, findings: [], transcriptKeys: [], usage: { costUsd } }),
      ]),
    );
    const settle = vi.fn(async () => ({
      repo: "acme/shop",
      month: "2026-11",
      reservedUsd: 1,
      wasSettled: true,
    }));
    const deps = {
      store: { getText: async (key: string) => outputs.get(key) },
      runs: { recordBatchCredentials: async () => undefined },
      spend: { budgets: budgetsSchema.parse({}), store: { settle } },
      log: () => undefined,
    } as unknown as ControlDeps;
    const manifest = {
      review: {
        jobs: [
          { index: 0, prompt: "p" },
          { index: 1, prompt: "p" },
        ],
        config: {},
      },
      judgements: [{ index: 4 }],
      walkthrough: { index: 5 },
    };
    await settleSpend(deps, RUN, manifest as never, "acme/shop");
    // The caps count the whole run; the average takes the two review batches only.
    expect(settle).toHaveBeenCalledWith(RUN, 5.375, { costUsd: 5, batches: 2 }, 0);
  });

  it.each([
    ["no output", undefined, 0.27],
    ["a damaged output", "{", 0.27],
    ["an error and no usage", { error: "auth: refused" }, 0.27],
    ["a review and no usage", { findings: [] }, 0.27],
    ["only zeros", { findings: [], usage: { inputTokens: 0, costUsd: 0 } }, 0],
    // A shared-context turn that finished before the time limit: cheap, and not a whole review.
    [
      "an error, with a turn's usage",
      { error: "timeout: no", usage: { inputTokens: 30_000 } },
      0.09,
    ],
  ])(
    "counts a review batch that left %s in the total, not the average (NIC-2593)",
    async (_, left, costUsd) => {
      const written = (index: number, fields: object) =>
        JSON.stringify({ version: 1, index, transcriptKeys: [], ...fields });
      const outputs = new Map([
        [
          runKeys(RUN).batchOutput(0),
          written(0, { findings: [], usage: { inputTokens: 1_000_000 } }),
        ],
      ]);
      if (left !== undefined) {
        const text = typeof left === "string" ? left : written(1, left);
        outputs.set(runKeys(RUN).batchOutput(1), text);
      }
      const spend = { budgets: budgetsSchema.parse({}) };
      const batches = [0, 1].map((index) => ({ index, tier: "standard" }));
      const store = { getText: async (key: string) => outputs.get(key) };
      const cost = await settledCost(store, RUN, batches, new Set([0, 1]), spend);
      expect(cost.costUsd).toBeCloseTo(3 + costUsd);
      expect(cost.costUsd).toBeCloseTo((await runCost(store, RUN, batches, spend)).costUsd);
      expect(cost.review).toEqual({ costUsd: 3, batches: 1 });
    },
  );

  // A run that costs $5 and takes its repository to $20 this month.
  async function settleOnce(
    tenantBudgets: () => Promise<TenantBudgetCaps>,
    { wasSettled = false, totalsUnread = false } = {},
  ) {
    const order: string[] = [];
    const log = vi.fn();
    const deps = {
      store: {
        getText: async () =>
          JSON.stringify({
            version: 1,
            index: 0,
            findings: [],
            transcriptKeys: [],
            usage: { costUsd: 5 },
          }),
      },
      runs: { recordBatchCredentials: async () => undefined },
      spend: {
        budgets: budgetsSchema.parse({ perRepoMonthlyUsd: 40 }),
        store: {
          settle: async () => {
            order.push("settle");
            return { repo: "acme/shop", month: "2026-11", reservedUsd: 1, wasSettled };
          },
          monthTotals: async () => {
            if (totalsUnread) throw new Error("timeout");
            return { monthUsd: 20, repos: new Map([["acme/shop", 20]]) };
          },
        },
        tenantBudgets: () => {
          order.push("budgets");
          return tenantBudgets();
        },
      },
      log,
    } as unknown as ControlDeps;
    const manifest = { review: { jobs: [{ index: 0, prompt: "p" }], config: {} } };
    await settleSpend(deps, RUN, manifest as never, "acme/shop");
    const messages = log.mock.calls.map(([message]) => String(message));
    const alerts = log.mock.calls
      .filter(([message]) => message === "spend cap alert")
      .map(([, fields]) => fields as unknown);
    return { order, messages, alerts };
  }
  const repoAlert = (percent: number, capUsd: number) => ({
    scope: "repo acme/shop",
    percent,
    spentUsd: 20,
    capUsd,
  });

  it("alerts at a tenant's lower cap per repository, and not at its budget (NIC-2421)", async () => {
    const { order, alerts } = await settleOnce(async () => ({
      perRepoMonthlyUsd: 25,
      monthlyUsd: 20,
    }));
    expect(order).toEqual(["budgets", "settle"]);
    expect(alerts).toEqual([repoAlert(80, 25)]);
  });

  it("settles and alerts at the other caps when the tenant's can't be read", async () => {
    const { order, messages, alerts } = await settleOnce(async () => {
      throw new Error("timeout");
    });
    expect(order).toEqual(["budgets", "settle"]);
    expect(messages).toContain("spend settled");
    expect(messages).toContain("tenant budgets unread, spend alerts use the other caps");
    expect(messages).not.toContain("spend not settled");
    expect(alerts).toEqual([repoAlert(50, 40)]);
  });

  it("alerts nothing for a run that was already settled", async () => {
    const { alerts } = await settleOnce(async () => ({ perRepoMonthlyUsd: 25 }), {
      wasSettled: true,
    });
    expect(alerts).toEqual([]);
  });

  it("doesn't say a settled run wasn't when the alerts' totals can't be read (NIC-2436)", async () => {
    const { messages } = await settleOnce(async () => ({}), { totalsUnread: true });
    expect(messages).toEqual([
      "spend settled",
      "spend alerts not checked: this month's totals unread",
    ]);
  });
});

describe("spendRise (NIC-2606)", () => {
  /** What was paid today, yesterday, the day before, and so on. */
  const paid = (...usd: number[]) =>
    new Map(
      usd.map((cost, daysAgo) => [
        new Date(NOW.getTime() - daysAgo * 24 * 3600 * 1000).toISOString().slice(0, 10),
        cost,
      ]),
    );
  const rises = (...usd: number[]) => spendRise(paid(...usd), NOW).percent > 100;

  it("is over 100 percent only past $50, with no history or a low average", () => {
    expect(spendRise(new Map(), NOW)).toEqual({
      spentUsd: 0,
      averageUsd: 0,
      limitUsd: 50,
      percent: 0,
    });
    expect([rises(49.99), rises(50), rises(50.01)]).toEqual([false, false, true]);
    // Three times $10 is less than $50.
    const low = Array.from({ length: 7 }, () => 10);
    expect([rises(50, ...low), rises(50.01, ...low)]).toEqual([false, true]);
  });

  it("is over 100 percent only past three times a higher average", () => {
    const week = Array.from({ length: 7 }, () => 33.41);
    expect(spendRise(paid(100.23, ...week), NOW)).toEqual({
      spentUsd: 100.23,
      averageUsd: 33.41,
      limitUsd: 100.23,
      percent: 100,
    });
    expect([rises(100.22, ...week), rises(100.24, ...week)]).toEqual([false, true]);
  });

  it("averages a younger deployment over its own days, and counts a later gap as $0", () => {
    // Two days old: $60 a day is its ordinary spend.
    expect(spendRise(paid(60, 60, 60), NOW)).toMatchObject({ averageUsd: 60, limitUsd: 180 });
    // $120 four days ago, and nothing since.
    expect(spendRise(paid(80, 0, 0, 0, 120), NOW)).toMatchObject({ averageUsd: 30, limitUsd: 90 });
    const gap = new Map([
      ["2026-11-15", 80],
      ["2026-11-11", 120],
    ]);
    expect(spendRise(gap, NOW)).toEqual(spendRise(paid(80, 0, 0, 0, 120), NOW));
  });

  it("raises the limit for the week after an expensive day, then forgets it", () => {
    expect(spendRise(paid(0, 700, 10, 10, 10, 10, 10, 10), NOW).limitUsd).toBeCloseTo(325.71, 2);
    expect(spendRise(paid(0, 10, 10, 10, 10, 10, 10, 10, 700), NOW).limitUsd).toBe(50);
  });

  it("logs the metric on every run, at 0 too, and only logs when the days can't be read", async () => {
    const log = vi.fn();
    const readDays = vi.fn(async () => paid(600, 20));
    await reportSpendRise(readDays, NOW, log);
    expect(readDays).toHaveBeenCalledWith(NOW, 7);
    expect(log.mock.calls).toEqual([
      [
        "daily spend",
        expect.objectContaining({
          DailySpendRise: 1000,
          spentUsd: 600,
          averageUsd: 20,
          limitUsd: 60,
        }),
      ],
    ]);
    log.mockClear();
    await reportSpendRise(async () => new Map(), NOW, log);
    expect(log.mock.calls[0]?.[1]).toMatchObject({ DailySpendRise: 0 });
    log.mockClear();
    await reportSpendRise(() => Promise.reject(new Error("connection lost")), NOW, log);
    expect(log.mock.calls).toEqual([["daily spend not read", { error: "connection lost" }]]);
  });
});
