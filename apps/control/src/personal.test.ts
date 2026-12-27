import {
  DEFAULT_COOLDOWN_MS,
  EXECUTION_HISTORY_LIMIT,
  PERSON_EVENT_BUDGET,
  budgetsSchema,
  personChainEvents,
  personalBatchPlan,
  parseDeployConfig,
  personWaitEvents,
} from "@lgtmoose/config";
import { FINDING_LIMITS } from "@lgtmoose/core";
import { runKeys, type BatchAttempt } from "@lgtmoose/pipeline";
import { describe, expect, it } from "vitest";
import type { ControlDeps } from "./ports.js";
import { settleSpend } from "./post.js";
import { settleStaleSpend } from "./spend.js";
import {
  capPersonalBatches,
  notCoolingDown,
  personForBatch,
  personalCredentialFor,
  planPersonalBatch,
} from "./prepare.js";

const RUN = "0f0e8c2a-4b1d-4c3e-9a7f-1234567890ab";
/** This month's totals, which no test here is about. */
const noTotals = {
  release: async () => undefined,
  monthTotals: async () => ({ monthUsd: 0, repos: new Map<string, number>() }),
  otherTenantsMonthUsd: async () => 0,
};

/** A run whose batch 0 fell back from the author's token to Bedrock, and batch 3 ran on it. */
function run(
  options: { recordFails?: boolean; cooldownFails?: boolean; strictLast?: boolean } = {},
) {
  const at = new Date().toISOString();
  const objects = new Map<string, string>();
  const put = (index: number, attempt: BatchAttempt) =>
    objects.set(runKeys(RUN).batchAttempt(index, attempt.position), JSON.stringify(attempt));
  put(0, {
    position: 0,
    credential: { kind: "person", userId: 42 },
    outcome: "fell_back",
    reason: "plan_limit",
    at,
  });
  put(0, {
    position: 1,
    credential: { kind: "provider", providerId: "bedrock" },
    outcome: "reviewed",
    reason: "reviewed",
    at,
  });
  // Under strict, a batch's final limited attempt is recorded fell_back with nothing after it.
  put(
    3,
    options.strictLast === true
      ? {
          position: 0,
          credential: { kind: "person", userId: 42 },
          outcome: "fell_back",
          reason: "plan_limit",
          at,
        }
      : {
          position: 0,
          credential: { kind: "person", userId: 42 },
          outcome: "reviewed",
          reason: "reviewed",
          at,
        },
  );
  // Both batches report what they cost, as a provider batch would.
  for (const index of [0, 3]) {
    objects.set(
      runKeys(RUN).batchOutput(index),
      JSON.stringify({
        version: 1,
        index,
        findings: [],
        transcriptKeys: [],
        usage: { costUsd: 0.5 },
      }),
    );
  }
  const recorded: unknown[] = [];
  const cooled: { key: string; until: Date; reason: string }[] = [];
  const settled: number[] = [];
  const logs: [string, Record<string, unknown>][] = [];
  const deps = {
    store: { getText: async (key: string) => objects.get(key) },
    runs: {
      recordBatchCredentials: async (_runId: string, batches: unknown) => {
        if (options.recordFails === true) throw new Error("database is down");
        recorded.push(batches);
      },
      personCooldowns: {
        cooledUntil: async () => new Map(),
        coolDown: async (key: string, until: Date, reason: string) => {
          if (options.cooldownFails === true) throw new Error("database is down");
          cooled.push({ key, until, reason });
        },
      },
    },
    spend: {
      budgets: budgetsSchema.parse({}),
      store: {
        settle: async (_runId: string, costUsd: number) => {
          settled.push(costUsd);
          return { reservedUsd: 1, wasSettled: true };
        },
      },
    },
    log: (message: string, fields: Record<string, unknown> = {}) => logs.push([message, fields]),
  } as unknown as ControlDeps;
  const manifest = {
    review: { jobs: [{ index: 0, prompt: "p" }, { index: 1 }], config: {} },
    judgements: [{ index: 3 }],
  };
  return { deps, manifest, recorded, cooled, settled, logs, at };
}

describe("the post step's record of batch credentials (NIC-1230)", () => {
  it("records each batch's attempts with its role, and puts a person who hit a limit in a cooldown", async () => {
    const r = run();
    await settleSpend(r.deps, RUN, r.manifest as never, "acme/shop");
    expect(r.recorded).toEqual([
      [
        {
          index: 0,
          role: "reviewer",
          attempts: [
            expect.not.objectContaining({ usage: expect.anything() }),
            // What the batch's output reported, on the attempt that produced it.
            expect.objectContaining({ position: 1, usage: { costUsd: 0.5 } }),
          ],
        },
        {
          index: 3,
          role: "replyJudge",
          attempts: [expect.objectContaining({ outcome: "reviewed", usage: { costUsd: 0.5 } })],
        },
      ],
    ]);
    expect(r.cooled).toEqual([{ key: "person:42", until: expect.any(Date), reason: "plan_limit" }]);
    expect(r.cooled[0]!.until.getTime() - Date.parse(r.at)).toBe(DEFAULT_COOLDOWN_MS.plan_limit);
    // The run's record shows the batch reviewed on the person's token.
    expect(r.logs.find(([message]) => message === "batch credentials recorded")?.[1]).toMatchObject(
      { reviewedOnPersonalToken: [42] },
    );
  });

  it("leaves batches reviewed on the author's own plan out of the deployment's spend", async () => {
    const r = run();
    await settleSpend(r.deps, RUN, r.manifest as never, "acme/shop");
    // Batch 0 fell back to Bedrock and counts; batch 3 ran on the author's plan and doesn't.
    expect(r.settled).toHaveLength(1);
    expect(
      r.logs.find(
        ([message]) => message === "spend leaves out batches on a PR author's own token",
      )?.[1],
    ).toMatchObject({ batches: 1 });
    // Without any attempt records (personal tokens off), every batch counts, as before.
    const off = run();
    const store = off.deps.store as { getText: (key: string) => Promise<string | undefined> };
    const read = store.getText;
    store.getText = async (key) => (key.includes("/attempts/") ? undefined : read(key));
    await settleSpend(off.deps, RUN, off.manifest as never, "acme/shop");
    expect(off.settled[0]!).toBeGreaterThan(r.settled[0]!);
  });

  it("bills a verification plan kept off the shared providers to its author (NIC-1242)", async () => {
    const leftOut = (r: ReturnType<typeof run>) =>
      r.logs.find(([message]) => message === "spend leaves out batches on a PR author's own token");
    // Batch 3 is the plan, its only attempt the author's, limited. In `authorOnly`, as prepare
    // lists it under whenLimited wait, it's the author's: left out of the deployment's spend.
    const plan = (r: ReturnType<typeof run>, authorOnly: boolean) => ({
      review: { jobs: [{ index: 0, prompt: "p" }], config: {} },
      verifyPlan: { index: 3 },
      ...(authorOnly ? { authorOnly: { author: "octo", batches: [3] } } : {}),
    });
    const author = run({ strictLast: true });
    await settleSpend(author.deps, RUN, plan(author, true) as never, "acme/shop");
    expect(leftOut(author)?.[1]).toMatchObject({ batches: 1 });
    // Not author-only: a shared attempt may have run after it, so the deployment pays.
    const shared = run({ strictLast: true });
    await settleSpend(shared.deps, RUN, plan(shared, false) as never, "acme/shop");
    expect(leftOut(shared)).toBeUndefined();
    expect(shared.settled[0]!).toBeGreaterThan(author.settled[0]!);
  });

  it("leaves an author-only batch whose last attempt fell back on the author's plan out of the spend, and counts any other", async () => {
    const leftOut = (r: ReturnType<typeof run>) =>
      r.logs.find(([message]) => message === "spend leaves out batches on a PR author's own token");
    // Batch 3 is kept off the shared providers (`authorOnly`): its only attempt is the author's,
    // limited, and nothing shared ran after it. Batch 0 fell back to Bedrock and still counts.
    const strict = run({ strictLast: true });
    const manifest = { ...strict.manifest, authorOnly: { author: "octo", batches: [3] } };
    await settleSpend(strict.deps, RUN, manifest as never, "acme/shop");
    expect(leftOut(strict)?.[1]).toMatchObject({ batches: 1 });
    const loose = run();
    await settleSpend(loose.deps, RUN, loose.manifest as never, "acme/shop");
    expect(strict.settled).toEqual(loose.settled);
    // Not author-only: a shared attempt may have run after it unrecorded, so the deployment pays.
    const shared = run({ strictLast: true });
    await settleSpend(shared.deps, RUN, shared.manifest as never, "acme/shop");
    expect(leftOut(shared)).toBeUndefined();
    expect(shared.settled[0]!).toBeGreaterThan(loose.settled[0]!);
    // The run's verifier batches are author-only too when they run on the author's credentials.
    const verifier = run({ strictLast: true });
    await settleSpend(
      verifier.deps,
      RUN,
      {
        review: verifier.manifest.review,
        authorOnly: { author: "octo", batches: [], person: { userId: 42 } },
        verification: { runs: [{ index: 3, ids: [] }], slots: [], skipped: 0 },
      } as never,
      "acme/shop",
    );
    expect(leftOut(verifier)?.[1]).toMatchObject({ batches: 1 });
  });

  it("records an author-only batch that ended failed as failed, and one that waited on its author as a fallback", async () => {
    const ended = async (options: {
      output: boolean;
      waited: boolean;
      authorOnly: boolean;
      error?: string;
      raw?: string;
    }) => {
      const r = run({ strictLast: true });
      const store = r.deps.store as { getText: (key: string) => Promise<string | undefined> };
      const read = store.getText;
      store.getText = async (key) => {
        if (key === runKeys(RUN).batchOutput(3)) {
          if (!options.output) return undefined;
          if (options.raw !== undefined) return options.raw;
          if (options.error !== undefined) {
            return JSON.stringify({
              version: 1,
              index: 3,
              error: options.error,
              transcriptKeys: [],
            });
          }
        }
        if (key === runKeys(RUN).batchWaitedOnAuthor(3)) {
          return options.waited ? JSON.stringify({ waitedOnAuthor: true }) : undefined;
        }
        return read(key);
      };
      const manifest = options.authorOnly
        ? { ...r.manifest, authorOnly: { author: "octo", batches: [3] } }
        : r.manifest;
      await settleSpend(r.deps, RUN, manifest as never, "acme/shop");
      const batches = r.recorded[0] as { index: number; attempts: BatchAttempt[] }[];
      return batches.find((batch) => batch.index === 3)?.attempts.at(-1)?.outcome;
    };
    // No output and no record of a wait: PersonalFailed (the later provider couldn't run).
    expect(await ended({ output: false, waited: false, authorOnly: true })).toBe("failed");
    // Ended waiting on its author: a limit, as recorded.
    expect(await ended({ output: false, waited: true, authorOnly: true })).toBe("fell_back");
    // Its output is a review (the reviewing attempt's record lost): it didn't fail.
    expect(await ended({ output: true, waited: false, authorOnly: true })).toBe("fell_back");
    // Output that isn't a review (a refusal, unusable output): failed all the same.
    expect(
      await ended({ output: true, waited: false, authorOnly: true, error: "auth: refused" }),
    ).toBe("failed");
    expect(await ended({ output: true, waited: false, authorOnly: true, raw: "not json" })).toBe(
      "failed",
    );
    // An error with no fallback for it (a timeout) isn't a review either.
    expect(
      await ended({ output: true, waited: false, authorOnly: true, error: "timeout: ran out" }),
    ).toBe("failed");
    expect(await ended({ output: true, waited: true, authorOnly: true })).toBe("fell_back");
    // Not author-only: as recorded.
    expect(await ended({ output: false, waited: false, authorOnly: false })).toBe("fell_back");
  });

  it("puts failed on the last attempt that ran, never a busy one, and still cools a refused token", async () => {
    const at = new Date().toISOString();
    const objects = new Map<string, string>();
    const put = (attempt: BatchAttempt) =>
      objects.set(runKeys(RUN).batchAttempt(0, attempt.position), JSON.stringify(attempt));
    // Two personal providers: the first was refused for auth, the second stayed busy.
    put({
      position: 0,
      credential: { kind: "person", userId: 42, providerId: "claude" },
      outcome: "fell_back",
      reason: "auth",
      at,
    });
    put({
      position: 1,
      credential: { kind: "person", userId: 42, providerId: "codex" },
      outcome: "fell_back",
      reason: "busy",
      at,
    });
    const recorded: { index: number; attempts: BatchAttempt[] }[][] = [];
    const cooled: string[] = [];
    const deps = {
      store: { getText: async (key: string) => objects.get(key) },
      firstShared: 2,
      runs: {
        recordBatchCredentials: async (_runId: string, batches: never) => {
          recorded.push(batches);
        },
        personCooldowns: {
          cooledUntil: async () => new Map(),
          coolDown: async (key: string) => {
            cooled.push(key);
          },
        },
      },
      log: () => undefined,
    } as unknown as ControlDeps;
    const manifest = {
      review: { jobs: [{ index: 0, prompt: "p" }], config: {} },
      authorOnly: { author: "octo", batches: [0] },
    };
    await settleSpend(deps, RUN, manifest as never, "acme/shop");
    expect(recorded[0]?.[0]?.attempts.map((a) => [a.reason, a.outcome])).toEqual([
      ["auth", "failed"],
      ["busy", "fell_back"],
    ]);
    // Failed, and still sits out for its refusal.
    expect(cooled).toEqual([expect.stringContaining("42")]);
  });

  it("leaves an author-only batch with no attempt out of the spend in post, and charges any other", async () => {
    const leftOut = (r: ReturnType<typeof run>) =>
      r.logs.find(([message]) => message === "spend leaves out batches on a PR author's own token");
    // Review batch 1 is dispatched too (its job has a prompt) but recorded no attempt.
    const review = {
      jobs: [
        { index: 0, prompt: "p" },
        { index: 1, prompt: "p" },
      ],
      config: {},
    };
    const base = run();
    await settleSpend(base.deps, RUN, { ...base.manifest, review } as never, "acme/shop");
    // Author-only: past the plan, or nothing stored. Never the deployment's.
    const gated = run();
    await settleSpend(
      gated.deps,
      RUN,
      { ...gated.manifest, review, authorOnly: { author: "octo", batches: [1] } } as never,
      "acme/shop",
    );
    expect(leftOut(gated)?.[1]).toMatchObject({ batches: 2 });
    expect(gated.settled[0]!).toBeLessThan(base.settled[0]!);
    // Without authorOnly, it's charged (at the estimate), as before.
    expect(leftOut(base)?.[1]).toMatchObject({ batches: 1 });
  });

  it("leaves an author-only batch out when a stale run is settled too, and only then", async () => {
    const limited = new Map<string, string>([
      [
        runKeys(RUN).batchAttempt(0, 0),
        JSON.stringify({
          position: 0,
          credential: { kind: "person", userId: 42 },
          outcome: "fell_back",
          reason: "plan_limit",
          at: new Date().toISOString(),
        }),
      ],
    ]);
    const settleStale = async (manifest?: Record<string, unknown>, attempts = limited) => {
      const objects = new Map(attempts);
      if (manifest !== undefined) objects.set(runKeys(RUN).prepared, JSON.stringify(manifest));
      const settled: number[] = [];
      await settleStaleSpend(
        {
          store: {
            ...noTotals,
            unsettled: async () => [
              { runId: RUN, costUsd: 1, batches: 1, dispatched: [{ index: 0, tier: "standard" }] },
            ],
            settle: async (_runId: string, costUsd: number) => {
              settled.push(costUsd);
              return undefined;
            },
          },
          budgets: budgetsSchema.parse({}),
          manifests: true,
        },
        { getText: async (key) => objects.get(key) },
        new Date(),
        () => undefined,
        0,
      );
      return settled;
    };
    expect(await settleStale({ authorOnly: { author: "octo", batches: [0] } })).toEqual([0]);
    // Author-only with no attempt recorded (past the plan, or nothing stored): never the
    // deployment's either. Any other batch with none is charged at the estimate, as before.
    const none = new Map<string, string>();
    expect(await settleStale({ authorOnly: { author: "octo", batches: [0] } }, none)).toEqual([0]);
    expect((await settleStale({}, none))[0]).toBeGreaterThan(0);
    expect((await settleStale({}))[0]).toBeGreaterThan(0);
    expect((await settleStale())[0]).toBeGreaterThan(0);
  });

  it("reads every personal provider's attempt before the shared ones, and cools each down by its own key", async () => {
    const r = run();
    const at = new Date().toISOString();
    const objects = new Map<string, string>();
    const put = (attempt: BatchAttempt) =>
      objects.set(runKeys(RUN).batchAttempt(0, attempt.position), JSON.stringify(attempt));
    // Three personal providers: the author stored none for the second, so position 1 is missing.
    put({
      position: 0,
      credential: { kind: "person", userId: 42, providerId: "codex" },
      outcome: "fell_back",
      reason: "plan_limit",
      at,
    });
    put({
      position: 2,
      credential: { kind: "person", userId: 42, providerId: "claude-personal" },
      outcome: "fell_back",
      reason: "rate_limit",
      at,
    });
    put({
      position: 3,
      credential: { kind: "provider", providerId: "bedrock" },
      outcome: "reviewed",
      reason: "reviewed",
      at,
    });
    const deps = {
      ...r.deps,
      firstShared: 3,
      store: { getText: async (key: string) => objects.get(key) },
    } as ControlDeps;
    await settleSpend(
      deps,
      RUN,
      { review: { jobs: [{ index: 0, prompt: "p" }], config: {} }, judgements: [] } as never,
      "x/y",
    );
    expect(r.recorded).toEqual([
      [
        expect.objectContaining({
          attempts: [0, 2, 3].map((position) => expect.objectContaining({ position })),
        }),
      ],
    ]);
    expect(r.cooled.map((entry) => entry.key)).toEqual(["person:42:codex", "person:42"]);
  });

  it("logs a record that can't be written, and settles the spend anyway", async () => {
    const r = run({ recordFails: true });
    await expect(settleSpend(r.deps, RUN, r.manifest as never, "acme/shop")).resolves.toBe(
      undefined,
    );
    expect(r.logs.some(([message]) => message === "batch credentials not recorded")).toBe(true);
    expect(r.settled).toHaveLength(1);
  });

  it("stores a person's cooldown when the usage record fails, and records usage when the cooldown fails", async () => {
    const r = run({ recordFails: true });
    await settleSpend(r.deps, RUN, r.manifest as never, "acme/shop");
    expect(r.cooled).toEqual([{ key: "person:42", until: expect.any(Date), reason: "plan_limit" }]);
    // The other way round: the cooldown store is down, and the usage is recorded all the same.
    const down = run({ cooldownFails: true });
    await settleSpend(down.deps, RUN, down.manifest as never, "acme/shop");
    expect(down.recorded).toHaveLength(1);
    expect(down.logs.map(([message]) => message)).toEqual(
      expect.arrayContaining(["personal token cooldown not stored", "batch credentials recorded"]),
    );
  });
});

describe("a batch reviewed on a personal provider after a wait round", () => {
  // Round 1: A (position 0) and B (position 1) both limited, so the batch waited. Round 2: A
  // reviewed it. B's round 1 record is still at position 1.
  const at = "2026-12-01T10:00:00.000Z";
  const objects = new Map<string, string>();
  const put = (attempt: BatchAttempt) =>
    objects.set(runKeys(RUN).batchAttempt(0, attempt.position), JSON.stringify(attempt));
  put({
    position: 0,
    credential: { kind: "person", userId: 42, providerId: "claude-personal" },
    outcome: "reviewed",
    reason: "reviewed",
    at,
  });
  put({
    position: 1,
    credential: { kind: "person", userId: 42, providerId: "codex" },
    outcome: "fell_back",
    reason: "plan_limit",
    at,
  });
  objects.set(
    runKeys(RUN).batchOutput(0),
    JSON.stringify({
      version: 1,
      index: 0,
      findings: [],
      transcriptKeys: [],
      usage: { costUsd: 1 },
    }),
  );
  const manifest = { review: { jobs: [{ index: 0, prompt: "p" }], config: {} } };

  it("is A's in the usage rows, the dashboard's last use and the spend, not B's stale limit", async () => {
    const recorded: unknown[] = [];
    const cooled: string[] = [];
    const settled: number[] = [];
    const deps = {
      store: { getText: async (key: string) => objects.get(key) },
      firstShared: 2,
      runs: {
        recordBatchCredentials: async (_runId: string, batches: unknown) => {
          recorded.push(batches);
        },
        personCooldowns: {
          cooledUntil: async () => new Map(),
          coolDown: async (key: string) => {
            cooled.push(key);
          },
        },
      },
      spend: {
        budgets: budgetsSchema.parse({}),
        store: {
          settle: async (_runId: string, costUsd: number) => {
            settled.push(costUsd);
            return { reservedUsd: 1, wasSettled: true };
          },
        },
      },
      log: () => undefined,
    } as unknown as ControlDeps;
    await settleSpend(deps, RUN, manifest as never, "acme/shop");
    // The rows (and so the dashboard's last use) hold A's review alone.
    expect(recorded).toEqual([
      [
        expect.objectContaining({
          index: 0,
          attempts: [expect.objectContaining({ position: 0, outcome: "reviewed" })],
        }),
      ],
    ]);
    // The author's plan paid: none of the deployment's spend, and no cooldown from B's old limit.
    expect(settled).toEqual([0]);
    expect(cooled).toEqual([]);
  });

  it("is paid by the author when a stale run is settled without a post", async () => {
    const settled: [string, number][] = [];
    await settleStaleSpend(
      {
        store: {
          ...noTotals,
          unsettled: async () => [
            { runId: RUN, costUsd: 1, batches: 1, dispatched: [{ index: 0, tier: "standard" }] },
          ],
          settle: async (runId: string, costUsd: number) => {
            settled.push([runId, costUsd]);
            return undefined;
          },
        },
        budgets: budgetsSchema.parse({}),
        firstShared: 2,
      },
      { getText: async (key) => objects.get(key) },
      new Date(),
      () => undefined,
      0,
    );
    expect(settled).toEqual([[RUN, 0]]);
  });
});

describe("reading a run's attempts as the run recorded them", () => {
  // Recorded with three personal providers (shared attempts from position 3): the batch tried
  // only the first personal one, then the shared provider at 3 reviewed it. The config now has
  // one personal provider, so it says shared attempts start at 1.
  const at = "2026-12-01T10:00:00.000Z";
  const objects = new Map<string, string>();
  const put = (attempt: BatchAttempt) =>
    objects.set(runKeys(RUN).batchAttempt(0, attempt.position), JSON.stringify(attempt));
  put({
    position: 0,
    credential: { kind: "person", userId: 42, providerId: "claude-personal" },
    outcome: "fell_back",
    reason: "plan_limit",
    at,
  });
  put({
    position: 3,
    credential: { kind: "provider", providerId: "bedrock" },
    outcome: "reviewed",
    reason: "reviewed",
    at,
  });
  const recordedBy = async (manifest: Record<string, unknown>) => {
    const recorded: unknown[] = [];
    const deps = {
      store: { getText: async (key: string) => objects.get(key) },
      firstShared: 1,
      runs: {
        recordBatchCredentials: async (_runId: string, batches: unknown) => {
          recorded.push(batches);
        },
      },
      log: () => undefined,
    } as unknown as ControlDeps;
    await settleSpend(deps, RUN, manifest as never, "acme/shop");
    return recorded;
  };
  const jobs = { review: { jobs: [{ index: 0, prompt: "p" }], config: {} } };

  it("uses the manifest's firstShared in post, not the config's", async () => {
    expect(await recordedBy({ ...jobs, firstShared: 3 })).toEqual([
      [
        expect.objectContaining({
          attempts: [
            expect.objectContaining({ position: 0 }),
            expect.objectContaining({ position: 3, outcome: "reviewed" }),
          ],
        }),
      ],
    ]);
    // A manifest from before has none: the config's, which stops at the gap.
    expect(await recordedBy(jobs)).toEqual([
      [expect.objectContaining({ attempts: [expect.objectContaining({ position: 0 })] })],
    ]);
  });

  it("uses it when a stale run is settled too", async () => {
    const withManifest = new Map(objects);
    withManifest.set(runKeys(RUN).prepared, JSON.stringify({ ...jobs, firstShared: 3 }));
    // Settled by what the shared provider cost, not left at the estimate as a person's batch.
    withManifest.set(
      runKeys(RUN).batchOutput(0),
      JSON.stringify({
        version: 1,
        index: 0,
        findings: [],
        transcriptKeys: [],
        usage: { costUsd: 2 },
      }),
    );
    const settled: number[] = [];
    await settleStaleSpend(
      {
        store: {
          ...noTotals,
          unsettled: async () => [
            { runId: RUN, costUsd: 1, batches: 1, dispatched: [{ index: 0, tier: "standard" }] },
          ],
          settle: async (_runId: string, costUsd: number) => {
            settled.push(costUsd);
            return undefined;
          },
        },
        budgets: budgetsSchema.parse({}),
        firstShared: 1,
        manifests: true,
      },
      { getText: async (key) => withManifest.get(key) },
      new Date(),
      () => undefined,
      0,
    );
    expect(settled).toEqual([2]);
  });
});

describe("personForBatch (NIC-1230)", () => {
  const person = { userId: 42, providers: ["claude-personal"], waitWhenLimited: false };

  it("runs the author's own PR work on their token: review, recheck, ticket checks and named checks", () => {
    for (const kind of ["review", "recheck", "ticket", "checks"] as const) {
      expect(personForBatch(person, "Dev", kind)).toEqual(person);
    }
  });

  it("runs a reply judgement or an explain on it only when the author asked", () => {
    for (const kind of ["judge", "explain"] as const) {
      expect(personForBatch(person, "Dev", kind, "dev")).toEqual(person);
      // Someone else's request never spends the author's plan.
      expect(personForBatch(person, "Dev", kind, "reviewer")).toBeUndefined();
      expect(personForBatch(person, "Dev", kind)).toBeUndefined();
    }
  });

  it("runs anyone's reply judgement or explain on the author's chain with personal providers", () => {
    for (const kind of ["judge", "explain"] as const) {
      expect(personForBatch(person, "Dev", kind, "reviewer", true)).toEqual(person);
      expect(personForBatch(person, "Dev", kind, undefined, true)).toEqual(person);
    }
  });

  it("names nobody without an eligible author", () => {
    expect(personForBatch(undefined, "Dev", "review")).toBeUndefined();
  });
});

describe("capPersonalBatches", () => {
  const waits = (providers: string[], extra: Record<string, unknown> = {}) => ({
    userId: 42,
    providers,
    waitWhenLimited: true,
    ...extra,
  });
  /** The most events the batches can spend on personal credentials, as capped. */
  const worstCase = (
    batches: {
      person?: { providers: string[]; waitWhenLimited: boolean; onePass?: true; exhausted?: true };
    }[],
  ) =>
    batches.reduce((sum, { person }) => {
      if (person === undefined || person.exhausted === true) return sum;
      const providers = person.providers.length;
      const waitsHere = person.waitWhenLimited && person.onePass !== true;
      return sum + (waitsHere ? personWaitEvents(providers) : personChainEvents(providers));
    }, 0);

  it("keeps the worst case within the budget, under the history limit, for any run", () => {
    for (const providers of [1, 2, 3, 5]) {
      const providerIds = Array.from({ length: providers }, (_, i) => `p${i}`);
      for (const strict of [true, false]) {
        const person = { userId: 42, providers: providerIds, waitWhenLimited: strict };
        for (const count of [1, 4, 8, 20, 60, 200, 1000]) {
          const batches = Array.from({ length: count }, (_, index) => ({ index, person }));
          const out = capPersonalBatches(batches);
          expect(worstCase(out.batches)).toBeLessThanOrEqual(PERSON_EVENT_BUDGET);
          expect(out.spent).toBe(worstCase(out.batches));
          const plan = personalBatchPlan(providers, count);
          const past = count - plan.personal;
          // A strict batch past the plan ends waiting on the author; another uses the shared
          // providers alone.
          expect(out.exhausted).toBe(strict ? past : 0);
          expect(out.notPersonal).toBe(strict ? 0 : past);
          expect(out.batches.filter((b) => b.person !== undefined)).toHaveLength(
            strict ? count : plan.personal,
          );
        }
      }
    }
    // What's left is for prepare, the shared providers, verify and post.
    expect(EXECUTION_HISTORY_LIMIT - PERSON_EVENT_BUDGET).toBeGreaterThanOrEqual(10_000);
  });

  it("lets as many batches wait as the budget allows; the rest try once, still on the author's credentials", () => {
    const person = waits(["claude-personal"]);
    // A small run: every batch waits.
    const small = capPersonalBatches(Array.from({ length: 4 }, (_, index) => ({ index, person })));
    expect(small.batches.every((b) => b.person === person)).toBe(true);
    // A big one: every batch keeps its chain, the first few wait, the others try once.
    const { waiting } = personalBatchPlan(1, 40);
    expect(waiting).toBeGreaterThan(0);
    const big = capPersonalBatches(Array.from({ length: 40 }, (_, index) => ({ index, person })));
    expect(big.notPersonal).toBe(0);
    expect(big.exhausted).toBe(0);
    expect(big.notWaiting).toBe(40 - waiting);
    expect(big.batches.slice(0, waiting).every((b) => b.person === person)).toBe(true);
    // They keep waitWhenLimited, so the policy still keeps them off the shared providers: they
    // try once, then end waiting on the author.
    expect(big.batches[waiting]!.person).toEqual({ ...person, onePass: true });
  });

  it("ends a strict batch past the plan waiting on its author, never on the shared providers", () => {
    const person = waits(["claude-personal"]);
    const { personal } = personalBatchPlan(1, 1000);
    const huge = capPersonalBatches(
      Array.from({ length: personal + 2 }, (_, index) => ({ index, person })),
    );
    expect(huge.notPersonal).toBe(0);
    expect(huge.exhausted).toBe(2);
    expect(huge.batches.at(-1)).toEqual({
      index: personal + 1,
      person: { ...person, exhausted: true },
    });
    // A batch that may move on (`whenLimited: "shared"`) uses the shared providers alone.
    const moving = { ...person, waitWhenLimited: false };
    const shared = capPersonalBatches(
      Array.from({ length: personal + 2 }, (_, index) => ({ index, person: moving })),
    );
    expect(shared.notPersonal).toBe(2);
    expect(shared.batches.at(-1)).toEqual({ index: personal + 1 });
  });

  it("plans out of the budget it's given, so review and verifier batches share one", () => {
    // The worst case: every review and verifier batch of a run that waits on its author, as many
    // as a run may have, together within the budget and so under the history limit.
    for (const providers of [1, 2, 3, 5]) {
      const person = waits(Array.from({ length: providers }, (_, i) => `p${i}`));
      for (const [reviews, verifiers] of [
        [1, 1],
        [4, 40],
        [20, 200],
        [200, 1000],
      ] as const) {
        const review = capPersonalBatches(
          Array.from({ length: reviews }, (_, index) => ({ index, person })),
        );
        const verify = capPersonalBatches(
          Array.from({ length: verifiers }, (_, index) => ({ index: reviews + index, person })),
          PERSON_EVENT_BUDGET - review.spent,
        );
        const worst = worstCase(review.batches) + worstCase(verify.batches);
        expect(worst).toBeLessThanOrEqual(PERSON_EVENT_BUDGET);
        expect(worst).toBeLessThan(EXECUTION_HISTORY_LIMIT);
        // None reaches the shared providers.
        expect(verify.notPersonal + review.notPersonal).toBe(0);
      }
    }
    const person = waits(["claude-personal"]);
    // With nothing left, every strict verifier batch ends waiting on the author unrun.
    const none = capPersonalBatches([{ index: 0, person }], 0);
    expect(none.batches).toEqual([{ index: 0, person: { ...person, exhausted: true } }]);
    expect(none.spent).toBe(0);
  });

  it("sizes a run by the author's extra accounts, and gives their tries up before a batch's review (NIC-2618)", () => {
    const person = waits(["claude-personal"], { extraTries: 4 });
    const run = (count: number) =>
      capPersonalBatches(Array.from({ length: count }, (_, index) => ({ index, person })));
    // Each try counts as a provider's.
    const { waiting, personal, events } = personalBatchPlan(5, 10);
    expect(personal).toBe(10);
    expect(run(10)).toMatchObject({ notWaiting: 10 - waiting, exhausted: 0, spent: events });
    expect(run(10).batches.every((b) => b.person !== undefined && "extraTries" in b.person)).toBe(
      true,
    );
    // More batches than fit with them: the plan of one account, never a batch left unreviewed.
    const big = personalBatchPlan(5, 1000).personal + 1;
    const plain = waits(["claude-personal"]);
    expect(run(big)).toEqual(
      capPersonalBatches(Array.from({ length: big }, (_, index) => ({ index, person: plain }))),
    );
  });

  it("keeps stayWhenLimited on a batch that tries once", () => {
    const person = waits(["claude-personal"], { stayWhenLimited: true });
    const batches = Array.from({ length: 40 }, (_, index) => ({ index, person }));
    const last = capPersonalBatches(batches).batches.at(-1)!;
    expect(last.person).toEqual({ ...person, onePass: true });
  });

  it("leaves a run that fits, or has no person, alone", () => {
    const moving = { userId: 42, providers: ["claude-personal"], waitWhenLimited: false };
    const batches = [
      ...Array.from({ length: 20 }, (_, index) => ({ index, person: moving })),
      { index: 20 },
    ];
    expect(capPersonalBatches(batches)).toEqual({
      batches,
      notWaiting: 0,
      notPersonal: 0,
      exhausted: 0,
      spent: 20 * personChainEvents(1),
    });
    const none = [{ index: 0 }, { index: 1 }];
    expect(capPersonalBatches(none)).toEqual({
      batches: none,
      notWaiting: 0,
      notPersonal: 0,
      exhausted: 0,
      spent: 0,
    });
  });
});

describe("personalCredentialFor (NIC-1230)", () => {
  const author = { authorId: 583231, authorType: "human" as const, fromFork: false };

  const config = (input: Record<string, unknown>) =>
    parseDeployConfig({
      region: "eu-west-2",
      allowedOrgs: ["acme"],
      providers: [{ id: "bedrock", harness: "claude-code", auth: "bedrock" }],
      ...input,
    });
  const legacy = config({ personalCredentials: { claude: true } });

  it("names a person's PR from the base repository, by numeric user ID", () => {
    // The deprecated personal Claude token: its provider, then the shared providers.
    expect(personalCredentialFor(author, legacy)).toEqual({
      userId: 583231,
      providers: ["claude-personal"],
      waitWhenLimited: false,
      moveOnWhenLimited: true,
    });
  });

  it("lists every personal provider, in the order a batch tries them", () => {
    const personal = config({
      providers: [
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
        { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
      roles: { reviewer: "claude" },
      access: { whenLimited: "next-personal" },
    });
    expect(personalCredentialFor(author, personal)).toEqual({
      userId: 583231,
      providers: ["claude", "codex"],
      waitWhenLimited: true,
    });
  });

  it("lists every personal provider with whenLimited wait, and says to wait on a limited one", () => {
    const waiting = config({
      providers: [
        { id: "bedrock", harness: "claude-code", auth: "bedrock" },
        { id: "codex", harness: "codex", credentials: "personal", auth: "api-key" },
        { id: "claude", harness: "claude-code", credentials: "personal", auth: "oauth-token" },
      ],
      access: { whenLimited: "wait" },
    });
    // Every one: the broker skips those the author didn't store, so the first they did runs.
    expect(personalCredentialFor(author, waiting)).toEqual({
      userId: 583231,
      providers: ["codex", "claude"],
      waitWhenLimited: true,
      stayWhenLimited: true,
    });
  });

  it("names nobody with no personal provider", () => {
    expect(personalCredentialFor(author, undefined)).toBeUndefined();
    expect(personalCredentialFor(author, config({}))).toBeUndefined();
  });

  it("names nobody for a bot, a fork, or anything GitHub didn't say", () => {
    for (const pr of [
      { ...author, authorType: "bot" as const },
      { ...author, fromFork: true },
      { authorId: 583231, authorType: "human" as const },
      { authorType: "human" as const, fromFork: false },
      { authorId: 583231, fromFork: false },
      { ...author, authorId: 0 },
      { ...author, authorId: 1.5 },
    ]) {
      expect(personalCredentialFor(pr, legacy)).toBeUndefined();
    }
  });
});

describe("prepare with the author's credentials cooling down (NIC-1230)", () => {
  const later = new Date(Date.now() + 60_000);
  const deps = (cooledKeys: string[]) => {
    const logs: string[] = [];
    return {
      logs,
      deps: {
        runs: {
          personCooldowns: {
            cooledUntil: async (keys: readonly string[]) =>
              new Map(keys.filter((k) => cooledKeys.includes(k)).map((k) => [k, later])),
            coolDown: async () => undefined,
          },
        },
        log: (message: string) => logs.push(message),
      } as unknown as Pick<ControlDeps, "runs" | "log">,
    };
  };
  const person = { userId: 42, providers: ["codex", "claude"], waitWhenLimited: true };

  it("leaves none out when batches wait: a short cooldown may end within the wait", async () => {
    const d = deps(["person:42:codex"]);
    expect(await notCoolingDown(d.deps, RUN, person)).toEqual(person);
    expect(d.logs).toEqual(["personal credentials cooling down: the broker answers for them"]);
  });

  it("keeps the person, cooled providers and all, when every one is cooling down and batches wait", async () => {
    const d = deps(["person:42:codex", "person:42:claude"]);
    expect(await notCoolingDown(d.deps, RUN, person)).toEqual(person);
    expect(d.logs).toEqual(["personal credentials cooling down: the broker answers for them"]);
  });

  it("keeps the person when the cooldowns can't be read", async () => {
    const d = deps([]);
    const failing = {
      ...d.deps,
      runs: {
        personCooldowns: {
          cooledUntil: async () => {
            throw new Error("down");
          },
        },
      },
    } as unknown as Pick<ControlDeps, "runs" | "log">;
    expect(await notCoolingDown(failing, RUN, person)).toEqual(person);
  });

  it("leaves none out with whenLimited wait, so the batch waits on the first the author has", async () => {
    const d = deps(["person:42:codex"]);
    const staying = { ...person, stayWhenLimited: true as const };
    expect(await notCoolingDown(d.deps, RUN, staying)).toEqual(staying);
  });

  it("leaves none out with whenLimited shared, so a cooling first one sends the batch to the chain", async () => {
    // Filtered, the next run would start on the author's next personal provider.
    const d = deps(["person:42:codex"]);
    const toShared = { ...person, waitWhenLimited: false, moveOnWhenLimited: true as const };
    expect(await notCoolingDown(d.deps, RUN, toShared)).toEqual(toShared);
  });
});

describe("planPersonalBatch with several accounts (NIC-2618)", () => {
  it("plans the extra tries where they fit, else the one", () => {
    const one = { userId: 42, providers: ["claude"], waitWhenLimited: true };
    const person = { ...one, extraTries: 1 };
    expect(planPersonalBatch(person, personChainEvents(2), 0)).toEqual({
      person: { ...person, onePass: true },
      events: personChainEvents(2),
    });
    expect(planPersonalBatch(person, personChainEvents(1), 0)).toEqual({
      person: { ...one, onePass: true },
      events: personChainEvents(1),
    });
    expect(planPersonalBatch(person, 0, 0)).toBeUndefined();
  });
});

describe("planPersonalBatch (NIC-1242)", () => {
  const person = (waitWhenLimited: boolean) => ({
    userId: 42,
    providers: ["claude", "codex"],
    waitWhenLimited,
  });
  const chain = personChainEvents(2);

  it("runs the plan once on the author's credentials, never waiting, after the verifier's most", () => {
    const verifier = personalBatchPlan(2, 10, Number.MAX_SAFE_INTEGER).events;
    const fits = planPersonalBatch(person(true), verifier + chain, 10);
    expect(fits).toEqual({ person: { ...person(true), onePass: true }, events: chain });
    // What the verifier gets after it still covers its most, waits and all: the plan never cuts
    // into it.
    const left = personalBatchPlan(2, 10, verifier + chain - (fits?.events ?? 0));
    expect(left).toMatchObject({ personal: 10, events: verifier });
    // A verifier not on the author's credentials (0 batches) keeps nothing back.
    expect(planPersonalBatch(person(false), chain, 0)).toEqual({
      person: { ...person(false), onePass: true },
      events: chain,
    });
  });

  it("moves the plan to the shared providers when what's left doesn't cover it, unless it's kept off them", () => {
    // whenLimited shared: as any other batch past the budget (`notPersonal`), it runs shared.
    expect(planPersonalBatch(person(false), chain - 1, 0)).toEqual({ events: 0 });
    expect(planPersonalBatch({ ...person(false), providers: [] }, PERSON_EVENT_BUDGET, 0)).toEqual({
      events: 0,
    });
    // Waiting on the author: no shared provider may run it, so it's dropped.
    const verifier = personalBatchPlan(2, 10, Number.MAX_SAFE_INTEGER).events;
    expect(planPersonalBatch(person(true), verifier + chain - 1, 10)).toBeUndefined();
    expect(planPersonalBatch(person(true), 0, 0)).toBeUndefined();
  });

  it("keeps back only what the verifier may spend of what's left, so a 1-batch review has room (NIC-1714)", () => {
    // One review batch waiting on one provider: the verifier may have a batch per finding, but
    // `planVerification` plans them out of what's left (`capPersonalBatches`), never more.
    const one = { userId: 42, providers: ["codex"], waitWhenLimited: true };
    const left = PERSON_EVENT_BUDGET - personWaitEvents(1);
    const verifierBatches = FINDING_LIMITS.findingsPerRun;
    const fits = planPersonalBatch(one, left, verifierBatches);
    expect(fits).toEqual({ person: { ...one, onePass: true }, events: personChainEvents(1) });
    // The verifier's plan for the most findings is the one it had without the batch.
    expect(personalBatchPlan(1, verifierBatches, left - (fits?.events ?? 0))).toEqual(
      personalBatchPlan(1, verifierBatches, left),
    );
  });

  it("can cost a verifier with fewer findings one wait per chain taken, the accepted trade-off (NIC-1714)", () => {
    // One review batch waiting on the author's 2 providers; under `stayWhenLimited` the verifier
    // waits on 1 (`verifierPerson`). The plan and the walkthrough both fit, as prepare plans them.
    const author = { userId: 42, providers: ["claude", "codex"], waitWhenLimited: true };
    const left = PERSON_EVENT_BUDGET - personWaitEvents(2);
    const most = FINDING_LIMITS.findingsPerRun;
    const plan = planPersonalBatch(author, left, most);
    expect(plan?.events).toBe(personChainEvents(2));
    const afterPlan = left - (plan?.events ?? 0);
    const walk = planPersonalBatch(author, afterPlan, most);
    expect(walk?.events).toBe(personChainEvents(2));
    const afterWalk = afterPlan - (walk?.events ?? 0);
    // 6 findings: every verifier batch still runs on the author, but one fewer may wait.
    const before = personalBatchPlan(1, 6, left);
    const after = personalBatchPlan(1, 6, afterWalk);
    expect(after.personal).toBe(before.personal);
    expect(after.waiting).toBe(before.waiting - 1);
  });
});
