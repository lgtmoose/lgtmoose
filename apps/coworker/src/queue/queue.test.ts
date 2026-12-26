import { describe, expect, it } from "vitest";

import type { TurnJob } from "../contracts/index.js";
import { dedupeKeys, plan, type QueuedJob, type RunJob, type RunningTurn } from "./index.js";

type Turn = Extract<TurnJob, { kind: "turn" }>;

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

const q = (id: string, job: TurnJob): QueuedJob => ({ id, job });
const run = (job: Turn): RunningTurn => ({ id: `run-${job.messageId}`, job });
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

describe("a follow-up that may not replace the running turn (NIC-2322)", () => {
  it("waits for it to end, and then starts", () => {
    const refuse = (job: RunJob) => job.channelId !== "C1";
    const followUp = [q("b", turn("m2", 2))];
    expect(plan(followUp, [run(turn("m1", 1))], limits, refuse)).toEqual([
      { kind: "wait", id: "b" },
    ]);
    expect(plan(followUp, [], limits, refuse)).toEqual([{ kind: "start", id: "b" }]);
    // A stop still stops it, and a follow-up elsewhere still replaces.
    expect(plan([q("s", stop("m1", 3))], [run(turn("m1", 1))], limits, refuse)[0]).toMatchObject({
      kind: "interrupt",
      reason: "stop-pressed",
    });
    const elsewhere = { channelId: "C2" };
    expect(
      plan([q("b", turn("m2", 2, elsewhere))], [run(turn("m1", 1, elsewhere))], limits, refuse),
    ).toMatchObject([{ kind: "interrupt" }, { kind: "start", id: "b" }]);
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

  it("orders Slack messages by when they were written, so one delivered late isn't newer (NIC-2066)", () => {
    const late = turn("1700000000.000200", 9);
    const newer = turn("1700000000.000300", 5);
    expect(plan([q("a", late)], [run(newer)], limits)).toEqual([
      { kind: "drop", id: "a", reason: "superseded" },
    ]);
    expect(plan([q("a", late), q("b", newer)], [], limits)).toEqual([
      { kind: "drop", id: "a", reason: "superseded" },
      { kind: "start", id: "b" },
    ]);
    // Teams ids aren't read as times.
    const teams = (id: string, second: number) => turn(id, second, { platform: "teams" });
    expect(plan([q("a", teams("1", 9))], [run(teams("2", 5))], limits)).toContainEqual({
      kind: "start",
      id: "a",
    });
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

  it("lets only the person who asked stop a question that waits behind someone else's (NIC-2547)", () => {
    const waiting = q("b", turn("m2", 2, { userId: "U-ben" }));
    const stopBy = (place: Partial<TurnJob>) =>
      plan([waiting, q("s", stop("m2", 3, place))], [run(turn("m1", 1))], limits);
    expect(stopBy({})).toEqual([
      { kind: "drop", id: "s", reason: "not-asker" },
      { kind: "wait", id: "b" },
    ]);
    expect(stopBy({ userId: "U-ben" })).toEqual([
      { kind: "drop", id: "s", reason: "stopped" },
      { kind: "drop", id: "b", reason: "stopped" },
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
      { kind: "start", id: "b" },
      { kind: "wait", id: "a" },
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

  it("gives no place to a turn waiting out a retry, so a due one behind it starts (NIC-2207)", () => {
    const failed = ["1", "2"].map((threadId) => ({
      ...q(`f${threadId}`, turn(`m${threadId}`, 1, { threadId })),
      notDue: true,
    }));
    expect(plan([...failed, q("a", turn("m3", 3, { threadId: "3" }))], [], limits)).toEqual([
      { kind: "wait", id: "f1" },
      { kind: "wait", id: "f2" },
      { kind: "start", id: "a" },
    ]);
  });

  it("still replaces a turn waiting out a retry with a newer message in its thread (NIC-2207)", () => {
    const failed = { ...q("a", turn("m1", 1)), notDue: true };
    expect(plan([failed, q("b", turn("m2", 2))], [], limits)).toEqual([
      { kind: "drop", id: "a", reason: "superseded" },
      { kind: "start", id: "b" },
    ]);
  });

  it("makes another person's turn in the thread wait, however late or early it was written (NIC-2251)", () => {
    const ben = { userId: "U-ben" };
    const running = [run(turn("m2", 2))];
    for (const second of [1, 3]) {
      const other = q("b", turn("mb", second, ben));
      expect(plan([other], running, limits)).toEqual([{ kind: "wait", id: "b" }]);
      // The asker's own newer message still replaces theirs, and Ben's waits for that one.
      expect(plan([other, q("a", turn("m4", 4))], running, limits)).toEqual([
        { kind: "wait", id: "b" },
        { kind: "interrupt", id: "run-m2", messageId: "m2", reason: "newer-message" },
        { kind: "start", id: "a" },
      ]);
    }
  });

  it("starts each person's newest turn in a thread, one at a time, first asked first (NIC-2251)", () => {
    const ben = { userId: "U-ben" };
    const queued = [
      q("b2", turn("m4", 4, ben)),
      q("a", turn("m2", 2)),
      q("b1", turn("m1", 1, ben)),
    ];
    expect(plan(queued, [], limits)).toEqual([
      { kind: "drop", id: "b1", reason: "superseded" },
      { kind: "wait", id: "b2" },
      { kind: "start", id: "a" },
    ]);
    // One waiting out a retry doesn't hold up the next person.
    const retrying = [{ ...q("a", turn("m2", 2)), notDue: true }, q("b2", turn("m4", 4, ben))];
    expect(plan(retrying, [], limits)).toEqual([
      { kind: "wait", id: "a" },
      { kind: "start", id: "b2" },
    ]);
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

describe("a routine's run on the queue (NIC-1959)", () => {
  /** A routine's run, answering in its header message's thread, created by U-ana. */
  function routine(header: string, second: number, place: Partial<TurnJob> = {}): RunJob {
    return {
      ...turn(header, second, { threadId: header, ...place }),
      kind: "routine",
      routineId: "7",
    } as RunJob;
  }
  const runRoutine = (job: RunJob): RunningTurn => ({ id: `run-${job.messageId}`, job });

  it("starts like a turn, and counts toward its workspace's cap", () => {
    expect(plan([q("r", routine("h1", 1))], [], limits)).toEqual([{ kind: "start", id: "r" }]);
    const busy = [run(turn("m1", 1, { threadId: "a" })), run(turn("m2", 1, { threadId: "b" }))];
    expect(plan([q("r", routine("h1", 2))], busy, limits)).toEqual([{ kind: "wait", id: "r" }]);
  });

  it("is stopped by its creator's newer message in its thread, and by nobody else's (NIC-2251)", () => {
    const running = [runRoutine(routine("h1", 1))];
    const reply = (userId: string) => q("t", turn("m2", 5, { threadId: "h1", userId }));
    expect(plan([reply("U-ben")], running, limits)).toEqual([{ kind: "wait", id: "t" }]);
    expect(plan([reply("U-ana")], running, limits)).toEqual([
      { kind: "interrupt", id: "run-h1", messageId: "h1", reason: "newer-message" },
      { kind: "start", id: "t" },
    ]);
    // Still waiting for a place, it keeps its turn, which comes first.
    expect(plan([reply("U-ben"), q("r", routine("h1", 1))], [], limits)).toEqual([
      { kind: "wait", id: "t" },
      { kind: "start", id: "r" },
    ]);
  });

  it("lets only the routine's creator stop its run (NIC-1942)", () => {
    const running = [runRoutine(routine("h1", 1))];
    expect(
      plan([q("s", stop("h1", 3, { threadId: "h1", userId: "U-ben" }))], running, limits),
    ).toEqual([{ kind: "drop", id: "s", reason: "not-asker" }]);
    expect(plan([q("s", stop("h1", 3, { threadId: "h1" }))], running, limits)).toEqual([
      { kind: "interrupt", id: "run-h1", messageId: "h1", reason: "stop-pressed" },
      { kind: "drop", id: "s", reason: "stopped" },
    ]);
    // Queued, too: someone else's stop leaves it to start, and its creator's drops it.
    const queued = q("r", routine("h1", 1));
    expect(
      plan([queued, q("s", stop("h1", 2, { threadId: "h1", userId: "U-ben" }))], [], limits),
    ).toEqual([
      { kind: "drop", id: "s", reason: "not-asker" },
      { kind: "start", id: "r" },
    ]);
    expect(plan([queued, q("s", stop("h1", 2, { threadId: "h1" }))], [], limits)).toEqual([
      { kind: "drop", id: "s", reason: "stopped" },
      { kind: "drop", id: "r", reason: "stopped" },
    ]);
  });
});

describe("who gets a free place (NIC-2570)", () => {
  const dm = (id: string, second: number, userId: string) =>
    turn(id, second, { userId, threadId: id });
  const nine = (id: string, second: number): RunJob => ({
    ...dm(id, second, "U-admin"),
    kind: "routine",
    routineId: id,
  });
  const started = (queued: QueuedJob[], running: RunningTurn[], places: number): string[] =>
    plan(queued, running, { maxRunningPerWorkspace: places })
      .filter((step) => step.kind === "start")
      .map((step) => step.id);

  it("starts someone else's question before one person's third DM", () => {
    const ana = ["a1", "a2", "a3"].map((id, at) => q(id, dm(id, at, "U-ana")));
    expect(started([...ana, q("b", dm("b", 9, "U-ben"))], [], 3)).toEqual(["a1", "b", "a2"]);
  });

  it("counts what already runs", () => {
    const running = [run(dm("a1", 1, "U-ana"))];
    const queued = [q("a2", dm("a2", 2, "U-ana")), q("b", dm("b", 3, "U-ben"))];
    expect(started(queued, running, 2)).toEqual(["b"]);
  });

  it("counts all routines as one asker, and still runs one while new people keep asking", () => {
    const routines = [q("r1", nine("r1", 1)), q("r2", nine("r2", 2))];
    const people = ["U-ana", "U-ben"].map((user, at) => q(user, dm(user, 5 + at, user)));
    expect(started([...routines, ...people], [], 2)).toEqual(["r1", "U-ana"]);
    expect(started([...routines, ...people], [], 4)).toEqual(["r1", "U-ana", "U-ben", "r2"]);
  });

  it("gives one person every place when nobody else asks", () => {
    const ana = ["a1", "a2", "a3"].map((id, at) => q(id, dm(id, at, "U-ana")));
    expect(started(ana, [], 2)).toEqual(["a1", "a2"]);
  });

  it("doesn't pass over a thread where someone else waits behind a busy asker", () => {
    const running = [run(dm("a1", 1, "U-ana"))];
    const queued = [
      q("a2", turn("m2", 2, { threadId: "t" })),
      q("b", turn("m3", 3, { threadId: "t", userId: "U-ben" })),
      q("c", dm("c", 4, "U-carl")),
    ];
    expect(started(queued, running, 2)).toEqual(["a2"]);
  });

  it("counts a stopped turn's place as free at once", () => {
    const running = [run(dm("a1", 1, "U-ana")), run(dm("b1", 1, "U-ben"))];
    const queued = [
      q("b2", dm("b2", 2, "U-ben")),
      q("a2", dm("a2", 3, "U-ana")),
      q("s", stop("a1", 4, { threadId: "a1" })),
    ];
    expect(started(queued, running, 2)).toEqual(["a2"]);
  });
});
