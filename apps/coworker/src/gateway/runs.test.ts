import type pg from "pg";
import { describe, expect, it } from "vitest";

import { auditName, createAuditLog, createRunStore, MAX_AUDIT_NAME } from "./runs.js";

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
