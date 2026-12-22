import { coworkerSchema } from "@lgtmoose/config";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import { createPruneHandler, PRUNE_QUERY_TIMEOUT_MS, type PruneDeps } from "./prune-lambda.js";

const now = new Date("2027-01-04T09:00:00.000Z");

function deps(config: unknown, deleted: number[] = [3, 7, 4, 9, 2, 5, 6, 8]) {
  const statements: { sql: string; before: Date }[] = [];
  let ended = false;
  let poolConfig: pg.PoolConfig | undefined;
  const remaining = [...deleted, 9];
  const all: PruneDeps = {
    env: {
      COWORKER_DATABASE_SECRET_ARN: "arn:db",
      COWORKER_DATABASE_NAME: "coworker",
      COWORKER_CONFIG: JSON.stringify(config),
    },
    readSecret: async () =>
      JSON.stringify({ host: "db", port: 5432, username: "u", password: "p" }),
    makePool: (config) => {
      poolConfig = config;
      return {
        on: () => undefined,
        query: async (sql: string, values: [Date, number]) => {
          statements.push({
            sql: sql.trim().split(/\s+/).slice(0, 3).join(" "),
            before: values[0],
          });
          return { rowCount: remaining.shift() ?? 0 };
        },
        end: async () => {
          ended = true;
        },
      } as unknown as pg.Pool;
    },
    now: () => now,
  };
  return { all, statements, ended: () => ended, poolConfig: () => poolConfig };
}

describe("createPruneHandler", () => {
  it("deletes expired runs, audit rows past the configured retention and old queue rows, then closes its pool", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { all, statements, ended } = deps({ auditRetentionDays: 30 });
    await expect(createPruneHandler(all)()).resolves.toEqual({
      runs: 3,
      auditRows: 7,
      turnQueue: { jobs: 4, keys: 9 },
      spendAskers: 2,
      pendingActions: 5,
      writeTombstones: 6,
      routineRequests: 8,
      followUpOffers: 9,
    });
    expect(statements.map((s) => s.sql)).toEqual([
      "delete from coworker_runs",
      "delete from coworker_tool_audit",
      "delete from coworker_turn_jobs",
      "delete from coworker_turn_job_keys",
      "update coworker_spend set",
      "delete from coworker_pending_actions",
      "delete from coworker_write_tombstones",
      "delete from coworker_routine_requests",
      "delete from coworker_followup_offers",
    ]);
    expect(statements[2]?.before).toEqual(new Date("2026-12-28T09:00:00.000Z"));
    expect(statements[3]?.before).toEqual(new Date("2027-01-02T09:00:00.000Z"));
    expect(statements[0]?.before).toEqual(now);
    // The spend statement steps back 13 months from now itself.
    expect(statements[4]?.before).toEqual(now);
    expect(statements[1]?.before).toEqual(new Date("2026-12-05T09:00:00.000Z"));
    // Held writes go when they expired as long ago as the audit log keeps (NIC-1890).
    expect(statements[5]?.before).toEqual(new Date("2026-12-05T09:00:00.000Z"));
    // And so do the tombstones forget left of them (NIC-1902).
    expect(statements[6]?.before).toEqual(new Date("2026-12-05T09:00:00.000Z"));
    // Webhook request bodies go a day after they arrived (NIC-1980).
    expect(statements[7]?.before).toEqual(new Date("2027-01-03T09:00:00.000Z"));
    expect(ended()).toBe(true);
    log.mockRestore();
  });

  it("gives each batch of deletes a minute, past the default statement limit (NIC-1651)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { all, poolConfig } = deps({});
    await createPruneHandler(all)();
    expect(poolConfig()).toMatchObject({
      statement_timeout: PRUNE_QUERY_TIMEOUT_MS,
      query_timeout: PRUNE_QUERY_TIMEOUT_MS + 1000,
    });
    vi.mocked(console.log).mockRestore();
  });

  it("reads an enabled config, as the stack writes it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const config = coworkerSchema.parse({
      enabled: true,
      model: {
        id: "test-model",
        pricing: {
          inputPerMTok: 4,
          outputPerMTok: 20,
          cacheWritePerMTok: 5,
          cacheReadPerMTok: 0.2,
        },
      },
      sources: [{ name: "github", url: "https://mcp.example.com/mcp" }],
      allowedTools: ["github__get_issue"],
      auditRetentionDays: 90,
    });
    const { all, statements } = deps(config);
    await createPruneHandler(all)();
    expect(statements.find((s) => s.sql.endsWith("coworker_tool_audit"))?.before).toEqual(
      new Date("2026-10-06T09:00:00.000Z"),
    );
    log.mockRestore();
  });

  it("keeps 90 days of audit rows by default (NIC-1696)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { all, statements } = deps({});
    await createPruneHandler(all)();
    expect(statements.find((s) => s.sql.endsWith("coworker_tool_audit"))?.before).toEqual(
      new Date("2026-10-06T09:00:00.000Z"),
    );
    log.mockRestore();
  });

  it("throws, and closes its pool, when a delete fails", async () => {
    const { all } = deps({});
    let ended = false;
    const failing: PruneDeps = {
      ...all,
      makePool: () =>
        ({
          on: () => undefined,
          query: async () => {
            throw new Error("database down");
          },
          end: async () => {
            ended = true;
          },
        }) as unknown as pg.Pool,
    };
    await expect(createPruneHandler(failing)()).rejects.toThrow("database down");
    expect(ended).toBe(true);
  });

  it("throws when its environment is incomplete", async () => {
    const { all } = deps({});
    await expect(
      createPruneHandler({ ...all, env: { COWORKER_DATABASE_NAME: "coworker" } })(),
    ).rejects.toThrow(/must be set/);
  });
});
