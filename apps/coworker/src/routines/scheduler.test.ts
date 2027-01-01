import { describe, expect, it, vi } from "vitest";

import type { TurnJob } from "../contracts/index.js";
import {
  MAX_RETRY_WAIT_MS,
  nextRunOf,
  routineCappedText,
  routineCapUsd,
  routineHeaderText,
  routineIdOfHeader,
  RUN_BUDGET_MS,
  routineStoppedText,
  startDueRoutines,
  TELL_BUDGET_MS,
  type SchedulerDeps,
} from "./scheduler.js";
import { CHANNEL_GONE_REASON, type DueRoutine, type Routine } from "./store.js";

const now = new Date("2027-01-04T08:00:20.000Z");

function due(id: number, place: Partial<Routine> = {}): DueRoutine {
  return {
    id,
    platform: "slack",
    workspaceId: "T1",
    channelId: "C-on",
    createdBy: "U-admin",
    schedule: "daily at 08:00",
    timeZone: "UTC",
    prompt: "What changed overnight?",
    nextRunAt: new Date("2027-01-05T08:00:00.000Z"),
    dueAt: new Date("2027-01-04T08:00:00.000Z"),
    ...place,
  };
}

function deps(
  routines: DueRoutine[],
  options: {
    paused?: boolean | "fail";
    failPost?: boolean | "gone";
    failWake?: boolean;
    failPause?: boolean;
    failDm?: boolean;
    /** What each routine has spent this month (NIC-1978). */
    spentUsd?: Record<number, number>;
    /** The coworker's own monthly cap is reached (NIC-2138). */
    monthSpent?: boolean;
    /** The claim that throws, counting from 1. */
    failClaim?: number;
    /** Posts Slack rate-limits before one goes through, and the wait it asks for. */
    rateLimited?: { times: number; waitMs: number };
    /** Milliseconds left on each call to `timeLeft`, in order; then the last one. */
    timeLeft?: number[];
  } = {},
) {
  const log: string[] = [];
  const jobs: { job: TurnJob; eventId: string }[] = [];
  const left = [...(options.timeLeft ?? [60_000])];
  let limited = options.rateLimited?.times ?? 0;
  let posts = 0;
  let claims = 0;
  const value: SchedulerDeps = {
    store: {
      claimDue: async (at, limit, next) => {
        claims += 1;
        if (claims === options.failClaim) throw new Error("connection terminated");
        log.push(
          `claim ${at.toISOString()} ${String(limit)} next ${String(next(routines[0] ?? due(0))?.toISOString())}`,
        );
        return routines.splice(0, limit);
      },
      pause: async (id, reason) => {
        if (options.failPause) throw new Error("connection terminated");
        log.push(`pause ${String(id)} ${reason}`);
        return true;
      },
      toldCapped: async (id, period) => {
        log.push(`told ${String(id)} ${period ?? "nothing"}`);
      },
      assignRequest: async (requestId, messageId) => {
        log.push(`assign ${String(requestId)} ${messageId}`);
      },
    },
    spend: async (routineId) => ({
      period: "2027-01",
      spentUsd: options.spentUsd?.[routineId] ?? 0,
    }),
    capUsd: 5,
    monthSpent: async () => options.monthSpent ?? false,
    channelGone: (error) => error instanceof Error && error.message === "channel_not_found",
    paused: async () => {
      if (options.paused === "fail") throw new Error("connection terminated");
      return options.paused ?? false;
    },
    channelOn: async (channelId) => channelId === "C-on",
    postHeader: async (channelId, text) => {
      if (options.failPost === "gone") throw new Error("channel_not_found");
      if (options.failPost) throw new Error("Slack is down");
      if (limited > 0) {
        limited -= 1;
        log.push(`ratelimited ${channelId}`);
        throw new Error("ratelimited");
      }
      posts += 1;
      log.push(`post ${channelId} ${text}`);
      return `900.${String(posts)}`;
    },
    tellCreator: async (routine, text) => {
      log.push(`dm ${routine.createdBy} ${text}`);
      if (options.failDm) throw new Error("Slack is down");
    },
    enqueue: async (job, eventId) => {
      jobs.push({ job, eventId });
    },
    wake: async () => {
      if (options.failWake) throw new Error("SQS is down");
      log.push("wake");
    },
    now: () => now,
    retryAfterMs: (error) =>
      error instanceof Error && error.message === "ratelimited"
        ? options.rateLimited?.waitMs
        : undefined,
    timeLeft: () => (left.length > 1 ? (left.shift() ?? 0) : (left[0] ?? 0)),
    sleep: async (ms) => {
      log.push(`sleep ${String(ms)}`);
    },
  };
  return { deps: value, log, jobs };
}

describe("the routine scheduler (NIC-1961)", () => {
  it("stops a routine at its cap and tells its creator once a month, while another still runs (NIC-1978)", async () => {
    const spentUsd = { 7: 5, 8: 4.99, 9: 6, 10: 12 };
    const told = due(9, { cappedPeriod: "2027-01@5" });
    // Told at a raised cap that was then put back.
    const lowered = due(10, { cappedPeriod: "2027-01@10" });
    const { deps: d, log, jobs } = deps([due(7), due(8), told, lowered], { spentUsd });
    expect(await startDueRoutines(d)).toEqual({ started: 1, skipped: 3, failed: 0, paused: 0 });
    const text = routineCappedText(due(7));
    expect(text).toContain("<@U-admin>");
    // Not a header, so a reply under it doesn't read the routine's prompt.
    expect(routineIdOfHeader(text)).toBeUndefined();
    expect(log.filter((line) => /^(post|told)/.test(line))).toEqual([
      `post C-on ${text}`,
      "told 7 2027-01@5",
      `post C-on ${routineHeaderText(due(8))}`,
    ]);
    expect(jobs.map(({ job }) => job.kind === "routine" && job.routineId)).toEqual(["8"]);
  });

  it("tells the creator again in another month, under a raised cap (NIC-2428), and on the next run when the post failed (NIC-1978)", async () => {
    const spentUsd = { 7: 5 };
    for (const cappedPeriod of ["2026-12@5", "2027-01@2.5", "2027-01"]) {
      const again = deps([due(7, { cappedPeriod })], { spentUsd });
      await startDueRoutines(again.deps);
      expect(again.log).toContain("told 7 2027-01@5");
    }
    const failed = deps([due(7)], { spentUsd, failPost: true });
    expect(await startDueRoutines(failed.deps)).toMatchObject({ skipped: 0, failed: 1 });
    expect(failed.log.some((line) => line.startsWith("told"))).toBe(false);
  });

  it("forgets that it told the creator once the routine runs again, so a lowered cap tells them again (NIC-2532)", async () => {
    const raised = deps([due(7, { cappedPeriod: "2027-01@2.5" })], { spentUsd: { 7: 3 } });
    expect(await startDueRoutines(raised.deps)).toMatchObject({ started: 1 });
    expect(raised.log.filter((line) => /^(post|told)/.test(line))).toEqual([
      "told 7 nothing",
      `post C-on ${routineHeaderText(due(7))}`,
    ]);
    const never = deps([due(7)]);
    await startDueRoutines(never.deps);
    expect(never.log.some((line) => line.startsWith("told"))).toBe(false);
  });

  it("posts and queues nothing while the coworker's own cap would refuse the run (NIC-2138)", async () => {
    const { deps: d, log, jobs } = deps([due(7), due(8)], { monthSpent: true });
    expect(await startDueRoutines(d)).toEqual({ started: 0, skipped: 2, failed: 0, paused: 0 });
    expect(log.filter((line) => !line.startsWith("claim"))).toEqual([]);
    expect(jobs).toEqual([]);
  });

  it("caps a routine at the setting, else a quarter of the month's cap (NIC-1978)", () => {
    expect(routineCapUsd({ monthlyCapUsd: 100, routineMonthlyCapUsd: 3 })).toBe(3);
    expect(routineCapUsd({ monthlyCapUsd: 100 })).toBe(25);
  });

  it("posts each due routine's header, queues its run in that thread as its creator, and wakes a worker", async () => {
    const { deps: d, log, jobs } = deps([due(7), due(8, { channelId: "D-dm", createdBy: "U-b" })]);
    expect(await startDueRoutines(d)).toEqual({ started: 2, skipped: 0, failed: 0, paused: 0 });
    const claim = "claim 2027-01-04T08:00:20.000Z 1 next";
    expect(log).toEqual([
      `${claim} 2027-01-05T08:00:00.000Z`,
      `post C-on ${routineHeaderText(due(7))}`,
      `${claim} 2027-01-05T08:00:00.000Z`,
      `post D-dm ${routineHeaderText(due(8))}`,
      `${claim} 2027-01-05T08:00:00.000Z`,
      "wake",
    ]);
    expect(jobs).toEqual([
      {
        eventId: "routine:7:2027-01-04T08:00:00.000Z",
        job: {
          version: 1,
          kind: "routine",
          routineId: "7",
          messageId: "900.1",
          threadId: "900.1",
          platform: "slack",
          workspaceId: "T1",
          channelId: "C-on",
          userId: "U-admin",
          receivedAt: "2027-01-04T08:00:20.000Z",
        },
      },
      expect.objectContaining({
        eventId: "routine:8:2027-01-04T08:00:00.000Z",
        job: expect.objectContaining({ channelId: "D-dm", userId: "U-b", messageId: "900.2" }),
      }),
    ]);
  });

  it("skips every due run while the kill switch is on, and a run in a channel that is off or paused", async () => {
    const paused = deps([due(7)], { paused: true });
    expect(await startDueRoutines(paused.deps)).toEqual({
      started: 0,
      skipped: 1,
      failed: 0,
      paused: 0,
    });
    expect(paused.jobs).toEqual([]);
    // Nothing is posted while paused, so every due run is claimed at once.
    expect(paused.log[0]).toBe("claim 2027-01-04T08:00:20.000Z 50 next 2027-01-05T08:00:00.000Z");
    const off = deps([due(7, { channelId: "C-off" })]);
    expect(await startDueRoutines(off.deps)).toEqual({
      started: 0,
      skipped: 1,
      failed: 0,
      paused: 0,
    });
    expect(off.log.filter((line) => line !== off.log[0])).toEqual([]);
  });

  it("counts a run that couldn't post as failed, queues nothing for it and wakes no one", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { deps: d, log, jobs } = deps([due(7)], { failPost: true });
    expect(await startDueRoutines(d)).toEqual({ started: 0, skipped: 0, failed: 1, paused: 0 });
    expect(error.mock.calls).toEqual([
      ["coworker: a routine couldn't start", { routine: 7, error: "Slack is down" }],
    ]);
    error.mockRestore();
    expect(jobs).toEqual([]);
    expect(log).not.toContain("wake");
  });

  it("finds a routine's next run from its schedule, or none when it no longer reads", () => {
    expect(nextRunOf(due(7), now)).toEqual(new Date("2027-01-05T08:00:00.000Z"));
    expect(nextRunOf(due(7, { schedule: "never" }), now)).toBeUndefined();
  });

  it("claims nothing when the kill switch can't be read, so every due run waits", async () => {
    const { deps: d, log } = deps([due(7)], { paused: "fail" });
    await expect(startDueRoutines(d)).rejects.toThrow("connection terminated");
    expect(log).toEqual([]);
  });

  it("throws when the wake-up can't be sent, after queueing the runs", async () => {
    const { deps: d, jobs } = deps([due(7)], { failWake: true });
    await expect(startDueRoutines(d)).rejects.toThrow("SQS is down");
    expect(jobs).toHaveLength(1);
  });

  it("pauses a routine whose channel is gone, rather than failing it at every due time (NIC-1962)", async () => {
    const { deps: d, log, jobs } = deps([due(7)], { failPost: "gone" });
    expect(await startDueRoutines(d)).toEqual({ started: 0, skipped: 0, failed: 0, paused: 1 });
    expect(log).toContain(`pause 7 ${CHANNEL_GONE_REASON}`);
    expect(jobs).toEqual([]);
  });

  it.each([
    ["sends it", {}, 1, 0],
    ["logs that the DM failed", { failDm: true }, 1, 1],
    ["logs that no time was left", { timeLeft: [60_000, 60_000, TELL_BUDGET_MS - 1] }, 0, 1],
  ])(
    "tells a stopped routine's creator, and %s (NIC-2704)",
    async (_what, options, sent, warned) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const routine = due(7);
      const { deps: d, log } = deps([routine], { failPost: "gone", ...options });
      expect(await startDueRoutines(d)).toMatchObject({ failed: 0, paused: 1 });
      const told = log.filter((line) => line.startsWith("dm "));
      expect(told).toHaveLength(sent);
      if (sent > 0) expect(told[0]).toBe(`dm ${routine.createdBy} ${routineStoppedText(routine)}`);
      expect(warn).toHaveBeenCalledTimes(warned);
      warn.mockRestore();
    },
  );

  it("tells it also when the pass fails later (NIC-2704)", async () => {
    const { deps: d, log } = deps([due(7), due(8)], { failPost: "gone", failClaim: 2 });
    await expect(startDueRoutines(d)).rejects.toThrow("connection terminated");
    expect(log.filter((line) => line.startsWith("dm "))).toHaveLength(1);
  });

  it("names a fix that works for the place the routine was in (NIC-2704)", () => {
    expect(routineStoppedText(due(7))).toContain("make sure I'm in that channel");
    const direct = routineStoppedText({ ...due(7), channelId: "D1" });
    expect(direct).toContain("adds it in a DM with me");
    expect(direct).not.toContain("<#");
  });

  it("counts the run as failed when its gone channel's routine can't be paused", async () => {
    const { deps: d } = deps([due(7)], { failPost: "gone", failPause: true });
    expect(await startDueRoutines(d)).toEqual({ started: 0, skipped: 0, failed: 1, paused: 0 });
  });

  it("fails, and doesn't pause, a run whose post fails for another reason", async () => {
    const { deps: d, log } = deps([due(7)], { failPost: true });
    expect(await startDueRoutines(d)).toEqual({ started: 0, skipped: 0, failed: 1, paused: 0 });
    expect(log.some((line) => line.startsWith("pause"))).toBe(false);
  });

  it("claims no more routines once less than a run's time is left, leaving them due (NIC-1966)", async () => {
    const routines = [due(7), due(8), due(9)];
    const { deps: d, log } = deps(routines, {
      timeLeft: [RUN_BUDGET_MS + 20_000, RUN_BUDGET_MS, RUN_BUDGET_MS - 1],
    });
    expect(await startDueRoutines(d)).toEqual({ started: 2, skipped: 0, failed: 0, paused: 0 });
    expect(log.filter((line) => line.startsWith("claim"))).toHaveLength(2);
    expect(routines.map((routine) => routine.id)).toEqual([9]);
    expect(log.at(-1)).toBe("wake");
  });

  it("claims nothing when the pass starts with less than a run's time", async () => {
    const routines = [due(7)];
    const { deps: d, log } = deps(routines, { timeLeft: [RUN_BUDGET_MS - 1] });
    expect(await startDueRoutines(d)).toEqual({ started: 0, skipped: 0, failed: 0, paused: 0 });
    expect(log).toEqual([]);
    expect(routines).toHaveLength(1);
  });

  it("posts a rate-limited header once more after Slack's wait (NIC-1966)", async () => {
    const { deps: d, log, jobs } = deps([due(7)], { rateLimited: { times: 1, waitMs: 1000 } });
    expect(await startDueRoutines(d)).toEqual({ started: 1, skipped: 0, failed: 0, paused: 0 });
    expect(log.filter((line) => !line.startsWith("claim"))).toEqual([
      "ratelimited C-on",
      "sleep 1000",
      `post C-on ${routineHeaderText(due(7))}`,
      "wake",
    ]);
    expect(jobs).toHaveLength(1);
  });

  it("fails a run Slack rate-limits twice, or asks to wait longer than a pass can", async () => {
    const twice = deps([due(7)], { rateLimited: { times: 2, waitMs: 1000 } });
    expect(await startDueRoutines(twice.deps)).toEqual({
      started: 0,
      skipped: 0,
      failed: 1,
      paused: 0,
    });
    const long = deps([due(7)], { rateLimited: { times: 1, waitMs: MAX_RETRY_WAIT_MS + 1 } });
    expect(await startDueRoutines(long.deps)).toEqual({
      started: 0,
      skipped: 0,
      failed: 1,
      paused: 0,
    });
    expect(long.log).not.toContain(`sleep ${String(MAX_RETRY_WAIT_MS + 1)}`);
  });

  it("wakes a worker for the runs it queued before a claim fails, then throws", async () => {
    const { deps: d, log, jobs } = deps([due(7), due(8)], { failClaim: 2 });
    await expect(startDueRoutines(d)).rejects.toThrow("connection terminated");
    expect(jobs).toHaveLength(1);
    expect(log.at(-1)).toBe("wake");
  });
});

describe("routineIdOfHeader (NIC-1960)", () => {
  it("says that an answer may go by DM, and to whom (NIC-2334)", () => {
    const header = routineHeaderText(due(42));
    expect(header).toContain("or by DM to whoever added it");
    expect(header).not.toContain("answer follows");
  });

  it("reads the routine a header names, and nothing else", () => {
    expect(routineIdOfHeader(routineHeaderText(due(42)))).toBe(42);
    expect(routineIdOfHeader("Routine 42: hello")).toBeUndefined();
    expect(routineIdOfHeader("say *Routine 42*: hello")).toBeUndefined();
  });
});

describe("a run that reads its webhook request's body (NIC-1980)", () => {
  it("is given the request between the header and the queue", async () => {
    const { deps: value, log, jobs } = deps([{ ...due(1), requestId: 12 }, due(2)]);
    await startDueRoutines(value);
    const assigned = log.filter((line) => line.startsWith("assign"));
    expect(assigned).toEqual([`assign 12 ${jobs[0]?.job.messageId ?? ""}`]);
    // The queue still carries ids only.
    expect(Object.keys(jobs[0]?.job ?? {}).sort()).toEqual(Object.keys(jobs[1]?.job ?? {}).sort());
  });
});
