import { describe, expect, it } from "vitest";

import type { TurnJob } from "../contracts/index.js";
import { dedupeKeys, plan, type QueuedJob, type RunningTurn } from "./index.js";

type Turn = Extract<TurnJob, { kind: "turn" }>;
type Approved = Extract<TurnJob, { kind: "approved" }>;

function turn(messageId: string, second: number, place: Partial<TurnJob> = {}): Turn {
  return {
    version: 1,
    kind: "turn",
    messageId,
    platform: "slack",
    workspaceId: "T1",
    channelId: "C1",
    threadId: "100.1",
    userId: "U-ana",
    receivedAt: `2026-12-11T12:00:${String(second).padStart(2, "0")}.000Z`,
    ...place,
  } as Turn;
}

function stop(messageId: string, second: number, place: Partial<TurnJob> = {}): TurnJob {
  return { ...turn(messageId, second, place), kind: "stop" };
}

const ACTION = "0b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e";

function approved(messageId: string, second: number, actionId = ACTION): Approved {
  return { ...turn(messageId, second), kind: "approved", actionId };
}

const q = (id: string, job: TurnJob): QueuedJob => ({ id, job });
const run = (job: Turn | Approved): RunningTurn => ({ id: `run-${job.messageId}`, job });
const limits = { maxRunningPerWorkspace: 2 };

describe("dedupeKeys", () => {
  it("keys on the event and on the message, so one DM message seen twice runs once", () => {
    const asMessage = dedupeKeys(turn("m1", 1), "Ev-message");
    const asMention = dedupeKeys(turn("m1", 1), "Ev-mention");
    expect(asMessage[0]).not.toBe(asMention[0]);
    expect(asMessage[1]).toBe(asMention[1]);
  });

  it("keeps a turn and its stop apart, and workspaces apart", () => {
    expect(dedupeKeys(turn("m1", 1), "e")[1]).not.toBe(dedupeKeys(stop("m1", 2), "e2")[1]);
    expect(dedupeKeys(turn("m1", 1), "e")).not.toEqual(
      dedupeKeys(turn("m1", 1, { workspaceId: "T2" }), "e"),
    );
  });
});

describe("an approved action's job (NIC-1893)", () => {
  it("is keyed on its action, apart from the turn that answered its message", () => {
    const first = dedupeKeys(turn("m1", 1), "e1");
    const once = dedupeKeys(approved("m1", 9), "click-1");
    expect(once[1]).not.toBe(first[1]);
    expect(dedupeKeys(approved("m1", 10), "click-2")[1]).toBe(once[1]);
    expect(dedupeKeys(approved("m1", 9, "1b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e"), "c")[1]).not.toBe(
      once[1],
    );
  });

  it("waits while a turn runs in its thread, and doesn't supersede it", () => {
    expect(plan([q("a", approved("m1", 9))], [run(turn("m2", 5))], limits)).toEqual([]);
  });

  it("starts before a queued turn, which stays queued, even one for a newer message", () => {
    expect(plan([q("n", turn("m2", 20)), q("a", approved("m1", 9))], [], limits)).toEqual([
      { kind: "start", id: "a" },
    ]);
  });

  it("isn't interrupted by a newer message, which waits for it", () => {
    const steps = plan(
      [q("o", turn("m2", 20)), q("n", turn("m3", 21))],
      [run(approved("m1", 9))],
      limits,
    );
    expect(steps).toEqual([{ kind: "drop", id: "o", reason: "superseded" }]);
  });

  it("is never stopped by a stop for the turn that answered its message", () => {
    expect(plan([q("s", stop("m1", 20))], [run(approved("m1", 9))], limits)).toEqual([
      { kind: "drop", id: "s", reason: "stale-stop" },
    ]);
    expect(plan([q("s", stop("m1", 20)), q("a", approved("m1", 9))], [], limits)).toEqual([
      { kind: "drop", id: "s", reason: "stale-stop" },
      { kind: "start", id: "a" },
    ]);
  });

  it("starts the oldest of a thread's approved actions, one at a time, within the cap", () => {
    const second = approved("m1", 12, "1b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e");
    expect(plan([q("b", second), q("a", approved("m1", 9))], [], limits)).toEqual([
      { kind: "start", id: "a" },
    ]);
    const busy = [
      run(turn("x", 1, { threadId: "200.1" })),
      run(turn("y", 1, { threadId: "300.1" })),
    ];
    expect(plan([q("a", approved("m1", 9))], busy, limits)).toEqual([{ kind: "wait", id: "a" }]);
  });
});

describe("dedupe and plan together", () => {
  it("lets the asker stop a turn after someone else's stop was dropped", () => {
    const seen = new Set<string>();
    const enqueue = (job: TurnJob, eventId: string) => {
      const keys = dedupeKeys(job, eventId);
      if (keys.some((key) => seen.has(key))) return false;
      keys.forEach((key) => seen.add(key));
      return true;
    };
    const running = [run(turn("m1", 1))];

    const bystander = stop("m1", 2, { userId: "U-ben" });
    expect(enqueue(bystander, "e-ben")).toBe(true);
    expect(plan([q("s1", bystander)], running, limits)).toEqual([
      { kind: "drop", id: "s1", reason: "not-asker" },
    ]);

    const asker = stop("m1", 3);
    expect(enqueue(asker, "e-ana")).toBe(true);
    expect(plan([q("s2", asker)], running, limits)).toEqual([
      { kind: "interrupt", id: "run-m1", messageId: "m1", reason: "stop-pressed" },
      { kind: "drop", id: "s2", reason: "stopped" },
    ]);
    // A second click by the asker is still a duplicate.
    expect(enqueue(stop("m1", 4), "e-ana-2")).toBe(false);
  });
});

describe("plan", () => {
  it("starts a turn in an idle thread", () => {
    expect(plan([q("a", turn("m1", 1))], [], limits)).toEqual([{ kind: "start", id: "a" }]);
  });

  it("runs two messages in one thread in order: the newer one replaces the older", () => {
    const first = plan([q("a", turn("m1", 1))], [], limits);
    expect(first).toEqual([{ kind: "start", id: "a" }]);
    const second = plan([q("b", turn("m2", 2))], [run(turn("m1", 1))], limits);
    expect(second).toEqual([
      { kind: "interrupt", id: "run-m1", messageId: "m1", reason: "newer-message" },
      { kind: "start", id: "b" },
    ]);
  });

  it("starts only the newest of several queued turns in a thread, by receivedAt", () => {
    const steps = plan([q("b", turn("m2", 2)), q("a", turn("m1", 1))], [], limits);
    expect(steps).toEqual([
      { kind: "drop", id: "a", reason: "superseded" },
      { kind: "start", id: "b" },
    ]);
  });

  it("never starts a turn older than the one running", () => {
    expect(plan([q("a", turn("m1", 1))], [run(turn("m2", 2))], limits)).toEqual([
      { kind: "drop", id: "a", reason: "superseded" },
    ]);
  });

  it("stops the running turn a stop names", () => {
    expect(plan([q("s", stop("m1", 3))], [run(turn("m1", 1))], limits)).toEqual([
      { kind: "interrupt", id: "run-m1", messageId: "m1", reason: "stop-pressed" },
      { kind: "drop", id: "s", reason: "stopped" },
    ]);
  });

  it("drops a queued turn its stop names, before it starts", () => {
    expect(plan([q("a", turn("m1", 1)), q("s", stop("m1", 2))], [], limits)).toEqual([
      { kind: "drop", id: "s", reason: "stopped" },
      { kind: "drop", id: "a", reason: "stopped" },
    ]);
  });

  it("starts an older turn when the newer one was stopped before it started", () => {
    expect(
      plan([q("a", turn("m1", 1)), q("b", turn("m2", 2)), q("s", stop("m2", 3))], [], limits),
    ).toEqual([
      { kind: "drop", id: "s", reason: "stopped" },
      { kind: "drop", id: "b", reason: "stopped" },
      { kind: "start", id: "a" },
    ]);
  });

  it("drops a late stop for an older turn without touching the newer one", () => {
    expect(plan([q("s", stop("m1", 3))], [run(turn("m2", 2))], limits)).toEqual([
      { kind: "drop", id: "s", reason: "stale-stop" },
    ]);
  });

  it("lets only the person who asked stop a running turn", () => {
    expect(
      plan([q("s", stop("m1", 3, { userId: "U-ben" }))], [run(turn("m1", 1))], limits),
    ).toEqual([{ kind: "drop", id: "s", reason: "not-asker" }]);
  });

  it("lets only the person who asked stop a queued turn, which then starts", () => {
    expect(
      plan([q("a", turn("m1", 1)), q("s", stop("m1", 2, { userId: "U-ben" }))], [], limits),
    ).toEqual([
      { kind: "drop", id: "s", reason: "not-asker" },
      { kind: "start", id: "a" },
    ]);
  });

  it("keeps threads apart", () => {
    const other = { threadId: "200.1" };
    const steps = plan([q("a", turn("m1", 1)), q("b", turn("m2", 2, other))], [], limits);
    expect(steps).toEqual([
      { kind: "start", id: "a" },
      { kind: "start", id: "b" },
    ]);
  });

  it("makes a turn wait when its workspace is at the cap, but not another workspace's", () => {
    const busy = [run(turn("x", 1, { threadId: "1" })), run(turn("y", 1, { threadId: "2" }))];
    const steps = plan(
      [q("a", turn("m1", 2)), q("b", turn("m2", 2, { workspaceId: "T2" }))],
      busy,
      limits,
    );
    expect(steps).toEqual([
      { kind: "wait", id: "a" },
      { kind: "start", id: "b" },
    ]);
  });

  it("counts places as it starts turns, so it never goes over the cap", () => {
    const steps = plan(
      [
        q("a", turn("m1", 1, { threadId: "1" })),
        q("b", turn("m2", 1, { threadId: "2" })),
        q("c", turn("m3", 1, { threadId: "3" })),
      ],
      [],
      limits,
    );
    expect(steps.filter((step) => step.kind === "start")).toHaveLength(2);
    expect(steps).toContainEqual({ kind: "wait", id: "c" });
  });

  it("lets a newer message replace its thread's turn at the cap", () => {
    const busy = [run(turn("x", 1)), run(turn("y", 1, { threadId: "2" }))];
    expect(plan([q("a", turn("m1", 2))], busy, limits)).toEqual([
      { kind: "interrupt", id: "run-x", messageId: "x", reason: "newer-message" },
      { kind: "start", id: "a" },
    ]);
  });

  it("frees a place when a stop ends a running turn", () => {
    const busy = [run(turn("x", 1, { threadId: "1" })), run(turn("y", 1, { threadId: "2" }))];
    const steps = plan(
      [q("s", stop("x", 2, { threadId: "1" })), q("a", turn("m1", 3, { threadId: "1" }))],
      busy,
      limits,
    );
    expect(steps).toEqual([
      { kind: "interrupt", id: "run-x", messageId: "x", reason: "stop-pressed" },
      { kind: "drop", id: "s", reason: "stopped" },
      { kind: "start", id: "a" },
    ]);
  });

  it("on a receivedAt tie, starts the turn enqueued later", () => {
    expect(plan([q("a", turn("m1", 1)), q("b", turn("m2", 1))], [], limits)).toEqual([
      { kind: "drop", id: "a", reason: "superseded" },
      { kind: "start", id: "b" },
    ]);
  });
});
