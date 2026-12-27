import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import * as schema from "./schema.js";
import {
  DbCooldownStore,
  PERSON_USAGE_PROVIDER,
  WORKFLOW_USAGE_SOURCE,
  batchUsageRows,
  insertProviderUsage,
  providerUsageRows,
  replaceBatchUsage,
  type ProviderUsageAttempt,
} from "./usage.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client, { schema });
const NOW = new Date("2026-11-13T12:00:00Z");

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const attempts: ProviderUsageAttempt[] = [
  {
    providerId: "plan",
    tier: "standard",
    model: undefined,
    outcome: "plan_limit",
    cooledUntil: new Date("2026-11-13T17:00:00Z"),
    error: "plan_limit: Usage limit reached.",
  },
  {
    providerId: "api",
    tier: "standard",
    model: "sonnet",
    outcome: "ok",
    usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 900, costUsd: 0.0421 },
  },
];

describe("providerUsageRows", () => {
  it("makes one row per attempt, naming where a limit hit fell back to", () => {
    expect(providerUsageRows("run-1", "reviewer", attempts)).toEqual([
      {
        runId: "run-1",
        providerId: "plan",
        role: "reviewer",
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
        reviewUnits: 0,
        limitHit: true,
        fellBackTo: "api",
        details: {
          outcome: "plan_limit",
          tier: "standard",
          cooledUntil: "2026-11-13T17:00:00.000Z",
          error: "plan_limit: Usage limit reached.",
        },
      },
      {
        runId: "run-1",
        providerId: "api",
        role: "reviewer",
        inputTokens: 1200,
        outputTokens: 300,
        costUsd: "0.0421",
        reviewUnits: 0,
        limitHit: false,
        fellBackTo: null,
        details: { outcome: "ok", tier: "standard", model: "sonnet", cacheReadTokens: 900 },
      },
    ]);
  });

  it("records no fallback when the last provider was limited too", () => {
    const [row] = providerUsageRows("run-1", "reviewer", attempts.slice(0, 1));
    expect(row).toMatchObject({ limitHit: true, fellBackTo: null, reviewUnits: 0 });
  });
});

describe("insertProviderUsage", () => {
  it("writes the rows for a run", async () => {
    const [pr] = await db
      .insert(schema.pullRequests)
      .values({
        installationId: 1,
        repo: "lgtmoose/usage",
        number: 1,
        author: "someone",
        headSha: "abc",
        baseSha: "def",
      })
      .returning();
    const [run] = await db
      .insert(schema.reviewRuns)
      .values({ pullRequestId: pr?.id ?? "", headSha: "abc", kind: "first" })
      .returning();
    const runId = run?.id ?? "";
    await insertProviderUsage(db, providerUsageRows(runId, "reviewer", attempts));
    await insertProviderUsage(db, []);
    const rows = await db
      .select()
      .from(schema.providerUsage)
      .where(eq(schema.providerUsage.runId, runId));
    expect(
      rows.map((r) => [r.providerId, r.limitHit, r.fellBackTo, r.costUsd, r.reviewUnits]),
    ).toEqual([
      ["plan", true, "api", null, 0],
      ["api", false, null, "0.0421", 0],
    ]);
  });
});

describe("batch attempts in provider_usage (NIC-1230)", () => {
  const at = "2026-12-01T10:00:00.000Z";
  const batches = [
    {
      index: 0,
      role: "reviewer",
      attempts: [
        {
          position: 0,
          credential: { kind: "person" as const, userId: 583231, versionId: "pv1" },
          outcome: "fell_back" as const,
          reason: "plan_limit",
          at,
        },
        {
          position: 1,
          credential: { kind: "provider" as const, providerId: "bedrock" },
          outcome: "reviewed" as const,
          reason: "reviewed",
          at,
        },
      ],
    },
    {
      index: 1,
      role: "replyJudge",
      attempts: [
        {
          position: 0,
          credential: { kind: "person" as const, userId: 583231 },
          outcome: "reviewed" as const,
          reason: "reviewed",
          at,
        },
      ],
    },
  ];

  it("names the person by person_id, and a fallback by limit_hit, fell_back_to and personFallback", () => {
    const rows = batchUsageRows("run", batches);
    expect(rows.map((r) => [r.providerId, r.personId, r.limitHit, r.fellBackTo, r.role])).toEqual([
      [PERSON_USAGE_PROVIDER, 583231, true, "bedrock", "reviewer"],
      ["bedrock", null, false, null, "reviewer"],
      [PERSON_USAGE_PROVIDER, 583231, false, null, "replyJudge"],
    ]);
    expect(rows[0]?.details).toMatchObject({
      source: WORKFLOW_USAGE_SOURCE,
      batchIndex: 0,
      attempt: 0,
      personFallback: "plan_limit",
      secretVersionId: "pv1",
    });
    expect(rows[2]?.details).not.toHaveProperty("personFallback");
  });

  it("names a person's personal provider, with fell_back_to naming the next one", () => {
    const rows = batchUsageRows("run", [
      {
        index: 0,
        role: "reviewer",
        attempts: [
          {
            position: 0,
            credential: { kind: "person" as const, userId: 583231, providerId: "codex" },
            outcome: "fell_back" as const,
            reason: "plan_limit",
            at,
          },
          {
            position: 1,
            credential: { kind: "person" as const, userId: 583231, providerId: "claude" },
            outcome: "reviewed" as const,
            reason: "reviewed",
            at,
          },
        ],
      },
    ]);
    expect(rows.map((r) => [r.providerId, r.personId, r.limitHit, r.fellBackTo])).toEqual([
      ["codex", 583231, true, "claude"],
      ["claude", 583231, false, null],
    ]);
  });

  it("puts each attempt's own tokens and cost on its row, and none on one that ran nothing", () => {
    const usage = {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 40,
      costUsd: 0.01234,
      modelCalls: 6,
      firstRequestTokens: 900,
      largestContextTokens: 1100,
    };
    const rows = batchUsageRows("run", [
      {
        ...batches[0]!,
        attempts: batches[0]!.attempts.map((attempt) =>
          attempt.outcome === "reviewed" ? { ...attempt, usage } : attempt,
        ),
      },
    ]);
    expect(rows.map((r) => [r.providerId, r.inputTokens, r.outputTokens, r.costUsd])).toEqual([
      [PERSON_USAGE_PROVIDER, null, null, null],
      ["bedrock", 1200, 300, "0.0123"],
    ]);
    expect(rows[0]?.limitHit).toBe(true);
    expect(rows[1]?.details).toMatchObject({
      cacheReadTokens: 40,
      modelCalls: 6,
      firstRequestTokens: 900,
      largestContextTokens: 1100,
    });
    // Not reported: left out, never 0.
    expect(rows[1]?.details).not.toHaveProperty("cacheWriteTokens");
    expect(rows[0]?.details).not.toHaveProperty("modelCalls");
  });

  it("costs a shallow attempt that fell back as well as the one that reviewed (NIC-1467)", () => {
    const rows = batchUsageRows("run", [
      {
        index: 0,
        role: "reviewer",
        attempts: [
          {
            position: 1,
            credential: { kind: "provider" as const, providerId: "claude" },
            outcome: "fell_back" as const,
            reason: "shallow",
            usage: { inputTokens: 900, outputTokens: 80, costUsd: 0.004 },
            at,
          },
          {
            position: 2,
            credential: { kind: "provider" as const, providerId: "bedrock" },
            outcome: "reviewed" as const,
            reason: "reviewed",
            usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.01 },
            at,
          },
        ],
      },
    ]);
    expect(rows.map((r) => [r.providerId, r.inputTokens, r.costUsd, r.fellBackTo])).toEqual([
      ["claude", 900, "0.0040", "bedrock"],
      ["bedrock", 1200, "0.0100", null],
    ]);
  });

  it("replaces what a run's post wrote before, and keeps the author's user ID on the PR", async () => {
    const [pr] = await db
      .insert(schema.pullRequests)
      .values({
        installationId: 1,
        repo: "lgtmoose/personal",
        number: 1,
        author: "someone",
        authorId: 583231,
        headSha: "abc",
        baseSha: "def",
      })
      .returning();
    expect(pr?.authorId).toBe(583231);
    const [run] = await db
      .insert(schema.reviewRuns)
      .values({ pullRequestId: pr?.id ?? "", headSha: "abc", kind: "first" })
      .returning();
    const runId = run?.id ?? "";
    // Another writer's row for the run stays.
    await insertProviderUsage(db, providerUsageRows(runId, "reviewer", attempts.slice(1)));
    await replaceBatchUsage(db, runId, batchUsageRows(runId, batches));
    await replaceBatchUsage(db, runId, batchUsageRows(runId, batches));
    const rows = await db
      .select()
      .from(schema.providerUsage)
      .where(eq(schema.providerUsage.runId, runId));
    expect(rows.filter((r) => r.personId === 583231)).toHaveLength(2);
    expect(rows).toHaveLength(4);
  });

  it("stores and aggregates reviewUnits alongside cost and tokens without double-counting (NIC-1555)", async () => {
    const { runReviewUnits, summarizeProviderUsage } = await import("./usage.js");
    const [pr] = await db
      .insert(schema.pullRequests)
      .values({
        installationId: 2,
        repo: "lgtmoose/units",
        number: 7,
        author: "alice",
        headSha: "111",
        baseSha: "000",
      })
      .returning();
    const [run1] = await db
      .insert(schema.reviewRuns)
      .values({ pullRequestId: pr?.id ?? "", headSha: "111", kind: "first" })
      .returning();
    const [run2] = await db
      .insert(schema.reviewRuns)
      .values({ pullRequestId: pr?.id ?? "", headSha: "222", kind: "incremental" })
      .returning();
    const [skippedRun] = await db
      .insert(schema.reviewRuns)
      .values({
        pullRequestId: pr?.id ?? "",
        headSha: "333",
        kind: "incremental",
        status: "turned_away",
      })
      .returning();

    await replaceBatchUsage(
      db,
      run1?.id ?? "",
      batchUsageRows(run1?.id ?? "", [
        {
          index: 0,
          role: "reviewer",
          attempts: [
            {
              position: 0,
              credential: { kind: "provider", providerId: "claude" },
              outcome: "fell_back",
              reason: "rate_limit",
              reviewUnits: 0,
              at,
            },
            {
              position: 1,
              credential: { kind: "provider", providerId: "bedrock" },
              outcome: "reviewed",
              reason: "reviewed",
              usage: { inputTokens: 1000, outputTokens: 200, costUsd: 0.02 },
              reviewUnits: 0.6,
              at,
            },
          ],
        },
        {
          index: 1,
          role: "reviewer",
          attempts: [
            {
              position: 0,
              credential: { kind: "provider", providerId: "bedrock" },
              outcome: "reviewed",
              reason: "reviewed",
              usage: { inputTokens: 800, outputTokens: 150, costUsd: 0.015 },
              reviewUnits: 0.4,
              at,
            },
          ],
        },
      ]),
    );
    await replaceBatchUsage(
      db,
      run2?.id ?? "",
      batchUsageRows(run2?.id ?? "", [
        {
          index: 0,
          role: "explainer",
          attempts: [
            {
              position: 0,
              credential: { kind: "provider", providerId: "claude" },
              outcome: "reviewed",
              reason: "reviewed",
              usage: { inputTokens: 200, outputTokens: 50, costUsd: 0.002 },
              reviewUnits: 0.1,
              at,
            },
          ],
        },
      ]),
    );

    expect(await runReviewUnits(db, run1?.id ?? "")).toBe(1);
    expect(await runReviewUnits(db, run2?.id ?? "")).toBe(0.1);
    expect(await runReviewUnits(db, skippedRun?.id ?? "")).toBe(0);

    const summary = await summarizeProviderUsage(db, new Date(0));
    expect(summary.reviewUnits).toBeGreaterThanOrEqual(1.1);
    expect(summary.byProvider.find((p) => p.providerId === "bedrock")?.reviewUnits).toBe(1);
    expect(summary.byProvider.find((p) => p.providerId === "claude")?.reviewUnits).toBe(0.1);
  });
});

describe("DbCooldownStore", () => {
  it("keeps the later cooldown and only reports ones that haven't ended", async () => {
    const store = new DbCooldownStore(db);
    const later = new Date(NOW.getTime() + 60 * 60_000);
    await store.coolDown("plan", later, "plan_limit");
    await store.coolDown("plan", new Date(NOW.getTime() + 60_000), "rate_limit");
    await store.coolDown("old", new Date(NOW.getTime() - 1000), "rate_limit");

    expect(await store.cooledUntil(["plan", "old", "fresh"], NOW)).toEqual(
      new Map([["plan", later]]),
    );
    const [row] = await db
      .select()
      .from(schema.providerCooldowns)
      .where(eq(schema.providerCooldowns.providerId, "plan"));
    expect(row?.reason).toBe("plan_limit");
    expect(await store.cooledUntil([], NOW)).toEqual(new Map());
  });

  it("dates a kept one from when it was stored, and replaces an earlier credential's", async () => {
    const store = new DbCooldownStore(db);
    const table = schema.providerCooldowns;
    const row = async () =>
      (await db.select().from(table).where(eq(table.providerId, "person:1:claude")))[0];
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    await store.coolDown("person:1:claude", at(300), "plan_limit");
    await db
      .update(table)
      .set({ updatedAt: at(-60) })
      .where(eq(table.providerId, "person:1:claude"));
    // The credential in use since before: its own later limit stands, from when it hit it.
    await store.coolDown("person:1:claude", at(1), "rate_limit", at(-61));
    await store.coolDown("person:1:claude", at(1), "rate_limit");
    expect(await row()).toMatchObject({
      until: at(300),
      reason: "plan_limit",
      updatedAt: at(-60),
    });
    // One leased since: LGTMoose wouldn't have, had it been the one resting.
    await store.coolDown("person:1:claude", at(1), "rate_limit", at(-5));
    expect(await row()).toMatchObject({ until: at(1), reason: "rate_limit" });
    expect((await row())!.updatedAt.getTime()).toBeGreaterThan(at(-5).getTime());
  });
});
