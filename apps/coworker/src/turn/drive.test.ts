import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SlackApiError } from "../chat/slack/index.js";
import type { Heartbeat, StartedTurn } from "../queue/index.js";
import { drainTurns, driveTurn, LeaseGivenUp, type TurnLeases } from "./index.js";
import { HEARTBEAT_RETRY_MS } from "./drive.js";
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

const OPTS = { heartbeatMs: 100, leaseMs: 1000, leasedAt: 0, now: () => Date.now() };

const answered: TurnResult = { kind: "answered", status: { kind: "done" }, delivery: "thread" };

function leases(beats: Array<Heartbeat | Error | "hang"> = []) {
  const log: string[] = [];
  const fake: TurnLeases = {
    schedule: async () => ({ started: [turn("a"), turn("b")] }),
    heartbeat: async ({ id }) => {
      log.push(`beat ${id}`);
      const next = beats.shift() ?? { kind: "continue" };
      if (next === "hang") return new Promise<Heartbeat>(() => undefined);
      if (next instanceof Error) throw next;
      return next;
    },
    finish: async ({ id, attempt }) => {
      log.push(`finish ${id}#${attempt}`);
      return true;
    },
    fail: async ({ id, attempt }, _told, final) => {
      log.push(`fail ${id}#${attempt}${final === true ? " for good" : ""}`);
      return true;
    },
  };
  return { fake, log };
}

/**
 * A run that waits until it is aborted, or until `release` is called. Like `runChatTurn`, it
 * returns `gave-up` when aborted because the lease was given up, and `interrupted` otherwise.
 */
function waitingRun() {
  let release!: () => void;
  const seen: { signal?: AbortSignal } = {};
  const run = (_job: unknown, signal: AbortSignal) =>
    new Promise<TurnResult>((resolve) => {
      seen.signal = signal;
      release = () => resolve(answered);
      signal.addEventListener("abort", () =>
        resolve(
          signal.reason instanceof LeaseGivenUp
            ? { kind: "gave-up", told: true }
            : { kind: "answered", status: { kind: "interrupted" }, delivery: "thread" },
        ),
      );
    });
  return { run, seen, release: () => release() };
}

describe("driveTurn", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it("heartbeats while the turn runs, then finishes it", async () => {
    const { fake, log } = leases();
    const { run, release } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, OPTS);

    await vi.advanceTimersByTimeAsync(250);
    release();
    await expect(outcome).resolves.toBe("finished");
    expect(log).toEqual(["beat a", "beat a", "finish a#1"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(log).toHaveLength(3);
  });

  it("logs why a run threw, and which attempt it was (NIC-2226)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { fake } = leases();
    const run = async () => {
      throw new SlackApiError("chat.postMessage", "restricted_action");
    };
    await expect(driveTurn(turn("a"), fake, run, OPTS)).resolves.toBe("retry");
    expect(logged.mock.calls).toEqual([
      [
        "coworker: a turn stopped before it posted its working message",
        {
          attempt: 1,
          error: "SlackApiError",
          method: "chat.postMessage",
          code: "restricted_action",
        },
      ],
    ]);
    logged.mockRestore();
  });

  it("aborts the run when the turn is stopped, then finishes it", async () => {
    const { fake, log } = leases([
      { kind: "continue" },
      { kind: "interrupted", reason: "stop-pressed" },
    ]);
    const { run, seen } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, OPTS);

    await vi.advanceTimersByTimeAsync(200);
    await expect(outcome).resolves.toBe("finished");
    expect(seen.signal?.aborted).toBe(true);
    expect(seen.signal?.reason).not.toBeInstanceOf(LeaseGivenUp);
    expect(log).toEqual(["beat a", "beat a", "finish a#1"]);
  });

  it("aborts the run when the lease is lost, and tells the queue nothing", async () => {
    const { fake, log } = leases([{ kind: "lost" }]);
    const { run, seen } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, OPTS);

    await vi.advanceTimersByTimeAsync(100);
    await expect(outcome).resolves.toBe("lost");
    expect(seen.signal?.reason).toBeInstanceOf(LeaseGivenUp);
    expect(log).toEqual(["beat a"]);
  });

  it("keeps going when a heartbeat fails", async () => {
    const { fake, log } = leases([new Error("db down"), { kind: "continue" }]);
    const { run, seen, release } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, OPTS);

    await vi.advanceTimersByTimeAsync(200);
    expect(seen.signal?.aborted).toBe(false);
    release();
    await expect(outcome).resolves.toBe("finished");
    expect(log).toEqual(["beat a", "beat a", "finish a#1"]);
  });

  it("sends a failed heartbeat again soon, so one failure doesn't end the turn (NIC-2250)", async () => {
    // The worker's own settings: a heartbeat every 15 s, a 60 s lease.
    const { fake, log } = leases([{ kind: "continue" }, new Error("connection reset")]);
    const { run, seen, release } = waitingRun();
    const options = { ...OPTS, heartbeatMs: 15_000, leaseMs: 60_000 };
    const outcome = driveTurn(turn("a"), fake, run, options);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(log).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_RETRY_MS);
    expect(log).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.signal?.aborted).toBe(false);
    release();
    await expect(outcome).resolves.toBe("finished");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up a heartbeat early when heartbeats keep failing, and lets the queue decide", async () => {
    const { fake, log } = leases(Array.from({ length: 20 }, () => new Error("db down")));
    const { run, seen } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, OPTS);

    // The lease, from 0, runs out at 1000; the tick at 900 would be too close, so give up at 800.
    await vi.advanceTimersByTimeAsync(700);
    expect(seen.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    // The run is told the lease was given up, so it posts no reply of its own.
    expect(seen.signal?.reason).toBeInstanceOf(LeaseGivenUp);
    // The queue still holds the lease in this fake, so the run that gave up is retried: it posted
    // no answer, so finishing it would leave the asker with only the notice (NIC-1686).
    await expect(outcome).resolves.toBe("retry");
    expect(log.at(-1)).toBe("fail a#1");
  });

  it("reports lost when it gave up and the queue agrees the lease is gone", async () => {
    const { fake } = leases(Array.from({ length: 20 }, () => new Error("db down")));
    const { run } = waitingRun();
    const outcome = driveTurn(turn("a"), { ...fake, fail: async () => false }, run, OPTS);

    await vi.advanceTimersByTimeAsync(800);
    await expect(outcome).resolves.toBe("lost");
  });

  it("gives up when a heartbeat hangs", async () => {
    const { fake, log } = leases([{ kind: "continue" }, "hang"]);
    const { run, seen } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, OPTS);

    // The first beat, sent at 100, extends the lease until 1100: give up at 900.
    await vi.advanceTimersByTimeAsync(800);
    expect(seen.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(seen.signal?.aborted).toBe(true);
    await expect(outcome).resolves.toBe("retry");
    expect(log).toEqual(["beat a", "beat a", "fail a#1"]);
  });

  it("finishes a run that returned an answer after the lease was given up", async () => {
    const { fake, log } = leases(Array.from({ length: 20 }, () => new Error("db down")));
    // A run that has already posted its answer returns it, even when the lease was given up.
    const run = async (_job: unknown, signal: AbortSignal) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      return answered;
    };
    const outcome = driveTurn(turn("a"), fake, run, OPTS);

    await vi.advanceTimersByTimeAsync(800);
    await expect(outcome).resolves.toBe("finished");
    expect(log.at(-1)).toBe("finish a#1");
  });

  it("counts the lease from before the turn was started", async () => {
    const { fake } = leases(Array.from({ length: 20 }, () => new Error("db down")));
    const { run, seen } = waitingRun();
    vi.setSystemTime(500);
    const outcome = driveTurn(turn("a"), fake, run, { ...OPTS, leasedAt: 0 });

    await vi.advanceTimersByTimeAsync(200);
    expect(seen.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(seen.signal?.aborted).toBe(true);
    await outcome;
  });

  it("retries a turn that threw after it gave up on the lease, since it wasn't stopped", async () => {
    const { fake, log } = leases(Array.from({ length: 20 }, () => new Error("db down")));
    const outcome = driveTurn(
      turn("a"),
      fake,
      (_job, signal) =>
        new Promise<TurnResult>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("post failed")));
        }),
      OPTS,
    );

    await vi.advanceTimersByTimeAsync(800);
    await expect(outcome).resolves.toBe("retry");
    expect(log.at(-1)).toBe("fail a#1");
  });

  it("refuses a heartbeat that isn't well under the lease", async () => {
    const { fake } = leases();
    await expect(
      driveTurn(turn("a"), fake, async () => answered, { ...OPTS, heartbeatMs: 400 }),
    ).rejects.toThrow(RangeError);
    await expect(
      drainTurns(
        fake,
        async () => answered,
        { heartbeatMs: 0, leaseMs: 1000 },
        async () => undefined,
      ),
    ).rejects.toThrow(RangeError);
  });

  it("gives a turn that couldn't say it failed back to the queue, stopped or not (NIC-2598)", async () => {
    const failed = { kind: "failed", stage: "deliver" } as const;
    for (const [untold, acted, stopped, outcome, last] of [
      [true, undefined, false, "retry", "fail a#1"],
      [undefined, undefined, false, "finished", "finish a#1"],
      [true, undefined, true, "finished", "fail a#1"],
      // It called a write, so it doesn't run again (NIC-2599).
      [true, true, false, "finished", "fail a#1 for good"],
    ] as const) {
      const { fake, log } = leases([{ kind: "interrupted", reason: "stop-pressed" }]);
      const run = (_job: unknown, signal: AbortSignal) =>
        new Promise<TurnResult>((resolve) => {
          const end = () =>
            resolve({ ...failed, ...(untold ? { untold } : {}), ...(acted ? { acted } : {}) });
          if (stopped) signal.addEventListener("abort", end);
          else end();
        });
      const driven = driveTurn(turn("a"), fake, run, OPTS);
      await vi.advanceTimersByTimeAsync(OPTS.heartbeatMs);
      await expect(driven).resolves.toBe(outcome);
      expect(log.at(-1)).toBe(last);
    }
  });

  it("tells the queue again that a turn that called a write may not run again (NIC-2599)", async () => {
    const { fake, log } = leases();
    let tries = 0;
    const fail: TurnLeases["fail"] = async (...args) => {
      tries += 1;
      if (tries < 3) throw new Error("the database is restarting");
      return fake.fail(...args);
    };
    const failed = { kind: "failed", stage: "deliver", untold: true, acted: true } as const;
    const outcome = driveTurn(turn("a"), { ...fake, fail }, async () => failed, {
      ...OPTS,
      leaseMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(3000);
    await expect(outcome).resolves.toBe("finished");
    expect([tries, log]).toEqual([3, ["fail a#1 for good"]]);
  });

  it("reports lost when the queue no longer lets it fail the turn", async () => {
    const { fake } = leases();
    await expect(
      driveTurn(
        turn("a"),
        { ...fake, fail: async () => false },
        async () => Promise.reject(new Error("post failed")),
        OPTS,
      ),
    ).resolves.toBe("lost");
  });

  it("leaves a turn that was stopped and then threw to the queue, which doesn't retry it", async () => {
    const { fake, log } = leases([{ kind: "interrupted", reason: "stop-pressed" }]);
    const outcome = driveTurn(
      turn("a"),
      fake,
      (_job, signal) =>
        new Promise<TurnResult>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("post failed")));
        }),
      OPTS,
    );

    await vi.advanceTimersByTimeAsync(100);
    await expect(outcome).resolves.toBe("finished");
    expect(log).toEqual(["beat a", "fail a#1"]);
  });

  it("retries a run that threw", async () => {
    const { fake, log } = leases();
    const outcome = driveTurn(
      turn("a"),
      fake,
      async () => Promise.reject(new Error("post failed")),
      OPTS,
    );

    await expect(outcome).resolves.toBe("retry");
    expect(log).toEqual(["fail a#1"]);
  });

  it("finishes a run that returned a failure, so it doesn't answer twice", async () => {
    const { fake, log } = leases();
    const outcome = driveTurn(
      turn("a"),
      fake,
      async () => ({ kind: "failed", stage: "run" }) satisfies TurnResult,
      OPTS,
    );

    await expect(outcome).resolves.toBe("finished");
    expect(log).toEqual(["finish a#1"]);
  });

  it.each([
    ["finishes when one try fails", 1, 10_000, "finished", 2],
    ["is lost once three tries fail", 5, 10_000, "lost", 3],
    ["doesn't try again when the lease would be over", 1, 1000, "lost", 1],
  ])("%s (NIC-2185)", async (_, failures, leaseMs, expected, tries) => {
    const { fake } = leases();
    let calls = 0;
    const outcome = driveTurn(
      turn("a"),
      {
        ...fake,
        finish: async () => {
          calls += 1;
          if (calls <= failures) throw new Error("db down");
          return true;
        },
      },
      async () => answered,
      { ...OPTS, leaseMs },
    );
    await vi.advanceTimersByTimeAsync(5000);
    await expect(outcome).resolves.toBe(expected);
    expect(calls).toBe(tries);
  });

  it("reports lost when the queue can't be told", async () => {
    const { fake } = leases();
    const outcome = driveTurn(
      turn("a"),
      { ...fake, finish: async () => Promise.reject(new Error("db down")) },
      async () => answered,
      OPTS,
    );
    await expect(outcome).resolves.toBe("lost");
    await expect(
      driveTurn(turn("a"), { ...fake, finish: async () => false }, async () => answered, OPTS),
    ).resolves.toBe("lost");
  });
});

describe("drainTurns", () => {
  it("runs every started turn side by side", async () => {
    const { fake, log } = leases();
    const order: string[] = [];
    const outcomes = await drainTurns(
      fake,
      async (job) => {
        order.push(`start ${job.messageId}`);
        await Promise.resolve();
        order.push(`end ${job.messageId}`);
        return answered;
      },
      { heartbeatMs: 1000, leaseMs: 10_000 },
      async () => {
        log.push("freed");
      },
    );

    expect(outcomes).toEqual(["finished", "finished"]);
    expect(order.slice(0, 2)).toEqual(["start a.0", "start b.0"]);
    // Once: when the first ended, not when the last did.
    expect(log.sort()).toEqual(["finish a#1", "finish b#1", "freed"]);
  });
});
