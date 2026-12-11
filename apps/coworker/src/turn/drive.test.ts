import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Heartbeat, StartedTurn } from "../queue/index.js";
import { drainTurns, driveTurn, type TurnLeases } from "./index.js";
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

function leases(beats: Array<Heartbeat | Error> = []) {
  const log: string[] = [];
  const fake: TurnLeases = {
    schedule: async () => ({ started: [turn("a"), turn("b")] }),
    heartbeat: async (id) => {
      log.push(`beat ${id}`);
      const next = beats.shift() ?? { kind: "continue" };
      if (next instanceof Error) throw next;
      return next;
    },
    finish: async (id) => {
      log.push(`finish ${id}`);
      return true;
    },
    fail: async (id) => {
      log.push(`fail ${id}`);
    },
  };
  return { fake, log };
}

/** A run that waits until it is aborted, or until `release` is called. */
function waitingRun() {
  let release!: () => void;
  const seen: { signal?: AbortSignal } = {};
  const run = (_job: unknown, signal: AbortSignal) =>
    new Promise<TurnResult>((resolve) => {
      seen.signal = signal;
      release = () => resolve(answered);
      signal.addEventListener("abort", () =>
        resolve({ kind: "answered", status: { kind: "interrupted" }, delivery: "thread" }),
      );
    });
  return { run, seen, release: () => release() };
}

describe("driveTurn", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("heartbeats while the turn runs, then finishes it", async () => {
    const { fake, log } = leases();
    const { run, release } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, { heartbeatMs: 100 });

    await vi.advanceTimersByTimeAsync(250);
    release();
    await expect(outcome).resolves.toBe("finished");
    expect(log).toEqual(["beat a", "beat a", "finish a"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(log).toHaveLength(3);
  });

  it("aborts the run when the turn is stopped, then finishes it", async () => {
    const { fake, log } = leases([
      { kind: "continue" },
      { kind: "interrupted", reason: "stop-pressed" },
    ]);
    const { run, seen } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, { heartbeatMs: 100 });

    await vi.advanceTimersByTimeAsync(200);
    await expect(outcome).resolves.toBe("finished");
    expect(seen.signal?.aborted).toBe(true);
    expect(log).toEqual(["beat a", "beat a", "finish a"]);
  });

  it("aborts the run when the lease is lost, and tells the queue nothing", async () => {
    const { fake, log } = leases([{ kind: "lost" }]);
    const { run, seen } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, { heartbeatMs: 100 });

    await vi.advanceTimersByTimeAsync(100);
    await expect(outcome).resolves.toBe("lost");
    expect(seen.signal?.aborted).toBe(true);
    expect(log).toEqual(["beat a"]);
  });

  it("keeps going when a heartbeat fails", async () => {
    const { fake, log } = leases([new Error("db down"), { kind: "continue" }]);
    const { run, seen, release } = waitingRun();
    const outcome = driveTurn(turn("a"), fake, run, { heartbeatMs: 100 });

    await vi.advanceTimersByTimeAsync(200);
    expect(seen.signal?.aborted).toBe(false);
    release();
    await expect(outcome).resolves.toBe("finished");
    expect(log).toEqual(["beat a", "beat a", "finish a"]);
  });

  it("retries a run that threw", async () => {
    const { fake, log } = leases();
    const outcome = driveTurn(
      turn("a"),
      fake,
      async () => Promise.reject(new Error("post failed")),
      {
        heartbeatMs: 100,
      },
    );

    await expect(outcome).resolves.toBe("retry");
    expect(log).toEqual(["fail a"]);
  });

  it("finishes a run that returned a failure, so it doesn't answer twice", async () => {
    const { fake, log } = leases();
    const outcome = driveTurn(
      turn("a"),
      fake,
      async () => ({ kind: "failed", stage: "run" }) satisfies TurnResult,
      {
        heartbeatMs: 100,
      },
    );

    await expect(outcome).resolves.toBe("finished");
    expect(log).toEqual(["finish a"]);
  });

  it("reports lost when the queue can't be told", async () => {
    const { fake } = leases();
    const outcome = driveTurn(
      turn("a"),
      { ...fake, finish: async () => Promise.reject(new Error("db down")) },
      async () => answered,
      {
        heartbeatMs: 100,
      },
    );
    await expect(outcome).resolves.toBe("lost");
    await expect(
      driveTurn(turn("a"), { ...fake, finish: async () => false }, async () => answered, {
        heartbeatMs: 100,
      }),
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
      { heartbeatMs: 1000 },
    );

    expect(outcomes).toEqual(["finished", "finished"]);
    expect(order.slice(0, 2)).toEqual(["start a.0", "start b.0"]);
    expect(log.sort()).toEqual(["finish a", "finish b"]);
  });
});
