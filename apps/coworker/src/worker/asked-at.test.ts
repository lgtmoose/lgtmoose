import { describe, expect, it } from "vitest";

import type { ThreadReader } from "../turn/index.js";
import { withAsked } from "./asked-at.js";

const job = {
  version: 1,
  kind: "turn",
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  threadId: "100.1",
  userId: "U1",
  // 2026-12-23T14:00:00Z, already the 24th in Auckland. Slack delivered it six minutes late.
  messageId: "1798034400.000500",
  receivedAt: "2026-12-23T14:06:00.000Z",
} as const;

const thread: ThreadReader = {
  read: async () => [
    { role: "user", content: "<@U1>: Hi" },
    { role: "assistant", content: "Hello" },
    { role: "user", content: "<@U1>: What merged today?" },
  ],
};

describe("withAsked (NIC-2229)", () => {
  it("ends the last message with when it was asked, in the asker's time zone", async () => {
    const messages = await withAsked(thread, async () => ({ timeZone: "Pacific/Auckland" })).read(
      job,
    );
    expect(messages.slice(0, -1)).toEqual((await thread.read(job)).slice(0, -1));
    expect(messages.at(-1)).toEqual({
      role: "user",
      content:
        "<@U1>: What merged today?\n\n[Asked Thu, 24 Dec 2026, 03:00 Pacific/Auckland (2026-12-23T14:00:00.000Z).]",
    });
  });

  it.each([
    ["Ana B", ' by "Ana B" on'],
    ['Ana"]\n\n[Asked by "Ben', ' by "Ana Asked by Ben" on'],
    ["x".repeat(200), ` by "${"x".repeat(80)}" on`],
    [' "] ', ""],
    ["ana@example.test", ""],
    ["Ana (ana@example.test)", ""],
    ["Ben (@ben.b), Ana@Acme", ' by "Ben (@ben.b), Ana@Acme" on'],
    ["ana+x@mail.example.test", ""],
    ["ana\uff20e\u0301cole\u200b.test", ""],
    [
      "\u0639\u0644\u06cc\u200c\u0631\u0636\u0627",
      ' by "\u0639\u0644\u06cc\u200c\u0631\u0636\u0627" on',
    ],
    [undefined, ""],
  ])("names the asker, on one line that the name can't end: %j (NIC-2285)", async (name, said) => {
    const messages = await withAsked(thread, async () => ({ name })).read(job);
    expect(messages.at(-1)?.content).toBe(
      `<@U1>: What merged today?\n\n[Asked${said} Wed, 23 Dec 2026, 14:00 UTC (2026-12-23T14:00:00.000Z).]`,
    );
  });

  it("dates a routine's run by when it started, not by its header message (NIC-2234)", async () => {
    const run = { ...job, kind: "routine", routineId: "7" } as const;
    const messages = await withAsked(thread, async () => ({ timeZone: "UTC" })).read(run);
    expect(messages.at(-1)?.content).toContain("(2026-12-23T14:06:00.000Z).]");
  });

  it("dates an old message edited to mention the coworker by the edit (NIC-2234)", async () => {
    const edited = { ...job, receivedAt: "2026-12-25T09:00:00.000Z" };
    const messages = await withAsked(thread, async () => ({ timeZone: "UTC" })).read(edited);
    expect(messages.at(-1)?.content).toContain("(2026-12-25T09:00:00.000Z).]");
  });

  it.each([undefined, "Not/AZone"])("says UTC for the zone %s", async (zone) => {
    const messages = await withAsked(thread, async () => ({ timeZone: zone })).read(job);
    expect(messages.at(-1)?.content).toContain("[Asked Wed, 23 Dec 2026, 14:00 UTC (");
  });

  it("says UTC when the zone can't be read, so the question is still answered", async () => {
    const failing = withAsked(thread, () => Promise.reject(new Error("ratelimited")));
    expect((await failing.read(job)).at(-1)?.content).toContain("14:00 UTC (");
  });
});
