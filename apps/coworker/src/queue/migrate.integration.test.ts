import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "./index.js";
import { dropTestDatabase } from "../testing/database.js";

/** Runs against a real Postgres, as `store.integration.test.ts` does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("the migrations on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  const url = new URL(adminUrl ?? "postgres://unused");
  url.pathname = `/${database}`;

  async function run(connectionString: string | undefined, statement: string): Promise<void> {
    const client = new pg.Client({ connectionString });
    await client.connect();
    try {
      await client.query(statement);
    } finally {
      await client.end();
    }
  }

  beforeAll(() => run(adminUrl, `create database ${database}`));
  afterAll(() => dropTestDatabase(adminUrl ?? "", database));

  it("says why one failed, before its SQL (NIC-2645)", async () => {
    await runMigrations({ connectionString: url.href });
    // As a partial restore leaves it: the tables, without drizzle's record of the migrations.
    await run(url.href, "drop schema drizzle cascade");
    await expect(runMigrations({ connectionString: url.href })).rejects.toThrow(
      /^A database migration failed \(42P0\d: .* already exists\)\. Failed query: CREATE /,
    );
  });

  it("leaves out a value that a failed migration's reason quotes", async () => {
    const folder = await mkdtemp(join(tmpdir(), "migrations-"));
    try {
      await mkdir(join(folder, "meta"));
      const entries = [{ idx: 0, when: 4102444800000, tag: "0000_cast", breakpoints: true }];
      await writeFile(join(folder, "meta", "_journal.json"), JSON.stringify({ entries }));
      await writeFile(join(folder, "0000_cast.sql"), "select concat('ana', '@example.test')::int");
      const failure = runMigrations({ connectionString: url.href }, folder);
      await expect(failure).rejects.toThrow(/^A database migration failed \(22P02\)\. /);
      await expect(failure).rejects.not.toThrow(/ana@example/);
    } finally {
      await rm(folder, { recursive: true });
    }
  });
});
