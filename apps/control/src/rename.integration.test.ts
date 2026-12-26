import { randomBytes } from "node:crypto";
import {
  dispatchedExecutions,
  pullRequests,
  resolveTenantForInstallation,
  upsertTenantFromInstallation,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER, runMigrations } from "@lgtmoose/db/migrate";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleRunStore } from "./aws.js";

/**
 * Runs starting while a rename moves their repository's rows (NIC-2510) on real Postgres, with a
 * connection each, which PGlite (one connection) can't show. Set LGTMOOSE_TEST_DATABASE_URL as
 * for packages/db's integration tests; unset, this is skipped.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;

/** The teardown's forced drop terminates open connections (57P01): expected, ignored. */
function onError(error: Error & { code?: string }): void {
  if (error.code === "57P01") return;
  throw error;
}

describe.skipIf(adminUrl === undefined)("a rename while runs start, on real Postgres", () => {
  const database = `lgtmoose_rename_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;

  const url = () => {
    const parsed = new URL(adminUrl ?? "");
    parsed.pathname = `/${database}`;
    return parsed.toString();
  };

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    admin.on("error", onError);
    await admin.connect();
    try {
      await admin.query(`create database ${database}`);
    } finally {
      await admin.end();
    }
    await runMigrations({ connectionString: url(), migrationsFolder: MIGRATIONS_FOLDER });
    pool = new pg.Pool({ connectionString: url(), max: 8 });
    pool.on("error", onError);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    const admin = new pg.Client({ connectionString: adminUrl });
    admin.on("error", onError);
    await admin.connect();
    try {
      await admin.query(`drop database if exists ${database} with (force)`);
    } finally {
      await admin.end();
    }
  });

  it("keeps one record of each pull request, under the new name", async () => {
    const db = drizzle({ client: pool });
    const githubInstallationId = 8801;
    const listed = Date.parse("2026-12-20T10:00:00Z");
    const { id: tenantId } = await upsertTenantFromInstallation(
      db,
      {
        githubInstallationId,
        login: "acme",
        accountType: "Organization",
        repositories: [{ id: 71, fullName: "acme/shop-0" }],
      },
      () => new Date(listed),
    );
    const store = drizzleRunStore(db, undefined, tenantId);
    const numbers = [1, 2, 3];
    for (let round = 1; round <= 10; round += 1) {
      const start = (number: number) =>
        store.startRun({
          installationId: githubInstallationId,
          repo: `acme/shop-${round - 1}`,
          githubRepoId: 71,
          number,
          author: "dev",
          headSha: "h",
          baseSha: "b",
          executionArn: `arn:${round}:${number}`,
        });
      const move = () =>
        resolveTenantForInstallation(db, {
          githubInstallationId,
          repo: `acme/shop-${round}`,
          githubRepoId: 71,
          eventAt: new Date(listed + round * 60_000),
        });
      await db.insert(dispatchedExecutions).values({
        executionArn: `arn:${round}`,
        tenantId,
        repo: `acme/shop-${round - 1}`,
        number: 1,
        headSha: "h",
        eventAt: new Date(listed),
      });
      await Promise.all([start(1), move(), start(2), move(), start(3)]);
      const rows = await db
        .select({ repo: pullRequests.repo, number: pullRequests.number })
        .from(pullRequests)
        .where(eq(pullRequests.tenantId, tenantId))
        .orderBy(pullRequests.number);
      expect(rows).toEqual(numbers.map((number) => ({ repo: `acme/shop-${round}`, number })));
    }
    const moved = await db
      .selectDistinct({ repo: dispatchedExecutions.repo })
      .from(dispatchedExecutions)
      .where(eq(dispatchedExecutions.tenantId, tenantId));
    expect(moved).toEqual([{ repo: "acme/shop-10" }]);
  });
});
