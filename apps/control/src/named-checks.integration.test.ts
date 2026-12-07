import { randomBytes } from "node:crypto";
import { MIGRATIONS_FOLDER, runMigrations } from "@lgtmoose/db/migrate";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleNamedCheckStore } from "./named-checks-aws.js";
import type { DecidedCheck } from "./named-checks.js";

/**
 * Decisions recorded for one PR at once (NIC-1241) on real Postgres, with a connection each,
 * which PGlite (one connection) can't show. Set LGTMOOSE_TEST_DATABASE_URL as for packages/db's
 * integration tests; unset, this is skipped.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;

/** The teardown's forced drop terminates open connections (57P01): expected, ignored. */
function onError(error: Error & { code?: string }): void {
  if (error.code === "57P01") return;
  throw error;
}

describe.skipIf(adminUrl === undefined)("named-check decisions on real Postgres", () => {
  const database = `lgtmoose_checks_${randomBytes(4).toString("hex")}`;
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
    pool = new pg.Pool({ connectionString: url(), max: 20 });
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

  it("records decisions for one PR at once without a unique violation, keeping one whole set", async () => {
    const store = drizzleNamedCheckStore(drizzle({ client: pool }));
    const decision = (n: number): DecidedCheck[] =>
      ["migration-rollback", "openapi"].map((name) => ({
        headSha: String(n).padStart(40, "0"),
        base: "{}",
        name,
        instruction: `Check ${name}.`,
        mode: "error",
        result: n % 2 === 0 ? "pass" : "fail",
        overridden: false,
      }));
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, n) => store.recordDecision("acme/shop", 7, decision(n))),
    );
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    // Whichever came last, its whole set: every row from the same decision.
    const kept = await store.decided("acme/shop", 7);
    expect(kept).toHaveLength(2);
    expect(new Set(kept.map((check) => check.headSha)).size).toBe(1);
  });

  it("saves overrides for one PR at once without losing the PR's rows", async () => {
    const store = drizzleNamedCheckStore(drizzle({ client: pool }));
    const names = Array.from({ length: 10 }, (_, n) => ({ name: `check-${n}` }));
    const results = await Promise.allSettled(
      names.map(({ name }) =>
        store.saveOverride(
          "acme/shop",
          8,
          { name, instruction: `Check ${name}.`, mode: "error", login: "lead" },
          names,
        ),
      ),
    );
    expect(results.filter((result) => result.status === "rejected")).toEqual([]);
    expect((await store.overrides("acme/shop", 8)).map((row) => row.name).toSorted()).toEqual(
      names.map(({ name }) => name).toSorted(),
    );
  });
});
