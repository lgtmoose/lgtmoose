import { describe, expect, it } from "vitest";
import { TurnJobSchema } from "./turn-job.js";

const event = {
  version: 1,
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  threadId: "1700000000.000100",
  userId: "U1",
  receivedAt: "2027-01-04T09:00:00.000Z",
} as const;

describe("TurnJobSchema", () => {
  it("reads a turn and a stop", () => {
    expect(TurnJobSchema.parse({ ...event, kind: "turn", messageId: "1700000000.000200" })).toEqual(
      { ...event, kind: "turn", messageId: "1700000000.000200" },
    );
    expect(TurnJobSchema.parse({ ...event, kind: "stop", messageId: "1" }).kind).toBe("stop");
  });

  it("refuses message text, so the queue holds nothing a person wrote", () => {
    const job = { ...event, kind: "turn", messageId: "1", text: "what were sales yesterday?" };
    expect(TurnJobSchema.safeParse(job).success).toBe(false);
  });

  it("refuses an unknown version or kind, and a turn or stop without its message", () => {
    const job = { ...event, kind: "stop", messageId: "1" };
    expect(TurnJobSchema.safeParse({ ...job, version: 2 }).success).toBe(false);
    expect(TurnJobSchema.safeParse({ ...job, kind: "remember" }).success).toBe(false);
    expect(TurnJobSchema.safeParse({ ...event, kind: "turn" }).success).toBe(false);
    // A stop must name its turn: the queue doesn't keep order.
    expect(TurnJobSchema.safeParse({ ...event, kind: "stop" }).success).toBe(false);
  });

  it("reads a routine run, which names its routine and its header message", () => {
    const job = { ...event, kind: "routine", routineId: "r1", messageId: "1700000000.000100" };
    expect(TurnJobSchema.parse(job)).toEqual(job);
    expect(TurnJobSchema.safeParse({ ...job, routineId: "" }).success).toBe(false);
    expect(TurnJobSchema.safeParse({ ...event, kind: "routine", routineId: "r1" }).success).toBe(
      false,
    );
    expect(TurnJobSchema.safeParse({ ...event, kind: "routine", messageId: "1" }).success).toBe(
      false,
    );
  });

  it("refuses a routine's prompt, which the worker reads from the store by id", () => {
    const job = { ...event, kind: "routine", routineId: "r1", messageId: "1", prompt: "sales?" };
    expect(TurnJobSchema.safeParse(job).success).toBe(false);
  });

  it("refuses a time that isn't ISO-8601", () => {
    const job = { ...event, kind: "stop", messageId: "1", receivedAt: "yesterday" };
    expect(TurnJobSchema.safeParse(job).success).toBe(false);
  });
});
