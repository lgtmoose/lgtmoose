import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  countActiveContributors,
  listActiveContributors,
  recordActiveContributors,
} from "./contributors.js";
import { MIGRATIONS_FOLDER } from "./migrate.js";
import { tenants } from "./schema.js";

describe("active_contributors billing ledger (NIC-1553)", () => {
  const client = new PGlite({ extensions: { vector } });
  const db = drizzle(client);
  const NOV = new Date("2026-11-15T12:00:00Z");
  const DEC_1 = new Date("2026-12-01T00:00:00Z");
  const DEC_2 = new Date("2026-12-10T18:00:00Z");

  beforeAll(async () => {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  }, 60_000);

  afterAll(async () => {
    await client.close();
  });

  it("deduplicates across PRs/repos in the same UTC month, isolates across months/tenants, upgrades login-only keys, and excludes bots", async () => {
    const [tenantA] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 7001,
        login: "org-a",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      })
      .returning();
    const [tenantB] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 7002,
        login: "org-b",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      })
      .returning();
    if (!tenantA || !tenantB) throw new Error("tenant insert failed");

    // 1. Bots excluded strictly, Alice counted once across 5 repos & mixed userId/login-only calls.
    await recordActiveContributors(db, {
      tenantId: tenantA.id,
      at: DEC_1,
      contributors: [
        { login: "Alice", repo: "org-a/repo-1", sourceKind: "pr_push" },
        { login: "dependabot[bot]", type: "Bot", repo: "org-a/repo-1", sourceKind: "pr_opened" },
        { login: "Renovate[BOT]", repo: "org-a/repo-1", sourceKind: "pr_opened" },
        { login: "github-actions", repo: "org-a/repo-1", sourceKind: "pr_push" },
        { login: "lgtmoose", repo: "org-a/repo-1", sourceKind: "pr_opened" },
      ],
    });
    expect(await countActiveContributors(db, { tenantId: tenantA.id, at: DEC_1 })).toEqual({
      billingPeriod: "2026-12",
      count: 1,
    });

    // Alice opens in 4 other repos with userId=42 -> upgrades login:alice -> id:42, still 1 seat!
    for (const repo of ["org-a/repo-2", "org-a/repo-3", "org-a/repo-4", "org-a/repo-5"]) {
      await recordActiveContributors(db, {
        tenantId: tenantA.id,
        at: DEC_2,
        contributors: [{ login: "alice", userId: 42, repo, sourceKind: "pr_opened" }],
      });
    }
    // Login-only repeat for Alice with userId=42 already present -> still 1 seat!
    await recordActiveContributors(db, {
      tenantId: tenantA.id,
      at: DEC_2,
      contributors: [{ login: "Alice", repo: "org-a/repo-5", sourceKind: "pr_push" }],
    });

    // Co-pusher Bob adds a second seat in Tenant A for December.
    await recordActiveContributors(db, {
      tenantId: tenantA.id,
      at: DEC_2,
      contributors: [{ login: "bob", userId: 99, repo: "org-a/repo-1", sourceKind: "pr_push" }],
    });

    // November in Tenant A and December in Tenant B stay strictly isolated.
    await recordActiveContributors(db, {
      tenantId: tenantA.id,
      at: NOV,
      contributors: [
        { login: "charlie", userId: 101, repo: "org-a/repo-1", sourceKind: "pr_opened" },
      ],
    });
    await recordActiveContributors(db, {
      tenantId: tenantB.id,
      at: DEC_2,
      contributors: [{ login: "dana", userId: 202, repo: "org-b/api", sourceKind: "pr_opened" }],
    });

    expect(await countActiveContributors(db, { tenantId: tenantA.id, at: DEC_2 })).toEqual({
      billingPeriod: "2026-12",
      count: 2,
    });
    expect(await countActiveContributors(db, { tenantId: tenantA.id, at: NOV })).toEqual({
      billingPeriod: "2026-11",
      count: 1,
    });
    expect(await countActiveContributors(db, { tenantId: tenantB.id, at: DEC_2 })).toEqual({
      billingPeriod: "2026-12",
      count: 1,
    });

    const listed = await listActiveContributors(db, { tenantId: tenantA.id, at: DEC_2 });
    expect(
      listed.contributors.map((row) => [row.contributorKey, row.githubLogin, row.lastRepo]),
    ).toEqual([
      ["id:42", "alice", "org-a/repo-5"],
      ["id:99", "bob", "org-a/repo-1"],
    ]);
  });
});
