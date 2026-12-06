import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleLearningSyncStore } from "./learnings-sync-aws.js";

/** The learnings sync's record of its pushes (NIC-838), against the real schema on PGlite. */

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = drizzleLearningSyncStore(db);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const push = (repo: string, prNumber: number, learningIds: string[]) => ({
  repo,
  prNumber,
  commitSha: `sha-${prNumber}`,
  contentSha256: `hash-${prNumber}`,
  learningIds,
});

describe("drizzleLearningSyncStore", () => {
  it("keeps one unsettled push per repository: the newest", async () => {
    expect(await store.latest("acme/shop")).toBeUndefined();
    await store.record(push("acme/shop", 1, ["a"]));
    await store.record(push("acme/other", 5, []));
    await store.record(push("acme/shop", 2, ["a", "b"]));
    expect(await store.latest("acme/shop")).toMatchObject({
      prNumber: 2,
      commitSha: "sha-2",
      contentSha256: "hash-2",
      learningIds: ["a", "b"],
    });
    const latest = await store.latest("acme/shop");
    await store.settle(latest?.id ?? "");
    // The first push was settled when the second replaced it.
    expect(await store.latest("acme/shop")).toBeUndefined();
    expect(await store.latest("acme/other")).toMatchObject({ prNumber: 5 });
  });

  it("lists repositories with an unsettled push, and when each was last checked", async () => {
    expect(await store.unsettledRepos()).toEqual(new Set(["acme/other"]));
    expect(await store.checks()).toEqual(new Map());
    await store.markChecked("acme/shop", false);
    await store.markChecked("acme/shop", true);
    await store.markChecked("acme/off", false);
    const checks = await store.checks();
    expect(checks.get("acme/shop")).toMatchObject({ enabled: true });
    expect(checks.get("acme/shop")?.at).toBeInstanceOf(Date);
    expect(checks.get("acme/off")).toMatchObject({ enabled: false });
    expect(checks.size).toBe(2);
  });
});
