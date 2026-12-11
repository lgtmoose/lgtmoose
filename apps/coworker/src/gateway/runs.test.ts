import type pg from "pg";
import { describe, expect, it } from "vitest";

import {
  auditName,
  createAuditLog,
  createRunStore,
  MAX_AUDIT_NAME,
  pruneGatewayRecords,
} from "./runs.js";

describe("createRunStore", () => {
  const ana = {
    personId: "p-ana",
    chat: { platform: "slack", workspaceId: "T1", userId: "U1" },
  } as const;

  it("names no run for an id that isn't a lower-case uuid, without asking the database", async () => {
    const store = createRunStore({} as pg.Pool, { allowedTools: [] });
    for (const id of ["", "run-1", "ABCDEF00-0000-4000-8000-000000000000", "' or 1=1 --"]) {
      expect(await store.get(id)).toBeUndefined();
    }
  });

  it("refuses an expiry that isn't a date", async () => {
    const store = createRunStore({} as pg.Pool, { allowedTools: [] });
    await expect(store.issue(ana, new Date(Number.NaN))).rejects.toThrow(RangeError);
  });
});

describe("auditName", () => {
  it("writes NUL out and cuts long names", () => {
    expect(auditName("get\0issue")).toBe("get\\u0000issue");
    expect(auditName("x".repeat(500))).toHaveLength(MAX_AUDIT_NAME);
    expect(auditName("linear__get_issue")).toBe("linear__get_issue");
  });
});

describe("createAuditLog", () => {
  it("stores the model's names as auditName makes them and caps the byte count", async () => {
    const params: unknown[][] = [];
    const pool = {
      query: async (_sql: string, values: unknown[]) => {
        params.push(values);
        return { rows: [], rowCount: 1 };
      },
    } as unknown as pg.Pool;
    await createAuditLog(pool).record({
      at: "2026-12-11T12:00:00.000Z",
      runId: "r",
      personId: undefined,
      tool: "linear\0x",
      argNames: ["\0", "id"],
      outcome: "ok",
      resultBytes: 3_000_000_000,
    });
    expect(params[0]).toEqual([
      "2026-12-11T12:00:00.000Z",
      "r",
      null,
      "linear\\u0000x",
      ["\\u0000", "id"],
      "ok",
      2_147_483_647,
    ]);
  });
});

describe("pruneGatewayRecords", () => {
  const pool = (rowCounts: number[]) => {
    const queries: { sql: string; params: unknown[] }[] = [];
    return {
      queries,
      pool: {
        query: async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          return { rowCount: rowCounts.shift() ?? 0 };
        },
      } as unknown as pg.Pool,
    };
  };
  const now = new Date("2026-12-11T12:00:00Z");

  it("deletes in batches until a batch is short, runs by expiry and audit rows by retention", async () => {
    const { pool: fake, queries } = pool([2, 1, 2, 2, 0]);
    expect(await pruneGatewayRecords(fake, { now, auditRetentionDays: 30, batchSize: 2 })).toEqual({
      runs: 3,
      auditRows: 4,
    });
    expect(queries.map(({ sql }) => (sql.includes("coworker_runs") ? "runs" : "audit"))).toEqual([
      "runs",
      "runs",
      "audit",
      "audit",
      "audit",
    ]);
    expect(queries[0]?.params).toEqual([now, 2]);
    expect(queries[2]?.params).toEqual([new Date("2026-11-11T12:00:00Z"), 2]);
  });

  it("refuses options that would delete the wrong rows", async () => {
    const { pool: fake, queries } = pool([]);
    for (const options of [
      { now: new Date("nope"), auditRetentionDays: 30 },
      { now, auditRetentionDays: 0 },
      { now, auditRetentionDays: Number.NaN },
      { now, auditRetentionDays: Number.POSITIVE_INFINITY },
      { now, auditRetentionDays: 36_501 },
      { now, auditRetentionDays: 30, batchSize: 0 },
      { now, auditRetentionDays: 30, batchSize: 1.5 },
    ]) {
      await expect(pruneGatewayRecords(fake, options)).rejects.toThrow(RangeError);
    }
    expect(queries).toEqual([]);
  });
});
