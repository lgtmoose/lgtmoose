import type pg from "pg";
import { describe, expect, it } from "vitest";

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
