import { describe, expect, it } from "vitest";

import type { TurnJob } from "../contracts/index.js";
import { nextRunOf, routineHeaderText, startDueRoutines, type SchedulerDeps } from "./scheduler.js";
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
  } = {},
) {
  const log: string[] = [];
  const jobs: { job: TurnJob; eventId: string }[] = [];
  let posts = 0;
  const value: SchedulerDeps = {
    store: {
      claimDue: async (at, limit, next) => {
        log.push(
          `claim ${at.toISOString()} ${String(limit)} next ${String(next(routines[0] ?? due(0))?.toISOString())}`,
        );
        return routines;
      },
      pause: async (id, reason) => {
        if (options.failPause) throw new Error("connection terminated");
        log.push(`pause ${String(id)} ${reason}`);
        return true;
      },
    },
    channelGone: (error) => error instanceof Error && error.message === "channel_not_found",
    paused: async () => {
      if (options.paused === "fail") throw new Error("connection terminated");
      return options.paused ?? false;
    },
    channelOn: async (channelId) => channelId === "C-on",
    postHeader: async (channelId, text) => {
      if (options.failPost === "gone") throw new Error("channel_not_found");
      if (options.failPost) throw new Error("Slack is down");
      posts += 1;
      log.push(`post ${channelId} ${text}`);
      return `900.${String(posts)}`;
    },
    enqueue: async (job, eventId) => {
      jobs.push({ job, eventId });
    },
    wake: async () => {
      if (options.failWake) throw new Error("SQS is down");
      log.push("wake");
    },
    now: () => now,
  };
  return { deps: value, log, jobs };
}

describe("the routine scheduler (NIC-1961)", () => {
  it("posts each due routine's header, queues its run in that thread as its creator, and wakes a worker", async () => {
    const { deps: d, log, jobs } = deps([due(7), due(8, { channelId: "D-dm", createdBy: "U-b" })]);
    expect(await startDueRoutines(d)).toEqual({ started: 2, skipped: 0, failed: 0, paused: 0 });
    expect(log).toEqual([
      "claim 2027-01-04T08:00:20.000Z 50 next 2027-01-05T08:00:00.000Z",
      `post C-on ${routineHeaderText(due(7))}`,
      `post D-dm ${routineHeaderText(due(8))}`,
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
    const { deps: d, log, jobs } = deps([due(7)], { failPost: true });
    expect(await startDueRoutines(d)).toEqual({ started: 0, skipped: 0, failed: 1, paused: 0 });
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

  it("counts the run as failed when its gone channel's routine can't be paused", async () => {
    const { deps: d } = deps([due(7)], { failPost: "gone", failPause: true });
    expect(await startDueRoutines(d)).toEqual({ started: 0, skipped: 0, failed: 1, paused: 0 });
  });

  it("fails, and doesn't pause, a run whose post fails for another reason", async () => {
    const { deps: d, log } = deps([due(7)], { failPost: true });
    expect(await startDueRoutines(d)).toEqual({ started: 0, skipped: 0, failed: 1, paused: 0 });
    expect(log.some((line) => line.startsWith("pause"))).toBe(false);
  });
});
