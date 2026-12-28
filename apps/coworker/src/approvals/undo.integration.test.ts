import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { ChatAccount, PendingAction, Principal, RunPlace } from "../contracts/index.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { createActionDecisions } from "./decide.js";
import { createActionRuns, type ActionOutcome } from "./runs.js";
import { createPendingActionStore } from "./store.js";
import { summarizeCall } from "./summary.js";
import { createActionUndos, undoSummary, undoToolOf, type UndoRequest } from "./undo.js";

/** Undoing a done write against a real Postgres (NIC-1911). */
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
const WRITE = "linear__add_label";
const UNDO = "linear__remove_label";

it("gives each write its own undo tool (NIC-2547)", () => {
  const people = ["U1"];
  const undoTool = undoToolOf([
    { tool: "linear__close_issue", people, undo: "linear__open_issue" },
    { tool: WRITE, people, undo: UNDO },
    { tool: "linear__save_comment", people },
  ]);
  expect(undoTool(WRITE)).toBe(UNDO);
  expect(undoTool("linear__save_comment")).toBeUndefined();
  expect(undoTool("linear__delete_issue")).toBeUndefined();
});

describe.skipIf(adminUrl === undefined)("undoing a done write on Postgres (NIC-1911)", () => {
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

  /**
   * Holds a call of `tool` in `runId`, approves it, claims it and records `outcome` at NOW, as a
   * worker would. Pass "approved" to leave it approved and unclaimed.
   */
  async function ran(
    outcome: ActionOutcome | "approved" = { state: "done" },
    options: { tool?: string; runId?: string; place?: RunPlace } = {},
  ): Promise<PendingAction> {
    const tool = options.tool ?? WRITE;
    const args = { issue: "ENG-1", label: "bug" };
    const { action } = await createPendingActionStore(pool).hold({
      runId: options.runId ?? randomUUID(),
      principal: ana,
      tool,
      args,
      summary: summarizeCall(tool, args),
      approvers: ["p-ana"],
      createdAt: at(-5),
      expiresAt: at(55),
      ...(options.place === undefined ? {} : { place: options.place }),
    });
    const decided = await createActionDecisions(pool).decide({
      actionId: action.id,
      revision: 1,
      decision: "approved",
      by: ana.chat,
      now: at(-2),
    });
    if (decided.kind !== "decided") throw new Error(decided.kind);
    if (outcome === "approved") return decided.action;
    const runs = createActionRuns(pool);
    const claimed = await runs.claim(at(-1));
    if (claimed?.id !== action.id) throw new Error("not claimed");
    await runs.finish(action.id, outcome, NOW);
    return { ...claimed, state: outcome.state };
  }

  function undo(write: PendingAction, overrides: Partial<UndoRequest> = {}) {
    return createActionUndos(pool).undo({
      actionId: write.id,
      by: ana.chat,
      undoTool: (tool) => (tool === WRITE ? UNDO : undefined),
      undoMinutes: 10,
      now: at(3),
      ...overrides,
    });
  }

  it("stores the undo, approved by the asker, with the write's run and arguments", async () => {
    const write = await ran();

    const result = await undo(write);

    expect(result.kind).toBe("held");
    if (result.kind !== "held") return;
    expect(result.undo).toMatchObject({
      runId: write.runId,
      principal: ana,
      tool: UNDO,
      args: write.args,
      summary: undoSummary(write.summary),
      revision: 1,
      approvers: ["p-ana"],
      state: "approved",
      decidedBy: "p-ana",
      decidedAt: at(3).toISOString(),
    });
    expect(result.undo.id).not.toBe(write.id);
    const { rows } = await pool.query<{ undo_of: string; args_key: string }>(
      "select undo_of, args_key from coworker_pending_actions where id = $1",
      [result.undo.id],
    );
    expect(rows[0]?.undo_of).toBe(write.id);
    expect(rows[0]?.args_key).toBe(JSON.stringify({ issue: "ENG-1", label: "bug" }));
  });

  it("ends the write's owed result: its asker had it, to click Undo (NIC-2624)", async () => {
    const write = await ran();
    expect(await createActionRuns(pool).stalled(at(6))).toBe(true);
    await undo(write, { now: at(6) });
    expect(await createActionRuns(pool).untold(at(6))).toBeUndefined();
  });

  it("has its write's thread, or none when the write has none (NIC-1896)", async () => {
    const place = { channelId: "C1", threadId: "100.0" };
    const write = await ran({ state: "done" }, { place });
    expect(write.place).toEqual(place);
    const result = await undo(write);
    expect(result.kind === "held" && result.undo.place).toEqual(place);

    const bare = await undo(await ran({ state: "done" }, { runId: randomUUID() }));
    expect(bare.kind === "held" && bare.undo).not.toHaveProperty("place");
  });

  it("is run by the next worker's claim, as any approved write", async () => {
    const write = await ran();
    const result = await undo(write);
    if (result.kind !== "held") throw new Error(result.kind);

    const claimed = await createActionRuns(pool).claim(at(4));

    expect(claimed?.id).toBe(result.undo.id);
    expect(claimed?.tool).toBe(UNDO);
  });

  it("stores one undo for a write: a second click, or two racing, get the first", async () => {
    const write = await ran();

    const [one, two] = await Promise.all([undo(write), undo(write)]);
    const three = await undo(write, { now: at(4) });

    const kinds = [one.kind, two.kind].sort();
    expect(kinds).toEqual(["already-held", "held"]);
    const id = undoId(one, two);
    expect(three).toMatchObject({ kind: "already-held", undo: { id } });
    const { rows } = await pool.query<{ count: string }>(
      "select count(*) from coworker_pending_actions where undo_of = $1",
      [write.id],
    );
    expect(rows[0]?.count).toBe("1");
  });

  it("runs again an undo that failed unsent, while the write's time lasts (NIC-2261)", async () => {
    const write = await ran();
    const runs = createActionRuns(pool);
    const undos = createActionUndos(pool);
    const undoTool = (tool: string) => (tool === WRITE ? UNDO : undefined);
    const first = await undo(write);
    if (first.kind !== "held") throw new Error(first.kind);
    await runs.claim(at(4));
    expect(await undos.offer(first.undo.id, undoTool, 10)).toBeUndefined();
    await runs.finish(first.undo.id, { state: "failed", failure: "writes-off" }, at(4));
    expect(await undos.offer(first.undo.id, undoTool, 10)).toEqual({
      writeId: write.id,
      until: at(10),
    });
    expect(await undo(write, { now: at(10) })).toMatchObject({ kind: "too-late" });

    const clicks = await Promise.all([undo(write, { now: at(6) }), undo(write, { now: at(6) })]);
    expect(clicks.map((result) => result.kind).sort()).toEqual(["already-held", "held"]);
    // A late try to record the first run's end leaves the undo approved again alone (NIC-2384).
    const late = () =>
      runs.finish(first.undo.id, { state: "failed", failure: "writes-off" }, at(7), at(4));
    expect(await late()).toBe(false);
    expect((await runs.claim(at(7)))?.id).toBe(first.undo.id);
    expect(await late()).toBe(false);
    // This time it may have been sent, so it never runs again.
    await runs.finish(first.undo.id, { state: "failed", failure: "source-failed" }, at(7));
    expect(await undo(write, { now: at(8) })).toMatchObject({
      kind: "already-held",
      undo: { state: "failed" },
      failure: "source-failed",
    });
    expect(await undos.offer(first.undo.id, undoTool, 10)).toBeUndefined();
    expect(await runs.claim(at(9))).toBeUndefined();
  });

  it("runs again only the failed undo of the write clicked (NIC-2547)", async () => {
    const runs = createActionRuns(pool);
    const failedUndo = async () => {
      const write = await ran();
      const held = await undo(write);
      if (held.kind !== "held") throw new Error(held.kind);
      await runs.claim(at(4));
      await runs.finish(held.undo.id, { state: "failed", failure: "writes-off" }, at(4));
      return { write, undoId: held.undo.id };
    };
    const [clicked, other] = [await failedUndo(), await failedUndo()];
    expect(await undo(clicked.write, { now: at(6) })).toMatchObject({
      kind: "held",
      undo: { id: clicked.undoId },
    });
    const { rows } = await pool.query(
      "select id from coworker_pending_actions where state = 'failed'",
    );
    expect(rows).toEqual([{ id: other.undoId }]);
  });

  it("says on the undo what the write sent (NIC-2262)", async () => {
    const write = await ran();
    const result = await undo(write);
    expect(result.kind === "held" && result.undo.summary.consequences).toEqual(
      expect.arrayContaining(["Sends issue: ENG-1", "Sends label: bug"]),
    );
  });

  it("refuses a click by anyone but the asker", async () => {
    const write = await ran();
    const others: ChatAccount[] = [
      { ...ana.chat, userId: "U0BEN" },
      { ...ana.chat, workspaceId: "T2" },
      { ...ana.chat, platform: "teams" },
    ];

    for (const by of others) {
      expect(await undo(write, { by })).toEqual({ kind: "not-asker" });
    }
    await expectNoUndo(write);
  });

  it("refuses a write that didn't run, or failed", async () => {
    const approved = await ran("approved");
    expect(await undo(approved)).toMatchObject({ kind: "not-undoable" });
    await pool.query("truncate coworker_pending_actions");

    const failed = await ran({ state: "failed", failure: "source-failed" });
    expect(await undo(failed)).toMatchObject({ kind: "not-undoable" });
    await expectNoUndo(failed);
  });

  it("refuses a write whose entry names no undo tool now", async () => {
    const write = await ran();

    expect(await undo(write, { undoTool: () => undefined })).toMatchObject({
      kind: "not-undoable",
      action: { id: write.id },
    });
    await expectNoUndo(write);
  });

  it("refuses to undo an undo", async () => {
    const write = await ran();
    const held = await undo(write);
    if (held.kind !== "held") throw new Error(held.kind);
    const runs = createActionRuns(pool);
    await runs.claim(at(4));
    await runs.finish(held.undo.id, { state: "done" }, at(5));

    const again = await undo(held.undo, {
      undoTool: (tool) => (tool === UNDO ? WRITE : undefined),
      now: at(6),
    });

    expect(again).toMatchObject({ kind: "not-undoable" });
    await expectNoUndo(held.undo);
  });

  it("refuses a write that finished undoMinutes ago or longer", async () => {
    const write = await ran();

    expect(await undo(write, { now: at(10) })).toMatchObject({ kind: "too-late" });
    expect(await undo(write, { undoMinutes: 5, now: at(5) })).toMatchObject({ kind: "too-late" });
    await expectNoUndo(write);
    expect((await undo(write, { undoMinutes: 5, now: new Date(at(5).getTime() - 1) })).kind).toBe(
      "held",
    );
  });

  it("answers not-found for an unknown or malformed id", async () => {
    const write = await ran();

    expect(await undo({ ...write, id: randomUUID() })).toEqual({ kind: "not-found" });
    expect(await undo({ ...write, id: "not-a-uuid" })).toEqual({ kind: "not-found" });
  });

  it("refuses an undoMinutes the config wouldn't allow, and a bad now", async () => {
    const write = await ran();

    for (const undoMinutes of [0, 61, 1.5, Number.NaN]) {
      await expect(undo(write, { undoMinutes })).rejects.toThrow(RangeError);
    }
    await expect(undo(write, { now: new Date(Number.NaN) })).rejects.toThrow(RangeError);
    await expectNoUndo(write);
  });

  it("stores the undo even when the write's run also held a call of the undo tool", async () => {
    const runId = randomUUID();
    const write = await ran({ state: "done" }, { runId });
    const args = { issue: "ENG-1", label: "bug" };
    const store = createPendingActionStore(pool);
    const heldUndoCall = await store.hold({
      runId,
      principal: ana,
      tool: UNDO,
      args,
      summary: summarizeCall(UNDO, args),
      approvers: ["p-ana"],
      createdAt: at(-5),
      expiresAt: at(55),
    });

    const result = await undo(write);

    expect(result.kind).toBe("held");
    // The run's own call is still the one a repeated hold finds.
    const again = await store.hold({
      runId,
      principal: ana,
      tool: UNDO,
      args,
      summary: summarizeCall(UNDO, args),
      approvers: ["p-ana"],
      createdAt: at(-5),
      expiresAt: at(55),
    });
    expect(again).toEqual({ action: heldUndoCall.action, created: false });
  });

  describe("until when a write may be undone (NIC-1912)", () => {
    const undoTool = (tool: string) => (tool === WRITE ? UNDO : undefined);

    it("is undoMinutes after the write finished, the time undo checks", async () => {
      const write = await ran();

      expect(await createActionUndos(pool).offer(write.id, undoTool, 10)).toEqual({
        writeId: write.id,
        until: at(10),
      });
      expect(await createActionUndos(pool).offer(write.id, undoTool, 3)).toEqual({
        writeId: write.id,
        until: at(3),
      });
      // Just before it, the click stores the undo; at it, the click is too late.
      expect((await undo(write, { now: new Date(at(10).getTime() - 1) })).kind).toBe("held");
    });

    it("is undefined for a write undo would refuse", async () => {
      const undos = createActionUndos(pool);
      const approved = await ran("approved");
      expect(await undos.offer(approved.id, undoTool, 10)).toBeUndefined();
      await pool.query("truncate coworker_pending_actions");

      const failed = await ran({ state: "failed", failure: "source-failed" });
      expect(await undos.offer(failed.id, undoTool, 10)).toBeUndefined();
      await pool.query("truncate coworker_pending_actions");

      const write = await ran();
      expect(await undos.offer(write.id, () => undefined, 10)).toBeUndefined();
      expect(await undos.offer(randomUUID(), undoTool, 10)).toBeUndefined();
      expect(await undos.offer("not-a-uuid", undoTool, 10)).toBeUndefined();

      const held = await undo(write);
      if (held.kind !== "held") throw new Error(held.kind);
      const runs = createActionRuns(pool);
      await runs.claim(at(4));
      await runs.finish(held.undo.id, { state: "done" }, at(5));
      // An undo can't be undone, whatever its own tool's entry names.
      expect(await undos.offer(held.undo.id, () => WRITE, 10)).toBeUndefined();
    });

    it("refuses an undoMinutes the config wouldn't allow", async () => {
      const write = await ran();
      await expect(createActionUndos(pool).offer(write.id, undoTool, 0)).rejects.toThrow(
        RangeError,
      );
    });
  });

  async function expectNoUndo(write: PendingAction) {
    const { rows } = await pool.query<{ count: string }>(
      "select count(*) from coworker_pending_actions where undo_of = $1",
      [write.id],
    );
    expect(rows[0]?.count).toBe("0");
  }
});

/** The id of the undo the click that stored it got. */
function undoId(...results: Awaited<ReturnType<ReturnType<typeof createActionUndos>["undo"]>>[]) {
  for (const result of results) if (result.kind === "held") return result.undo.id;
  return "";
}
