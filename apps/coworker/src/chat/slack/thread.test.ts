import { describe, expect, it } from "vitest";

import type { TurnJob } from "../../contracts/index.js";
import { createSlackThreadReader, type SlackCall, type SlackThreadOptions } from "./index.js";

const job: Extract<TurnJob, { kind: "turn" }> = {
  version: 1,
  kind: "turn",
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  threadId: "100.000100",
  userId: "U1",
  messageId: "100.000500",
  receivedAt: "2027-01-04T09:00:00.000Z",
};

function reader(
  pages: Array<{ messages: unknown[]; next?: string }>,
  threadStart?: SlackThreadOptions["threadStart"],
) {
  const bodies: Array<Record<string, unknown>> = [];
  const call = (async (_method: string, body: Record<string, unknown>) => {
    bodies.push(body);
    const page = pages.shift()!;
    return {
      ok: true,
      messages: page.messages,
      response_metadata: { next_cursor: page.next ?? "" },
    };
  }) as SlackCall;
  return {
    bodies,
    read: createSlackThreadReader(call, {
      botUserId: "UBOT",
      maxMessages: 50,
      maxMessageChars: 40,
      ...(threadStart === undefined ? {} : { threadStart }),
    }),
  };
}

describe("createSlackThreadReader", () => {
  it("reads the thread up to the asker's message as alternating turns, naming each speaker", async () => {
    const { read, bodies } = reader([
      {
        messages: [
          { ts: "100.000100", user: "U2", text: "Sales look odd" },
          { ts: "100.000200", user: "U1", text: "Agreed" },
          { ts: "100.000250", subtype: "channel_join", user: "U3", text: "joined" },
          { ts: "100.000300", user: "UBOT", text: "Here is what I found." },
          { ts: "100.000350", bot_id: "B9", text: "Another app" },
        ],
        next: "c2",
      },
      { messages: [{ ts: "100.000500", user: "U1", text: "<@UBOT> why?" }] },
    ]);

    await expect(read.read(job)).resolves.toEqual([
      { role: "user", content: "<@U2>: Sales look odd\n\n<@U1>: Agreed" },
      { role: "assistant", content: "Here is what I found." },
      { role: "user", content: "<@U1>: <@UBOT> why?" },
    ]);
    expect(bodies[0]).toMatchObject({
      channel: "C1",
      ts: "100.000100",
      latest: "100.000500",
      inclusive: true,
    });
    expect(bodies[1]).toMatchObject({ cursor: "c2" });
  });

  it("drops the coworker's messages before anyone spoke, and cuts long messages", async () => {
    const { read } = reader([
      {
        messages: [
          { ts: "100.000100", user: "UBOT", text: "Morning digest" },
          { ts: "100.000500", user: "U1", text: "x".repeat(50) },
        ],
      },
    ]);

    await expect(read.read(job)).resolves.toEqual([
      { role: "user", content: `<@U1>: ${"x".repeat(40)}\n[cut: the message was longer]` },
    ]);
  });

  it("leaves no half emoji where it cuts a long message (NIC-2064)", async () => {
    const text = `${"x".repeat(39)}🎉${"x".repeat(9)}`;
    const { read } = reader([{ messages: [{ ts: "100.000500", user: "U1", text }] }]);

    const [message] = await read.read(job);
    const content = typeof message?.content === "string" ? message.content : "";
    expect(content).toContain("[cut: the message was longer]");
    expect(content.isWellFormed()).toBe(true);
  });

  it("keeps the asker's message when it carries a file, and still skips others' system messages", async () => {
    const { read } = reader([
      {
        messages: [
          { ts: "100.000100", user: "U2", text: "Old question" },
          { ts: "100.000200", subtype: "channel_join", user: "U3", text: "joined" },
          { ts: "100.000300", user: "U2", subtype: "file_share", text: "chart" },
          { ts: "100.000500", user: "U1", subtype: "file_share", text: "What about this?" },
        ],
      },
    ]);

    await expect(read.read(job)).resolves.toEqual([
      { role: "user", content: "<@U2>: Old question\n\n<@U2>: chart\n\n<@U1>: What about this?" },
    ]);
  });

  it("counts the last messages after skipping the ones it doesn't read", async () => {
    const call = (async () => ({
      ok: true,
      messages: [
        { ts: "100.000100", user: "U2", text: "first" },
        { ts: "100.000200", bot_id: "B9", text: "app" },
        { ts: "100.000300", subtype: "channel_join", user: "U3", text: "joined" },
        { ts: "100.000500", user: "U1", text: "second" },
      ],
    })) as SlackCall;
    const read = createSlackThreadReader(call, {
      botUserId: "UBOT",
      maxMessages: 2,
      maxMessageChars: 40,
    });

    await expect(read.read(job)).resolves.toEqual([
      { role: "user", content: "<@U2>: first\n\n<@U1>: second" },
    ]);
  });

  it("refuses a thread whose last message isn't the asker's", async () => {
    const { read } = reader([{ messages: [{ ts: "100.000100", user: "U2", text: "hi" }] }]);

    await expect(read.read(job)).rejects.toThrow("asker's message");
  });

  it("ignores messages after the asker's, even if Slack returns them", async () => {
    const { read } = reader([
      {
        messages: [
          { ts: "100.000500", user: "U1", text: "question" },
          { ts: "100.000900", user: "U2", text: "later" },
        ],
      },
    ]);

    await expect(read.read(job)).resolves.toEqual([{ role: "user", content: "<@U1>: question" }]);
  });

  describe("a thread the coworker started (NIC-1960)", () => {
    const messages = [
      { ts: "100.000100", user: "UBOT", text: "*Routine 7*: header" },
      { ts: "100.000200", user: "UBOT", text: "Two PRs merged." },
      { ts: "100.000500", user: "U1", text: "Which two?" },
    ];

    it("starts with the message threadStart gives for its first one, keeping the answer", async () => {
      const seen: string[] = [];
      const { read } = reader([{ messages }], async (rootText, asked) => {
        seen.push(`${rootText} ${asked.messageId}`);
        return "<@U-ana>: What changed overnight?";
      });
      await expect(read.read(job)).resolves.toEqual([
        { role: "user", content: "<@U-ana>: What changed overnight?" },
        { role: "assistant", content: "Two PRs merged." },
        { role: "user", content: "<@U1>: Which two?" },
      ]);
      expect(seen).toEqual(["*Routine 7*: header 100.000500"]);
    });

    it("reads as before when threadStart gives nothing", async () => {
      const { read } = reader([{ messages }], async () => undefined);
      await expect(read.read(job)).resolves.toEqual([
        { role: "user", content: "<@U1>: Which two?" },
      ]);
    });

    it("doesn't ask about a thread a person started", async () => {
      let asked = false;
      const { read } = reader(
        [
          {
            messages: [
              { ts: "100.000100", user: "U2", text: "*Routine 7*: header" },
              { ts: "100.000500", user: "U1", text: "Which two?" },
            ],
          },
        ],
        async () => {
          asked = true;
          return "prompt";
        },
      );
      await read.read(job);
      expect(asked).toBe(false);
    });
  });
});
