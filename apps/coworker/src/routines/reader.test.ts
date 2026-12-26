import { describe, expect, it } from "vitest";

import type { TurnJob } from "../contracts/index.js";
import { RoutineGoneError, type ThreadReader } from "../turn/index.js";
import { createRoutineThreadReader, routineRequest, routineThreadStart } from "./reader.js";
import { routineHeaderText } from "./scheduler.js";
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
    const paused = { ...routine, pausedAt: new Date() };
    await expect(reader(undefined).read(job)).rejects.toThrow(RoutineGoneError);
    await expect(reader(paused).read(job)).rejects.toThrow(RoutineGoneError);
    const other = "isn't this job's";
    await expect(reader({ ...routine, channelId: "C2" }).read(job)).rejects.toThrow(other);
    await expect(reader({ ...routine, createdBy: "U-ben" }).read(job)).rejects.toThrow(other);
    await expect(reader(routine).read({ ...job, routineId: "x" })).rejects.toThrow();
  });
});

describe("a reply in a routine's thread starts with its prompt (NIC-1960)", () => {
  const reply = { ...event, kind: "turn", messageId: "100.5", userId: "U-bo" } as const;
  const start = (stored: Routine | undefined) =>
    routineThreadStart({
      get: async (_platform, _workspace, id) => (id === 7 ? stored : undefined),
    });

  it("gives the prompt, said by the routine's creator, for its header", async () => {
    expect(await start(routine)(routineHeaderText(routine), reply)).toBe(
      "<@U-ana>: What changed overnight?",
    );
  });

  it("gives nothing for other text, a deleted or paused routine, or a routine in another channel", async () => {
    expect(
      await start({ ...routine, pausedAt: new Date(), pausedReason: "x" })(
        routineHeaderText(routine),
        reply,
      ),
    ).toBeUndefined();
    expect(await start(routine)("Morning digest", reply)).toBeUndefined();
    expect(await start(undefined)(routineHeaderText(routine), reply)).toBeUndefined();
    expect(
      await start({ ...routine, channelId: "C2" })(routineHeaderText(routine), reply),
    ).toBeUndefined();
  });
});

describe("a routine's run reads the webhook request that started it (NIC-1980)", () => {
  const asked: unknown[] = [];
  const read = (body: string | undefined) =>
    routineRequest({
      requestBody: async (...args) => {
        asked.push(args);
        return body;
      },
    });

  it("gives the body as untrusted text the workspace's staff may read", async () => {
    expect(await read("deploy failed")(job)).toEqual({
      path: "/webhook/body",
      value: "deploy failed",
      label: {
        source: "webhook",
        readers: { kind: "workspace", workspace: { platform: "slack", workspaceId: "T1" } },
        trusted: false,
      },
    });
    expect(asked).toEqual([[7, "100.1"]]);
  });

  it("gives nothing for a run with no body, or for a turn, which asks for none", async () => {
    expect(await read(undefined)(job)).toBeUndefined();
    asked.length = 0;
    expect(await read("x")({ ...event, kind: "turn", messageId: "100.1" })).toBeUndefined();
    expect(asked).toEqual([]);
  });
});
