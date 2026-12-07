import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { namedCheckOverrides } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_CHECK_OVERRIDES, type StoredCheckOverride } from "./named-checks.js";
import { drizzleNamedCheckStore } from "./named-checks-aws.js";

// The migrations create the vector extension (for learnings).
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = drizzleNamedCheckStore(db);

// PGlite starts slowly, and more slowly while turbo runs other packages alongside.
beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const row = (name: string, mode: "warning" | "error" = "error"): StoredCheckOverride => ({
  name,
  instruction: `Check ${name}.`,
  mode,
  login: "lead",
});

describe("drizzleNamedCheckStore (NIC-1241)", () => {
  it("keeps overrides in the database, per PR, whatever the repo's case", async () => {
    await store.saveOverride("Acme/Shop", 1, row("migration-rollback"), [
      { name: "migration-rollback" },
    ]);
    expect(await store.overrides("acme/shop", 1)).toEqual([row("migration-rollback")]);
    expect(await store.overrides("acme/shop", 2)).toEqual([]);
    expect(await store.overrides("acme/other", 1)).toEqual([]);
  });

  it("replaces a check's override, with its new instruction and mode", async () => {
    await store.saveOverride("acme/shop", 3, row("openapi", "warning"), [{ name: "openapi" }]);
    const again = { ...row("openapi", "error"), instruction: "New.", login: "ada" };
    await store.saveOverride("acme/shop", 3, again, [{ name: "openapi" }]);
    expect(await store.overrides("acme/shop", 3)).toEqual([again]);
  });

  it("drops overrides for checks the base branch no longer defines when one is saved", async () => {
    await store.saveOverride("acme/shop", 4, row("gone"), [{ name: "gone" }]);
    await store.saveOverride("acme/shop", 4, row("kept"), [{ name: "kept" }, { name: "new" }]);
    await store.saveOverride("acme/shop", 4, row("new"), [{ name: "kept" }, { name: "new" }]);
    expect((await store.overrides("acme/shop", 4)).map((override) => override.name)).toEqual([
      "kept",
      "new",
    ]);
  });

  it("reads the newest overrides, not none, when more are stored than fit, and skips a bad row", async () => {
    const at = (i: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, i));
    await db.insert(namedCheckOverrides).values([
      ...Array.from({ length: MAX_CHECK_OVERRIDES + 5 }, (_, i) => ({
        repo: "acme/shop",
        prNumber: 5,
        ...row(`check-${String(i).padStart(2, "0")}`),
        createdAt: at(i),
        updatedAt: at(i),
      })),
      { repo: "acme/shop", prNumber: 5, ...row("bad"), mode: "loud", updatedAt: at(99) },
    ]);
    const read = await store.overrides("acme/shop", 5);
    expect(read).toHaveLength(MAX_CHECK_OVERRIDES);
    expect(read.at(-1)?.name).toBe(`check-${MAX_CHECK_OVERRIDES + 4}`);
    expect(read.map((override) => override.name)).not.toContain("bad");
  });

  it("replaces the PR's decided checks with each decision recorded", async () => {
    const decided = {
      headSha: "a".repeat(40),
      name: "migration-rollback",
      instruction: "A migration has a rollback.",
      mode: "error" as const,
      result: "fail" as const,
      overridden: false,
    };
    await store.recordDecision("Acme/Shop", 6, [decided, { ...decided, name: "openapi" }]);
    const later = { ...decided, headSha: "b".repeat(40), overridden: true };
    await store.recordDecision("acme/shop", 6, [later]);
    expect(await store.decided("acme/shop", 6)).toEqual([later]);
    await store.recordDecision("acme/shop", 6, []);
    expect(await store.decided("acme/shop", 6)).toEqual([]);
  });
});
