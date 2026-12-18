import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Principal, ToolDescriptor } from "../contracts/index.js";
import { runMigrations } from "../queue/index.js";
import { createGateway, type ToolSource } from "./gateway.js";
import { createAuditLog, createRunStore, pruneGatewayRecords } from "./runs.js";
import { dropTestDatabase } from "../testing/database.js";

/** Runs the gateway's run store and audit log against a real Postgres, as the queue's test does. */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const ana: Principal = {
  personId: "p-ana",
  chat: { platform: "slack", workspaceId: "T1", userId: "U-ana" },
};
const tool = (name: string): ToolDescriptor => ({
  name,
  description: name,
  inputSchema: { type: "object" },
  readOnly: true,
});
const linear: ToolSource = {
  name: "linear",
  listTools: async () => [tool("get_issue"), tool("list_teams")],
  call: async () => ({ title: "Fix login" }),
  label: () => [],
};

describe.skipIf(adminUrl === undefined)("the gateway's runs on Postgres", () => {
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
    await pool.query("truncate coworker_runs, coworker_tool_audit");
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("reads back the run it issued, exactly", async () => {
    const runs = createRunStore(pool, { allowedTools: ["linear__get_issue", "github__get_pr"] });
    const token = await runs.issue(ana, new Date("2030-01-02T03:04:05.678Z"));
    expect(token.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(token.expiresAt).toBe("2030-01-02T03:04:05.678Z");
    expect(await runs.get(token.runId)).toEqual(token);
    expect(await runs.get("00000000-0000-4000-8000-000000000000")).toBeUndefined();
  });

  it("keeps the thread a run was asked in, and reads a run without one as having none (NIC-1896)", async () => {
    const runs = createRunStore(pool, { allowedTools: ["linear__get_issue"] });
    const place = { channelId: "C1", threadId: "100.0" };
    const token = await runs.issue(ana, new Date("2030-01-02T03:04:05.678Z"), place);
    expect(token.place).toEqual(place);
    expect(await runs.get(token.runId)).toEqual(token);
    const without = await runs.issue(ana, new Date("2030-01-02T03:04:05.678Z"));
    expect(without).not.toHaveProperty("place");
    expect(await runs.get(without.runId)).toEqual(without);
    await expect(
      runs.issue(ana, new Date("2030-01-02T03:04:05.678Z"), { channelId: "", threadId: "1.0" }),
    ).rejects.toThrow(RangeError);
  });

  it("lets the gateway call with an issued token and refuse a changed or expired one", async () => {
    const runs = createRunStore(pool, { allowedTools: ["linear__get_issue"] });
    const gateway = createGateway({
      sources: [linear],
      runs,
      audit: createAuditLog(pool),
      excluded: [],
    });
    const token = await runs.issue(ana, new Date(Date.now() + 60_000));
    const call = { name: "linear__get_issue", args: { id: "NIC-1" } };

    expect((await gateway.listTools(token)).map((t) => t.name)).toEqual(["linear__get_issue"]);
    expect((await gateway.call(token, call)).ok).toBe(true);
    const widened = { ...token, allowedTools: ["linear__get_issue", "linear__list_teams"] };
    expect(await gateway.call(widened, { name: "linear__list_teams", args: {} })).toMatchObject({
      ok: false,
      error: { code: "token-invalid" },
    });
    const someoneElse = { ...token, principal: { ...ana, personId: "p-ben" } };
    expect(await gateway.call(someoneElse, call)).toMatchObject({ ok: false });
    const expired = await runs.issue(ana, new Date(Date.now() - 1000));
    expect(await gateway.call(expired, call)).toMatchObject({
      ok: false,
      error: { code: "token-invalid" },
    });
  });

  it("audits each call with argument names but not their values", async () => {
    const runs = createRunStore(pool, { allowedTools: ["linear__get_issue"] });
    const gateway = createGateway({
      sources: [linear],
      runs,
      audit: createAuditLog(pool),
      excluded: [],
    });
    const token = await runs.issue(ana, new Date(Date.now() + 60_000));
    await gateway.call(token, { name: "linear__get_issue", args: { id: "secret-value" } });
    await gateway.call(token, { name: "linear__list_teams", args: {} });

    const rows = await pool.query(
      "select run_id, person_id, tool, arg_names, outcome, result_bytes from coworker_tool_audit order by id",
    );
    expect(rows.rows).toEqual([
      {
        run_id: token.runId,
        person_id: "p-ana",
        tool: "linear__get_issue",
        arg_names: ["id"],
        outcome: "ok",
        result_bytes: 21,
      },
      {
        run_id: token.runId,
        person_id: "p-ana",
        tool: "linear__list_teams",
        arg_names: [],
        outcome: "tool-not-allowed",
        result_bytes: null,
      },
    ]);
    expect(JSON.stringify(rows.rows)).not.toContain("secret-value");
  });

  it("answers and audits a call whose names hold NUL", async () => {
    const runs = createRunStore(pool, { allowedTools: ["linear__get_issue"] });
    const gateway = createGateway({
      sources: [linear],
      runs,
      audit: createAuditLog(pool),
      excluded: [],
    });
    const token = await runs.issue(ana, new Date(Date.now() + 60_000));
    const ok = await gateway.call(token, { name: "linear__get_issue", args: { "\0": 1 } });
    const refused = await gateway.call(token, { name: "linear\0", args: {} });
    expect(ok.ok).toBe(true);
    expect(refused).toMatchObject({ ok: false, error: { code: "tool-not-allowed" } });
    const rows = await pool.query("select tool, arg_names from coworker_tool_audit order by id");
    expect(rows.rows).toEqual([
      { tool: "linear__get_issue", arg_names: ["\\u0000"] },
      { tool: "linear\\u0000", arg_names: [] },
    ]);
  });

  it("prunes expired runs and audit rows past retention, keeping the rest", async () => {
    const runs = createRunStore(pool, { allowedTools: [] });
    const now = new Date("2026-12-11T12:00:00Z");
    const expired = await runs.issue(ana, new Date("2026-12-11T11:59:59Z"));
    const live = await runs.issue(ana, new Date("2026-12-11T12:05:00Z"));
    const audit = createAuditLog(pool);
    for (const at of ["2026-11-01T00:00:00Z", "2026-11-11T11:59:59Z", "2026-11-11T12:00:01Z"]) {
      await audit.record({
        at,
        runId: live.runId,
        personId: "p-ana",
        tool: "t",
        argNames: [],
        outcome: "ok",
      });
    }
    expect(await pruneGatewayRecords(pool, { now, auditRetentionDays: 30, batchSize: 1 })).toEqual({
      runs: 1,
      auditRows: 2,
    });
    expect(await runs.get(expired.runId)).toBeUndefined();
    expect(await runs.get(live.runId)).toBeDefined();
    const left = await pool.query<{ at: Date }>("select at from coworker_tool_audit");
    expect(left.rows.map((row) => row.at.toISOString())).toEqual(["2026-11-11T12:00:01.000Z"]);
  });
});
