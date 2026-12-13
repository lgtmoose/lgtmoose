import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { pauseDatabase } from "../migrate-lambda.js";
import { createPauseSwitch } from "./store.js";

/** Runs the kill switch against a real Postgres, as the queue's integration test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("the kill switch on Postgres (NIC-1661)", () => {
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

  it("reads a restore's pause from the migrations step as paused, until an admin resumes (NIC-1739)", async () => {
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    const pause = createPauseSwitch(pool);
    try {
      expect(
        await pauseDatabase(
          { connectionString: url.toString() },
          "restore:coworker-restore-2026-12-12-0930",
        ),
      ).toBe(true);
      expect(await pause.state()).toMatchObject({
        pausedBy: "restore:coworker-restore-2026-12-12-0930",
      });
      expect(await pause.resume("U-admin")).toBe(true);
      expect(await pause.state()).toBeUndefined();
    } finally {
      // The next test expects the coworker unpaused.
      await pause.resume("U-admin");
    }
  });

  it("keeps an admin's pause the snapshot held when a restore pauses (NIC-1739)", async () => {
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    const pause = createPauseSwitch(pool);
    try {
      expect(await pause.pause("U-admin")).toBe(true);
      expect(await pauseDatabase({ connectionString: url.toString() }, "restore:x")).toBe(false);
      expect(await pause.state()).toMatchObject({ pausedBy: "U-admin" });
    } finally {
      await pause.resume("U-admin");
    }
  });

  it("pauses and resumes, keeps who paused first, and every switch on the database agrees", async () => {
    const one = createPauseSwitch(pool);
    const other = createPauseSwitch(pool);
    expect(await one.state()).toBeUndefined();

    expect(await one.pause("U-admin")).toBe(true);
    expect(await other.pause("U-other")).toBe(false);
    const state = await other.state();
    expect(state?.pausedBy).toBe("U-admin");
    expect(state?.pausedAt).toBeInstanceOf(Date);

    expect(await other.resume("U-admin")).toBe(true);
    expect(await one.resume("U-admin")).toBe(false);
    expect(await one.state()).toBeUndefined();
  });
});
