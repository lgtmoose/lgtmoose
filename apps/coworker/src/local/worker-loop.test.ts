import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WakeResult } from "../turn/index.js";
import { TURN_QUEUE_OPTIONS } from "../worker/index.js";
import { listenForWakes, WAKE_CHANNEL, type ListenClient } from "./wake.js";
import {
  ASK_AGAIN_MS,
  createReachable,
  DAY_MS,
  MAX_WAKES,
  MINUTE_MS,
  nextWeeklySummary,
  REACHABLE_MS,
  startSchedules,
  startWorkerLoop,
  type WorkerLoop,
} from "./worker-loop.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A wake-up that waits until `finish` is called with its result. */
function controlledWake() {
  const finishers: ((result: WakeResult) => void)[] = [];
  const wake = vi.fn(
    () =>
      new Promise<WakeResult>((resolve) => {
        finishers.push(resolve);
      }),
  );
  return { wake, finish: (result: WakeResult = "done") => finishers.shift()?.(result) };
}

describe("whether Slack can be reached (NIC-2698)", () => {
  it("asks once for all who wait, again after a while by the wall clock, and each time it is down", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let isUp = false;
    const ask = vi.fn(async () => isUp);
    const reachable = createReachable(ask);
    expect(reachable.answeredLately()).toBe(false);
    expect(await Promise.all([reachable.check(), reachable.check()])).toEqual([false, false]);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(await reachable.check()).toBe(false);
    isUp = true;
    expect(await reachable.check()).toBe(true);
    expect(await reachable.check()).toBe(true);
    expect(ask).toHaveBeenCalledTimes(3);
    // The computer slept: no timer ran, but the clock moved on.
    expect(reachable.answeredLately()).toBe(true);
    isUp = false;
    vi.setSystemTime(Date.now() + ASK_AGAIN_MS);
    expect(reachable.answeredLately()).toBe(true);
    expect(await reachable.check()).toBe(false);
    vi.setSystemTime(Date.now() + REACHABLE_MS - ASK_AGAIN_MS);
    expect(reachable.answeredLately()).toBe(false);
    expect(log.mock.calls.flat()).toEqual([
      "coworker: Slack can't be reached; work waits",
      "coworker: Slack answers again",
      "coworker: Slack can't be reached; work waits",
    ]);
  });
});

describe("the Compose worker's wake-ups (NIC-1927)", () => {
  let loop: WorkerLoop | undefined;
  afterEach(async () => {
    await loop?.stop();
    loop = undefined;
  });

  it("at its limit, runs one more wake-up for the kicks while the others run", async () => {
    const { wake, finish } = controlledWake();
    loop = startWorkerLoop({ wake, pollMs: 60_000, maxWakes: 1 });
    loop.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(1);
    loop.kick();
    loop.kick();
    expect(wake).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    // The notifications during the first wake-up get one more, never one each.
    expect(wake).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it("runs again after againMs when a wake-up says again or throws", async () => {
    const wake = vi
      .fn<() => Promise<WakeResult>>()
      .mockResolvedValueOnce("again")
      .mockRejectedValueOnce(new Error("the queue can't be read"))
      .mockResolvedValue("done");
    loop = startWorkerLoop({ wake, pollMs: 60_000, againMs: 5_000 });
    loop.kick();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(wake).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(wake).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wake).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(wake).toHaveBeenCalledTimes(3);
  });

  it("keeps running wake-ups after one throws before it awaits", async () => {
    let calls = 0;
    const wake = vi.fn((): Promise<WakeResult> => {
      calls += 1;
      if (calls === 1) throw new RangeError("a bad cap");
      return Promise.resolve("done");
    });
    loop = startWorkerLoop({ wake, pollMs: 60_000, againMs: 5_000 });
    loop.kick();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wake).toHaveBeenCalledTimes(2);
    loop.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(3);
  });

  it("polls, so a job whose notification was lost still runs", async () => {
    const wake = vi.fn<() => Promise<WakeResult>>().mockResolvedValue("done");
    loop = startWorkerLoop({ wake, pollMs: 30_000 });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(wake).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(wake).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wake).toHaveBeenCalledTimes(2);
  });

  it("on a stop, waits for the wake-up under way and starts no other", async () => {
    const { wake, finish } = controlledWake();
    const started = startWorkerLoop({ wake, pollMs: 30_000, maxWakes: 1 });
    started.kick();
    started.kick();
    let stopped = false;
    const stopping = started.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    started.kick();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wake).toHaveBeenCalledTimes(1);
  });
});

describe("the Compose worker's wake-ups side by side (NIC-1928)", () => {
  let loop: WorkerLoop | undefined;
  afterEach(async () => {
    await loop?.stop();
    loop = undefined;
  });

  it("starts a wake-up at once for a kick while a long one runs", async () => {
    const { wake, finish } = controlledWake();
    loop = startWorkerLoop({ wake, pollMs: 60_000 });
    loop.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(1);
    // A turn queued in another thread: its notification starts a wake-up beside the first.
    loop.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(2);
    finish();
    finish();
  });

  it("has a wake-up free for a stop while a workspace runs all its turns (NIC-2231)", async () => {
    const { wake, finish } = controlledWake();
    loop = startWorkerLoop({ wake, pollMs: 60_000 });
    const turns = TURN_QUEUE_OPTIONS.maxRunningPerWorkspace;
    for (let kick = 0; kick < turns; kick += 1) loop.kick();
    loop.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(turns + 1);
    for (let left = 0; left < turns + 1; left += 1) finish();
  });

  it("runs at most MAX_WAKES at once, and one more when one ends", async () => {
    const { wake, finish } = controlledWake();
    loop = startWorkerLoop({ wake, pollMs: 60_000 });
    for (let kick = 0; kick < MAX_WAKES + 3; kick += 1) loop.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(MAX_WAKES);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    // The three kicks past the limit get one wake-up, never one each.
    expect(wake).toHaveBeenCalledTimes(MAX_WAKES + 1);
    for (let left = 0; left < MAX_WAKES; left += 1) finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(MAX_WAKES + 1);
  });

  it("on a stop, waits for every wake-up under way", async () => {
    const { wake, finish } = controlledWake();
    const started = startWorkerLoop({ wake, pollMs: 60_000 });
    started.kick();
    started.kick();
    await vi.advanceTimersByTimeAsync(0);
    let stopped = false;
    const stopping = started.stop().then(() => {
      stopped = true;
    });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(wake).toHaveBeenCalledTimes(2);
  });
});

describe("the Compose worker's timers (NIC-1927)", () => {
  it("finds the next Monday at 09:00 UTC", () => {
    // 2026-12-14 is a Monday.
    expect(nextWeeklySummary(new Date("2026-12-14T08:59:59Z")).toISOString()).toBe(
      "2026-12-14T09:00:00.000Z",
    );
    expect(nextWeeklySummary(new Date("2026-12-14T09:00:00Z")).toISOString()).toBe(
      "2026-12-21T09:00:00.000Z",
    );
    expect(nextWeeklySummary(new Date("2026-12-17T21:00:00Z")).toISOString()).toBe(
      "2026-12-21T09:00:00.000Z",
    );
    expect(nextWeeklySummary(new Date("2026-12-20T23:59:59Z")).toISOString()).toBe(
      "2026-12-21T09:00:00.000Z",
    );
  });

  it("prunes at start and daily, and sends the summary on Mondays at 09:00 UTC", async () => {
    vi.setSystemTime(new Date("2026-12-20T09:00:00Z"));
    const prune = vi.fn().mockResolvedValue(undefined);
    const summary = vi.fn().mockResolvedValue(undefined);
    const schedules = startSchedules({ prune, summary });
    expect(prune).toHaveBeenCalledTimes(1);
    expect(summary).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(DAY_MS);
    // Monday 09:00 UTC: the day's prune and the summary.
    expect(prune).toHaveBeenCalledTimes(2);
    expect(summary).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(7 * DAY_MS);
    expect(prune).toHaveBeenCalledTimes(9);
    expect(summary).toHaveBeenCalledTimes(2);

    await schedules.stop();
    await vi.advanceTimersByTimeAsync(14 * DAY_MS);
    expect(prune).toHaveBeenCalledTimes(9);
    expect(summary).toHaveBeenCalledTimes(2);
  });

  it("runs a failed summary up to twice more, and next week's on time (NIC-2628)", async () => {
    vi.setSystemTime(new Date("2026-12-21T08:59:00Z"));
    const prune = vi.fn().mockResolvedValue(undefined);
    const summary = vi.fn().mockRejectedValue(new Error("Slack is down"));
    const schedules = startSchedules({ prune, summary });
    const minutes = async (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);
    await minutes(1);
    expect(summary).toHaveBeenCalledTimes(1);
    await minutes(1);
    expect(summary).toHaveBeenCalledTimes(2);
    await minutes(2);
    expect(summary).toHaveBeenCalledTimes(3);
    await minutes(60);
    expect(summary).toHaveBeenCalledTimes(3);

    summary.mockRejectedValueOnce(new Error("Slack is down")).mockResolvedValue(undefined);
    await vi.advanceTimersByTimeAsync(7 * DAY_MS);
    expect(summary).toHaveBeenCalledTimes(5);

    // A stop drops the next try, also when the run under way fails after it.
    let fail: (error: Error) => void = () => undefined;
    summary.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    await vi.advanceTimersByTimeAsync(7 * DAY_MS);
    expect(summary).toHaveBeenCalledTimes(6);
    const stopping = schedules.stop();
    fail(new Error("Slack is down"));
    await stopping;
    await minutes(60);
    expect(summary).toHaveBeenCalledTimes(6);
  });
});

/** A client like `pg.Client` that records its queries and can be made to drop. */
class FakeClient extends EventEmitter implements ListenClient {
  readonly queries: string[] = [];
  ended = false;
  query = vi.fn(async (text: string) => {
    this.queries.push(text);
    return { rows: [] };
  }) as unknown as ListenClient["query"];
  end = vi.fn(async () => {
    this.ended = true;
    this.emit("end");
  }) as unknown as ListenClient["end"];
}

describe("the weekly summary when the clock jumps (NIC-1927, NIC-2701)", () => {
  /** Starts the schedules at `start`. */
  function scheduled(start: string) {
    vi.setSystemTime(new Date(start));
    const summary = vi.fn().mockResolvedValue(undefined);
    const schedules = startSchedules({ prune: vi.fn().mockResolvedValue(undefined), summary });
    /** Sets the clock with no timer run, as a sleep or a clock step does, then lets a minute pass. */
    const jumpTo = async (time: string) => {
      vi.setSystemTime(new Date(time));
      await vi.advanceTimersByTimeAsync(MINUTE_MS);
    };
    return { schedules, summary, jumpTo };
  }

  it("sends what came due while the computer slept, and next week's on time", async () => {
    const { schedules, summary, jumpTo } = scheduled("2026-12-18T17:00:00Z");
    await jumpTo("2026-12-22T13:00:00Z");
    expect(summary).toHaveBeenCalledTimes(1);
    await jumpTo("2026-12-28T08:58:00Z");
    expect(summary).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    expect(summary).toHaveBeenCalledTimes(2);
    await schedules.stop();
  });

  it("sends one after a sleep that began between a failed try and the next", async () => {
    const { schedules, summary, jumpTo } = scheduled("2026-12-21T08:59:00Z");
    summary.mockRejectedValueOnce(new Error("Slack is down"));
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    await jumpTo("2026-12-28T10:00:00Z");
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    expect(summary).toHaveBeenCalledTimes(2);
    await schedules.stop();
  });

  it("skips a summary over two days late, as when a clock that started wrong is set", async () => {
    const { schedules, summary, jumpTo } = scheduled("1970-01-01T00:00:00Z");
    await jumpTo("2026-12-23T10:00:00Z");
    expect(summary).not.toHaveBeenCalled();
    await jumpTo("2026-12-28T09:00:00Z");
    expect(summary).toHaveBeenCalledTimes(1);
    await schedules.stop();
  });

  it("sends each week's once when the clock steps back, by a little or by years", async () => {
    const { schedules, summary, jumpTo } = scheduled("2030-01-01T00:00:00Z");
    await jumpTo("2026-12-21T08:58:00Z");
    expect(summary).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE_MS);
    expect(summary).toHaveBeenCalledTimes(1);
    await jumpTo("2026-12-21T08:58:30Z");
    await vi.advanceTimersByTimeAsync(5 * MINUTE_MS);
    expect(summary).toHaveBeenCalledTimes(1);
    await schedules.stop();
  });
});

describe("listening for wake-ups (NIC-1927)", () => {
  it("wakes on a notification, and listens again after the connection drops", async () => {
    const clients: FakeClient[] = [];
    const connect = vi.fn(async () => {
      const client = new FakeClient();
      clients.push(client);
      return client;
    });
    const onWake = vi.fn();
    const listening = listenForWakes(connect, onWake, 5_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(clients[0]?.queries).toEqual([`listen ${WAKE_CHANNEL}`]);

    clients[0]?.emit("notification", { channel: WAKE_CHANNEL });
    clients[0]?.emit("notification", { channel: "another_channel" });
    expect(onWake).toHaveBeenCalledTimes(1);

    // A drop may have lost a notification, so it wakes once, then listens again.
    clients[0]?.emit("error", new Error("terminating connection"));
    expect(onWake).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connect).toHaveBeenCalledTimes(2);
    clients[1]?.emit("notification", { channel: WAKE_CHANNEL });
    expect(onWake).toHaveBeenCalledTimes(3);

    await listening.stop();
    expect(clients[1]?.ended).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(onWake).toHaveBeenCalledTimes(3);
  });

  it("tries again when the database can't be reached", async () => {
    const connect = vi
      .fn<() => Promise<ListenClient>>()
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
      .mockResolvedValue(new FakeClient());
    const onWake = vi.fn();
    const listening = listenForWakes(connect, onWake, 5_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(onWake).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connect).toHaveBeenCalledTimes(2);
    await listening.stop();
  });

  it("ends a connection whose LISTEN was under way when the stop came", async () => {
    const client = new FakeClient();
    let listened: () => void = () => undefined;
    client.query = vi.fn(
      () =>
        new Promise((resolve) => {
          listened = () => resolve({ rows: [] });
        }),
    ) as unknown as ListenClient["query"];
    const listening = listenForWakes(async () => client, vi.fn(), 5_000);
    await vi.advanceTimersByTimeAsync(0);
    const stopping = listening.stop();
    listened();
    await stopping;
    await vi.advanceTimersByTimeAsync(0);
    expect(client.ended).toBe(true);
  });
});
