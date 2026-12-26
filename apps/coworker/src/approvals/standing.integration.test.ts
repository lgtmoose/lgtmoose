import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Principal } from "../contracts/index.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { changeStandings, MAX_STANDINGS } from "./standing.js";
import { createPendingActionStore } from "./store.js";
import { summarizeCall } from "./summary.js";

const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const ana: Principal = {
  personId: "p-ana",
  chat: { platform: "slack", workspaceId: "T1", userId: "U0ANA" },
};
const NOW = new Date("2030-01-02T03:00:00.000Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const PLACE = { channelId: "D1", threadId: "100.1" };
const TOOL = "linear__add_label";

describe.skipIf(adminUrl === undefined)("what became of held changes (NIC-2588)", () => {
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

  beforeEach(async () => {
    await pool.query("truncate coworker_pending_actions");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  async function held(minutes: number, options: { by?: Principal; place?: typeof PLACE } = {}) {
    const args = { title: "Secret title" };
    const { action } = await createPendingActionStore(pool).hold({
      runId: randomUUID(),
      principal: options.by ?? ana,
      place: options.place ?? PLACE,
      tool: TOOL,
      args,
      summary: summarizeCall(TOOL, args),
      approvers: ["p-ana"],
      createdAt: at(minutes),
      expiresAt: at(minutes + 60),
    });
    return action.id;
  }
  const set = (id: string, state: string, failure: string | null = null) =>
    pool.query("update coworker_pending_actions set state = $2, failure = $3 where id = $1", [
      id,
      state,
      failure,
    ]);
  const read = (before?: Date) => changeStandings(pool, ana.chat, PLACE, at(30), before);

  it.each([
    ["pending", null, "still waits for approval"],
    ["approved", null, "approved, and being made"],
    ["denied", null, "denied, so it wasn't made"],
    ["expired", null, "expired before anyone approved it, so it wasn't made"],
    ["done", null, "approved, and made"],
    ["failed", "paused", "approved, but it failed before it was sent, so it wasn't made"],
    [
      "failed",
      "source-failed",
      "approved, but it failed or its outcome isn't known, so it may have been made",
    ],
  ])("says how a %s change stands (%s), without its arguments", async (state, failure, said) => {
    await set(await held(0), state, failure);
    await expect(read()).resolves.toEqual([`\`${TOOL}\`, held ${NOW.toISOString()}: ${said}`]);
  });

  it("says a pending change past its time expired", async () => {
    await held(-31);
    const [line] = await read();
    expect(line).toContain("expired before anyone approved it");
  });

  it.each([
    ["approved", "; an undo of it is being made"],
    ["done", ", then undone"],
    ["failed", "; an undo of it failed"],
  ])("says so when its undo is %s, and lists the undo as no change", async (state, said) => {
    const write = await held(0);
    await set(write, "done");
    const undo = await held(1);
    await set(undo, state);
    await pool.query("update coworker_pending_actions set undo_of = $2 where id = $1", [
      undo,
      write,
    ]);
    await expect(read()).resolves.toEqual([
      `\`${TOOL}\`, held ${NOW.toISOString()}: approved, and made${said}`,
    ]);
  });

  it("lists only this account's changes in this thread", async () => {
    await held(0, { by: { ...ana, chat: { ...ana.chat, userId: "U0BEN" } } });
    await held(0, { by: { ...ana, chat: { ...ana.chat, workspaceId: "T2" } } });
    await held(0, { place: { ...PLACE, threadId: "100.2" } });
    await held(0, { place: { ...PLACE, channelId: "D2" } });
    await expect(read()).resolves.toEqual([]);
  });

  it("lists the latest, oldest first, and leaves out those held from `before` on", async () => {
    for (let minute = 0; minute <= MAX_STANDINGS; minute += 1) await held(minute);
    const times = (lines: readonly string[]) => lines.map((line) => /held (\S+):/.exec(line)?.[1]);
    const all = Array.from({ length: MAX_STANDINGS }, (_, i) => at(i + 1).toISOString());
    expect(times(await read())).toEqual(all);
    expect(times(await read(at(2)))).toEqual([at(0).toISOString(), at(1).toISOString()]);
  });
});
