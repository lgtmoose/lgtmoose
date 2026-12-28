import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { PendingAction, Principal } from "../contracts/index.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase, interruptedPool } from "../testing/database.js";
import type { McpConnection } from "../gateway/index.js";
import { createActionDecisions } from "./decide.js";
import { runApprovedActions, type ApprovedActionsDeps } from "./drain.js";
import { CLAIM_LOCK, CLAIM_TIMEOUT_MS, createActionRuns, type ActionOutcome } from "./runs.js";
import { createPendingActionStore } from "./store.js";
import { summarizeCall } from "./summary.js";

/** Claims and outcomes of approved actions against a real Postgres (NIC-1897). */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const ana: Principal = {
  personId: "p-ana",
  chat: { platform: "slack", workspaceId: "T1", userId: "U0ANA" },
};
const NOW = new Date("2030-01-02T03:04:05.678Z");
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

describe.skipIf(adminUrl === undefined)("running approved actions on Postgres (NIC-1897)", () => {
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
    pool = new pg.Pool({ connectionString: url.toString(), max: 10 });
  });

  beforeEach(async () => {
    await pool.query("truncate coworker_pending_actions");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  /** Holds a call, and approves or denies it `decidedAfter` minutes after NOW, or leaves it. */
  async function held(
    title: string,
    decision?: "approved" | "denied",
    decidedAfter = 1,
    tool = "linear__save_issue",
  ): Promise<PendingAction> {
    const args = { title };
    const { action } = await createPendingActionStore(pool).hold({
      runId: randomUUID(),
      principal: ana,
      tool,
      args,
      summary: summarizeCall(tool, args),
      approvers: ["p-ana"],
      createdAt: NOW,
      expiresAt: at(60),
    });
    if (decision === undefined) return action;
    const decided = await createActionDecisions(pool).decide({
      actionId: action.id,
      revision: 1,
      decision,
      by: ana.chat,
      now: at(decidedAfter),
    });
    if (decided.kind !== "decided") throw new Error(`not decided: ${decided.kind}`);
    return decided.action;
  }

  async function stored(id: string) {
    const { rows } = await pool.query<{
      state: string;
      claimed_at: Date | null;
      finished_at: Date | null;
      failure: string | null;
    }>(
      "select state, claimed_at, finished_at, failure from coworker_pending_actions where id = $1",
      [id],
    );
    return rows[0];
  }

  it("claims only approved actions, the one decided first first, and each once", async () => {
    await held("pending");
    await held("denied", "denied");
    const later = await held("later", "approved", 3);
    const first = await held("first", "approved", 2);
    const runs = createActionRuns(pool);
    expect((await runs.claim(at(5)))?.id).toBe(first.id);
    expect(await stored(first.id)).toMatchObject({
      state: "approved",
      claimed_at: at(5),
      finished_at: null,
    });
    expect(await runs.finish(first.id, { state: "done" }, at(6), at(5))).toBe(true);
    // Again, as when the first answer was lost (NIC-2384).
    expect(await runs.finish(first.id, { state: "done" }, at(7), at(5))).toBe(true);
    expect((await stored(first.id))?.finished_at).toEqual(at(6));
    const other = { state: "failed", failure: "source-failed" } as const;
    expect(await runs.finish(first.id, other, at(7), at(5))).toBe(false);
    expect((await runs.claim(at(6)))?.id).toBe(later.id);
    expect(await runs.claim(at(6))).toBeUndefined();
  });

  it("gives one action to one of two runners claiming at once", async () => {
    const action = await held("Fix login", "approved");
    const claims = await Promise.all(
      Array.from({ length: 8 }, () => createActionRuns(pool).claim(at(5))),
    );
    expect(claims.filter((claim) => claim !== undefined).map((claim) => claim?.id)).toEqual([
      action.id,
    ]);
  });

  it("hands out different actions to runners claiming at once", async () => {
    const ids = new Set<string>();
    // One for each source: a source's writes are claimed one at a time (NIC-1907).
    for (const tool of ["linear__save_issue", "github__create_issue", "acme__save", "beta__save"]) {
      ids.add((await held(tool, "approved", 1, tool)).id);
    }
    const claims = await Promise.all(
      Array.from({ length: 6 }, () => createActionRuns(pool).claim(at(5))),
    );
    const claimed = claims.flatMap((claim) => (claim === undefined ? [] : [claim.id]));
    expect(new Set(claimed)).toEqual(ids);
    expect(claimed).toHaveLength(4);
  });

  it("records a claimed action's outcome once", async () => {
    const done = await held("done", "approved");
    const failed = await held("failed", "approved", 2, "github__create_issue");
    const runs = createActionRuns(pool);
    await runs.claim(at(5));
    await runs.claim(at(5));
    expect(await runs.finish(done.id, { state: "done" }, at(6))).toBe(true);
    expect(await runs.finish(done.id, { state: "failed", failure: "source-failed" }, at(7))).toBe(
      false,
    );
    expect(await stored(done.id)).toMatchObject({
      state: "done",
      finished_at: at(6),
      failure: null,
    });
    expect(await runs.finish(failed.id, { state: "failed", failure: "not-allowed" }, at(6))).toBe(
      true,
    );
    expect(await stored(failed.id)).toMatchObject({ state: "failed", failure: "not-allowed" });
  });

  it("records no outcome for an action no runner claimed, or one that isn't there", async () => {
    const approved = await held("approved", "approved");
    const pending = await held("pending");
    const runs = createActionRuns(pool);
    expect(await runs.finish(approved.id, { state: "done" }, at(6))).toBe(false);
    expect(await runs.finish(pending.id, { state: "done" }, at(6))).toBe(false);
    expect(await runs.finish(randomUUID(), { state: "done" }, at(6))).toBe(false);
    expect(await runs.finish("not-a-uuid", { state: "done" }, at(6))).toBe(false);
    expect(await stored(approved.id)).toMatchObject({ state: "approved", claimed_at: null });
    await expect(
      runs.finish(approved.id, { state: "failed", failure: "oops" as never }, at(6)),
    ).rejects.toThrow("unknown failure");
  });

  it("fails a claim a crash left, never hands it out again, and ignores its runner's late outcome", async () => {
    const crashed = await held("crashed", "approved");
    const running = await held("running", "approved", 2, "github__create_issue");
    const waiting = await held("waiting", "approved", 3);
    const runs = createActionRuns(pool);
    expect((await runs.claim(at(5)))?.id).toBe(crashed.id);
    expect((await runs.claim(at(15)))?.id).toBe(running.id);
    // The crashed claim holds its source until it is failed (NIC-1907).
    expect(await runs.claim(at(15))).toBeUndefined();
    const sweep = at(5 + CLAIM_TIMEOUT_MS / 60_000 + 1);
    const abandoned = await runs.failAbandoned(new Date(sweep.getTime() - CLAIM_TIMEOUT_MS), sweep);
    expect(abandoned.map((action) => [action.id, action.state])).toEqual([[crashed.id, "failed"]]);
    // A second sweep finds nothing, so its asker is told once.
    expect(await runs.failAbandoned(new Date(sweep.getTime() - CLAIM_TIMEOUT_MS), sweep)).toEqual(
      [],
    );
    expect(await stored(crashed.id)).toMatchObject({
      state: "failed",
      failure: "interrupted",
      finished_at: sweep,
    });
    // The claim still inside its time, and the action no one claimed, are left as they were.
    expect(await stored(running.id)).toMatchObject({ state: "approved", finished_at: null });
    expect(await stored(waiting.id)).toMatchObject({ state: "approved", claimed_at: null });
    expect((await runs.claim(sweep))?.id).toBe(waiting.id);
    expect(await runs.claim(sweep)).toBeUndefined();
    expect(await runs.finish(crashed.id, { state: "done" }, sweep)).toBe(false);
    expect(await stored(crashed.id)).toMatchObject({ state: "failed", failure: "interrupted" });
  });

  it("runs one write at a time for each source, in the order approved, and other sources meanwhile (NIC-1907)", async () => {
    const first = await held("first", "approved", 1);
    const second = await held("second", "approved", 2);
    const github = await held("github", "approved", 3, "github__create_issue");
    const runs = createActionRuns(pool);
    const claims = await Promise.all(
      Array.from({ length: 6 }, () => createActionRuns(pool).claim(at(5))),
    );
    const claimed = claims.flatMap((claim) => (claim === undefined ? [] : [claim.id]));
    expect(claimed.sort()).toEqual([first.id, github.id].sort());
    expect(await runs.claim(at(5))).toBeUndefined();
    // Another source's write finishing doesn't free this one's.
    expect(await runs.finish(github.id, { state: "done" }, at(6))).toBe(true);
    expect(await runs.claim(at(6))).toBeUndefined();
    // A failed write frees its source as a done one does.
    expect(await runs.finish(first.id, { state: "failed", failure: "source-failed" }, at(7))).toBe(
      true,
    );
    // The second waits, unclaimed, until then.
    expect(await runs.waiting()).toBe(true);
    expect((await runs.claim(at(7)))?.id).toBe(second.id);
  });

  it("lets no other runner claim until its own claim is stored (NIC-2553)", async () => {
    const action = await held("Fix login", "approved");
    const free: boolean[] = [];
    const watched = interruptedPool(pool, async (statement) => {
      if (!statement.includes("set claimed_at") && statement !== "commit") return;
      const { rows } = await pool.query<{ free: boolean }>(
        "select pg_try_advisory_xact_lock($1) as free",
        [CLAIM_LOCK],
      );
      free.push(rows[0]?.free ?? true);
    });
    expect((await createActionRuns(watched).claim(at(5)))?.id).toBe(action.id);
    expect(free).toEqual([false, false]);
  });

  it("says whether an approved action waits unclaimed (NIC-1907)", async () => {
    const runs = createActionRuns(pool);
    await held("pending");
    expect(await runs.waiting()).toBe(false);
    const action = await held("approved", "approved");
    expect(await runs.waiting()).toBe(true);
    await runs.claim(at(5));
    expect(await runs.waiting()).toBe(false);
    await runs.finish(action.id, { state: "done" }, at(6));
    expect(await runs.waiting()).toBe(false);
  });

  it("calls an approved write behind a dead claim stalled once a wake-up would run it (NIC-2067)", async () => {
    const runs = createActionRuns(pool);
    const first = await held("first", "approved", 1);
    expect((await runs.claim(at(1)))?.id).toBe(first.id);
    const second = await held("second", "approved", 2);
    await held("undecided");
    // Its approval's wake-up finds the source busy, and so would any other until the claim is dead.
    expect(await runApprovedActions(workers(at(2)).deps)).toBe(0);
    expect(await runs.stalled(at(10))).toBe(false);

    const dead = at(1 + CLAIM_TIMEOUT_MS / 60_000 + 1);
    expect(await runs.stalled(dead)).toBe(true);
    const woken = workers(dead);
    expect(await runApprovedActions(woken.deps)).toBe(1);
    expect(woken.told).toEqual([
      [first.id, { state: "failed", failure: "interrupted" }],
      [second.id, { state: "done" }],
    ]);
    expect(await runs.stalled(dead)).toBe(false);
  });

  it("gives the worker an approval woke a minute before it calls the write stalled (NIC-2067)", async () => {
    await held("approved", "approved", 1);
    const runs = createActionRuns(pool);
    expect(await runs.stalled(at(1.5))).toBe(false);
    expect(await runs.stalled(at(3))).toBe(true);
  });

  it("owes an ended action's asker its result until told, ever later, for a day (NIC-2624)", async () => {
    const runs = createActionRuns(pool);
    const { id } = await held("ran", "approved", 1);
    await runs.claim(at(1));
    await runs.finish(id, { state: "failed", failure: "paused" }, at(2), at(1));
    expect(await runs.untold(at(6))).toBeUndefined();
    expect(await runs.stalled(at(6))).toBe(false);
    expect(await runs.stalled(at(7))).toBe(true);
    // A wake-up now would start another person's question before its retry is due (NIC-2630).
    await pool.query(
      `insert into coworker_turn_jobs (kind, message_id, thread_key, received_at, job, attempts)
       values ('mention', '1.1', 'T1:C1:1.1', now(), '{}', 1)`,
    );
    expect(await runs.stalled(at(7))).toBe(false);
    await held("waits", "approved", 1);
    expect(await runs.stalled(at(7))).toBe(true);
    await pool.query("delete from coworker_pending_actions where result_due is null");
    // One that runs isn't started by a wake-up, and its worker may have no time left for results.
    for (const [lease, stalled] of [
      ["1 minute", true],
      ["-1 minute", false],
    ] as const) {
      await pool.query(
        "update coworker_turn_jobs set state = 'running', lease_until = now() + $1::interval",
        [lease],
      );
      expect(await runs.stalled(at(7))).toBe(stalled);
    }
    await pool.query("update coworker_turn_jobs set state = 'done'");
    expect(await runs.stalled(at(7))).toBe(true);
    const [one, two] = await Promise.all([runs.untold(at(7)), runs.untold(at(7))]);
    expect([one, two].filter((owed) => owed !== undefined)).toHaveLength(1);
    expect(one ?? two).toMatchObject({
      action: { id, state: "failed" },
      outcome: { state: "failed", failure: "paused" },
    });
    const tries: number[] = [];
    for (let minute = 8; minute < 2 * 24 * 60; minute += 1) {
      if ((await runs.stalled(at(minute))) && (await runs.untold(at(minute))))
        tries.push(minute - 2);
    }
    expect(tries).toEqual([10, 20, 40, 80, 160, 320, 640, 1280, 1440]);

    const crashed = await held("crashed", "approved", 1);
    await runs.claim(at(1));
    await runs.failAbandoned(at(2), at(20));
    expect(await runs.untold(at(25))).toMatchObject({
      action: { id: crashed.id },
      outcome: { state: "failed", failure: "interrupted" },
    });
    // Told of an earlier run, as of an undo approved again since.
    await runs.told({ ...crashed, decidedAt: at(0).toISOString() });
    expect(await runs.untold(at(60))).toBeDefined();
    await runs.told(crashed);
    expect(await runs.untold(at(600))).toBeUndefined();
  }, 30_000);

  /** Two workers' runs of the approved actions, sharing one source that counts its calls. */
  function workers(at: Date) {
    const calls: string[] = [];
    const told: [string, ActionOutcome][] = [];
    // The most calls the source had at once.
    const load = { now: 0, most: 0 };
    const connection: McpConnection = {
      listTools: async () => ({ tools: [] }),
      callTool: async (_name, args) => {
        load.now += 1;
        load.most = Math.max(load.most, load.now);
        calls.push(String(args.title));
        await new Promise((done) => setTimeout(done, 20));
        load.now -= 1;
        return { content: [] };
      },
      close: async () => undefined,
    };
    const deps: ApprovedActionsDeps = {
      runs: createActionRuns(pool),
      runner: {
        allow: [{ tool: "linear__save_issue", people: ["U0ANA"] }],
        allowedTools: ["linear__save_issue"],
        resolve: async (account) => ({ ok: true, principal: { personId: "p-ana", chat: account } }),
        admitted: async () => true,
        paused: async () => false,
        writesOff: async () => false,
        writers: new Map([["linear", async () => connection]]),
      },
      tell: async (action, outcome) => {
        told.push([action.id, outcome]);
      },
      now: () => at,
      remainingMs: () => 10 * 60_000,
    };
    return { deps, calls, told, load };
  }

  it("runs each approved action once when two workers wake together (NIC-1899)", async () => {
    const first = await held("first", "approved");
    const second = await held("second", "approved", 2);
    await held("waiting");
    const { deps, calls, told, load } = workers(at(5));
    const ran = await Promise.all([runApprovedActions(deps), runApprovedActions(deps)]);
    expect(ran[0] + ran[1]).toBe(2);
    expect(calls.sort()).toEqual(["first", "second"]);
    // Both are writes to one source, so they ran one after the other (NIC-1907).
    expect(load.most).toBe(1);
    expect(told.map(([id]) => id).sort()).toEqual([first.id, second.id].sort());
    expect(await stored(first.id)).toMatchObject({ state: "done", failure: null });
    // A later wake-up runs nothing again.
    expect(await runApprovedActions(deps)).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("never runs an action whose worker crashed after claiming it, and tells its asker once (NIC-1899)", async () => {
    const crashed = await held("crashed", "approved");
    // A worker claims it, then stops before it sends the call.
    expect((await createActionRuns(pool).claim(at(5)))?.id).toBe(crashed.id);
    const soon = workers(at(6));
    expect(await runApprovedActions(soon.deps)).toBe(0);
    expect(soon.told).toEqual([]);
    const late = workers(at(5 + CLAIM_TIMEOUT_MS / 60_000 + 1));
    expect(await runApprovedActions(late.deps)).toBe(0);
    expect(late.told).toEqual([[crashed.id, { state: "failed", failure: "interrupted" }]]);
    expect(await runApprovedActions(late.deps)).toBe(0);
    expect(late.told).toHaveLength(1);
    expect([...soon.calls, ...late.calls]).toEqual([]);
    expect(await stored(crashed.id)).toMatchObject({ state: "failed", failure: "interrupted" });
  });
});
