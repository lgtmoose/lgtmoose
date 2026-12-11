import { describe, expect, it } from "vitest";

import type { StartedTurn } from "../queue/index.js";
import { wakeWorker, type TurnLeases } from "./index.js";
import type { TurnResult } from "./run.js";

const turn = (id: string): StartedTurn => ({
  id,
  attempt: 1,
  job: {
    version: 1,
    kind: "turn",
    platform: "slack",
    workspaceId: "T1",
    channelId: "C1",
    threadId: "1.0",
    userId: "U1",
    messageId: `${id}.0`,
    receivedAt: "2027-01-04T09:00:00.000Z",
  },
});

const answered: TurnResult = { kind: "answered", status: { kind: "done" }, delivery: "thread" };
const DRIVE = { heartbeatMs: 100, leaseMs: 1000 };

/** A queue that starts the given turns on each `schedule`, one batch per call. */
function queue(batches: string[][], fail: readonly string[] = []) {
  const log: string[] = [];
  const leases: TurnLeases = {
    schedule: async () => {
      log.push("schedule");
      return { started: (batches.shift() ?? []).map(turn) };
    },
    heartbeat: async () => ({ kind: "continue" }),
    finish: async ({ id }) => {
      log.push(`finish ${id}`);
      return true;
    },
    fail: async ({ id }) => {
      log.push(`fail ${id}`);
      return true;
    },
  };
  const run = async (job: StartedTurn["job"]): Promise<TurnResult> => {
    if (fail.some((id) => job.messageId === `${id}.0`)) throw new Error("no post");
    return answered;
  };
  return { leases, run, log };
}

describe("wakeWorker", () => {
  it("drains again after finished turns, until a drain starts nothing", async () => {
    const { leases, run, log } = queue([["a"], ["b"]]);
    await expect(
      wakeWorker({ leases, run, drive: DRIVE, remainingMs: () => 60_000, minRemainingMs: 1000 }),
    ).resolves.toBe("done");
    expect(log).toEqual(["schedule", "finish a", "schedule", "finish b", "schedule"]);
  });

  it("asks to come back when a turn will be retried", async () => {
    const { leases, run, log } = queue([["a", "b"]], ["b"]);
    await expect(
      wakeWorker({ leases, run, drive: DRIVE, remainingMs: () => 60_000, minRemainingMs: 1000 }),
    ).resolves.toBe("again");
    expect(log).toEqual(["schedule", "finish a", "fail b", "schedule"]);
  });

  it("asks to come back when a turn's lease was lost", async () => {
    const { leases, run } = queue([["a"]]);
    leases.finish = async () => false;
    await expect(
      wakeWorker({ leases, run, drive: DRIVE, remainingMs: () => 60_000, minRemainingMs: 1000 }),
    ).resolves.toBe("again");
  });

  it("starts no drain with too little time left, and asks to come back", async () => {
    const { leases, run, log } = queue([["a"], ["b"]]);
    const left = [60_000, 500];
    await expect(
      wakeWorker({
        leases,
        run,
        drive: DRIVE,
        remainingMs: () => left.shift() ?? 0,
        minRemainingMs: 1000,
      }),
    ).resolves.toBe("again");
    expect(log).toEqual(["schedule", "finish a"]);
  });

  it("throws when the queue can't be read", async () => {
    const { leases, run } = queue([]);
    leases.schedule = async () => {
      throw new Error("database down");
    };
    await expect(
      wakeWorker({ leases, run, drive: DRIVE, remainingMs: () => 60_000, minRemainingMs: 1000 }),
    ).rejects.toThrow("database down");
  });
});
