import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPersonStore } from "../identity/index.js";
import { createChannelPauses, createPauseSwitch, createWritesSwitch } from "../pause/index.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { createPersonData } from "./person-data.js";

/** Runs a person's export and forget against a real Postgres, as the queue's integration test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

describe.skipIf(adminUrl === undefined)("a person's data on Postgres (NIC-1698)", () => {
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

  /**
   * A person with a run, two tool calls, a spend row, a notice, and sign-ins to two custom
   * sources; and Ben, who has the same.
   */
  async function seed(userId: string, email: string) {
    const person = await createPersonStore(pool).add({ email, name: userId });
    const { rows } = await pool.query<{ run_id: string }>(
      `insert into coworker_runs (run_id, person_id, platform, workspace_id, user_id, allowed_tools, expires_at)
       values (gen_random_uuid(), $1, 'slack', 'T1', $2, '{}', now() + interval '1 hour')
       returning run_id`,
      [person.id, userId],
    );
    const run = rows[0]?.run_id;
    for (const tool of ["docs__search", "docs__read"]) {
      await pool.query(
        `insert into coworker_tool_audit (at, run_id, person_id, tool, arg_names, outcome)
         values (now(), $1, $2, $3, '{query}', 'ok')`,
        [run, person.id, tool],
      );
    }
    // A call from an earlier people-list entry, found through the run record.
    await pool.query(
      `insert into coworker_runs (run_id, person_id, platform, workspace_id, user_id, allowed_tools, expires_at)
       values (gen_random_uuid(), $1, 'slack', 'T1', $2, '{}', now() + interval '1 hour')`,
      [`old-${userId}`, userId],
    );
    await pool.query(
      `insert into coworker_tool_audit (at, run_id, person_id, tool, arg_names, outcome)
       values (now(), 'r-old', $1, 'docs__search', '{}', 'ok')`,
      [`old-${userId}`],
    );
    await pool.query(
      `insert into coworker_spend (period, workspace_id, channel_id, user_id, reserved_usd, cost_usd)
       values ('2026-12', 'T1', 'C1', $1, 1, 0.25)`,
      [userId],
    );
    await pool.query(
      "insert into coworker_privacy_notices (platform, workspace_id, user_id) values ('slack', 'T1', $1)",
      [userId],
    );
    // The sealed bytes are never opened by an export or a forget.
    for (const source of ["wiki", "crm"]) {
      await pool.query(
        "insert into coworker_source_grants (person_id, source, slack_user_id, sealed) values ($1, $2, $3, '\\x00')",
        [person.id, source, userId],
      );
    }
    // A write held for their approval (NIC-1890), under their person id and Slack account.
    await pool.query(
      `insert into coworker_pending_actions (id, run_id, person_id, platform, workspace_id, user_id,
         tool, args, args_key, summary, approvers, state, expires_at, channel_id, thread_id)
       values (gen_random_uuid(), $1, $2, 'slack', 'T1', $3, 'linear__save_issue',
         '{"title":"Fix login"}', '{"title":"Fix login"}', '{}', $4, 'pending',
         now() + interval '1 hour', 'C1', '100.0')`,
      [run, person.id, userId, [person.id]],
    );
    // A routine they created (NIC-1943).
    await pool.query(
      `insert into coworker_routines (platform, workspace_id, channel_id, created_by, schedule,
         time_zone, prompt, next_run_at)
       values ('slack', 'T1', 'C1', $1, 'weekdays at 09:00', 'Europe/London', $2, now())`,
      [userId, `What changed for ${userId}?`],
    );
    return person;
  }

  it("exports what it keeps about a person, and after a forget finds nothing left", async () => {
    const data = createPersonData(pool);
    const ana = await seed("U0ANA", "ana@example.com");
    await seed("U0BEN", "ben@example.com");

    const before = await data.collect("U0ANA", " Ana@Example.com ");
    expect(before.userId).toBe("U0ANA");
    expect(before.person).toMatchObject({ id: ana.id, email: "ana@example.com", name: "U0ANA" });
    expect(before.toolCalls.map((call) => call.tool).sort()).toEqual([
      "docs__read",
      "docs__search",
      "docs__search",
    ]);
    expect(before.toolCalls[0]).toHaveProperty("argNames");
    expect(before.spend).toEqual([
      expect.objectContaining({ period: "2026-12", channelId: "C1", costUsd: 0.25 }),
    ]);
    expect(before.channelsTurnedOn).toEqual([]);
    expect(before.pause).toBeNull();
    expect(before.privacyNotice?.claimedAt).toEqual(expect.any(String));
    expect(before.sourceSignIns).toEqual([
      { source: "crm", updatedAt: expect.any(String) },
      { source: "wiki", updatedAt: expect.any(String) },
    ]);
    expect(JSON.stringify(before)).not.toContain("sealed");
    expect(before.pendingActions).toEqual([
      {
        id: expect.any(String),
        tool: "linear__save_issue",
        args: { title: "Fix login" },
        state: "pending",
        approvers: [ana.id],
        revision: 1,
        createdAt: expect.any(String),
        expiresAt: expect.any(String),
        decidedBy: null,
        decidedAt: null,
        claimedAt: null,
        finishedAt: null,
        failure: null,
        channelId: "C1",
        threadId: "100.0",
      },
    ]);
    expect(before.routines).toEqual([
      {
        id: expect.any(Number),
        channelId: "C1",
        schedule: "weekdays at 09:00",
        timeZone: "Europe/London",
        prompt: "What changed for U0ANA?",
        createdAt: expect.any(String),
        nextRunAt: expect.any(String),
        pausedAt: null,
        pausedReason: null,
      },
    ]);

    // Without an email, the people-list entry isn't found, but the rest is.
    const noEmail = await data.collect("U0ANA", undefined);
    expect(noEmail.person).toBeNull();
    expect(noEmail.toolCalls).toHaveLength(3);

    await expect(data.forget("U0ANA", "ana@example.com")).resolves.toEqual({
      personRemoved: true,
      otherEntries: [],
      otherAccounts: [],
      toolCallsDeleted: 3,
      spendRowsBlanked: 1,
      privacyNoticeDeleted: true,
      sourceSignInsDeleted: 2,
      pendingActionsDeleted: 1,
      routinesDeleted: 1,
    });
    const after = await data.collect("U0ANA", "ana@example.com");
    expect(after).toEqual({
      userId: "U0ANA",
      person: null,
      otherEntries: [],
      otherAccounts: [],
      toolCalls: [],
      spend: [],
      channelsTurnedOn: [],
      pause: null,
      writesOff: [],
      privacyNotice: null,
      sourceSignIns: [],
      pendingActions: [],
      routines: [],
    });
    // The cost stays in the totals, with no user id.
    const spend = await pool.query("select user_id, cost_usd from coworker_spend order by id");
    expect(spend.rows).toEqual([
      { user_id: null, cost_usd: 0.25 },
      { user_id: "U0BEN", cost_usd: 0.25 },
    ]);

    // Ben is untouched.
    const ben = await data.collect("U0BEN", "ben@example.com");
    expect(ben.person?.email).toBe("ben@example.com");
    expect(ben.toolCalls).toHaveLength(3);
    expect(ben.privacyNotice).not.toBeNull();
    expect(ben.sourceSignIns).toHaveLength(2);
    expect(ben.pendingActions).toHaveLength(1);
    expect(ben.routines).toHaveLength(1);

    // A second forget finds nothing to change.
    await expect(data.forget("U0ANA", "ana@example.com")).resolves.toEqual({
      personRemoved: false,
      otherEntries: [],
      otherAccounts: [],
      toolCallsDeleted: 0,
      spendRowsBlanked: 0,
      privacyNoticeDeleted: false,
      sourceSignInsDeleted: 0,
      pendingActionsDeleted: 0,
      routinesDeleted: 0,
    });
  });

  it("names the entry from before their email changed, and leaves it (NIC-2263)", async () => {
    const data = createPersonData(pool);
    // What still names the old entry, once the rest is gone.
    for (const [user, gone] of [
      ["U0GIA", ["coworker_runs where user_id", "coworker_pending_actions where user_id"]],
      ["U0HAL", ["coworker_runs where user_id", "coworker_source_grants where slack_user_id"]],
      [
        "U0IDA",
        ["coworker_pending_actions where user_id", "coworker_source_grants where slack_user_id"],
      ],
    ] as const) {
      const old = `${user.toLowerCase()}@old.example.com`;
      const current = `${user.toLowerCase()}@new.example.com`;
      await seed(user, old);
      await createPersonStore(pool).add({ email: current });
      for (const rows of gone) await pool.query(`delete from ${rows} = $1`, [user]);

      const before = await data.collect(user, current);
      expect(before.person?.email).toBe(current);
      expect(before.otherEntries.map((entry) => entry.email)).toEqual([old]);
      await expect(data.forget(user, current)).resolves.toMatchObject({
        personRemoved: true,
        otherEntries: [old],
      });
      const { rows } = await pool.query("select email from coworker_people where email = any($1)", [
        [old, current],
      ]);
      expect(rows).toEqual([{ email: old }]);
    }
  });

  it("leaves the rows of an account that had the email before, and names it (NIC-2281)", async () => {
    const data = createPersonData(pool);
    // Jan had the email first, then Kim. Both used the one entry.
    await seed("U0JAN", "help@example.com");
    const entry = (await data.collect("U0JAN", "help@example.com")).person!;
    const { rows } = await pool.query<{ run_id: string }>(
      `insert into coworker_runs (run_id, person_id, platform, workspace_id, user_id, allowed_tools, expires_at)
       values (gen_random_uuid(), $1, 'slack', 'T1', 'U0KIM', '{}', now()) returning run_id`,
      [entry.id],
    );
    for (const [run, tool] of [
      [rows[0]!.run_id, "kim__call"],
      ["r-pruned", "old__call"],
    ]) {
      await pool.query(
        `insert into coworker_tool_audit (at, run_id, person_id, tool, arg_names, outcome)
         values (now(), $1, $2, $3, '{}', 'ok')`,
        [run, entry.id, tool],
      );
    }

    const record = await data.collect("U0KIM", "help@example.com");
    expect(record.otherAccounts).toEqual(["U0JAN"]);
    expect(record.pendingActions).toEqual([]);
    expect(record.sourceSignIns).toEqual([]);
    // Nothing says whose the pruned run was.
    expect(record.toolCalls.map((call) => call.tool).sort((a, b) => a.localeCompare(b))).toEqual([
      "kim__call",
      "old__call",
    ]);
    await expect(data.forget("U0KIM", "help@example.com")).resolves.toMatchObject({
      personRemoved: true,
      otherAccounts: ["U0JAN"],
      toolCallsDeleted: 2,
      // Jan's went with the entry, and aren't said to be Kim's (NIC-2537).
      sourceSignInsDeleted: 0,
      pendingActionsDeleted: 0,
    });
    expect((await data.collect("U0JAN", undefined)).sourceSignIns).toEqual([]);
    // The other account's own forget still finds its rows, with the entry gone.
    await expect(data.forget("U0JAN", undefined)).resolves.toMatchObject({
      // Kim's run record still names the entry.
      otherAccounts: ["U0KIM"],
      toolCallsDeleted: 3,
      pendingActionsDeleted: 1,
    });
  });

  it("leaves the sign-ins of a colleague who has the person's old email now (NIC-2537)", async () => {
    const data = createPersonData(pool);
    await seed("U0LEO", "sales@example.com");
    const entry = (await data.collect("U0LEO", "sales@example.com")).person!;
    // Leo's address became Mia's, who connected one of the sources again.
    await pool.query(
      "update coworker_source_grants set slack_user_id = 'U0MIA' where source = 'crm' and person_id = $1",
      [entry.id],
    );
    const old = await data.collect("U0LEO", "leo@example.com");
    expect(old.sourceSignIns.map((signIn) => signIn.source)).toEqual(["wiki"]);
    expect(old.otherAccounts).toEqual(["U0MIA"]);
    await expect(data.forget("U0LEO", "leo@example.com")).resolves.toMatchObject({
      personRemoved: false,
      otherAccounts: ["U0MIA"],
      sourceSignInsDeleted: 1,
    });
    const mia = await data.collect("U0MIA", "sales@example.com");
    expect(mia.person?.id).toBe(entry.id);
    expect(mia.sourceSignIns.map((signIn) => signIn.source)).toEqual(["crm"]);
  });

  it("forgets the tool calls of a person whose run records were pruned (NIC-2553)", async () => {
    const data = createPersonData(pool);
    const person = await seed("U0PRU", "pru@example.com");
    await pool.query("delete from coworker_runs where user_id = 'U0PRU'");
    expect((await data.collect("U0PRU", "pru@example.com")).toolCalls).toHaveLength(2);
    await expect(data.forget("U0PRU", "pru@example.com")).resolves.toMatchObject({
      toolCallsDeleted: 2,
    });
    const { rows } = await pool.query("select 1 from coworker_tool_audit where person_id = $1", [
      person.id,
    ]);
    expect(rows).toEqual([]);
    // The seed's call under an earlier entry can't be linked to them without the run record.
    await pool.query("delete from coworker_tool_audit where person_id = 'old-U0PRU'");
  });

  it("forgets the sign-ins of a person found only through their run records (NIC-1871)", async () => {
    const data = createPersonData(pool);
    await seed("U0DAN", "dan@example.com");
    expect((await data.collect("U0DAN", undefined)).sourceSignIns).toHaveLength(2);
    await expect(data.forget("U0DAN", undefined)).resolves.toMatchObject({
      personRemoved: false,
      sourceSignInsDeleted: 2,
    });
    expect((await data.collect("U0DAN", "dan@example.com")).sourceSignIns).toEqual([]);
  });

  it("forgets the sign-ins a Slack account connected, with no person or run records to find them (NIC-1871)", async () => {
    const data = createPersonData(pool);
    const eve = await createPersonStore(pool).add({ email: "eve@example.com", name: "eve" });
    await pool.query(
      "insert into coworker_source_grants (person_id, source, slack_user_id, sealed) values ($1, 'crm', 'U0EVE', '\\x00')",
      [eve.id],
    );
    // Slack no longer shows Eve's email, so the forget finds no person: the account finds the row.
    expect((await data.collect("U0EVE", undefined)).sourceSignIns).toHaveLength(1);
    await expect(data.forget("U0EVE", undefined)).resolves.toMatchObject({
      personRemoved: false,
      sourceSignInsDeleted: 1,
    });
    expect((await data.collect("U0EVE", "eve@example.com")).sourceSignIns).toEqual([]);
  });

  it("exports and forgets the writes a Slack account asked for, under any person id (NIC-1890)", async () => {
    const data = createPersonData(pool);
    await pool.query(
      `insert into coworker_pending_actions (id, run_id, person_id, platform, workspace_id, user_id,
         tool, args, args_key, summary, approvers, state, expires_at)
       values (gen_random_uuid(), gen_random_uuid(), 'p-gone', 'slack', 'T1', 'U0FAY',
         'linear__save_issue', '{}', '{}', '{}', '{p-gone}', 'pending', now())`,
    );
    expect((await data.collect("U0FAY", undefined)).pendingActions).toHaveLength(1);
    await expect(data.forget("U0FAY", undefined)).resolves.toMatchObject({
      pendingActionsDeleted: 1,
    });
    expect((await data.collect("U0FAY", undefined)).pendingActions).toEqual([]);
  });

  it("leaves a tombstone of each write it forgets, with no personal data (NIC-1902)", async () => {
    const data = createPersonData(pool);
    // One write in each state, held by the same Slack account under two person ids.
    const writes: [string, string, string | null, string][] = [
      ["pending", "now() + interval '1 hour'", null, "forgotten"],
      ["pending", "now() - interval '1 minute'", null, "expired"],
      ["approved", "now() + interval '1 hour'", null, "forgotten"],
      ["denied", "now()", null, "denied"],
      ["done", "now()", null, "done"],
      ["failed", "now()", "source-failed", "failed"],
      ["mystery", "now()", null, "failed"],
    ];
    for (const [state, expires, failure] of writes) {
      await pool.query(
        `insert into coworker_pending_actions (id, run_id, person_id, platform, workspace_id,
           user_id, tool, args, args_key, summary, approvers, state, expires_at, failure)
         values (gen_random_uuid(), gen_random_uuid(), $1, 'slack', 'T1', 'U0GIL',
           'linear__save_issue', '{"title":"Gil secret"}', $2, '{"title":"Gil card"}',
           '{p-gil}', $3, ${expires}, $4)`,
        [state === "done" ? "p-gil-2" : "p-gil", `{"state":"${state}"}`, state, failure],
      );
    }
    // A tombstone can't be traced to whose write it was, so this finds the new ones by id.
    const earlier = (
      await pool.query<{ id: string }>("select id from coworker_write_tombstones")
    ).rows.map((row) => row.id);
    await expect(data.forget("U0GIL", undefined)).resolves.toMatchObject({
      pendingActionsDeleted: writes.length,
    });
    const { rows } = await pool.query<Record<string, unknown>>(
      "select * from coworker_write_tombstones where not (id = any($1::uuid[]))",
      [earlier],
    );
    expect(rows.map((row) => `${String(row.outcome)} ${String(row.failure)}`).sort()).toEqual(
      writes
        .map(([, , failure, outcome]) => `${outcome} ${outcome === "failed" ? failure : null}`)
        .sort(),
    );
    // The tombstone keeps only these, so no person id, user id, card or argument survives.
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
      ["expires_at", "failure", "held_at", "id", "outcome", "platform", "tool"].sort(),
    );
    expect(JSON.stringify(rows)).not.toMatch(/U0GIL|p-gil|Gil/);
    expect((await data.collect("U0GIL", undefined)).pendingActions).toEqual([]);
  });

  it("lists an admin's channel switches and pause, which forget leaves", async () => {
    const data = createPersonData(pool);
    await createChannelPauses(pool).turnOn("C-on", "U0ADMIN");
    // Another admin's isn't in this one's export (NIC-2547).
    await createChannelPauses(pool).turnOn("C-other", "U0OTHER");
    await createPauseSwitch(pool).pause("U0ADMIN");

    const record = await data.collect("U0ADMIN", undefined);
    expect(record.channelsTurnedOn).toEqual([{ channelId: "C-on", enabledAt: expect.any(String) }]);
    expect(record.pause?.pausedAt).toEqual(expect.any(String));

    await data.forget("U0ADMIN", undefined);
    const after = await data.collect("U0ADMIN", undefined);
    expect(after.channelsTurnedOn).toHaveLength(1);
    expect(after.pause).not.toBeNull();
  });

  it("lists writes an admin turned off apart from the kill switch, which forget leaves (NIC-1900)", async () => {
    const data = createPersonData(pool);
    const writes = createWritesSwitch(pool);
    await writes.turnOff("U0WES");
    await writes.turnOff("U0WES", "github");

    const record = await data.collect("U0WES", undefined);
    expect(record.pause).toBeNull();
    expect(record.writesOff).toEqual([
      { source: null, offAt: expect.any(String) },
      { source: "github", offAt: expect.any(String) },
    ]);

    await data.forget("U0WES", undefined);
    expect((await data.collect("U0WES", undefined)).writesOff).toHaveLength(2);
  });

  it("changes nothing when a forget fails partway", async () => {
    const data = createPersonData(pool);
    await seed("U0CAT", "cat@example.com");
    const tombstones = "select count(*)::int as n from coworker_write_tombstones";
    const { n: tombstonesBefore } = (await pool.query<{ n: number }>(tombstones)).rows[0]!;
    // A trigger makes the last statement, the people-list delete, fail.
    await pool.query(`
      create function coworker_test_refuse() returns trigger language plpgsql as
        $$ begin raise exception 'refused in this test'; end $$;
      create trigger coworker_test_refuse before delete on coworker_people
        for each row execute function coworker_test_refuse();`);
    try {
      await expect(data.forget("U0CAT", "cat@example.com")).rejects.toThrow("refused in this test");
    } finally {
      await pool.query("drop trigger coworker_test_refuse on coworker_people");
    }
    const record = await data.collect("U0CAT", "cat@example.com");
    expect(record.person).not.toBeNull();
    expect(record.toolCalls).toHaveLength(3);
    expect(record.spend).toHaveLength(1);
    expect(record.privacyNotice).not.toBeNull();
    expect(record.sourceSignIns).toHaveLength(2);
    expect(record.pendingActions).toHaveLength(1);
    expect(record.routines).toHaveLength(1);
    // Nor is a tombstone left for the write it didn't delete.
    expect((await pool.query<{ n: number }>(tombstones)).rows[0]!.n).toBe(tombstonesBefore);
  });
});
