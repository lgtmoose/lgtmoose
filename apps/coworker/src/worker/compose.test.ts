import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { composeWorker, type WorkerSettings } from "./index.js";

const settings: WorkerSettings = {
  slack: {
    botToken: "xoxb-test",
    botUserId: "UBOT",
    timeoutMs: 5000,
    usersMaxAgeMs: 60_000,
    maxThreadMessages: 20,
    maxMessageChars: 4000,
  },
  model: {
    provider: { kind: "anthropic", apiKey: "test" },
    settings: { model: "test-model", maxTokens: 1000, effort: "low" },
    pricing: { inputPerMTok: 4, outputPerMTok: 20, cacheWritePerMTok: 5, cacheReadPerMTok: 0.2 },
  },
  sources: [],
  allowedTools: [],
  linkHosts: [],
  monthlyCapUsd: 100,
  system: "You are the coworker.",
  caps: { maxToolCalls: 5, maxTokens: 50_000, maxMs: 30_000, maxCostUsd: 1 },
  maxToolResultChars: 10_000,
  previewIntervalMs: 1000,
  previewSettleMs: 100,
  queue: { leaseSeconds: 60, maxAttempts: 2, retryAfterSeconds: 1, maxRunningPerWorkspace: 2 },
  heartbeatMs: 5000,
};

describe("composeWorker", () => {
  // A pool connects only when queried; nothing here queries it.
  const pool = new pg.Pool();
  afterAll(() => pool.end());

  it("counts the worker's lease from the queue's", () => {
    expect(composeWorker(pool, settings).drive).toEqual({ heartbeatMs: 5000, leaseMs: 60_000 });
  });

  it("refuses a turn cost cap above the monthly cap, which would refuse every turn", () => {
    expect(() =>
      composeWorker(pool, { ...settings, caps: { ...settings.caps, maxCostUsd: 101 } }),
    ).toThrow(RangeError);
  });

  it("refuses a heartbeat that isn't under a third of the queue's lease", () => {
    expect(() => composeWorker(pool, { ...settings, heartbeatMs: 20_000 })).toThrow(RangeError);
    expect(() => composeWorker(pool, { ...settings, heartbeatMs: 0 })).toThrow(RangeError);
  });
});
