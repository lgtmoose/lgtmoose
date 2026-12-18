import { describe, expect, it } from "vitest";

import type { TurnJob } from "../contracts/index.js";
import type { ThreadReader } from "../turn/index.js";
import { createRoutineThreadReader } from "./reader.js";
import type { Routine, RoutineStore } from "./store.js";

const routine: Routine = {
  id: 7,
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  createdBy: "U-ana",
  schedule: "daily at 08:00",
  timeZone: "UTC",
  prompt: "What changed overnight?",
  nextRunAt: new Date("2027-01-04T08:00:00.000Z"),
};

const event = {
  version: 1,
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  threadId: "100.1",
  userId: "U-ana",
  receivedAt: "2027-01-04T08:00:00.000Z",
} as const;

const job = { ...event, kind: "routine", routineId: "7", messageId: "100.1" } as const;

function reader(stored: Routine | undefined) {
  const asked: string[] = [];
  const store: Pick<RoutineStore, "get"> = {
    async get(_platform, workspaceId, id) {
      asked.push(`${workspaceId}/${String(id)}`);
      return stored;
    },
  };
  const chat: ThreadReader = {
    async read() {
      return [{ role: "user", content: "from Slack" }];
    },
  };
  const routines = createRoutineThreadReader(store as RoutineStore, chat);
  return { asked, read: (job: Parameters<ThreadReader["read"]>[0]) => routines.read(job) };
}

describe("a routine's run is read from its store (NIC-1959)", () => {
  it("gives the routine's prompt as its creator's message", async () => {
    const { asked, read } = reader(routine);
    expect(await read(job)).toEqual([
      { role: "user", content: "<@U-ana>: What changed overnight?" },
    ]);
    expect(asked).toEqual(["T1/7"]);
  });

  it("reads a turn from chat", async () => {
    const { asked, read } = reader(routine);
    const turn: Extract<TurnJob, { kind: "turn" }> = { ...event, kind: "turn", messageId: "1" };
    expect(await read(turn)).toEqual([{ role: "user", content: "from Slack" }]);
    expect(asked).toEqual([]);
  });

  it("refuses a routine that is gone, paused or not the job's", async () => {
    await expect(reader(undefined).read(job)).rejects.toThrow();
    await expect(reader({ ...routine, pausedAt: new Date() }).read(job)).rejects.toThrow();
    await expect(reader({ ...routine, channelId: "C2" }).read(job)).rejects.toThrow();
    await expect(reader({ ...routine, createdBy: "U-ben" }).read(job)).rejects.toThrow();
    await expect(reader(routine).read({ ...job, routineId: "x" })).rejects.toThrow();
  });
});
