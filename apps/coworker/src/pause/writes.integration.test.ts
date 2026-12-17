import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { createPauseSwitch } from "./store.js";
import { createWritesSwitch } from "./writes.js";

/** The writes-off switch against a real Postgres (NIC-1900). */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("the writes-off switch on Postgres (NIC-1900)", () => {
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

  it("turns every write off and on, keeping who turned them off first", async () => {
    const writes = createWritesSwitch(pool);
    expect(await writes.offFor("linear")).toBe(false);
    expect(await writes.turnOff("U0ADMIN")).toBe(true);
    expect(await writes.turnOff("U0OTHER")).toBe(false);
    expect(await writes.offFor("linear")).toBe(true);
    expect(await writes.offFor("github")).toBe(true);
    expect((await writes.state()).all).toMatchObject({ by: "U0ADMIN" });
    // Writes off isn't the kill switch: the coworker still answers.
    expect(await createPauseSwitch(pool).state()).toBeUndefined();
    expect(await writes.turnOn()).toBe(true);
    expect(await writes.turnOn()).toBe(false);
    expect(await writes.offFor("linear")).toBe(false);
  });

  it("turns one source's writes off, and keeps it off when every write is turned on", async () => {
    const writes = createWritesSwitch(pool);
    expect(await writes.turnOff("U0ADMIN", "linear")).toBe(true);
    expect(await writes.offFor("linear")).toBe(true);
    expect(await writes.offFor("github")).toBe(false);
    await writes.turnOff("U0ADMIN");
    await writes.turnOn();
    expect(await writes.offFor("linear")).toBe(true);
    const state = await writes.state();
    expect(state.all).toBeUndefined();
    expect([...state.sources.keys()]).toEqual(["linear"]);
    expect(await writes.turnOn("linear")).toBe(true);
    expect((await writes.state()).sources.size).toBe(0);
  });

  it("refuses a name no source could have", async () => {
    const writes = createWritesSwitch(pool);
    await expect(writes.turnOff("U0ADMIN", "all%")).rejects.toThrow(RangeError);
    await expect(writes.offFor("")).rejects.toThrow(RangeError);
  });
});
