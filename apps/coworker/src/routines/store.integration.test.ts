import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { createRoutineStore, MAX_ROUTINES, type NewRoutine } from "./store.js";

/** The routine store against a real Postgres (NIC-1943). */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const routine: NewRoutine = {
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  createdBy: "U-admin",
  schedule: "weekdays at 09:00",
  timeZone: "Europe/London",
  prompt: "What changed overnight?",
  nextRunAt: new Date("2027-01-04T09:00:00.000Z"),
};

describe.skipIf(adminUrl === undefined)("the routine store on Postgres (NIC-1943)", () => {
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

  it("adds, lists and deletes a workspace's routines", async () => {
    const store = createRoutineStore(pool);
    const first = await store.add(routine);
    const second = await store.add({ ...routine, channelId: "C2", prompt: "Open tickets?" });
    expect(first.ok && second.ok).toBe(true);
    await store.add({ ...routine, workspaceId: "T-other" });
    const listed = await store.list("slack", "T1");
    expect(listed.map((row) => row.channelId)).toEqual(["C1", "C2"]);
    expect(listed[0]).toMatchObject({ ...routine, pausedAt: undefined, pausedReason: undefined });
    if (!first.ok) throw new Error("not added");
    expect(await store.get("slack", "T1", first.id)).toMatchObject(routine);
    expect(await store.get("slack", "T-other", first.id)).toBeUndefined();
    // Another workspace's number deletes nothing here.
    expect(await store.remove("slack", "T-other", first.id)).toBe(false);
    expect(await store.remove("slack", "T1", first.id)).toBe(true);
    expect(await store.remove("slack", "T1", first.id)).toBe(false);
    expect((await store.list("slack", "T1")).map((row) => row.channelId)).toEqual(["C2"]);
  });

  it("holds at most MAX_ROUTINES routines in a workspace", async () => {
    const store = createRoutineStore(pool);
    const workspaceId = "T-full";
    for (let i = 0; i < MAX_ROUTINES; i += 1) {
      expect((await store.add({ ...routine, workspaceId })).ok).toBe(true);
    }
    expect(await store.add({ ...routine, workspaceId })).toEqual({ ok: false });
    expect(await store.list("slack", workspaceId)).toHaveLength(MAX_ROUTINES);
  });
});
