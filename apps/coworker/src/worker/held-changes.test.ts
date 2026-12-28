import { describe, expect, it, vi } from "vitest";

import type { ThreadReader } from "../turn/index.js";
import { withHeldChanges } from "./held-changes.js";

const job = {
  version: 1,
  kind: "turn",
  platform: "slack",
  workspaceId: "T1",
  channelId: "D1",
  threadId: "100.1",
  userId: "U1",
  messageId: "100.3",
  receivedAt: "2026-12-23T14:06:00.000Z",
} as const;

const thread: ThreadReader = {
  read: async () => [
    { role: "assistant", content: "It waits for your approval." },
    { role: "user", content: "<@U1>: Was it made?" },
  ],
};

describe("withHeldChanges (NIC-2588)", () => {
  it("ends the question with how each earlier change stands", async () => {
    const messages = await withHeldChanges(thread, async () => ({
      lines: ["one", "two"],
      more: false,
    })).read(job);
    expect(messages).toEqual([
      { role: "assistant", content: "It waits for your approval." },
      {
        role: "user",
        content:
          "<@U1>: Was it made?\n\n[The changes you held earlier in this thread, as they stand now. One held in another thread may not be the one this thread is about: if that isn't clear, say so. Oldest first, but those held in the same second can be in any order:\n1. one\n2. two]",
      },
    ]);
  });

  it("says when older changes are left out", async () => {
    const standings = async () => ({ lines: ["one"], more: true });
    const messages = await withHeldChanges(thread, standings).read(job);
    expect(messages.at(-1)?.content).toContain("Only the latest 1: older ones are left out.");
  });

  it.each([
    ["a channel", { ...job, channelId: "C1" }],
    ["a group DM", { ...job, channelId: "G1" }],
    ["a routine's run", { ...job, kind: "routine", routineId: "7" } as const],
  ])("adds nothing and reads nothing in %s", async (_, other) => {
    const standings = vi.fn(async () => ({ lines: ["one"], more: false }));
    const messages = await withHeldChanges(thread, standings).read(other);
    expect(messages).toEqual(await thread.read(other));
    expect(standings).not.toHaveBeenCalled();
  });

  it("adds nothing when no change was held", async () => {
    const messages = await withHeldChanges(thread, async () => ({ lines: [], more: false })).read(
      job,
    );
    expect(messages).toEqual(await thread.read(job));
  });

  it("still answers when they can't be read, and logs the error's name only", async () => {
    const log = vi.fn();
    const failing = () => Promise.reject(new TypeError("secret"));
    const messages = await withHeldChanges(thread, failing, log).read(job);
    expect(messages).toEqual(await thread.read(job));
    expect(log.mock.calls).toEqual([
      ["coworker: couldn't read what became of a thread's held changes", { error: "TypeError" }],
    ]);
  });
});
