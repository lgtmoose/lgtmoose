import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import { alertPercentsReached, createSpendBudget } from "./spend.js";

describe("alertPercentsReached", () => {
  it("is empty below 75%", () => {
    expect(alertPercentsReached(74.99, 100)).toEqual([]);
  });

  it("reaches 75% at exactly three quarters", () => {
    expect(alertPercentsReached(75, 100)).toEqual([75]);
  });

  it("reaches both at 90% and past the cap", () => {
    expect(alertPercentsReached(90, 100)).toEqual([75, 90]);
    expect(alertPercentsReached(130, 100)).toEqual([75, 90]);
  });
});

describe("createSpendBudget", () => {
  const pool = {} as pg.Pool;

  it("refuses a cap that isn't a positive number", () => {
    for (const capUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createSpendBudget(pool, { capUsd })).toThrow(RangeError);
    }
  });

  it("refuses a negative or non-finite reservation or cost before it reaches the database", async () => {
    const budget = createSpendBudget(pool, { capUsd: 10 });
    const place = { workspaceId: "T1", channelId: "C1" };
    await expect(budget.reserve(place, -1)).rejects.toThrow(RangeError);
    await expect(budget.reserve(place, Number.NaN)).rejects.toThrow(RangeError);
    await expect(budget.settle(1, -0.5)).rejects.toThrow(RangeError);
    await expect(budget.settle(1, Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
  });
});

describe("createSpendBudget's transactions (NIC-1651)", () => {
  function fakePool(
    rollbackFails: boolean,
    lockError = "canceling statement due to statement timeout",
  ) {
    const release = vi.fn();
    const query = vi.fn((sql: string) => {
      if (sql === "rollback") {
        return rollbackFails
          ? Promise.reject(new Error("Query read timeout"))
          : Promise.resolve({});
      }
      if (sql.includes("pg_advisory_xact_lock")) {
        return Promise.reject(new Error(lockError));
      }
      return Promise.resolve({ rows: [] });
    });
    const pool = { connect: () => Promise.resolve({ query, release }) } as unknown as pg.Pool;
    return { pool, query, release };
  }
  const place = { workspaceId: "T1", channelId: "C1" };

  it("destroys a client whose rollback failed, rather than returning it to the pool", async () => {
    const { pool, release } = fakePool(true);
    await expect(createSpendBudget(pool, { capUsd: 10 }).reserve(place, 1)).rejects.toThrow(
      "statement timeout",
    );
    expect(release).toHaveBeenCalledOnce();
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it("destroys the client without waiting on a rollback after a client-side read timeout", async () => {
    const { pool, query, release } = fakePool(false, "Query read timeout");
    await expect(createSpendBudget(pool, { capUsd: 10 }).reserve(place, 1)).rejects.toThrow(
      "Query read timeout",
    );
    expect(query).not.toHaveBeenCalledWith("rollback");
    expect(release.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it("returns a client to the pool when its rollback worked", async () => {
    const { pool, release } = fakePool(false);
    await expect(createSpendBudget(pool, { capUsd: 10 }).reserve(place, 1)).rejects.toThrow(
      "statement timeout",
    );
    expect(release).toHaveBeenCalledWith(undefined);
  });
});

describe("createSpendBudget's report (NIC-1644)", () => {
  it("reads the whole report in one query, so a cold pool opens one connection", async () => {
    const query = vi.fn(() =>
      Promise.resolve({
        rows: [
          {
            period: "2026-12",
            as_of: new Date("2026-12-12T12:00:00Z"),
            settled: 1.5,
            open: null,
            turns: "3",
            channels: [{ workspace_id: "T1", channel_id: "C1", cost_usd: 1.5 }],
            people: [],
          },
        ],
      }),
    );
    const pool = { query } as unknown as pg.Pool;
    const report = await createSpendBudget(pool, { capUsd: 10 }).report(5);
    expect(query).toHaveBeenCalledOnce();
    expect(report).toMatchObject({
      settledUsd: 1.5,
      openUsd: 0,
      turns: 3,
      topChannels: [{ workspaceId: "T1", channelId: "C1", costUsd: 1.5 }],
      dmUsd: 0,
      topPeople: [],
    });
  });
});
