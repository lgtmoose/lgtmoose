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
  // The pause tests turn their channel on first: a private past is recorded only while a channel
  // is on (NIC-1688).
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
    await pauses.turnOn("C1", "U-admin");
    expect((await pauses.observe("C1", "private")).paused).toBe(false);
    expect((await pauses.observe("C1", "private")).paused).toBe(false);
    // Made public: paused from this question, and it stays paused.
    expect((await pauses.observe("C1", "public")).paused).toBe(true);
    expect((await pauses.observe("C1", "public")).paused).toBe(true);
    expect(await pauses.pausedOncePublic("C1")).toBe(true);
    // Made private again while paused: still paused.
    expect((await pauses.observe("C1", "private")).paused).toBe(true);

    expect((await pauses.allow("C1")).result).toBe("lifted");
    expect((await pauses.allow("C1")).result).toBe("none");
    // Asked while private after the allow, so making it public again pauses it again.
    expect((await pauses.observe("C1", "private")).paused).toBe(false);
    expect((await pauses.observe("C1", "public")).paused).toBe(true);
  });

  it("doesn't pause a channel allowed after it was made public, before anyone asked (NIC-1675)", async () => {
    const pauses = createChannelPauses(pool);
    await pauses.turnOn("C4", "U-admin");
    expect((await pauses.observe("C4", "private")).paused).toBe(false);
    // Made public, and an admin allows it before the next question.
    expect(await pauses.pausedOncePublic("C4")).toBe(true);
    expect((await pauses.allow("C4")).result).toBe("cleared");
    expect(await pauses.pausedOncePublic("C4")).toBe(false);
    expect((await pauses.observe("C4", "public")).paused).toBe(false);
    expect((await pauses.allow("C4")).result).toBe("none");

    // A paused channel made private again, asked there, then public again: one allow is enough.
    await pauses.turnOn("C5", "U-admin");
    expect((await pauses.observe("C5", "private")).paused).toBe(false);
    expect((await pauses.observe("C5", "public")).paused).toBe(true);
    expect((await pauses.observe("C5", "private")).paused).toBe(true);
    expect((await pauses.allow("C5")).result).toBe("lifted");
    expect((await pauses.observe("C5", "public")).paused).toBe(false);
  });

  it("never pauses a channel that was public whenever it was asked in, or a DM", async () => {
    const pauses = createChannelPauses(pool);
    expect((await pauses.observe("C2", "public")).paused).toBe(false);
    expect((await pauses.observe("C2", "public")).paused).toBe(false);
    expect((await pauses.allow("C2")).result).toBe("none");
    expect((await pauses.allow("C-never")).result).toBe("none");
    // A DM is never paused and always on, and isn't recorded.
    expect(await pauses.observe("D1", "direct")).toEqual({ paused: false, enabled: true });
    const { rows } = await pool.query(
      "select channel_id from coworker_channel_states where channel_id = 'D1'",
    );
    expect(rows).toEqual([]);
  });

  it("pauses for two workers asking at once, so neither answers", async () => {
    const pauses = createChannelPauses(pool);
    await pauses.turnOn("C3", "U-admin");
    await pauses.observe("C3", "private");
    const seen = await Promise.all([
      pauses.observe("C3", "public"),
      createChannelPauses(pool).observe("C3", "public"),
    ]);
    expect(seen.map((channel) => channel.paused)).toEqual([true, true]);
  });

  it("answers in a channel only once an admin turned it on, until one turns it off (NIC-1687)", async () => {
    const pauses = createChannelPauses(pool);
    expect(await pauses.observe("C6", "public")).toEqual({ paused: false, enabled: false });

    expect(await pauses.turnOn("C6", "U-admin")).toBe(true);
    expect(await pauses.turnOn("C6", "U-other-admin")).toBe(false);
    expect(await pauses.observe("C6", "public")).toEqual({ paused: false, enabled: true });
    const { rows } = await pool.query(
      "select enabled_by from coworker_channel_states where channel_id = 'C6'",
    );
    expect(rows).toEqual([{ enabled_by: "U-admin" }]);

    expect(await pauses.turnOff("C6")).toBe(true);
    expect(await pauses.turnOff("C6")).toBe(false);
    expect(await pauses.observe("C6", "public")).toEqual({ paused: false, enabled: false });
    expect(await pauses.turnOff("C-never-seen")).toBe(false);
  });

  it("turns on a channel no one has asked in yet, and still pauses it once found public after private", async () => {
    const pauses = createChannelPauses(pool);
    expect(await pauses.turnOn("C7", "U-admin")).toBe(true);
    expect(await pauses.observe("C7", "private")).toEqual({ paused: false, enabled: true });
    expect(await pauses.observe("C7", "public")).toEqual({ paused: true, enabled: true });
    // Turning it on doesn't lift a pause: that is still `/coworker allow`.
    expect(await pauses.turnOn("C7", "U-admin")).toBe(false);
    expect(await pauses.observe("C7", "public")).toEqual({ paused: true, enabled: true });
  });

  it("doesn't pause a channel seen private only while it was off (NIC-1688)", async () => {
    const pauses = createChannelPauses(pool);
    // Asked while off and private, then made public and asked again: no private past, no pause.
    expect(await pauses.observe("C8", "private")).toEqual({ paused: false, enabled: false });
    expect(await pauses.observe("C8", "public")).toEqual({ paused: false, enabled: false });
    expect(await pauses.turnOn("C8", "U-admin")).toBe(true);
    expect(await pauses.observe("C8", "public")).toEqual({ paused: false, enabled: true });
    // Turned on while private: from then on a private past is recorded and pauses as before.
    expect(await pauses.observe("C9", "private")).toEqual({ paused: false, enabled: false });
    expect(await pauses.turnOn("C9", "U-admin")).toBe(true);
    expect(await pauses.observe("C9", "private")).toEqual({ paused: false, enabled: true });
    expect(await pauses.observe("C9", "public")).toEqual({ paused: true, enabled: true });
  });

  it("keeps a private past from while a channel was on, after it is turned off (NIC-1688)", async () => {
    const pauses = createChannelPauses(pool);
    await pauses.turnOn("C10", "U-admin");
    await pauses.observe("C10", "private");
    expect(await pauses.turnOff("C10")).toBe(true);
    expect(await pauses.observe("C10", "private")).toEqual({ paused: false, enabled: false });
    // Made public while off: paused, so turning it back on still needs `/coworker allow`.
    expect(await pauses.observe("C10", "public")).toEqual({ paused: true, enabled: false });
    await pauses.turnOn("C10", "U-admin");
    expect(await pauses.observe("C10", "public")).toEqual({ paused: true, enabled: true });
  });

  it("says whether the channel is on when an admin lifts its pause (NIC-1689)", async () => {
    const pauses = createChannelPauses(pool);
    await pauses.turnOn("C11", "U-admin");
    await pauses.observe("C11", "private");
    await pauses.observe("C11", "public");
    expect(await pauses.turnOff("C11")).toBe(true);
    expect(await pauses.allow("C11")).toEqual({ result: "lifted", enabled: false });
    expect(await pauses.allow("C11")).toEqual({ result: "none", enabled: false });
    await pauses.turnOn("C11", "U-admin");
    expect(await pauses.allow("C11")).toEqual({ result: "none", enabled: true });
    expect(await pauses.allow("C-no-row")).toEqual({ result: "none", enabled: false });
  });

  it("says a channel is on only while it is turned on and not paused, and none without a row (NIC-1961)", async () => {
    const pauses = createChannelPauses(pool);
    expect(await pauses.storedState("C-r1")).toBe("none");
    await pauses.turnOn("C-r1", "U-admin");
    expect(await pauses.storedState("C-r1")).toBe("on");
    await pauses.observe("C-r1", "private");
    await pauses.observe("C-r1", "public");
    expect(await pauses.storedState("C-r1")).toBe("off");
    await pauses.allow("C-r1");
    expect(await pauses.storedState("C-r1")).toBe("on");
    await pauses.turnOff("C-r1");
    expect(await pauses.storedState("C-r1")).toBe("off");
  });
});
