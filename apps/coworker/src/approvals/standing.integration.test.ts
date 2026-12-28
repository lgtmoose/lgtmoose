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

  async function held(
    minutes: number,
    options: { by?: Principal; place?: typeof PLACE; runId?: string } = {},
  ) {
    const args = { title: "Secret title" };
    const { action } = await createPendingActionStore(pool).hold({
      runId: options.runId ?? randomUUID(),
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
  const read = (exceptRun: string = randomUUID()) =>
    changeStandings(pool, ana.chat, PLACE, at(30), exceptRun);
  const one = (said: string) => ({
    lines: [`\`${TOOL}\`, held ${NOW.toISOString()}: ${said}`],
    more: false,
  });

  it.each([
    [
      "pending",
      null,
      "not decided yet, so it wasn't made: it waits for approval if its card could be sent",
    ],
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
    await expect(read()).resolves.toEqual(one(said));
  });

  it("in a thread the coworker started, lists the changes of the asker's last run before it (NIC-2633)", async () => {
    const ben: Principal = { personId: "p-ben", chat: { ...ana.chat, userId: "U0BEN" } };
    const place = { channelId: "C1", threadId: "90.1" };
    const runId = randomUUID();
    for (const minutes of [-10, 2]) await held(minutes, { place });
    await held(-5, { place, runId });
    await held(-5, { place, by: ben });
    const dm = { channelId: "D1", threadId: `${String(NOW.getTime() / 1000)}.000100` };
    const inDm = () => changeStandings(pool, ana.chat, dm, at(30), randomUUID());
    await expect(inDm()).resolves.toEqual({
      lines: [
        `\`${TOOL}\`, held ${at(-5).toISOString()} in another thread: not decided yet, so it wasn't made: it waits for approval if its card could be sent`,
      ],
      more: false,
    });
    // The asker's own message started this one.
    await pool.query(
      `insert into coworker_turn_jobs (kind, message_id, thread_key, received_at, job)
       values ('turn', $1, 'k', now(), '{"channelId": "D1", "workspaceId": "T1"}')`,
      [dm.threadId],
    );
    await expect(inDm()).resolves.toEqual({ lines: [], more: false });
    await pool.query("delete from coworker_turn_jobs");
    // Too long before it.
    await pool.query("update coworker_pending_actions set created_at = $1", [at(-61)]);
    await expect(inDm()).resolves.toEqual({ lines: [], more: false });
  });

  it("says a pending change past its time expired", async () => {
    await held(-31);
    const { lines } = await read();
    expect(lines[0]).toContain("expired before anyone approved it");
  });

  it.each([
    ["approved", null, "; an undo of it is being made"],
    ["done", null, ", then undone"],
    ["failed", "paused", "; an undo of it failed before it was sent, so the change stands"],
    [
      "failed",
      "source-failed",
      "; an undo of it failed or its outcome isn't known, so it may have been undone",
    ],
  ])("says so when its undo is %s (%s), and doesn't list it", async (state, failure, said) => {
    const write = await held(0);
    await set(write, "done");
    const undo = await held(1);
    await set(undo, state, failure);
    await pool.query("update coworker_pending_actions set undo_of = $2 where id = $1", [
      undo,
      write,
    ]);
    await expect(read()).resolves.toEqual(one(`approved, and made${said}`));
  });

  it("lists only this account's changes in this thread", async () => {
    await held(0, { by: { ...ana, chat: { ...ana.chat, userId: "U0BEN" } } });
    await held(0, { by: { ...ana, chat: { ...ana.chat, workspaceId: "T2" } } });
    await held(0, { place: { ...PLACE, threadId: "100.2" } });
    await held(0, { place: { ...PLACE, channelId: "D2" } });
    await expect(read()).resolves.toEqual({ lines: [], more: false });
  });

  it("lists the latest, oldest first, and says when older ones are left out", async () => {
    for (let minute = 1; minute <= MAX_STANDINGS; minute += 1) await held(minute);
    const all = Array.from({ length: MAX_STANDINGS }, (_, i) => at(i + 1).toISOString());
    const times = async () => {
      const { lines, more } = await read();
      return { more, times: lines.map((line) => /held (\S+):/.exec(line)?.[1]) };
    };
    await expect(times()).resolves.toEqual({ more: false, times: all });
    await held(0);
    await expect(times()).resolves.toEqual({ more: true, times: all });
  });

  it("leaves out what the run itself held", async () => {
    const runId = randomUUID();
    await held(0, { runId });
    await expect(read(runId)).resolves.toEqual({ lines: [], more: false });
    expect((await read()).lines).toHaveLength(1);
  });
});
