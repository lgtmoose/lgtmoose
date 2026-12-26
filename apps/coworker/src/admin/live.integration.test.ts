import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { liveHtml } from "./live-page.js";
import { assembleLive, readLiveRows, startOfDay } from "./live.js";

/** Reads the Live tab's rows from a real Postgres, as the queue's tests do. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const OPTIONS = {
  caps: { maxToolCalls: 20, maxTokens: 400_000, maxSeconds: 120, maxCostUsd: 1 },
  maxAttempts: 3,
};
/** Text a job must never carry; written straight into the row to prove the tab doesn't read it. */
const SECRET = "what were sales yesterday?";

describe.skipIf(adminUrl === undefined)("the Live tab on Postgres (NIC-1867)", () => {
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

  async function addJob(
    state: string,
    attempts: number,
    enqueuedAgo: string,
    fields: Record<string, string>,
  ): Promise<string> {
    const job = {
      version: 1,
      kind: "turn",
      platform: "slack",
      workspaceId: "T1",
      threadId: "1.1",
      messageId: randomBytes(4).toString("hex"),
      receivedAt: new Date().toISOString(),
      text: SECRET,
      ...fields,
    };
    const { rows } = await pool.query<{ id: string }>(
      `insert into coworker_turn_jobs
         (kind, message_id, thread_key, received_at, job, state, attempts, enqueued_at)
       values ('turn', $1, $2, now(), $3, $4, $5, now() - $6::interval) returning id::text`,
      [job.messageId, `slack:T1:${fields.channelId}:1.1`, job, state, attempts, enqueuedAgo],
    );
    return rows[0]!.id;
  }

  it("shows a queued turn, then running with its tool calls, then done with its cost", async () => {
    const now = async () => (await pool.query<{ now: Date }>("select now() as now")).rows[0]!.now;
    const read = async () => {
      const at = await now();
      return assembleLive(await readLiveRows(pool, startOfDay(at)), at, OPTIONS);
    };

    // Queued now, not seconds ago, which just after midnight UTC is yesterday (NIC-2584).
    const id = await addJob("queued", 0, "0 seconds", { channelId: "C1", userId: "U1" });
    let view = await read();
    expect(view.open.find((t) => t.id === id)).toMatchObject({ state: "queued", calls: [] });

    // The worker starts it: reserves its cost, issues its run, and the gateway answers a call.
    await pool.query(
      `update coworker_turn_jobs set state = 'running', attempts = 1,
         lease_until = now() + interval '1 minute' where id = $1`,
      [id],
    );
    const { rows } = await pool.query<{ id: number }>(
      `insert into coworker_spend (period, workspace_id, channel_id, user_id, reserved_usd)
       values (to_char(now(), 'YYYY-MM'), 'T1', 'C1', 'U1', 1) returning id`,
    );
    const runId = "6f1c1a7e-0000-4000-8000-000000000001";
    await pool.query(
      `insert into coworker_runs
         (run_id, person_id, platform, workspace_id, user_id, allowed_tools, expires_at)
       values ($1, 'p1', 'slack', 'T1', 'U1', '{}', now() + interval '2 minutes')`,
      [runId],
    );
    await pool.query(
      `insert into coworker_tool_audit (at, run_id, person_id, tool, arg_names, outcome, result_bytes)
       values (now(), $1, 'p1', 'linear__get_issue', '{id}', 'ok', 120)`,
      [runId],
    );
    view = await read();
    expect(view.open.find((t) => t.id === id)).toMatchObject({
      state: "running",
      latestCalls: 1,
      heldUsd: 1,
      calls: [{ tool: "linear__get_issue", outcome: "ok", resultBytes: 120 }],
    });

    await pool.query(
      `update coworker_spend set cost_usd = 0.12, settled_at = now() where id = $1`,
      [rows[0]!.id],
    );
    await pool.query(`update coworker_turn_jobs set state = 'done' where id = $1`, [id]);
    view = await read();
    expect(view.open.some((t) => t.id === id)).toBe(false);
    expect(view.finished.find((t) => t.id === id)).toMatchObject({
      state: "done",
      costUsd: 0.12,
      heldUsd: 0,
      spentNothing: false,
    });
    expect(view.today).toMatchObject({ turns: 1, done: 1, costUsd: 0.12 });

    const html = liveHtml(view, undefined, new Map());
    expect(html).toContain("<code>linear__get_issue</code>");
    expect(html).not.toContain(SECRET);
    expect(JSON.stringify(await readLiveRows(pool, startOfDay(await now())))).not.toContain(SECRET);
  });

  it("reads open turns of any age, today's finished ones, and the channels' pauses", async () => {
    const open = await addJob("running", 1, "2 days", { channelId: "C2", userId: "U2" });
    const old = await addJob("done", 1, "2 days", { channelId: "C2", userId: "U2" });
    await pool.query(
      `insert into coworker_channel_states (channel_id, was_private, paused_at, enabled_at, enabled_by)
       values ('C7', true, now(), now(), 'U0ADMIN'), ('C8', false, null, now(), 'U0ADMIN'),
         ('C9', false, null, null, null)`,
    );
    const rows = await readLiveRows(pool, startOfDay(new Date()));
    expect(rows.jobs.map((j) => j.id)).toContain(open);
    expect(rows.jobs.map((j) => j.id)).not.toContain(old);
    expect(rows.channels.map((c) => c.channelId).sort()).toEqual(["C7", "C8"]);
  });

  it("has an index for each of the tab's reads by time (NIC-1886)", async () => {
    const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes
       where tablename in ('coworker_turn_jobs', 'coworker_spend', 'coworker_runs')`,
    );
    const defs = new Map(rows.map((row) => [row.indexname, row.indexdef]));
    expect(defs.get("coworker_spend_created_at")).toMatch(
      /on public\.coworker_spend using btree \(created_at\)/i,
    );
    expect(defs.get("coworker_runs_created_at")).toMatch(
      /on public\.coworker_runs using btree \(created_at\)/i,
    );
    expect(defs.get("coworker_turn_jobs_enqueued_at")).toMatch(
      /on public\.coworker_turn_jobs using btree \(enqueued_at\)/i,
    );
  });

  it("lists open turns oldest first, then today's others newest first, each once (NIC-1886)", async () => {
    await pool.query(`delete from coworker_turn_jobs`);
    const queuedOld = await addJob("queued", 0, "3 days", { channelId: "C3", userId: "U3" });
    const doneEarly = await addJob("done", 1, "2 seconds", { channelId: "C3", userId: "U3" });
    const running = await addJob("running", 1, "1 second", { channelId: "C3", userId: "U3" });
    const failedLate = await addJob("failed", 3, "0 seconds", { channelId: "C3", userId: "U3" });
    await addJob("dropped", 0, "2 days", { channelId: "C3", userId: "U3" });
    const since = await pool.query<{ at: Date }>("select now() - interval '1 minute' as at");
    const rows = await readLiveRows(pool, since.rows[0]!.at);
    expect(rows.jobs.map((j) => j.id)).toEqual([queuedOld, running, failedLate, doneEarly]);
  });
});
