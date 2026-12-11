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
    expect(TurnJobSchema.parse({ ...event, kind: "stop" }).kind).toBe("stop");
  });

  it("refuses message text, so the queue holds nothing a person wrote", () => {
    const job = { ...event, kind: "turn", messageId: "1", text: "what were sales yesterday?" };
    expect(TurnJobSchema.safeParse(job).success).toBe(false);
  });

  it("refuses an unknown version or kind, and a turn without its message", () => {
    expect(TurnJobSchema.safeParse({ ...event, version: 2, kind: "stop" }).success).toBe(false);
    expect(TurnJobSchema.safeParse({ ...event, kind: "remember" }).success).toBe(false);
    expect(TurnJobSchema.safeParse({ ...event, kind: "turn" }).success).toBe(false);
  });

  it("refuses a time that isn't ISO-8601", () => {
    const job = { ...event, kind: "stop", receivedAt: "yesterday" };
    expect(TurnJobSchema.safeParse(job).success).toBe(false);
  });
});
