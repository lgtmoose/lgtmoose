import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ChatAccount } from "../contracts/index.js";
import type { SlackReply } from "../links/index.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { createPrivacyNotice } from "./notice.js";

/** Runs the privacy notice against a real Postgres, as the queue's integration test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const ana: ChatAccount = { platform: "slack", workspaceId: "T1", userId: "U-ana" };

/** A poster whose DMs are recorded, and fail while `failing` is set. */
function fakePoster() {
  const sent: Array<{ account: ChatAccount; messages: readonly SlackReply[] }> = [];
  const state = { failing: false };
  return {
    sent,
    state,
    poster: {
      dm: async (account: ChatAccount, messages: readonly SlackReply[]) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (state.failing) throw new Error("conversations.open failed");
        sent.push({ account, messages });
      },
    },
  };
}

describe.skipIf(adminUrl === undefined)("the privacy notice on Postgres (NIC-1697)", () => {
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

  it("sends once per person, even to two turns at once, and keys on the workspace too", async () => {
    const { sent, poster } = fakePoster();
    const notice = createPrivacyNotice(pool, poster, { auditRetentionDays: 90 });

    const [first, second] = await Promise.all([notice.sendOnce(ana), notice.sendOnce(ana)]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await notice.sendOnce(ana)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.account).toEqual(ana);
    expect(sent[0]?.messages[0]?.text).toContain("for 90 days");

    // Another worker on the same database agrees.
    const other = createPrivacyNotice(pool, poster, { auditRetentionDays: 90 });
    expect(await other.sendOnce(ana)).toBe(false);
    expect(await other.sendOnce({ ...ana, workspaceId: "T2" })).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("forgets a notice whose DM failed, so the next question sends it", async () => {
    const { sent, state, poster } = fakePoster();
    const notice = createPrivacyNotice(pool, poster, { auditRetentionDays: 90 });
    const bo = { ...ana, userId: "U-bo" };

    state.failing = true;
    await expect(notice.sendOnce(bo)).rejects.toThrow("conversations.open failed");
    const rows = await pool.query("select 1 from coworker_privacy_notices where user_id = 'U-bo'");
    expect(rows.rowCount).toBe(0);

    state.failing = false;
    expect(await notice.sendOnce(bo)).toBe(true);
    expect(await notice.sendOnce(bo)).toBe(false);
    expect(sent).toHaveLength(1);
  });
});
