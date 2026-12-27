import { PGlite } from "@electric-sql/pglite";
import { LEGACY_PERSONAL_PROVIDER_ID, personChainCooldownKey } from "@lgtmoose/config";
import { vector } from "@electric-sql/pglite-pgvector";
import { providerCooldowns, providerUsage, pullRequests, reviewRuns } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  drizzleContributorStore,
  lastUseOutcome,
  worstUse,
  type PersonUse,
} from "./dashboard-contributors.js";

/**
 * The Contributors page's reads (NIC-1231) against the real schema, with NIC-1230's columns:
 * `pull_requests.author_id`, `provider_usage.person_id` and `details.personFallback`, and a
 * person's cooldown under `person:<id>`.
 */

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = drizzleContributorStore(db);

const NOW = new Date("2026-12-01T10:00:00Z");
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3600_000);

let number = 0;
async function pull(
  repo: string,
  author: string,
  authorId: number | null,
  runs: { status: "succeeded" | "failed" | "turned_away"; at: Date }[],
) {
  number += 1;
  const [row] = await db
    .insert(pullRequests)
    .values({
      installationId: 1,
      repo,
      number,
      author,
      authorId,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    })
    .returning({ id: pullRequests.id });
  if (row === undefined) throw new Error("no pull request");
  const ids: string[] = [];
  for (const run of runs) {
    const [inserted] = await db
      .insert(reviewRuns)
      .values({
        pullRequestId: row.id,
        headSha: "a".repeat(40),
        kind: "first",
        status: run.status,
        createdAt: run.at,
      })
      .returning({ id: reviewRuns.id });
    if (inserted !== undefined) ids.push(inserted.id);
  }
  return ids;
}

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  // Bob renamed himself: one person by ID, under his newest login.
  const [bobOldRun] = await pull("Acme/API", "bob-old", 202, [{ status: "succeeded", at: at(50) }]);
  const [bobRun] = await pull("acme/api", "bob", 202, [{ status: "succeeded", at: at(5) }]);
  // Erin's PR is in acme, but her token was last used on a PR of hers in another org.
  await pull("acme/api", "erin", 505, [{ status: "succeeded", at: at(30) }]);
  const [erinRun] = await pull("other/app", "erin", 505, [{ status: "succeeded", at: at(1) }]);
  // Alice in another org's repository, and one never reviewed (only a failed run).
  await pull("other/app", "alice", 101, [{ status: "succeeded", at: at(1) }]);
  await pull("acme/web", "carol", 303, [{ status: "failed", at: at(2) }]);
  // Before user IDs were recorded: one login alone, one that's someone with an ID now.
  await pull("acme/api", "old-timer", null, [{ status: "succeeded", at: at(900) }]);
  await pull("acme/api", "Bob", null, [{ status: "succeeded", at: at(800) }]);
  // And one under the login Bob had before renaming himself, from before IDs were recorded.
  await pull("acme/api", "bob-old", null, [{ status: "succeeded", at: at(700) }]);
  // And a newer one under Erin's current login, from before IDs were recorded.
  await pull("acme/web", "Erin", null, [{ status: "succeeded", at: at(20) }]);
  if (bobRun === undefined || bobOldRun === undefined || erinRun === undefined) {
    throw new Error("no run");
  }
  const reviewed = (runId: string, personId: number, createdAt: Date, batchIndex: number) => ({
    runId,
    providerId: "person",
    role: "reviewer",
    personId,
    createdAt,
    details: { outcome: "reviewed", batchIndex },
  });
  // An older run of Bob's that went through, later than nothing that matters.
  await db.insert(providerUsage).values([reviewed(bobOldRun, 202, at(40), 0)]);
  // Bob's newest run: its batches are written in one insert, so they share `created_at`, as the
  // post step's are. Batch 1 hit a plan limit and fell back; batches 2 and 3 reviewed.
  const runAt = at(4);
  await db.insert(providerUsage).values([
    reviewed(bobRun, 202, runAt, 2),
    reviewed(bobRun, 202, runAt, 3),
    {
      runId: bobRun,
      providerId: "person",
      role: "reviewer",
      personId: 202,
      limitHit: true,
      fellBackTo: "bedrock",
      createdAt: runAt,
      details: {
        outcome: "fell_back",
        batchIndex: 1,
        personFallback: "plan_limit",
        reason: "plan_limit",
      },
    },
    // The fallback's own row: the provider's, no person.
    { runId: bobRun, providerId: "bedrock", role: "reviewer", createdAt: runAt },
  ]);
  await db.insert(providerUsage).values([reviewed(erinRun, 505, at(1), 0)]);
  // Batches the broker skipped because the token's slots stayed busy (`skipPerson`): recorded
  // as falling back, but the token was never sent.
  const busy = (runId: string, personId: number, createdAt: Date, batchIndex: number) => ({
    runId,
    providerId: "person",
    role: "reviewer",
    personId,
    fellBackTo: "bedrock",
    createdAt,
    details: { outcome: "fell_back", batchIndex, reason: "busy" },
  });
  // Frank: an older run that used his token, then a newer one where every batch was busy.
  const [frankOld] = await pull("busy/app", "frank", 606, [{ status: "succeeded", at: at(20) }]);
  const [frankNew] = await pull("busy/app", "frank", 606, [{ status: "succeeded", at: at(2) }]);
  // Gina: one run, one batch busy and one that used her token.
  const [ginaRun] = await pull("busy/app", "gina", 707, [{ status: "succeeded", at: at(3) }]);
  // Hal: only ever busy.
  const [halRun] = await pull("busy/app", "hal", 808, [{ status: "succeeded", at: at(3) }]);
  if (!frankOld || !frankNew || !ginaRun || !halRun) throw new Error("no run");
  await db
    .insert(providerUsage)
    .values([
      reviewed(frankOld, 606, at(19), 0),
      busy(frankNew, 606, at(1), 0),
      busy(frankNew, 606, at(1), 1),
      busy(ginaRun, 707, at(2), 0),
      reviewed(ginaRun, 707, at(2), 1),
      busy(halRun, 808, at(2), 0),
    ]);
  await db.insert(providerCooldowns).values([
    { providerId: "person:202", until: new Date(NOW.getTime() + 3600_000), reason: "plan_limit" },
    // Over already.
    { providerId: "person:101", until: at(1), reason: "auth" },
  ]);
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("the contributor store (NIC-1231)", () => {
  it("lists who opened a reviewed PR in the given repositories, one person per user ID", async () => {
    const people = await store.contributors(["acme/api", "acme/web"], 10);
    expect(people).toEqual([
      // "Bob", with no ID, is bob's newest login: folded in, keeping the later review.
      { userId: 202, login: "bob", lastReviewedAt: at(5) },
      // "Erin", with no ID, is her newest login and was reviewed later than her acme/api PR:
      // folded in, with that later review. Not her other org's PR, outside these repositories.
      { userId: 505, login: "erin", lastReviewedAt: at(20) },
      // Bob's login before he renamed himself: not his newest, so it stays its own row.
      { userId: undefined, login: "bob-old", lastReviewedAt: at(700) },
      { userId: undefined, login: "old-timer", lastReviewedAt: at(900) },
    ]);
  });

  it("keeps a login-only row apart when two user IDs share that newest login", async () => {
    // "sam" renamed away and someone else took the login: both IDs' newest login is "sam".
    await pull("shared/app", "sam", 901, [{ status: "succeeded", at: at(10) }]);
    await pull("shared/app", "sam", 902, [{ status: "succeeded", at: at(4) }]);
    // From before IDs were recorded: either of them, or neither.
    await pull("shared/app", "Sam", null, [{ status: "succeeded", at: at(1) }]);
    expect(await store.contributors(["shared/app"], 10)).toEqual([
      { userId: undefined, login: "Sam", lastReviewedAt: at(1) },
      { userId: 902, login: "sam", lastReviewedAt: at(4) },
      { userId: 901, login: "sam", lastReviewedAt: at(10) },
    ]);
  });

  it("leaves out repositories it isn't given, and caps the list", async () => {
    expect((await store.contributors(["other/app"], 10)).map((person) => person.login)).toEqual([
      "alice",
      "erin",
    ]);
    expect(await store.contributors(["acme/api"], 1)).toHaveLength(1);
    expect(await store.contributors([], 10)).toEqual([]);
  });

  it("reads a person's newest run on their own token by its worst batch, and their cooldown", async () => {
    // Asked again and again: rows that tie on `created_at` never make the answer vary.
    for (let i = 0; i < 5; i += 1) {
      const use = await store.personUse([202, 101, 999], NOW);
      expect(use.get(202)).toEqual({
        lastUsedAt: at(4),
        limitHit: true,
        fellBackTo: "bedrock",
        reason: "plan_limit",
        coolingDownUntil: new Date(NOW.getTime() + 3600_000),
        coolingDownReason: "plan_limit",
        coolingDownSince: expect.any(Date),
      });
      // Alice's cooldown is over and she has no batches; nobody has 999.
      expect(use.has(101)).toBe(false);
      expect(use.has(999)).toBe(false);
    }
  });

  it("counts only runs in the given repositories, without a cooldown, when asked to", async () => {
    // Erin's only use is in other/app: an acme owner sees none of it.
    expect((await store.personUse([505], NOW, ["acme/api"])).has(505)).toBe(false);
    expect((await store.personUse([505], NOW)).get(505)?.lastUsedAt).toEqual(at(1));
    // Bob's newest run is in acme/api: the same answer, but no cooldown, which isn't per repo.
    expect((await store.personUse([202], NOW, ["acme/api"])).get(202)).toEqual({
      lastUsedAt: at(4),
      limitHit: true,
      fellBackTo: "bedrock",
      reason: "plan_limit",
      coolingDownUntil: undefined,
      coolingDownReason: undefined,
    });
    expect((await store.personUse([202], NOW, [])).size).toBe(0);
  });
});

describe("the providers a person's credentials were used on", () => {
  it("lists each once, the old `person` rows as the personal Claude one, never another person's", async () => {
    const [run] = await pull("acme/api", "lou", 951, [{ status: "succeeded", at: at(3) }]);
    if (run === undefined) throw new Error("no run");
    const row = (providerId: string, personId: number | null) => ({
      runId: run,
      providerId,
      role: "reviewer",
      personId,
      createdAt: at(2),
      details: { outcome: "fell_back", batchIndex: 0 },
    });
    await db
      .insert(providerUsage)
      .values([
        row("old-codex", 951),
        row("old-codex", 951),
        row("person", 951),
        row("grok", 202),
        row("bedrock", null),
      ]);
    expect(await store.personProviders!(951)).toEqual(
      [LEGACY_PERSONAL_PROVIDER_ID, "old-codex"].sort(),
    );
    expect(await store.personProviders!(1234)).toEqual([]);
  });
});

describe("busy batches (NIC-1231)", () => {
  it("never counts a batch whose token stayed busy as a use", async () => {
    const use = await store.personUse([606, 707, 808], NOW);
    // Frank's newest run was all busy: his last use is the older run, which went through.
    expect(use.get(606)).toMatchObject({
      lastUsedAt: at(19),
      limitHit: false,
      fellBackTo: undefined,
    });
    // Gina's run used her token for one batch: that's its outcome, not the busy one's fallback.
    expect(use.get(707)).toMatchObject({ lastUsedAt: at(2), fellBackTo: undefined });
    // Hal's token was never sent.
    expect(use.has(808)).toBe(false);
  });
});

describe("failed attempts (NIC-1231)", () => {
  it("reads a failed attempt as a failure, and a refusal without a fallback as a refusal", async () => {
    const [timedOut] = await pull("fail/app", "ivy", 909, [{ status: "succeeded", at: at(3) }]);
    const [refused] = await pull("fail/app", "jo", 910, [{ status: "succeeded", at: at(3) }]);
    if (timedOut === undefined || refused === undefined) throw new Error("no run");
    const attempt = (runId: string, personId: number, details: Record<string, unknown>) => ({
      runId,
      providerId: "person",
      role: "reviewer",
      personId,
      createdAt: at(2),
      limitHit: details.reason === "auth",
      details: { batchIndex: 0, ...details },
    });
    await db.insert(providerUsage).values([
      // Ivy's batch timed out on her token: no review, no fallback, no limit.
      attempt(timedOut, 909, { outcome: "failed", reason: "timeout" }),
      { ...attempt(timedOut, 909, { outcome: "reviewed" }), createdAt: at(2) },
      // Jo's token was refused for auth, and the attempt failed: no `personFallback`.
      attempt(refused, 910, { outcome: "failed", reason: "auth" }),
    ]);
    const use = await store.personUse([909, 910], NOW);
    expect(use.get(909)).toMatchObject({ failed: true, limitHit: false, reason: "timeout" });
    expect(lastUseOutcome(use.get(909) as PersonUse)).toBe("failed");
    expect(use.get(910)).toMatchObject({ reason: "auth" });
    expect(lastUseOutcome(use.get(910) as PersonUse)).toBe("refused");
  });
});

describe("personal providers (NIC-1230)", () => {
  it("reads each provider's own use and cooldown; the personal Claude one's include `person` rows", async () => {
    const [run] = await pull("multi/app", "kit", 911, [{ status: "succeeded", at: at(3) }]);
    if (run === undefined) throw new Error("no run");
    const attempt = (providerId: string, details: Record<string, unknown>) => ({
      runId: run,
      providerId,
      role: "reviewer",
      personId: 911,
      createdAt: at(2),
      limitHit: false,
      details: { batchIndex: 0, ...details },
    });
    await db.insert(providerUsage).values([
      attempt("codex", {
        outcome: "fell_back",
        reason: "plan_limit",
        personFallback: "plan_limit",
      }),
      attempt("person", { outcome: "reviewed" }),
    ]);
    await db.insert(providerCooldowns).values({
      providerId: "person:911:codex",
      until: at(-1),
      reason: "plan_limit",
    });
    const codex = await store.personUse([911], NOW, undefined, "codex");
    expect(codex.get(911)).toMatchObject({ reason: "plan_limit", coolingDownReason: "plan_limit" });
    const legacy = await store.personUse([911], NOW);
    expect(legacy.get(911)).toMatchObject({ coolingDownUntil: undefined });
    expect(legacy.get(911)?.reason).toBeUndefined();
    expect((await store.personUse([911], NOW, undefined, "grok")).has(911)).toBe(false);
  });
});

it("reads the cooldowns of a person's further accounts, each under its own number (NIC-2618)", async () => {
  await db.insert(providerCooldowns).values([
    { providerId: personChainCooldownKey(912, "claude", 2), until: at(-1), reason: "plan_limit" },
    { providerId: personChainCooldownKey(912, "claude", 5), until: at(-2), reason: "auth" },
    // Over, and another person's.
    { providerId: personChainCooldownKey(912, "claude", 3), until: at(1), reason: "rate_limit" },
    { providerId: personChainCooldownKey(913, "claude", 4), until: at(-1), reason: "rate_limit" },
  ]);
  const use = (await store.personUse([912], NOW, undefined, "claude")).get(912);
  expect(use?.coolingDownUntil).toBeUndefined();
  expect([...(use?.furtherCooldowns ?? [])]).toEqual([
    [2, { until: at(-1), reason: "plan_limit", since: expect.any(Date) }],
    [5, { until: at(-2), reason: "auth", since: expect.any(Date) }],
  ]);
  // Not on an owner's view, as for the first account's.
  expect((await store.personUse([912], NOW, ["multi/app"], "claude")).has(912)).toBe(false);
});

describe("worstUse", () => {
  const row = (overrides: Partial<Parameters<typeof worstUse>[0][number]>) => ({
    createdAt: at(1),
    limitHit: false,
    fellBackTo: null,
    fallback: null,
    ...overrides,
  });

  it("takes a failure over a limit and over a batch that went through, and a refusal over both", () => {
    const failed = row({ outcome: "failed", attemptReason: "timeout" });
    const limit = row({ limitHit: true, fellBackTo: "bedrock", fallback: "plan_limit" });
    const ok = row({ outcome: "reviewed" });
    const refused = row({ outcome: "failed", limitHit: true, attemptReason: "auth" });
    expect(worstUse([ok, failed])).toMatchObject({ failed: true, reason: "timeout" });
    expect(worstUse([limit, failed, ok])).toMatchObject({ failed: true });
    expect(worstUse([failed, refused])).toMatchObject({ reason: "auth" });
    expect(worstUse([failed, refused])).not.toHaveProperty("failed");
  });

  it("takes a refusal over a limit, a limit over a fallback, and a fallback over none", () => {
    const refused = row({ limitHit: true, fellBackTo: "bedrock", fallback: "auth" });
    const limit = row({ limitHit: true, fellBackTo: "bedrock", fallback: "plan_limit" });
    const fellBack = row({ fellBackTo: "bedrock" });
    const ok = row({});
    expect(worstUse([ok, fellBack, limit, refused]).reason).toBe("auth");
    expect(worstUse([ok, limit, fellBack]).reason).toBe("plan_limit");
    expect(worstUse([ok, fellBack]).fellBackTo).toBe("bedrock");
    expect(worstUse([ok, ok])).toEqual({
      lastUsedAt: at(1),
      limitHit: false,
      fellBackTo: undefined,
      reason: undefined,
    });
  });
});
