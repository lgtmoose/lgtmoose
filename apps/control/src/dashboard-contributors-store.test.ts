import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { providerCooldowns, providerUsage, pullRequests, reviewRuns } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleContributorStore } from "./dashboard-contributors.js";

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
  const [bobRun] = await pull("Acme/API", "bob-old", 202, [{ status: "succeeded", at: at(50) }]);
  await pull("acme/api", "bob", 202, [{ status: "succeeded", at: at(5) }]);
  // Alice in another org's repository, and one never reviewed (only a failed run).
  await pull("other/app", "alice", 101, [{ status: "succeeded", at: at(1) }]);
  await pull("acme/web", "carol", 303, [{ status: "failed", at: at(2) }]);
  // Before user IDs were recorded: one login alone, one that's someone with an ID now.
  await pull("acme/api", "old-timer", null, [{ status: "succeeded", at: at(900) }]);
  await pull("acme/api", "Bob", null, [{ status: "succeeded", at: at(800) }]);
  if (bobRun === undefined) throw new Error("no run");
  // Bob's token hit a plan limit and fell back, after an earlier batch that went through.
  await db.insert(providerUsage).values([
    {
      runId: bobRun,
      providerId: "claude-code",
      role: "reviewer",
      personId: 202,
      createdAt: at(10),
      details: { outcome: "reviewed" },
    },
    {
      runId: bobRun,
      providerId: "claude-code",
      role: "reviewer",
      personId: 202,
      limitHit: true,
      fellBackTo: "bedrock",
      createdAt: at(3),
      details: { outcome: "fell_back", personFallback: "plan_limit", reason: "plan_limit" },
    },
    // The fallback's own row: the provider's, no person.
    {
      runId: bobRun,
      providerId: "bedrock",
      role: "reviewer",
      createdAt: at(2),
    },
  ]);
  await db.insert(providerCooldowns).values([
    { providerId: "person:202", until: new Date(NOW.getTime() + 3600_000), reason: "plan_limit" },
    // Over already.
    { providerId: "person:101", until: at(1), reason: "auth" },
  ]);
});

afterAll(async () => {
  await client.close();
});

describe("the contributor store (NIC-1231)", () => {
  it("lists who opened a reviewed PR in the given repositories, one person per user ID", async () => {
    const people = await store.contributors(["acme/api", "acme/web"], 10);
    expect(people).toEqual([
      { userId: 202, login: "bob", lastReviewedAt: at(5) },
      { userId: undefined, login: "old-timer", lastReviewedAt: at(900) },
    ]);
  });

  it("leaves out repositories it isn't given, and caps the list", async () => {
    expect((await store.contributors(["other/app"], 10)).map((person) => person.login)).toEqual([
      "alice",
    ]);
    expect(await store.contributors(["acme/api"], 1)).toHaveLength(1);
    expect(await store.contributors([], 10)).toEqual([]);
  });

  it("reads a person's newest batch on their own token, and their cooldown", async () => {
    const use = await store.personUse([202, 101, 999], NOW);
    expect(use.get(202)).toEqual({
      lastUsedAt: at(3),
      limitHit: true,
      fellBackTo: "bedrock",
      reason: "plan_limit",
      coolingDownUntil: new Date(NOW.getTime() + 3600_000),
      coolingDownReason: "plan_limit",
    });
    // Alice's cooldown is over and she has no batches; nobody has 999.
    expect(use.has(101)).toBe(false);
    expect(use.has(999)).toBe(false);
  });
});
