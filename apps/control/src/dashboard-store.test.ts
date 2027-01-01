import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { DEFAULT_TIER_PRICES, budgetsSchema, estimateCost, tierPrices } from "@lgtmoose/config";
import {
  batchUsageRows,
  findings,
  providerCooldowns,
  providerUsage,
  pullRequestDispatches,
  pullRequests,
  replaceBatchUsage,
  reviewRuns,
  type BatchCredentialAttempt,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runKeys, type BatchAttempt } from "@lgtmoose/pipeline";
import { drizzleDashboardStore } from "./dashboard-store.js";
import type { ControlDeps } from "./ports.js";
import { settleSpend } from "./post.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = drizzleDashboardStore(db);

async function pullRequest(repo: string, number: number) {
  const [row] = await db
    .insert(pullRequests)
    .values({
      installationId: 1,
      repo,
      number,
      author: "dev",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    })
    .returning({ id: pullRequests.id });
  if (row === undefined) throw new Error("no row");
  return row.id;
}

async function finding(
  pullRequestId: string,
  fingerprint: string,
  severity: "blocking" | "should_fix" | "nit",
  status: "open" | "outdated" = "open",
) {
  await db.insert(findings).values({
    pullRequestId,
    fingerprint,
    ruleCategory: "security",
    severity,
    path: "src/a.ts",
    line: 3,
    title: `${severity} ${fingerprint}`,
    body: "<script>alert(1)</script>",
    raisedAtSha: "a".repeat(40),
    status,
  });
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  const api = await pullRequest("Acme/API", 1);
  const secret = await pullRequest("Acme/Secret", 2);
  await finding(api, "f1", "nit");
  await finding(api, "f2", "blocking");
  await finding(api, "f3", "should_fix", "outdated");
  await finding(secret, "f4", "blocking");
  const [run] = await db
    .insert(reviewRuns)
    .values({
      pullRequestId: api,
      headSha: "a".repeat(40),
      kind: "first",
      status: "succeeded",
      costUsd: "0.1234",
    })
    .returning({ id: reviewRuns.id });
  await db.insert(reviewRuns).values({
    pullRequestId: secret,
    headSha: "c".repeat(40),
    kind: "first",
    status: "failed",
  });
  if (run === undefined) throw new Error("no run");
  await db.insert(providerUsage).values([
    {
      runId: run.id,
      providerId: "claude",
      role: "reviewer",
      inputTokens: 100,
      outputTokens: 20,
      costUsd: "0.0500",
    },
    {
      runId: run.id,
      providerId: "claude",
      role: "reviewer",
      inputTokens: 50,
      outputTokens: 10,
      costUsd: "0.0250",
      limitHit: true,
      fellBackTo: "codex",
    },
    { runId: run.id, providerId: "codex", role: "reviewer" },
  ]);
  const [secretRun] = await db
    .select({ id: reviewRuns.id })
    .from(reviewRuns)
    .where(eq(reviewRuns.pullRequestId, secret));
  if (secretRun === undefined) throw new Error("no run");
  await db
    .insert(providerUsage)
    .values({ runId: secretRun.id, providerId: "gemini", role: "reviewer", limitHit: true });
  await db.insert(providerCooldowns).values([
    { providerId: "claude", until: new Date("2026-11-15T11:00:00Z"), reason: "plan_limit" },
    { providerId: "codex", until: new Date("2026-11-15T09:00:00Z"), reason: "rate_limit" },
  ]);
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("drizzleDashboardStore", () => {
  it("keeps sessions by token hash until they expire, and removes expired ones", async () => {
    const now = new Date("2026-11-15T10:00:00Z");
    await store.createSession("live", {
      login: "alice",
      orgs: ["acme"],
      repos: ["acme/api", "acme/web"],
      writeRepos: ["acme/api"],
      ownerOrgs: ["acme"],
      expiresAt: new Date(now.getTime() + 60_000),
    });
    await store.createSession("old", {
      login: "bob",
      orgs: ["acme"],
      repos: [],
      writeRepos: [],
      ownerOrgs: [],
      expiresAt: new Date(now.getTime() - 1),
    });
    expect(await store.session("live", now)).toMatchObject({
      login: "alice",
      repos: ["acme/api", "acme/web"],
      writeRepos: ["acme/api"],
      ownerOrgs: ["acme"],
    });
    expect(await store.session("old", now)).toBeUndefined();
    expect(await store.deleteExpired(now)).toBe(1);
    await store.deleteSession("live");
    expect(await store.session("live", now)).toBeUndefined();
  });

  it("keeps the person's numeric user ID, and none for a session without one (NIC-1231)", async () => {
    const now = new Date("2026-11-15T10:00:00Z");
    const later = new Date(now.getTime() + 60_000);
    // Larger than an int4: stored as bigint, read back as a number.
    const big = 2 ** 40 + 7;
    await store.createSession("with-id", {
      login: "carol",
      userId: big,
      orgs: ["acme"],
      repos: [],
      writeRepos: [],
      ownerOrgs: [],
      expiresAt: later,
    });
    await store.createSession("without-id", {
      login: "dave",
      orgs: ["acme"],
      repos: [],
      writeRepos: [],
      ownerOrgs: [],
      expiresAt: later,
    });
    const withId = await store.session("with-id", now);
    expect(withId?.userId).toBe(big);
    expect(typeof withId?.userId).toBe("number");
    const withoutId = await store.session("without-id", now);
    expect(withoutId).toBeDefined();
    expect(withoutId?.userId).toBeUndefined();
    expect(withoutId).not.toHaveProperty("userId");
    await store.deleteSession("with-id");
    await store.deleteSession("without-id");
  });

  it("summarises only the repositories it's given, case-insensitively", async () => {
    const summaries = await store.repoSummaries(["acme/api"]);
    expect(summaries).toEqual([
      { repo: "acme/api", openFindings: 2, blocking: 1, lastRunAt: expect.any(String) },
    ]);
    expect(await store.repoSummaries([])).toEqual([]);
  });

  it("says which pull requests are closed, and which the viewer opened (NIC-2717)", async () => {
    const add = async (repo: string, number: number, authorId: number | null) => {
      await db.insert(pullRequests).values({
        installationId: 1,
        repo,
        number,
        author: "ada",
        authorId,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      });
    };
    await add("Acme/States", 1, 7);
    await add("acme/states", 2, 8);
    await add("acme/states", 3, null);
    await add("acme/states", 4, 7);
    // The same pull request, recorded again under another case.
    await add("ACME/states", 4, null);
    const at = new Date("2026-11-15T10:00:00Z");
    await db.insert(pullRequestDispatches).values([
      { repo: "acme/states", number: 1, lastEventAt: at, closedAt: at },
      { repo: "acme/states", number: 2, lastEventAt: at },
      // Another repository's, and one with no record here.
      { repo: "acme/other", number: 3, lastEventAt: at, closedAt: at },
      { repo: "acme/states", number: 5, lastEventAt: at, closedAt: at },
    ]);
    const pull = (number: number, repo = "acme/states") => ({ repo, number });
    const asked = [pull(1, "Acme/States"), pull(1), pull(2), pull(3), pull(4), pull(5)];
    const states = async (userId?: number, one = store) =>
      (await one.pullRequestStates(asked, userId)).sort((a, b) => a.number - b.number);
    expect(await states(7)).toEqual([
      { ...pull(1), closed: true, yours: true },
      pull(2),
      pull(3),
      { ...pull(4), yours: true },
    ]);
    // No user ID for the viewer: none is theirs, and the login isn't tried.
    expect(await states()).toEqual([{ ...pull(1), closed: true }, pull(2), pull(3), pull(4)]);
    expect(await store.pullRequestStates([], 7)).toEqual([]);
    const tenantId = "7b0c7c55-1d2b-4c1e-9a43-6b0f2d6f1a28";
    expect(await states(7, drizzleDashboardStore(db, { tenantId }))).toEqual([]);
  });

  it("lists open findings in scope, most severe first, text as stored", async () => {
    const open = await store.openFindings(["acme/api"], 10);
    expect(open.map((row) => row.severity)).toEqual(["blocking", "nit"]);
    expect(open.every((row) => row.repo === "acme/api" && row.number === 1)).toBe(true);
    expect(open[0]?.body).toBe("<script>alert(1)</script>");
    expect(await store.openFindings([], 10)).toEqual([]);
  });

  // NIC-1202: why each can't close yet, as the run that last considered it recorded.
  it("gives each finding's reason it can't close yet, unless a fix claim came after it", async () => {
    const [first] = await store.openFindings(["acme/api"], 10);
    const id = first?.id ?? "";
    expect(first?.blocker).toBeUndefined();
    const at = new Date("2026-11-28T10:00:00Z");
    await db
      .update(findings)
      .set({
        blocker: "fix_not_named",
        blockerDetail: "claim",
        blockerSha: "c".repeat(40),
        blockerAt: at,
      })
      .where(eq(findings.id, id));
    try {
      const listed = async () =>
        (await store.openFindings(["acme/api"], 10)).find((row) => row.id === id);
      expect((await listed())?.blocker).toEqual({ reason: "fix_not_named", detail: "claim" });
      // Claimed before the run that recorded it: the reason stands.
      await db
        .update(findings)
        .set({ fixClaimedAt: new Date(at.getTime() - 1000) })
        .where(eq(findings.id, id));
      expect((await listed())?.blocker).toEqual({ reason: "fix_not_named", detail: "claim" });
      // Claimed since: no run has looked at the claim yet, so there's no reason to give.
      await db
        .update(findings)
        .set({ fixClaimedAt: new Date(at.getTime() + 1000) })
        .where(eq(findings.id, id));
      expect((await listed())?.blocker).toBeUndefined();
      // In the same millisecond: it may have come after, as `setBlockers` reads it.
      await db.update(findings).set({ fixClaimedAt: at }).where(eq(findings.id, id));
      expect((await listed())?.blocker).toBeUndefined();
      // One this version doesn't know isn't given.
      await db
        .update(findings)
        .set({ fixClaimedAt: null, blocker: "from_the_future" })
        .where(eq(findings.id, id));
      expect((await listed())?.blocker).toBeUndefined();
    } finally {
      // The fixtures are shared by the tests after this one.
      await db
        .update(findings)
        .set({
          blocker: null,
          blockerDetail: null,
          blockerSha: null,
          blockerAt: null,
          fixClaimedAt: null,
        })
        .where(eq(findings.id, id));
    }
  });

  it("says which findings can take a fix claim, by the rule answers use (NIC-1142)", async () => {
    // The fixtures have no side, so no recheck can check them.
    const before = await store.openFindings(["acme/api"], 10);
    expect(before.map((row) => row.recheckable)).toEqual([false, false]);
    const id = before[0]?.id ?? "";
    expect((await store.answerTarget(id))?.recheckable).toBe(false);
    await db.update(findings).set({ side: "RIGHT" }).where(eq(findings.id, id));
    try {
      const after = await store.openFindings(["acme/api"], 10);
      expect(after.find((row) => row.id === id)?.recheckable).toBe(true);
      expect((await store.answerTarget(id))?.recheckable).toBe(true);
    } finally {
      // The fixtures are shared by the tests after this one.
      await db.update(findings).set({ side: null }).where(eq(findings.id, id));
    }
  });

  it("stops counting unposted shadow findings once live, and keeps them stored (NIC-1141)", async () => {
    const pr = await pullRequest("Acme/Shadowed", 3);
    const [shadowRun] = await db
      .insert(reviewRuns)
      .values({
        pullRequestId: pr,
        headSha: "a".repeat(40),
        kind: "first",
        status: "succeeded",
        shadow: true,
      })
      .returning({ id: reviewRuns.id });
    await finding(pr, "s1", "blocking");
    await finding(pr, "s2", "nit");
    // s1 was raised by the shadow run and never posted; s2 by a run we know nothing about.
    await db
      .update(findings)
      .set({ runId: shadowRun?.id ?? null })
      .where(eq(findings.fingerprint, "s1"));
    const live = drizzleDashboardStore(db, { live: true });

    expect(await store.repoSummaries(["acme/shadowed"])).toEqual([
      { repo: "acme/shadowed", openFindings: 2, blocking: 1, lastRunAt: expect.any(String) },
    ]);
    expect(await live.repoSummaries(["acme/shadowed"])).toEqual([
      { repo: "acme/shadowed", openFindings: 1, blocking: 0, lastRunAt: expect.any(String) },
    ]);
    expect((await live.openFindings(["acme/shadowed"], 10)).map((row) => row.severity)).toEqual([
      "nit",
    ]);
    // Still stored and open, for the shadow period's figures.
    expect((await store.openFindings(["acme/shadowed"], 10)).map((row) => row.severity)).toEqual([
      "blocking",
      "nit",
    ]);
  });

  it("lists runs in scope with their cost and providers", async () => {
    const runs = await store.recentRuns(["acme/api"], 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      repo: "acme/api",
      status: "succeeded",
      costUsd: 0.1234,
      providers: ["claude", "codex"],
    });
    expect((await store.recentRuns(["acme/secret"], 10))[0]?.providers).toEqual(["gemini"]);
  });

  it("lists why a turned-away run never reviewed, and only a reason it knows (NIC-1221)", async () => {
    const pr = await pullRequest("Acme/Gated", 4);
    for (const [headChar, turnedAway] of [
      ["a", "checks"],
      ["b", "trigger"],
      ["c", "made-up"],
    ] as const) {
      await db.insert(reviewRuns).values({
        pullRequestId: pr,
        headSha: headChar.repeat(40),
        kind: "incremental",
        status: "turned_away",
        turnedAway,
      });
    }
    const runs = await store.recentRuns(["acme/gated"], 10, 4);
    expect(
      runs
        .map((run) => [run.headSha[0], run.status, run.turnedAway])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual([
      ["a", "turned_away", "checks"],
      ["b", "turned_away", "trigger"],
      ["c", "turned_away", undefined],
    ]);
    // Turned away decides nothing.
    expect(runs.every((run) => run.decision === undefined)).toBe(true);
    expect(await store.latestDecision("acme/gated", 4)).toBe("none");
  });

  it("adds up provider usage and limit hits in scope since a date", async () => {
    const since = new Date("2000-01-01T00:00:00Z");
    const use = await store.providerUse(["acme/api"], since);
    expect(use).toEqual([
      {
        providerId: "claude",
        batches: 2,
        inputTokens: 150,
        outputTokens: 30,
        costUsd: 0.075,
        limitHits: 1,
        fallbacks: 1,
      },
      {
        providerId: "codex",
        batches: 1,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        limitHits: 0,
        fallbacks: 0,
      },
    ]);
    expect(await store.providerUse(["acme/api"], new Date("2100-01-01T00:00:00Z"))).toEqual([]);
    expect(await store.providerUse([], since)).toEqual([]);
  });

  it("lists cooldowns still in force", async () => {
    expect(await store.cooldowns(new Date("2026-11-15T10:00:00Z"))).toEqual([
      { providerId: "claude", until: "2026-11-15T11:00:00.000Z", reason: "plan_limit" },
    ]);
  });

  describe("usage the review workflow's post step records (NIC-1230)", () => {
    const budgets = budgetsSchema.parse({});
    const at = new Date().toISOString();
    const provider = (providerId: string) => ({ kind: "provider" as const, providerId });

    /** Posts a run whose batches left these attempts and outputs, as post's spend step does. */
    async function postRun(
      repo: string,
      batches: { attempts: BatchAttempt[]; usage?: Record<string, number> }[],
      providers: NonNullable<ControlDeps["spend"]>["providers"] = {},
    ) {
      const pr = await pullRequest(repo, 1);
      const [row] = await db
        .insert(reviewRuns)
        .values({ pullRequestId: pr, headSha: "d".repeat(40), kind: "first" })
        .returning({ id: reviewRuns.id });
      const runId = row?.id ?? "";
      const objects = new Map<string, string>();
      batches.forEach((batch, index) => {
        for (const attempt of batch.attempts) {
          objects.set(
            runKeys(runId).batchAttempt(index, attempt.position),
            JSON.stringify(attempt),
          );
        }
        if (batch.usage !== undefined) {
          objects.set(
            runKeys(runId).batchOutput(index),
            JSON.stringify({
              version: 1,
              index,
              findings: [],
              transcriptKeys: [],
              usage: batch.usage,
            }),
          );
        }
      });
      const deps = {
        store: { getText: async (key: string) => objects.get(key) },
        runs: {
          recordBatchCredentials: (id: string, attempted: Parameters<typeof batchUsageRows>[1]) =>
            replaceBatchUsage(db, id, batchUsageRows(id, attempted)),
        },
        spend: {
          budgets,
          providers,
          store: { settle: async () => ({ reservedUsd: 1, wasSettled: true }) },
        },
        log: () => undefined,
      } as unknown as ControlDeps;
      const manifest = {
        review: { jobs: batches.map((_, index) => ({ index, prompt: "p" })), config: {} },
      };
      await settleSpend(deps, runId, manifest as never, repo);
    }

    it("shows a Bedrock-only run's tokens and cost as its batches reported them", async () => {
      const reviewed = (position: number): BatchAttempt => ({
        position,
        credential: provider("bedrock"),
        outcome: "reviewed",
        reason: "reviewed",
        at,
      });
      await postRun("acme/bedrock", [
        { attempts: [reviewed(1)], usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.01 } },
        {
          attempts: [reviewed(1)],
          usage: {
            inputTokens: 500,
            outputTokens: 100,
            cacheReadTokens: 40_000,
            cacheWriteTokens: 4000,
          },
        },
        // Every token cached: the harness reported no plain input.
        { attempts: [reviewed(1)], usage: { outputTokens: 0, cacheReadTokens: 7 } },
      ]);
      const prices = tierPrices({ budgets }).standard;
      const expected =
        estimateCost({ inputTokens: 1000, outputTokens: 200 }, prices) +
        estimateCost(
          {
            inputTokens: 500,
            outputTokens: 100,
            cacheReadTokens: 40_000,
            cacheWriteTokens: 4000,
          },
          prices,
        );
      const [use] = await store.providerUse(["acme/bedrock"], new Date("2000-01-01T00:00:00Z"));
      expect(use).toMatchObject({
        providerId: "bedrock",
        batches: 3,
        // Cache reads and writes count as input, as in the summary (NIC-1539).
        inputTokens: 45_507,
        outputTokens: 300,
        limitHits: 0,
        fallbacks: 0,
      });
      expect(use?.costUsd).toBeCloseTo(expected, 4);
      expect(use?.costUsd).toBeGreaterThan(0);
    });

    it("counts a batch that fell back once, under the provider that produced its output", async () => {
      await postRun("acme/fallback", [
        {
          attempts: [
            {
              position: 1,
              credential: provider("anthropic"),
              outcome: "fell_back",
              reason: "plan_limit",
              at,
            },
            {
              position: 2,
              credential: provider("bedrock"),
              outcome: "reviewed",
              reason: "reviewed",
              at,
            },
          ],
          usage: { inputTokens: 800, outputTokens: 80, costUsd: 0.02 },
        },
      ]);
      const use = await store.providerUse(["acme/fallback"], new Date("2000-01-01T00:00:00Z"));
      expect(use).toEqual([
        {
          providerId: "anthropic",
          batches: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          limitHits: 1,
          fallbacks: 1,
        },
        {
          providerId: "bedrock",
          batches: 1,
          inputTokens: 800,
          outputTokens: 80,
          costUsd: expect.any(Number),
          limitHits: 0,
          fallbacks: 0,
        },
      ]);
      expect(use[1]?.costUsd).toBeGreaterThan(0);
      // The run lists the provider that ran the batch, not the one it fell back from.
      const [listed] = await store.recentRuns(["acme/fallback"], 10);
      expect(listed?.providers).toEqual(["bedrock"]);
    });

    it("costs a shallow attempt a later provider replaced, under its own provider (NIC-1467)", async () => {
      const shallow = { inputTokens: 900, outputTokens: 90, costUsd: 0.03 };
      const output = { inputTokens: 800, outputTokens: 80, costUsd: 0.02 };
      // Each at its own provider's model (NIC-2449).
      const shared = { harness: "claude-code", auth: "api-key", credentials: "shared" } as const;
      const providers = {
        anthropic: { ...shared, models: { standard: "opus" } },
        bedrock: { ...shared, models: { standard: "haiku" } },
      };
      await postRun(
        "acme/shallow",
        [
          {
            attempts: [
              {
                position: 1,
                credential: provider("anthropic"),
                outcome: "fell_back",
                reason: "shallow",
                usage: shallow,
                at,
              },
              {
                position: 2,
                credential: provider("bedrock"),
                outcome: "reviewed",
                reason: "reviewed",
                usage: output,
                at,
              },
            ],
            usage: output,
          },
        ],
        providers,
      );
      const { deep: opus, fast: haiku } = DEFAULT_TIER_PRICES;
      const use = await store.providerUse(["acme/shallow"], new Date("2000-01-01T00:00:00Z"));
      expect(use).toMatchObject([
        { providerId: "anthropic", inputTokens: 900, outputTokens: 90, fallbacks: 1 },
        // The review's own record isn't counted on top of its output.
        { providerId: "bedrock", inputTokens: 800, outputTokens: 80, fallbacks: 0 },
      ]);
      expect(use[0]?.costUsd).toBeCloseTo(estimateCost(shallow, opus), 4);
      expect(use[1]?.costUsd).toBeCloseTo(estimateCost(output, haiku), 4);
    });
  });

  it("keeps PR authors' own tokens out of the providers' usage, runs and cooldowns (NIC-1230)", async () => {
    const pr = await pullRequest("acme/people", 1);
    const [run] = await db
      .insert(reviewRuns)
      .values({ pullRequestId: pr, headSha: "c".repeat(40), kind: "first" })
      .returning({ id: reviewRuns.id });
    const runId = run?.id ?? "";
    await db.insert(providerUsage).values([
      {
        runId,
        providerId: "person",
        personId: 42,
        role: "reviewer",
        limitHit: true,
        fellBackTo: "bedrock",
        details: { outcome: "fell_back" },
      },
      { runId, providerId: "bedrock", role: "reviewer" },
    ]);
    await db.insert(providerCooldowns).values({
      providerId: "person:42",
      until: new Date("2026-11-15T12:00:00Z"),
      reason: "plan_limit",
    });
    const use = await store.providerUse(["acme/people"], new Date("2000-01-01T00:00:00Z"));
    expect(use.map((row) => row.providerId)).toEqual(["bedrock"]);
    const [listed] = await store.recentRuns(["acme/people"], 10, 1);
    expect(listed).toMatchObject({
      providers: ["bedrock"],
      personalProviders: [],
      legacyAuthorRow: false,
    });
    expect(
      (await store.cooldowns(new Date("2026-11-15T10:00:00Z"))).map((row) => row.providerId),
    ).toEqual(["claude"]);
  });
});

describe("a run's providers, personal ones apart (NIC-1335)", () => {
  const at = "2026-11-15T10:00:00Z";
  const reviewed = (
    position: number,
    credential: BatchCredentialAttempt["credential"],
  ): BatchCredentialAttempt => ({
    position,
    credential,
    outcome: "reviewed",
    reason: "reviewed",
    at,
  });

  /** A run on `repo` whose batches made `attempts`, recorded as the workflow's post step does. */
  async function runWith(repo: string, batches: BatchCredentialAttempt[][]) {
    const pr = await pullRequest(repo, 12);
    const [run] = await db
      .insert(reviewRuns)
      .values({ pullRequestId: pr, headSha: "d".repeat(40), kind: "first", status: "succeeded" })
      .returning({ id: reviewRuns.id });
    const runId = run?.id ?? "";
    await replaceBatchUsage(
      db,
      runId,
      batchUsageRows(
        runId,
        batches.map((attempts, index) => ({ index, role: "reviewer", attempts })),
      ),
    );
    const [listed] = await store.recentRuns([repo], 10, 12);
    return listed;
  }

  it("lists a run on shared providers only, with no personal ones", async () => {
    const listed = await runWith("acme/shared-only", [
      [reviewed(1, { kind: "provider", providerId: "claude" })],
      [reviewed(1, { kind: "provider", providerId: "bedrock" })],
    ]);
    expect(listed).toMatchObject({
      providers: ["bedrock", "claude"],
      personalProviders: [],
      legacyAuthorRow: false,
      authorIds: [],
    });
  });

  it("lists the personal provider a run reviewed on, apart from the shared ones", async () => {
    const listed = await runWith("acme/personal", [
      [reviewed(1, { kind: "person", userId: 42, providerId: "claude-personal" })],
    ]);
    expect(listed).toMatchObject({
      providers: [],
      personalProviders: ["claude-personal"],
      legacyAuthorRow: false,
      authorIds: [42],
    });
  });

  it("lists only the shared provider a run fell back to from a personal one", async () => {
    const listed = await runWith("acme/fell-back", [
      [
        {
          position: 1,
          credential: { kind: "person", userId: 42, providerId: "claude-personal" },
          outcome: "fell_back",
          reason: "plan_limit",
          at,
        },
        reviewed(2, { kind: "provider", providerId: "bedrock" }),
      ],
    ]);
    expect(listed).toMatchObject({
      providers: ["bedrock"],
      personalProviders: [],
      legacyAuthorRow: false,
      authorIds: [],
    });
  });

  it("lists a token recorded before personal providers as the author's, not a provider", async () => {
    const listed = await runWith("acme/legacy", [[reviewed(1, { kind: "person", userId: 42 })]]);
    expect(listed).toMatchObject({
      providers: [],
      personalProviders: [],
      legacyAuthorRow: true,
      authorIds: [42],
    });
  });

  it("lists a run with a personal batch and a shared batch under both", async () => {
    const listed = await runWith("acme/mixed", [
      [reviewed(1, { kind: "person", userId: 42, providerId: "claude-personal" })],
      [reviewed(1, { kind: "provider", providerId: "bedrock" })],
    ]);
    expect(listed).toMatchObject({
      providers: ["bedrock"],
      personalProviders: ["claude-personal"],
      legacyAuthorRow: false,
      authorIds: [42],
    });
  });

  it("lists a legacy token beside the shared provider another batch ran on", async () => {
    const listed = await runWith("acme/legacy-mixed", [
      [reviewed(1, { kind: "person", userId: 42 })],
      [reviewed(1, { kind: "provider", providerId: "bedrock" })],
    ]);
    expect(listed).toMatchObject({
      providers: ["bedrock"],
      personalProviders: [],
      legacyAuthorRow: true,
      authorIds: [42],
    });
  });

  it("lists only the personal provider a run fell back to from another personal one", async () => {
    const listed = await runWith("acme/next-personal", [
      [
        {
          position: 1,
          credential: { kind: "person", userId: 42, providerId: "claude-personal" },
          outcome: "fell_back",
          reason: "plan_limit",
          at,
        },
        reviewed(2, { kind: "person", userId: 42, providerId: "codex-personal" }),
      ],
    ]);
    expect(listed).toMatchObject({
      providers: [],
      personalProviders: ["codex-personal"],
      legacyAuthorRow: false,
      authorIds: [42],
    });
  });

  it("keeps personal providers out of the providers' usage", async () => {
    const person = { kind: "person", userId: 42, providerId: "claude-personal" } as const;
    await runWith("acme/usage-personal", [[reviewed(1, person)]]);
    await runWith("acme/usage-fell-back", [
      [
        { position: 1, credential: person, outcome: "fell_back", reason: "plan_limit", at },
        reviewed(2, { kind: "provider", providerId: "bedrock" }),
      ],
    ]);
    await runWith("acme/usage-legacy", [[reviewed(1, { kind: "person", userId: 42 })]]);
    const use = await store.providerUse(
      ["acme/usage-personal", "acme/usage-fell-back", "acme/usage-legacy"],
      new Date("2000-01-01T00:00:00Z"),
    );
    expect(use.map((row) => row.providerId)).toEqual(["bedrock"]);
  });

  it("reports tenant-scoped daily & monthly cost, reviewUnits, and budget status (NIC-1552)", async () => {
    const { tenants } = await import("@lgtmoose/db");
    const [tenantA] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 9001,
        login: "tenant-a",
        accountType: "Organization",
        plan: "pro",
        status: "active",
        limits: { dailyUsd: 2.5, monthlyUsd: 50, dailyReviewUnits: 10 },
      })
      .returning();
    const [tenantB] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 9002,
        login: "tenant-b",
        accountType: "Organization",
        plan: "trial",
        status: "active",
      })
      .returning();
    if (!tenantA || !tenantB) throw new Error("tenant insert failed");

    const now = new Date("2026-12-11T14:00:00Z");
    const [prA] = await db
      .insert(pullRequests)
      .values({
        tenantId: tenantA.id,
        installationId: 9001,
        repo: "tenant-a/api",
        number: 1,
        author: "alice",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      })
      .returning();
    const [runA] = await db
      .insert(reviewRuns)
      .values({
        tenantId: tenantA.id,
        pullRequestId: prA?.id ?? "",
        headSha: "a".repeat(40),
        kind: "first",
        status: "succeeded",
        createdAt: now,
      })
      .returning();
    await replaceBatchUsage(
      db,
      runA?.id ?? "",
      batchUsageRows(
        runA?.id ?? "",
        [
          {
            index: 0,
            role: "reviewer",
            attempts: [
              {
                position: 0,
                credential: { kind: "provider", providerId: "claude" },
                outcome: "reviewed",
                reason: "reviewed",
                usage: { inputTokens: 1000, outputTokens: 200, costUsd: 3.1 },
                reviewUnits: 1.5,
                at: now.toISOString(),
              },
            ],
          },
        ],
        tenantA.id,
      ).map((row) => ({ ...row, createdAt: now })),
      tenantA.id,
    );

    const storeA = drizzleDashboardStore(db, { tenantId: tenantA.id });
    const storeB = drizzleDashboardStore(db, { tenantId: tenantB.id });

    const statusA = await storeA.tenantUsageBudget?.(now);
    expect(statusA).toEqual({
      plan: "pro",
      day: "2026-12-11",
      month: "2026-12",
      daily: {
        costUsd: 3.1,
        capUsd: 2.5,
        reviewUnits: 1.5,
        capReviewUnits: 10,
        resetsAt: "2026-12-12T00:00:00.000Z",
        reached: true,
      },
      monthly: {
        costUsd: 3.1,
        capUsd: 50,
        reviewUnits: 1.5,
        resetsAt: "2027-01-01T00:00:00.000Z",
        reached: false,
      },
    });

    const statusB = await storeB.tenantUsageBudget?.(now);
    expect(statusB).toMatchObject({
      plan: "trial",
      daily: { costUsd: 0, capUsd: 5, reviewUnits: 0, reached: false },
      monthly: { costUsd: 0, capUsd: 25, reviewUnits: 0, reached: false },
    });
  });
});
