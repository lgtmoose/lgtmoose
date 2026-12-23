import { describe, expect, it, vi } from "vitest";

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

  describe("while a slow turn runs (NIC-2137)", () => {
    /** Wakes a worker for a slow turn and a quick one, with one more waiting. */
    function wake(options: { left?: number; failLook?: boolean } = {}) {
      const { leases, log } = queue([["slow", "quick"], ["waited"]]);
      let end = () => {};
      const slow = new Promise<void>((resolve) => (end = resolve));
      let looks = 0;
      const result = wakeWorker({
        leases: {
          ...leases,
          schedule: async () => {
            looks += 1;
            if (looks === 2 && options.failLook) throw new Error("connection terminated");
            return leases.schedule();
          },
        },
        run: async (job) => {
          if (job.messageId === "slow.0") await slow;
          return answered;
        },
        drive: DRIVE,
        // Enough time for the first look; then what the test says.
        remainingMs: () => (looks === 0 ? 60_000 : (options.left ?? 60_000)),
        minRemainingMs: 1000,
      });
      return { log, result, end: () => end() };
    }

    it("starts a turn that waited as soon as another ends", async () => {
      const { log, result, end } = wake();
      await vi.waitFor(() => expect(log).toContain("finish waited"));
      expect(log).not.toContain("finish slow");
      end();
      await expect(result).resolves.toBe("done");
      expect(log.filter((entry) => entry.startsWith("finish"))).toHaveLength(3);
    });

    it("starts none with too little time left", async () => {
      const { log, result, end } = wake({ left: 999 });
      await vi.waitFor(() => expect(log).toContain("finish quick"));
      end();
      await expect(result).resolves.toBe("again");
      expect(log).not.toContain("finish waited");
    });

    it("keeps the running turns when the queue can't be read, and looks again after", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { log, result, end } = wake({ failLook: true });
      await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
      end();
      await expect(result).resolves.toBe("done");
      expect(log).toContain("finish slow");
      expect(log).toContain("finish waited");
      error.mockRestore();
    });
  });

  it("runs the approved writes once, after a drain that starts nothing (NIC-1899)", async () => {
    const { leases, run, log } = queue([["a"]]);
    const actions = async () => {
      log.push("actions");
    };
    await expect(
      wakeWorker({
        leases,
        run,
        drive: DRIVE,
        remainingMs: () => 60_000,
        minRemainingMs: 1000,
        actions,
      }),
    ).resolves.toBe("done");
    expect(log).toEqual(["schedule", "finish a", "schedule", "actions"]);
  });

  it("runs no approved writes when time runs short, so they never take a turn's time", async () => {
    const { leases, run, log } = queue([["a"], ["b"]]);
    let left = 2000;
    await wakeWorker({
      leases,
      run,
      drive: DRIVE,
      remainingMs: () => (left -= 600),
      minRemainingMs: 1000,
      actions: async () => {
        log.push("actions");
      },
    });
    expect(log).not.toContain("actions");
  });

  it("asks to come back when the approved writes fail, and logs it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { leases, run, log } = queue([["a"]]);
    await expect(
      wakeWorker({
        leases,
        run,
        drive: DRIVE,
        remainingMs: () => 60_000,
        minRemainingMs: 1000,
        actions: async () => {
          throw new Error("no database");
        },
      }),
    ).resolves.toBe("again");
    expect(log).toEqual(["schedule", "finish a", "schedule"]);
    expect(error).toHaveBeenCalledWith(
      "coworker: the worker couldn't run the approved writes",
      "Error",
    );
    error.mockRestore();
  });

  it("asks to come back when a turn will be retried", async () => {
    const { leases, run, log } = queue([["a", "b"]], ["b"]);
    await expect(
      wakeWorker({ leases, run, drive: DRIVE, remainingMs: () => 60_000, minRemainingMs: 1000 }),
    ).resolves.toBe("again");
    expect(log.filter((entry) => entry !== "schedule")).toEqual(["finish a", "fail b"]);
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

  it("sends a fresh wake-up when time runs short after a drain, and is done (NIC-1676)", async () => {
    const { leases, run, log } = queue([["a"], ["b"]]);
    const left = [60_000, 500];
    await expect(
      wakeWorker({
        leases,
        run,
        drive: DRIVE,
        remainingMs: () => left.shift() ?? 0,
        minRemainingMs: 1000,
        wakeAgain: async () => {
          log.push("wake");
        },
      }),
    ).resolves.toBe("done");
    expect(log).toEqual(["schedule", "finish a", "wake"]);
  });

  it("still asks to come back for a retry when it sends a fresh wake-up", async () => {
    const { leases, run, log } = queue([["a", "b"], ["c"]], ["b"]);
    const left = [60_000, 500];
    await expect(
      wakeWorker({
        leases,
        run,
        drive: DRIVE,
        remainingMs: () => left.shift() ?? 0,
        minRemainingMs: 1000,
        wakeAgain: async () => {
          log.push("wake");
        },
      }),
    ).resolves.toBe("again");
    expect(log).toEqual(["schedule", "finish a", "fail b", "wake"]);
  });

  it("asks to come back when the fresh wake-up can't be sent", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { leases, run } = queue([["a"], ["b"]]);
    const left = [60_000, 500];
    await expect(
      wakeWorker({
        leases,
        run,
        drive: DRIVE,
        remainingMs: () => left.shift() ?? 0,
        minRemainingMs: 1000,
        wakeAgain: async () => {
          throw new Error("queue down");
        },
      }),
    ).resolves.toBe("again");
    expect(error).toHaveBeenCalledWith(
      "coworker: the worker couldn't send a fresh wake-up",
      expect.any(Error),
    );
    error.mockRestore();
  });

  it("sends no fresh wake-up when it drained nothing, so a short timeout can't loop", async () => {
    const { leases, run, log } = queue([["a"]]);
    await expect(
      wakeWorker({
        leases,
        run,
        drive: DRIVE,
        remainingMs: () => 500,
        minRemainingMs: 1000,
        wakeAgain: async () => {
          log.push("wake");
        },
      }),
    ).resolves.toBe("again");
    expect(log).toEqual([]);
  });

  it.each([
    ["no turn is startable", async () => 0, "done", []],
    ["turns are startable", async () => 2, "done", ["wake"]],
    [
      "startable turns can't be read",
      async () => {
        throw new Error("database down");
      },
      "done",
      ["wake"],
    ],
  ])(
    "when time runs short and %s, sends a fresh wake-up only if one may be needed (NIC-1680)",
    async (_, startableWork, expected, wakes) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const { leases, run, log } = queue([["a"], ["b"]]);
      const left = [60_000, 500];
      const sent: string[] = [];
      await expect(
        wakeWorker({
          leases,
          run,
          drive: DRIVE,
          remainingMs: () => left.shift() ?? 0,
          minRemainingMs: 1000,
          wakeAgain: async () => {
            sent.push("wake");
          },
          startableWork,
        }),
      ).resolves.toBe(expected);
      expect(sent).toEqual(wakes);
      expect(log).toEqual(["schedule", "finish a"]);
      error.mockRestore();
    },
  );

  it("still asks to come back for a retry when no turn is startable", async () => {
    const { leases, run } = queue([["a", "b"], ["c"]], ["b"]);
    const left = [60_000, 500];
    await expect(
      wakeWorker({
        leases,
        run,
        drive: DRIVE,
        remainingMs: () => left.shift() ?? 0,
        minRemainingMs: 1000,
        wakeAgain: async () => {
          throw new Error("not sent when nothing is startable");
        },
        startableWork: async () => 0,
      }),
    ).resolves.toBe("again");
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
