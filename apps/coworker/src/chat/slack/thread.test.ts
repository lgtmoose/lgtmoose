import { describe, expect, it } from "vitest";

import type { TurnJob } from "../../contracts/index.js";
import { createSlackThreadReader, type SlackCall } from "./index.js";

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

function reader(pages: Array<{ messages: unknown[]; next?: string }>) {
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
});
