import { afterEach, describe, expect, it, vi } from "vitest";

import type { AudienceSource, ChannelMember } from "../audience/index.js";
import type { PendingAction, RunPlace } from "../contracts/index.js";
import { createDecide } from "../policy/index.js";
import {
  createThreadOutcomePost,
  RESULT_WAIT_MS,
  tellAskerPatiently,
  tellAskerThenThread,
  THREAD_POST_MS,
  THREAD_POST_SPARE_MS,
  type ThreadOutcomeLine,
} from "./index.js";

const slack = { platform: "slack", workspaceId: "T1" } as const;
const place: RunPlace = { channelId: "C1", threadId: "100.0" };
const people: Record<string, string> = { U1: "p-ana", U2: "p-ben" };

const action: PendingAction = {
  id: "a1",
  runId: "r1",
  principal: { personId: "p-ana", chat: { ...slack, userId: "U1" } },
  tool: "linear__save_issue",
  args: { title: "Secret plan" },
  summary: { title: "Run linear__save_issue", rows: [], consequences: [], destructive: true },
  revision: 1,
  approvers: ["p-ana"],
  state: "done",
  createdAt: "2026-12-18T10:00:00.000Z",
  expiresAt: "2026-12-18T11:00:00.000Z",
  decidedBy: "p-ana",
  decidedAt: "2026-12-18T10:01:00.000Z",
  place,
};

const asker: ChannelMember = { account: { ...slack, userId: "U1" }, kind: "person" };
const ben: ChannelMember = { account: { ...slack, userId: "U2" }, kind: "person" };
const bot: ChannelMember = { account: { ...slack, userId: "UBOT" }, kind: "self" };

function setup(members: readonly ChannelMember[], admitted = true) {
  const posted: ThreadOutcomeLine[] = [];
  const asked: { channelId: string }[] = [];
  const audience: AudienceSource = {
    members: async (_workspace, channelId) => {
      asked.push({ channelId });
      return members;
    },
    personFor: async (account) => people[account.userId],
    readable: async () => [],
  };
  const post = createThreadOutcomePost({
    admitted: async () => admitted,
    audience,
    decide: createDecide({ linkHosts: [] }),
    post: async (line) => void posted.push(line),
  });
  return { post, posted, asked };
}

describe("a result DM the chat app rate-limits (NIC-2556)", () => {
  /** A DM that fails with each error in turn, then is sent. */
  function telling(failures: readonly Error[], remainingMs = 10 * 60_000) {
    const steps: string[] = [];
    const left = [...failures];
    const tell = tellAskerPatiently(
      async () => {
        steps.push("dm");
        const failure = left.shift();
        if (failure !== undefined) throw failure;
      },
      (error) =>
        error instanceof Error && error.message.startsWith("wait ")
          ? Number(error.message.slice(5))
          : undefined,
      () => remainingMs,
      async (ms) => void steps.push(`wait ${String(ms)}`),
    );
    return { steps, tell: () => tell(action, { state: "done" }) };
  }
  const limited = (ms: number) => new Error(`wait ${String(ms)}`);

  it("is sent once more after the wait asked for", async () => {
    const { steps, tell } = telling([limited(RESULT_WAIT_MS)]);
    await tell();
    expect(steps).toEqual(["dm", `wait ${String(RESULT_WAIT_MS)}`, "dm"]);
  });

  it("isn't sent a third time", async () => {
    const { steps, tell } = telling([limited(1_000), limited(2_000)]);
    await expect(tell()).rejects.toThrow("wait 2000");
    expect(steps).toEqual(["dm", "wait 1000", "dm"]);
  });

  it("isn't sent again after another error, too long a wait, or with too little time left", async () => {
    const short = THREAD_POST_SPARE_MS + 5_000;
    for (const { steps, tell } of [
      telling([new Error("timeout")]),
      telling([limited(RESULT_WAIT_MS + 1)]),
      telling([limited(5_001)], short),
    ]) {
      await expect(tell()).rejects.toThrow();
      expect(steps).toEqual(["dm"]);
    }
    const { steps, tell } = telling([limited(5_000)], short);
    await tell();
    expect(steps).toEqual(["dm", "wait 5000", "dm"]);
  });
});

describe("an approved write's outcome in its thread (NIC-1896)", () => {
  it("posts who asked, the tool and how it ended where everyone in the thread is staff", async () => {
    const { post, posted, asked } = setup([asker, ben, bot]);
    expect(await post(action, { state: "done" })).toBe("posted");
    expect(await post(action, { state: "failed" })).toBe("posted");
    expect(asked).toEqual([{ channelId: "C1" }, { channelId: "C1" }]);
    expect(posted).toEqual([
      { place, askerUserId: "U1", tool: "linear__save_issue", outcome: "done" },
      { place, askerUserId: "U1", tool: "linear__save_issue", outcome: "failed" },
    ]);
    // Neither the arguments nor the summary go with it.
    expect(JSON.stringify(posted)).not.toContain("Secret plan");
  });

  it("posts in a public channel, which the workspace's staff can open", async () => {
    const anyone: ChannelMember = { account: { ...slack, userId: "" }, kind: "anyone" };
    const { post, posted } = setup([anyone, asker, bot]);
    expect(await post(action, { state: "done" })).toBe("posted");
    expect(posted).toHaveLength(1);
  });

  it("posts nothing where a guest, another app or someone from another workspace can read the thread", async () => {
    const guest: ChannelMember = { account: { ...slack, userId: "U3" }, kind: "guest" };
    const app: ChannelMember = { account: { ...slack, userId: "U4" }, kind: "bot" };
    const outsider: ChannelMember = {
      account: { platform: "slack", workspaceId: "T2", userId: "U5" },
      kind: "person",
    };
    for (const other of [guest, app, outsider]) {
      const { post, posted } = setup([asker, other, bot]);
      expect(await post(action, { state: "done" })).toBe("refused");
      expect(posted).toEqual([]);
    }
  });

  it("posts nothing, and reads no audience, where a turn wouldn't be admitted now", async () => {
    const { post, posted, asked } = setup([asker, bot], false);
    expect(await post(action, { state: "done" })).toBe("not-admitted");
    expect(asked).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("posts nothing where no one but the asker can read the thread, as in their DM", async () => {
    const { post, posted } = setup([asker, bot]);
    expect(await post(action, { state: "failed" })).toBe("asker-only");
    expect(posted).toEqual([]);
  });

  it("posts nothing for an action with no thread", async () => {
    const { post, posted, asked } = setup([asker, bot]);
    const without: PendingAction = Object.fromEntries(
      Object.entries(action).filter(([key]) => key !== "place"),
    ) as unknown as PendingAction;
    expect(await post(without, { state: "done" })).toBe("no-place");
    expect(asked).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("throws when the audience can't be read, and posts nothing", async () => {
    const posted: ThreadOutcomeLine[] = [];
    const post = createThreadOutcomePost({
      admitted: async () => true,
      audience: {
        members: async () => {
          throw new Error("Slack is down");
        },
        personFor: async () => undefined,
        readable: async () => [],
      },
      decide: createDecide({ linkHosts: [] }),
      post: async (line) => void posted.push(line),
    });
    await expect(post(action, { state: "done" })).rejects.toThrow("Slack is down");
    expect(posted).toEqual([]);
  });
});

describe("telling the asker, then the thread (NIC-1896)", () => {
  it("sends the DM first, then the thread line", async () => {
    const order: string[] = [];
    const tell = tellAskerThenThread(
      async () => void order.push("dm"),
      async () => void order.push("thread"),
      () => 60_000,
    );
    await tell(action, { state: "done" });
    expect(order).toEqual(["dm", "thread"]);
  });

  it("posts nothing in the thread when the DM fails, and throws", async () => {
    const order: string[] = [];
    const tell = tellAskerThenThread(
      async () => {
        throw new Error("DM refused");
      },
      async () => void order.push("thread"),
      () => 60_000,
    );
    await expect(tell(action, { state: "done" })).rejects.toThrow("DM refused");
    expect(order).toEqual([]);
  });

  it("logs a thread post that fails by kind, and doesn't throw", async () => {
    const logs: unknown[] = [];
    const tell = tellAskerThenThread(
      async () => undefined,
      async () => {
        throw new TypeError("Secret plan");
      },
      () => 60_000,
      (message, detail) => logs.push({ message, detail }),
    );
    await tell(action, { state: "failed" });
    expect(logs).toEqual([
      {
        message: "coworker: couldn't post an approved write's outcome in its thread",
        detail: { actionId: "a1", outcome: "failed", error: "TypeError" },
      },
    ]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives up on a thread post that runs past its time, logs it and goes on", async () => {
    vi.useFakeTimers();
    const logs: unknown[] = [];
    const tell = tellAskerThenThread(
      async () => undefined,
      () => new Promise(() => undefined),
      () => 10 * 60_000,
      (message, detail) => logs.push({ message, detail }),
    );
    const told = tell(action, { state: "done" });
    await vi.advanceTimersByTimeAsync(THREAD_POST_MS);
    await told;
    expect(logs).toEqual([
      {
        message: "coworker: couldn't post an approved write's outcome in its thread",
        detail: { actionId: "a1", outcome: "done", error: "ThreadPostTimeoutError" },
      },
    ]);
  });

  it("gives a thread post no more than the worker's time left, less what it keeps back", async () => {
    vi.useFakeTimers();
    const logs: unknown[] = [];
    const tell = tellAskerThenThread(
      async () => undefined,
      () => new Promise(() => undefined),
      () => THREAD_POST_SPARE_MS + 5_000,
      (message, detail) => logs.push({ message, detail }),
    );
    const told = tell(action, { state: "done" });
    await vi.advanceTimersByTimeAsync(5_000);
    await told;
    expect(logs).toHaveLength(1);
  });

  it("starts no thread post without time to spare, and logs that", async () => {
    const posted: string[] = [];
    const logs: unknown[] = [];
    const tell = tellAskerThenThread(
      async () => undefined,
      async () => void posted.push("thread"),
      () => THREAD_POST_SPARE_MS,
      (message, detail) => logs.push({ message, detail }),
    );
    await tell(action, { state: "done" });
    expect(posted).toEqual([]);
    expect(logs).toEqual([
      {
        message: "coworker: no time left to post an approved write's outcome in its thread",
        detail: { actionId: "a1", outcome: "done" },
      },
    ]);
  });
});
