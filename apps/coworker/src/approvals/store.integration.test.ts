import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Principal, RunToken, ToolDescriptor } from "../contracts/index.js";
import {
  createAuditLog,
  createGateway,
  createRunStore,
  turnIdFor,
  type ToolSource,
} from "../gateway/index.js";
import { createDecide } from "../policy/index.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { handleApprovalClick, type ClickAnswer } from "./click.js";
import { createActionDecisions } from "./decide.js";
import {
  createPendingActionStore,
  expireSlackUserActions,
  prunePendingActions,
  pruneWriteTombstones,
  SourceWriteLimitError,
  type HoldRequest,
} from "./store.js";
import { summarizeCall } from "./summary.js";

/** Runs the held writes' store against a real Postgres, as the queue's integration test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const ana: Principal = {
  personId: "p-ana",
  chat: { platform: "slack", workspaceId: "T1", userId: "U0ANA" },
};
const NOW = new Date("2030-01-02T03:04:05.678Z");

function request(runId: string, args: Record<string, unknown>): HoldRequest {
  return {
    runId,
    principal: ana,
    tool: "linear__save_issue",
    args,
    summary: summarizeCall("linear__save_issue", args),
    approvers: ["p-ana"],
    createdAt: NOW,
    expiresAt: new Date(NOW.getTime() + 3_600_000),
  };
}

/** The action a hold stored or found. */
async function heldAction(store: ReturnType<typeof createPendingActionStore>, held: HoldRequest) {
  return (await store.hold(held)).action;
}

describe.skipIf(adminUrl === undefined)("held writes on Postgres (NIC-1890)", () => {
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
    await pool.query("truncate coworker_pending_actions, coworker_runs, coworker_tool_audit");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("stores the thread the write was asked in, and none for a run without one (NIC-1896)", async () => {
    const store = createPendingActionStore(pool);
    const place = { channelId: "C1", threadId: "100.0" };
    const action = await heldAction(store, { ...request(randomUUID(), { title: "a" }), place });
    expect(action.place).toEqual(place);
    const repeat = await store.hold({ ...request(action.runId, { title: "a" }), place });
    expect(repeat).toEqual({ action, created: false });
    const without = await heldAction(store, request(randomUUID(), { title: "b" }));
    expect(without).not.toHaveProperty("place");
  });

  it("stores a pending action and reads it back as held", async () => {
    const store = createPendingActionStore(pool);
    const runId = randomUUID();
    const action = await heldAction(store, request(runId, { title: "Fix login", priority: 2 }));
    expect(action).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      runId,
      principal: ana,
      tool: "linear__save_issue",
      args: { title: "Fix login", priority: 2 },
      summary: summarizeCall("linear__save_issue", { title: "Fix login", priority: 2 }),
      revision: 1,
      approvers: ["p-ana"],
      state: "pending",
      createdAt: NOW.toISOString(),
      expiresAt: "2030-01-02T04:04:05.678Z",
    });
    const { rows } = await pool.query<{ args_key: string }>(
      "select args_key from coworker_pending_actions",
    );
    expect(rows).toEqual([{ args_key: '{"priority":2,"title":"Fix login"}' }]);
  });

  it("returns the action already held for equal arguments in one run, even when calls race", async () => {
    const store = createPendingActionStore(pool);
    const runId = randomUUID();
    const first = await heldAction(
      store,
      request(runId, { title: "Fix login", team: { key: "ENG" } }),
    );
    const raced = await Promise.all(
      Array.from({ length: 5 }, () =>
        heldAction(store, request(runId, { team: { key: "ENG" }, title: "Fix login" })),
      ),
    );
    expect(raced.map((action) => action.id)).toEqual(Array(5).fill(first.id));
    // Only the hold that stored it says it was created (NIC-1895).
    const again = await store.hold(request(runId, { title: "Fix login", team: { key: "ENG" } }));
    expect(again.created).toBe(false);
    const fresh = await store.hold(request(runId, { title: "Fix the docs" }));
    expect(fresh.created).toBe(true);
    // Other arguments, or another run, hold another action.
    const other = await heldAction(store, request(runId, { title: "Fix logout" }));
    const elsewhere = await heldAction(store, request(randomUUID(), { title: "Fix login" }));
    expect(new Set([first.id, other.id, elsewhere.id]).size).toBe(3);
    const { rows } = await pool.query("select id from coworker_pending_actions");
    expect(rows).toHaveLength(4);
  });

  it("holds at most perPersonPerSourcePerHour writes for one person and source in an hour (NIC-1915)", async () => {
    const store = createPendingActionStore(pool);
    const limited = (
      runId: string,
      args: Record<string, unknown>,
      at = NOW,
      tool = "linear__save_issue",
    ): HoldRequest => ({
      ...request(runId, args),
      tool,
      summary: summarizeCall(tool, args),
      createdAt: at,
      expiresAt: new Date(at.getTime() + 3_600_000),
      perPersonPerSourcePerHour: 2,
    });
    const runId = randomUUID();
    // An hour and a minute ago: it doesn't count.
    const early = new Date(NOW.getTime() - 61 * 60_000);
    await heldAction(store, limited(randomUUID(), { title: "old" }, early));
    const first = await heldAction(store, limited(runId, { title: "one" }));
    await heldAction(store, limited(randomUUID(), { title: "two" }));
    await expect(store.hold(limited(randomUUID(), { title: "three" }))).rejects.toBeInstanceOf(
      SourceWriteLimitError,
    );
    // Another call in a run that holds one is refused too, not taken for a repeat (NIC-2547).
    await expect(store.hold(limited(runId, { title: "three" }))).rejects.toBeInstanceOf(
      SourceWriteLimitError,
    );
    // A decided write still counts: the limit is on writes held, whatever became of them.
    await pool.query("update coworker_pending_actions set state = 'denied'");
    await expect(store.hold(limited(randomUUID(), { title: "three" }))).rejects.toBeInstanceOf(
      SourceWriteLimitError,
    );
    // A repeat of a held call still gets its action back.
    expect(await store.hold(limited(runId, { title: "one" }))).toMatchObject({
      action: { id: first.id },
      created: false,
    });
    // Another person has their own limit for the source.
    const ben: Principal = {
      personId: "p-ben",
      chat: { platform: "slack", workspaceId: "T1", userId: "U0BEN" },
    };
    expect(
      (await store.hold({ ...limited(randomUUID(), { title: "ben" }), principal: ben })).created,
    ).toBe(true);
    // Another source has its own limit.
    expect(
      (await store.hold(limited(randomUUID(), { title: "gh" }, NOW, "github__create_issue")))
        .created,
    ).toBe(true);
    // Once the hour has passed, a write is held again.
    const later = new Date(NOW.getTime() + 61 * 60_000);
    expect((await store.hold(limited(randomUUID(), { title: "four" }, later))).created).toBe(true);
    // With no limit, nothing is refused.
    expect((await store.hold(request(randomUUID(), { title: "no limit" }))).created).toBe(true);
    const { rows } = await pool.query<{ n: number }>(
      "select count(*)::int as n from coworker_pending_actions where tool like 'linear__%'",
    );
    // old, one, two, ben's, four and the call with no limit.
    expect(rows[0]?.n).toBe(6);
  });

  it("rejects a limit that isn't a whole number of at least 1 (NIC-1915)", async () => {
    const store = createPendingActionStore(pool);
    for (const perPersonPerSourcePerHour of [0, -1, 1.5, Number.NaN]) {
      await expect(
        store.hold({ ...request(randomUUID(), { title: "x" }), perPersonPerSourcePerHour }),
      ).rejects.toThrow(RangeError);
    }
  });

  it("holds a call with long arguments", async () => {
    const store = createPendingActionStore(pool);
    const runId = randomUUID();
    const long = { body: "x".repeat(100_000) };
    const first = await heldAction(store, request(runId, long));
    expect((await heldAction(store, request(runId, long))).id).toBe(first.id);
  });

  it("fails on arguments Postgres can't store, holding nothing", async () => {
    const store = createPendingActionStore(pool);
    await expect(store.hold(request(randomUUID(), { title: "a\u0000b" }))).rejects.toThrow();
    const { rows } = await pool.query("select id from coworker_pending_actions");
    expect(rows).toEqual([]);
  });

  it("holds a gateway write with no argument value in the audit log, and sends nothing", async () => {
    const sent: unknown[] = [];
    const tool: ToolDescriptor = {
      name: "save_issue",
      description: "",
      inputSchema: { type: "object" },
      readOnly: false,
    };
    const linear: ToolSource = {
      name: "linear",
      listTools: async () => [tool],
      call: async (_principal, _name, args) => {
        sent.push(args);
        return {};
      },
      label: () => [],
    };
    const runs = createRunStore(pool, { allowedTools: ["linear__save_issue"] });
    const token: RunToken = await runs.issue(ana, new Date(Date.now() + 60_000));
    const gateway = createGateway({
      sources: [linear],
      runs,
      audit: createAuditLog(pool),
      excluded: [],
      writes: {
        allow: [{ tool: "linear__save_issue", people: ["U0ANA"] }],
        decide: createDecide({ linkHosts: [] }),
        actions: createPendingActionStore(pool),
        approvalMinutes: 60,
      },
    });
    const call = { name: "linear__save_issue", args: { title: "secret-title-value" } };
    const first = await gateway.call(token, call);
    const again = await gateway.call(token, call);
    expect(first).toMatchObject({ ok: false, error: { code: "held-for-approval" } });
    // The repeat names the same action (NIC-1895).
    const actionId = first.ok === false && "actionId" in first.error ? first.error.actionId : "";
    expect(actionId).not.toBe("");
    expect(again).toMatchObject({
      ok: false,
      error: {
        code: "held-for-approval",
        actionId,
      },
    });
    expect(sent).toEqual([]);
    const audit = await pool.query("select * from coworker_tool_audit");
    expect(audit.rows.map((row: { outcome: string }) => row.outcome)).toEqual([
      "held-for-approval",
      "held-for-approval",
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain("secret-title-value");
  });

  it("holds a write once when its turn runs again after a crash, and sends its card again (NIC-2070)", async () => {
    const linear: ToolSource = {
      name: "linear",
      listTools: async () => [
        { name: "save_issue", description: "", inputSchema: { type: "object" }, readOnly: false },
      ],
      call: async () => ({}),
      label: () => [],
    };
    const runs = createRunStore(pool, { allowedTools: ["linear__save_issue"] });
    const turnId = turnIdFor("slack", "T1", "C1", "100.0");
    const place = { channelId: "C1", threadId: "100.0" };
    const cards: string[] = [];
    const worker = async (expiresAt: number) => {
      const gateway = createGateway({
        sources: [linear],
        runs,
        audit: createAuditLog(pool),
        excluded: [],
        writes: {
          allow: [{ tool: "linear__save_issue", people: ["U0ANA"] }],
          decide: createDecide({ linkHosts: [] }),
          actions: createPendingActionStore(pool),
          approvalMinutes: 60,
          announce: async (action) => void cards.push(action.id),
        },
      });
      const token = await runs.issue(ana, new Date(expiresAt), place, turnId);
      return () => gateway.call(token, { name: "linear__save_issue", args: { title: "A" } });
    };
    const first = await worker(Date.now() + 60_000);
    await first();
    await first();
    expect(cards).toHaveLength(1);

    const second = await worker(Date.now() + 120_000);
    await expect(second()).resolves.toMatchObject({
      error: { actionId: cards[0], message: expect.stringContaining("waits for the asker") },
    });
    await second();
    expect(cards).toEqual([cards[0], cards[0]]);

    // Once it is decided or has expired, another run sends no card, and the model hears why.
    const later = async (change: string) => {
      await pool.query(`update coworker_pending_actions set ${change}`);
      const result = await (await worker(Date.now() + 180_000))();
      return result.ok ? "" : result.error.message;
    };
    expect(await later("expires_at = now()")).toContain("expired before anyone approved it");
    expect(await later("state = 'done'")).toContain("has been made");
    expect(cards).toHaveLength(2);
    const { rows } = await pool.query("select id from coworker_pending_actions");
    expect(rows).toHaveLength(1);
  });

  it("prunes actions that expired more than the retention ago, and keeps the rest", async () => {
    const store = createPendingActionStore(pool);
    const runId = randomUUID();
    const old = await heldAction(store, {
      ...request(runId, { title: "old" }),
      expiresAt: new Date(NOW.getTime() - 31 * 86_400_000),
    });
    const recent = await heldAction(store, {
      ...request(runId, { title: "recent" }),
      expiresAt: new Date(NOW.getTime() - 29 * 86_400_000),
    });
    expect(await prunePendingActions(pool, { now: NOW, retentionDays: 30, batchSize: 1 })).toBe(1);
    const { rows } = await pool.query<{ id: string }>("select id from coworker_pending_actions");
    expect(rows.map((row) => row.id)).toEqual([recent.id]);
    expect(rows.map((row) => row.id)).not.toContain(old.id);
    await expect(prunePendingActions(pool, { now: NOW, retentionDays: 0 })).rejects.toThrow(
      RangeError,
    );
  });
  it("prunes a forgotten write's tombstone on the write's own schedule (NIC-1902)", async () => {
    const tombstone = (days: number) =>
      pool.query<{ id: string }>(
        `insert into coworker_write_tombstones (id, platform, tool, held_at, expires_at, outcome)
           values (gen_random_uuid(), 'slack', 'linear__save_issue', $1, $1, 'done')
           returning id`,
        [new Date(NOW.getTime() - days * 86_400_000)],
      );
    const old = (await tombstone(31)).rows[0]!.id;
    const recent = (await tombstone(29)).rows[0]!.id;
    expect(await pruneWriteTombstones(pool, { now: NOW, retentionDays: 30, batchSize: 1 })).toBe(1);
    const { rows } = await pool.query<{ id: string }>(
      "select id from coworker_write_tombstones where id = any($1::uuid[])",
      [[old, recent]],
    );
    expect(rows.map((row) => row.id)).toEqual([recent]);
    await expect(pruneWriteTombstones(pool, { now: NOW, retentionDays: 0 })).rejects.toThrow(
      RangeError,
    );
  });

  describe("expiring a deactivated account's held writes (NIC-1970)", () => {
    const bob: Principal = {
      personId: "p-bob",
      chat: { platform: "slack", workspaceId: "T1", userId: "U0BOB" },
    };
    const during = new Date(NOW.getTime() + 60_000);

    async function expiries() {
      const { rows } = await pool.query<{ id: string; state: string; expires_at: Date }>(
        "select id, state, expires_at from coworker_pending_actions",
      );
      return new Map(rows.map((row) => [row.id, `${row.state} ${row.expires_at.toISOString()}`]));
    }

    it("expires the account's pending writes at once, and leaves other people's and decided ones", async () => {
      const store = createPendingActionStore(pool);
      const pending = await heldAction(store, request(randomUUID(), { title: "a" }));
      const other = await heldAction(store, request(randomUUID(), { title: "b" }));
      const approved = await heldAction(store, request(randomUUID(), { title: "c" }));
      const denied = await heldAction(store, request(randomUUID(), { title: "d" }));
      const bobs = await heldAction(store, {
        ...request(randomUUID(), { title: "e" }),
        principal: bob,
        approvers: ["p-bob"],
      });
      // The same user id on another platform is another account.
      const teams = await heldAction(store, {
        ...request(randomUUID(), { title: "f" }),
        principal: { ...ana, chat: { ...ana.chat, platform: "teams" } },
      });
      const decisions = createActionDecisions(pool);
      for (const [action, decision] of [
        [approved, "approved"],
        [denied, "denied"],
      ] as const) {
        const result = await decisions.decide({
          actionId: action.id,
          revision: 1,
          decision,
          by: ana.chat,
          now: during,
        });
        expect(result.kind).toBe("decided");
      }
      const before = await expiries();

      expect(await expireSlackUserActions(pool, "U0ANA", during)).toBe(2);
      const after = await expiries();
      for (const action of [pending, other]) {
        expect(after.get(action.id)).toBe(`pending ${during.toISOString()}`);
      }
      for (const action of [approved, denied, bobs, teams]) {
        expect(after.get(action.id)).toBe(before.get(action.id));
      }

      // A second call, later, changes nothing.
      expect(await expireSlackUserActions(pool, "U0ANA", new Date(during.getTime() + 1000))).toBe(
        0,
      );
      expect(await expiries()).toEqual(after);
      expect(await expireSlackUserActions(pool, "", during)).toBe(0);
      await expect(expireSlackUserActions(pool, "U0ANA", new Date(Number.NaN))).rejects.toThrow(
        RangeError,
      );
    });

    it("refuses a click on an expired write as expired, and approves nothing", async () => {
      const action = await heldAction(
        createPendingActionStore(pool),
        request(randomUUID(), { title: "Fix login" }),
      );
      expect(await expireSlackUserActions(pool, "U0ANA", during)).toBe(1);
      const decisions = createActionDecisions(pool);
      for (const now of [during, new Date(during.getTime() + 1000)]) {
        const result = await decisions.decide({
          actionId: action.id,
          revision: 1,
          decision: "approved",
          by: ana.chat,
          now,
        });
        expect(result.kind).toBe("expired");
      }
      // The card's click answers with the expired card, no buttons.
      const answers: ClickAnswer[] = [];
      const clicked = await handleApprovalClick(
        { actionId: action.id, revision: 1, decision: "approved", by: ana.chat },
        { decisions, now: () => during, respond: async (sent) => void answers.push(sent) },
      );
      expect(clicked.kind).toBe("expired");
      expect(answers.map((sent) => sent.kind)).toEqual(["replace"]);
      expect(JSON.stringify(answers[0])).toContain("Expired");
      const { rows } = await pool.query(
        "select state, decided_by from coworker_pending_actions where id = $1",
        [action.id],
      );
      expect(rows).toEqual([{ state: "pending", decided_by: null }]);
    });
  });

  describe("deciding from a card click (NIC-1891)", () => {
    const by = ana.chat;
    const during = new Date(NOW.getTime() + 60_000);

    async function held() {
      return heldAction(
        createPendingActionStore(pool),
        request(randomUUID(), { title: "Fix login" }),
      );
    }

    it("approves a pending action once, as the asker, and a second click finds it decided", async () => {
      const action = await held();
      const decisions = createActionDecisions(pool);
      const first = await decisions.decide({
        actionId: action.id,
        revision: 1,
        decision: "approved",
        by,
        now: during,
      });
      expect(first.kind).toBe("decided");
      expect(first.kind === "decided" && first.action.state).toBe("approved");
      expect(first.kind === "decided" && first.action.decidedBy).toBe("p-ana");
      const second = await decisions.decide({
        actionId: action.id,
        revision: 1,
        decision: "denied",
        by,
        now: during,
      });
      expect(second.kind).toBe("already-decided");
      expect(second.kind === "already-decided" && second.action.state).toBe("approved");
      expect(second).not.toHaveProperty("failure");
      await pool.query(
        "update coworker_pending_actions set state = 'failed', failure = 'source-failed' where id = $1",
        [action.id],
      );
      expect(
        await decisions.decide({
          actionId: action.id,
          revision: 1,
          decision: "approved",
          by,
          now: during,
        }),
      ).toMatchObject({ kind: "already-decided", failure: "source-failed" });
    });

    it("decides once when two clicks race", async () => {
      const action = await held();
      const decisions = createActionDecisions(pool);
      const results = await Promise.all(
        (["approved", "denied"] as const).map((decision) =>
          decisions.decide({ actionId: action.id, revision: 1, decision, by, now: during }),
        ),
      );
      expect(results.map((result) => result.kind).sort()).toEqual(["already-decided", "decided"]);
    });

    it("refuses a click on an old revision", async () => {
      const action = await held();
      await pool.query("update coworker_pending_actions set revision = 2 where id = $1", [
        action.id,
      ]);
      const result = await createActionDecisions(pool).decide({
        actionId: action.id,
        revision: 1,
        decision: "approved",
        by,
        now: during,
      });
      expect(result.kind).toBe("stale");
      const { rows } = await pool.query(
        "select state from coworker_pending_actions where id = $1",
        [action.id],
      );
      expect(rows[0]?.state).toBe("pending");
    });

    it("refuses a click by someone who may not decide", async () => {
      const action = await held();
      const decisions = createActionDecisions(pool);
      for (const other of [
        { ...by, userId: "U0BOB" },
        { ...by, workspaceId: "T2" },
      ]) {
        const result = await decisions.decide({
          actionId: action.id,
          revision: 1,
          decision: "approved",
          by: other,
          now: during,
        });
        expect(result.kind).toBe("not-approver");
      }
      await pool.query("update coworker_pending_actions set approvers = '{p-bob}' where id = $1", [
        action.id,
      ]);
      const asker = await decisions.decide({
        actionId: action.id,
        revision: 1,
        decision: "approved",
        by,
        now: during,
      });
      expect(asker.kind).toBe("not-approver");
    });

    it("refuses a click after the action expired, and reads an unknown id as not found", async () => {
      const action = await held();
      const decisions = createActionDecisions(pool);
      const late = await decisions.decide({
        actionId: action.id,
        revision: 1,
        decision: "approved",
        by,
        now: new Date(action.expiresAt),
      });
      expect(late.kind).toBe("expired");
      for (const actionId of [randomUUID(), "not-a-uuid"]) {
        const result = await decisions.decide({
          actionId,
          revision: 1,
          decision: "approved",
          by,
          now: during,
        });
        expect(result.kind).toBe("not-found");
      }
    });
  });
});
