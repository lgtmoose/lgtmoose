import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createChannelPauses, createPauseSwitch } from "../pause/index.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import {
  CHECK_EVERY_MS,
  createFollowUpStore,
  OFFER_RETENTION_MS,
  OFFERS_PER_DAY,
  pruneFollowUpOffers,
} from "./store.js";

const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const now = new Date("2027-01-04T12:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);

describe.skipIf(adminUrl === undefined)("the follow-ups store on Postgres (NIC-1982)", () => {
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
  beforeEach(() =>
    pool.query("truncate coworker_followups, coworker_followup_offers, coworker_channel_states"),
  );
  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("turns on only where the coworker is on, and claims only such channels", async () => {
    const store = createFollowUpStore(pool);
    const channels = createChannelPauses(pool);
    expect(await store.turnOn("C1")).toBe("channel-off");
    await channels.turnOn("C1", "U-admin");
    // One channel's switch says nothing of another's (NIC-2547).
    expect(await store.turnOn("C2")).toBe("channel-off");
    // The coworker is on, but only when mentioned: never claimed, so never read.
    expect(await store.claim(now)).toBeUndefined();
    expect(await store.turnOn("C1")).toBe("on");
    expect(await store.turnOn("C1")).toBe("already-on");

    await channels.turnOff("C1");
    expect(await store.claim(now)).toBeUndefined();
    expect(await store.offer("C1", "1.0", now)).toBe(false);
    await channels.turnOn("C1", "U-admin");
    await pool.query("update coworker_channel_states set paused_at = now()");
    expect(await store.claim(now)).toBeUndefined();
    expect(await store.offer("C1", "1.0", now)).toBe(false);
    await pool.query("update coworker_channel_states set paused_at = null");

    // The kill switch stops a pass before its next channel and its next offer.
    const killSwitch = createPauseSwitch(pool);
    await killSwitch.pause("U-admin");
    expect(await store.claim(now)).toBeUndefined();
    expect(await store.offer("C1", "1.0", now)).toBe(false);
    await killSwitch.resume("U-admin");

    expect(await store.claim(now)).toEqual({ channelId: "C1", announcedAt: undefined });
    await store.announced("C1", now);
    // Claimed once per interval.
    expect(await store.claim(later(CHECK_EVERY_MS - 1))).toBeUndefined();
    expect(await store.claim(later(CHECK_EVERY_MS))).toEqual({ channelId: "C1", announcedAt: now });

    expect(await store.turnOff("C1")).toBe(true);
    expect(await store.turnOff("C1")).toBe(false);
    expect(await store.claim(later(2 * CHECK_EVERY_MS))).toBeUndefined();
  });

  it("never gives one channel to two passes at once", async () => {
    const store = createFollowUpStore(pool);
    await createChannelPauses(pool).turnOn("C1", "U-admin");
    await store.turnOn("C1");
    const claims = await Promise.all([store.claim(now), store.claim(now), store.claim(now)]);
    expect(claims.filter((claim) => claim !== undefined)).toHaveLength(1);
  });

  it("offers once on a message and a few times a day in a channel, and forgets old offers", async () => {
    const store = createFollowUpStore(pool);
    await createChannelPauses(pool).turnOn("C1", "U-admin");
    await store.turnOn("C1");
    await store.announced("C1", now);
    expect(await store.offer("C1", "1.0", now)).toBe(true);
    expect(await store.offer("C1", "1.0", now)).toBe(false);
    for (let i = 1; i < OFFERS_PER_DAY; i += 1) {
      expect(await store.claim(later(i * CHECK_EVERY_MS))).toBeDefined();
      expect(await store.offer("C1", `2.${String(i)}`, now)).toBe(true);
    }
    expect(await store.claim(later(10 * CHECK_EVERY_MS))).toBeUndefined();
    // Turned off and on, it is claimed to be told so, then waits for the day as before (NIC-2139).
    await store.turnOff("C1");
    await store.turnOn("C1");
    expect(await store.claim(later(11 * CHECK_EVERY_MS))).toEqual({
      channelId: "C1",
      announcedAt: undefined,
    });
    await store.announced("C1", now);
    expect(await store.claim(later(12 * CHECK_EVERY_MS))).toBeUndefined();
    expect(await store.claim(later(24 * 60 * 60_000))).toBeDefined();

    expect(await pruneFollowUpOffers(pool, { now: later(OFFER_RETENTION_MS) })).toBe(0);
    expect(await pruneFollowUpOffers(pool, { now: later(OFFER_RETENTION_MS + 1) })).toBe(
      OFFERS_PER_DAY,
    );
  });
});
