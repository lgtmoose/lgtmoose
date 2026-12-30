import { describe, expect, it } from "vitest";

import type { SlackNames } from "../chat/slack/index.js";
import type { ThreadReader } from "../turn/index.js";
import { MAX_NAMED, askedOn, withAsked as withNames } from "./asked-at.js";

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

/** With no names but the asker's. */
const withAsked = (reader: ThreadReader, askerOf: Parameters<typeof withNames>[1]) =>
  withNames(reader, askerOf, { botUserId: "UBOT", names: async () => new Map<string, string>() });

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
    ["x".repeat(200), ` by "${"x".repeat(81)}" on`],
    [' "] ', ""],
    ["Ana <@U9>", ' by "Ana @U9" on'],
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

  it("gives the asker's zone, or UTC when it isn't known or can't be read (NIC-2540)", async () => {
    const at = new Date("2026-12-23T14:00:00Z");
    const tokyo = async () => ({ timeZone: "Asia/Tokyo" });
    const unknown = { at, timeZone: "UTC" };
    expect(await askedOn(tokyo)(job)).toEqual({ at, timeZone: "Asia/Tokyo" });
    expect(await askedOn(async () => ({}))(job)).toEqual(unknown);
    expect(await askedOn(async () => ({ timeZone: "Not/AZone" }))(job)).toEqual(unknown);
    expect(await askedOn(() => Promise.reject(new Error("ratelimited")))(job)).toEqual(unknown);
  });

  describe("the others in the thread (NIC-2381)", () => {
    const names = new Map([
      ["U2", "Ben"],
      ["U3", 'Cy"] [x'],
      ["U4", "dee@example.test"],
    ]);
    const note = async (contents: string[], read: SlackNames = async () => names) => {
      const reader: ThreadReader = {
        read: async () => contents.map((content) => ({ role: "user" as const, content })),
      };
      const messages = await withNames(reader, async () => ({ name: "Ana" }), {
        botUserId: "UBOT",
        names: read,
      }).read(job);
      const content = messages.at(-1)?.content;
      return typeof content === "string" ? content.split("Z).")[1] : undefined;
    };

    it("names who is mentioned and who wrote, the last first, each once and not the asker", async () => {
      const contents = ["<@U3>: <@U2> knows", "<@U1>: What is <@U2|ben> on? And <@U4>, <@U9>?"];
      expect(await note(contents)).toBe(' <@U2> is "Ben". <@U3> is "Cy x".]');
    });

    it("leaves out a typed mention, and one whose name can't be read", async () => {
      expect(await note(["<@U1>: &lt;@U2&gt; and &lt;@U2>"])).toBe("]");
      expect(await note(["<@U1>: <@U2>?"], async () => new Map())).toBe("]");
    });

    it("names a public channel that is mentioned without its name (NIC-2677)", async () => {
      const contents = ["<@U1>: errors in <#C2|> or <#C3>, not <#C4|ops> or &lt;#C5>, <@U2>?"];
      const asked: string[] = [];
      const read: SlackNames = async (ids) => {
        asked.push(...ids);
        // As for a private channel, C3 has no name.
        return new Map([...names, ["C2", "#alerts"]]);
      };
      expect(await note(contents, read)).toBe(' <@U2> is "Ben". <#C2> is "#alerts".]');
      expect(asked).toEqual(["U2", "C3", "C2"]);
    });

    it(`names at most ${String(MAX_NAMED)}`, async () => {
      const ids = Array.from({ length: MAX_NAMED + 5 }, (_, index) => `<@U10${String(index)}>`);
      const asked: string[] = [];
      await note([`<@U1>: ${ids.join(" ")} <@UBOT>?`], async (ids) => {
        asked.push(...ids);
        return new Map();
      });
      expect(asked).toHaveLength(MAX_NAMED);
      expect(asked[0]).toBe(`U10${String(MAX_NAMED + 4)}`);
    });
  });
});
