import { expect, it } from "vitest";

import type { TurnJob } from "../../contracts/index.js";
import { workingMessage } from "../../reply/index.js";
import { createLeftoverFinder, type SlackCall } from "./index.js";

const job = {
  version: 1,
  kind: "turn",
  platform: "slack",
  workspaceId: "T1",
  channelId: "C1",
  threadId: "100.1",
  userId: "U1",
  messageId: "100.5",
  receivedAt: "2027-01-04T09:00:00.000Z",
} satisfies TurnJob;

it("finds only the coworker's own message that still has this question's stop button (NIC-2321)", async () => {
  const find = (messages: unknown[]) =>
    createLeftoverFinder(
      (async () => ({ ok: true, messages })) as unknown as SlackCall,
      "UBOT",
    )(job);
  const others = [
    { ts: "100.5", user: "U1", text: "How?" },
    { ts: "100.6", user: "UBOT", text: "An answer", blocks: [{ type: "section" }] },
    { ts: "100.7", user: "UBOT", ...workingMessage("100.4") },
    { ts: "100.8", user: "U2", ...workingMessage("100.5") },
  ];
  await expect(find(others)).resolves.toEqual([]);
  const left = ["100.9", "101.0"].map((ts) => ({ ts, user: "UBOT", ...workingMessage("100.5") }));
  await expect(find([...others, ...left])).resolves.toEqual(["100.9", "101.0"]);
});
