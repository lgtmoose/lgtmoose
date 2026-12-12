import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { createChannelPauses } from "./channels.js";

/** Runs the per-channel pause against a real Postgres, as the kill switch's test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("the per-channel pause on Postgres (NIC-1673)", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    pool = new pg.Pool({ connectionString: url.toString() });
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("pauses a channel made public after it was asked there, until an admin allows it", async () => {
    const pauses = createChannelPauses(pool);
    expect(await pauses.observe("C1", "private")).toBe(false);
    expect(await pauses.observe("C1", "private")).toBe(false);
    // Made public: paused from this question, and it stays paused.
    expect(await pauses.observe("C1", "public")).toBe(true);
    expect(await pauses.observe("C1", "public")).toBe(true);
    // Made private again while paused: still paused.
    expect(await pauses.observe("C1", "private")).toBe(true);

    expect(await pauses.allow("C1")).toBe(true);
    expect(await pauses.allow("C1")).toBe(false);
    expect(await pauses.observe("C1", "private")).toBe(false);
    // Private when allowed, so making it public again pauses it again.
    expect(await pauses.observe("C1", "public")).toBe(true);
  });

  it("never pauses a channel that was public whenever it was asked in, or a DM", async () => {
    const pauses = createChannelPauses(pool);
    expect(await pauses.observe("C2", "public")).toBe(false);
    expect(await pauses.observe("C2", "public")).toBe(false);
    expect(await pauses.allow("C2")).toBe(false);
    expect(await pauses.observe("D1", "direct")).toBe(false);
    const { rows } = await pool.query(
      "select channel_id from coworker_channel_states where channel_id = 'D1'",
    );
    expect(rows).toEqual([]);
  });

  it("pauses for two workers asking at once, so neither answers", async () => {
    const pauses = createChannelPauses(pool);
    await pauses.observe("C3", "private");
    const seen = await Promise.all([
      pauses.observe("C3", "public"),
      createChannelPauses(pool).observe("C3", "public"),
    ]);
    expect(seen).toEqual([true, true]);
  });
});
