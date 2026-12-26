import pg from "pg";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import type { SlackCall } from "../chat/slack/index.js";

import { CHANNEL_SHARED_REASON, CREATOR_REFUSED_REASON } from "../routines/index.js";
import {
  composeWorker,
  countsAsFailed,
  countsAsReply,
  pauseRefusedRoutine,
  workerUsers,
  type WorkerSettings,
} from "./index.js";

const settings: WorkerSettings = {
  slack: {
    botToken: "xoxb-test",
    botUserId: "UBOT",
    timeoutMs: 5000,
    usersMaxAgeMs: 60_000,
    maxThreadMessages: 20,
    maxMessageChars: 4000,
    maxQuestionChars: 20_000,
  },
  model: {
    provider: { kind: "anthropic", apiKey: "test" },
    settings: { model: "test-model", maxTokens: 1000, effort: "low" },
    pricing: { inputPerMTok: 4, outputPerMTok: 20, cacheWritePerMTok: 5, cacheReadPerMTok: 0.2 },
  },
  sources: [],
  personalSources: [],
  grantKey: undefined,
  allowedTools: [],
  writes: { allow: [], approvalMinutes: 60, undoMinutes: 10, perPersonPerSourcePerHour: 30 },
  linkHosts: [],
  monthlyCapUsd: 100,
  auditRetentionDays: 90,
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

  it("gives the turn the settings' system prompt (NIC-1717)", () => {
    expect(composeWorker(pool, settings).turnDeps.system).toBe(settings.system);
  });

  describe("the Slack users cache (NIC-1717)", () => {
    afterEach(() => vi.useRealTimers());

    it("keeps a person for the settings' usersMaxAgeMs, then reads them again", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      let reads = 0;
      const slackCall = (async () => {
        reads++;
        return { ok: true, user: { id: "U1", team_id: "T1", profile: {} } };
      }) as SlackCall;
      // An age the worker's own settings don't use, so a literal in compose can't pass.
      const s = { ...settings, slack: { ...settings.slack, usersMaxAgeMs: 45_000 } };
      const { identity } = composeWorker(pool, s, { slackCall }).turnDeps;
      const account = { platform: "slack", workspaceId: "T1", userId: "U1" } as const;

      await identity.profile(account);
      vi.advanceTimersByTime(s.slack.usersMaxAgeMs - 1);
      await identity.profile(account);
      expect(reads).toBe(1);
      vi.advanceTimersByTime(1);
      await identity.profile(account);
      expect(reads).toBe(2);
    });

    it("serves the next wake-up what an earlier one read (NIC-2438)", async () => {
      let reads = 0;
      const slackCall = (async () => {
        reads++;
        return { ok: true, user: { id: "U1", team_id: "T1", profile: {} } };
      }) as SlackCall;
      const users = workerUsers(settings, slackCall);
      const account = { platform: "slack", workspaceId: "T1", userId: "U1" } as const;
      const wake = () => composeWorker(pool, settings, { slackCall, users }).turnDeps.identity;
      await wake().profile(account);
      await wake().profile(account);
      expect(reads).toBe(1);
    });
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

  it("tells each turn the custom sources the asker can't read (NIC-1871)", async () => {
    expect(composeWorker(pool, settings).turnDeps.unconnected).toBeUndefined();
    const custom = {
      ...settings,
      personalSources: [
        { name: "crm", url: new URL("https://crm.example.test/mcp") },
        { name: "wiki", url: new URL("https://wiki.example.test/mcp") },
        // No allowed tool, so connecting it wouldn't help (NIC-2425).
        { name: "acme", url: new URL("https://acme.example.test/mcp") },
      ],
      allowedTools: ["crm__find", "wiki__search"],
      grantKey: Buffer.alloc(32, 1),
    };
    const unconnected = composeWorker(pool, custom).turnDeps.unconnected;
    // An id that isn't a person's reads nothing from the database, and has no grants.
    const nobody = {
      personId: "not-a-person",
      chat: { platform: "slack", workspaceId: "T1", userId: "U1" },
    } as const;
    await expect(unconnected?.(nobody)).resolves.toEqual(["crm", "wiki"]);
    expect(() => composeWorker(pool, { ...custom, grantKey: undefined })).toThrow(RangeError);
  });
});

describe("countsAsReply (NIC-1669)", () => {
  const answered = (status: string, delivery = "thread") =>
    countsAsReply({ kind: "answered", status: { kind: status }, delivery } as Parameters<
      typeof countsAsReply
    >[0]);

  it("counts a model answer, whole or capped, in the thread or by DM", () => {
    expect(answered("done")).toBe(true);
    expect(answered("capped")).toBe(true);
    expect(answered("done", "dm")).toBe(true);
  });

  it("doesn't count failures, refusals, interruptions or turns that answered nothing", () => {
    expect(answered("failed")).toBe(false);
    expect(answered("refused")).toBe(false);
    expect(answered("interrupted")).toBe(false);
    expect(answered("done", "refused")).toBe(false);
    expect(countsAsReply({ kind: "paused" })).toBe(false);
    expect(countsAsReply({ kind: "over-budget" })).toBe(false);
    expect(countsAsReply({ kind: "failed", stage: "deliver" })).toBe(false);
  });
});

describe("countsAsFailed (NIC-2513)", () => {
  const answered = (status: string) =>
    countsAsFailed({
      kind: "answered",
      status: { kind: status },
      delivery: "thread",
    } as Parameters<typeof countsAsFailed>[0]);

  it("counts a failed model call, and a failure around it", () => {
    expect(answered("failed")).toBe(true);
    expect(countsAsFailed({ kind: "failed", stage: "admission" })).toBe(true);
  });

  it("doesn't count answers, refusals, interruptions or a try that gave up", () => {
    for (const status of ["done", "capped", "refused", "interrupted"]) {
      expect(answered(status)).toBe(false);
    }
    expect(countsAsFailed({ kind: "paused" })).toBe(false);
    expect(countsAsFailed({ kind: "over-budget" })).toBe(false);
    expect(countsAsFailed({ kind: "gave-up", told: true })).toBe(false);
  });
});

describe("pauseRefusedRoutine (NIC-1962)", () => {
  const chat = {
    version: 1 as const,
    messageId: "900.1",
    platform: "slack" as const,
    workspaceId: "T1",
    channelId: "C1",
    threadId: "900.1",
    userId: "U-gone",
    receivedAt: "2027-01-04T08:00:20.000Z",
  };
  const routine = { ...chat, kind: "routine" as const, routineId: "7" };

  function store(fail = false) {
    const paused: [number, string][] = [];
    return {
      paused,
      pause: async (id: number, reason: string) => {
        if (fail) throw new Error("connection terminated");
        paused.push([id, reason]);
        return true;
      },
    };
  }

  it("pauses the routine whose run refused its creator as an asker", async () => {
    const s = store();
    await pauseRefusedRoutine(routine, { kind: "refused-asker", reason: "not-mapped" }, s);
    expect(s.paused).toEqual([[7, CREATOR_REFUSED_REASON]]);
  });

  it.each(["guest", "other-workspace"] as const)(
    "pauses the routine whose creator isn't admitted: %s (NIC-2168)",
    async (reason) => {
      const s = store();
      await pauseRefusedRoutine(routine, { kind: "refused-admission", reason }, s);
      expect(s.paused).toEqual([[7, CREATOR_REFUSED_REASON]]);
    },
  );

  it("pauses the routine whose channel is shared with another workspace (NIC-2348)", async () => {
    const s = store();
    await pauseRefusedRoutine(routine, { kind: "refused-admission", reason: "shared-channel" }, s);
    expect(s.paused).toEqual([[7, CHANNEL_SHARED_REASON]]);
  });

  it("leaves a person's turn, and a routine run with any other result, alone", async () => {
    const s = store();
    await pauseRefusedRoutine(
      { ...chat, kind: "turn" },
      { kind: "refused-asker", reason: "not-mapped" },
      s,
    );
    await pauseRefusedRoutine(routine, { kind: "over-budget" }, s);
    await pauseRefusedRoutine(routine, { kind: "paused" }, s);
    for (const reason of ["channel-off", "paused-channel"] as const) {
      await pauseRefusedRoutine(routine, { kind: "refused-admission", reason }, s);
    }
    await pauseRefusedRoutine(
      { ...chat, kind: "turn" },
      { kind: "refused-admission", reason: "guest" },
      s,
    );
    expect(s.paused).toEqual([]);
  });

  it("logs, and doesn't throw, when the pause fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      pauseRefusedRoutine(routine, { kind: "refused-asker", reason: "not-mapped" }, store(true)),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
