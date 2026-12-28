import { expect, it } from "vitest";

import type { TurnJob } from "../../contracts/index.js";
import { workingMessage } from "../../reply/index.js";
import {
  createEarlierFinder,
  createFailedLook,
  createLeftoverFinder,
  failedBlockId,
  type SlackCall,
} from "./index.js";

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

it("finds only the coworker's own notice that this question failed (NIC-2599)", async () => {
  const told = async (user: string, messageId: string) => {
    const blocks = [{ type: "section", block_id: failedBlockId({ ...job, messageId }) }];
    const call = async () => ({ ok: true, messages: [{ ts: "100.6", user, blocks }] });
    return (await createFailedLook(call as unknown as SlackCall, "UBOT")(job)).told;
  };
  expect(await told("UBOT", "100.5")).toBe(true);
  expect(await told("UBOT", "100.4")).toBe(false);
  expect(await told("U2", "100.5")).toBe(false);
  // A later try's message says that the question went on after an earlier try's notice.
  const notice = { user: "UBOT", blocks: [{ type: "section", block_id: failedBlockId(job) }] };
  const working = { user: "UBOT", ...workingMessage("100.5") };
  for (const [first, second, said] of [
    [notice, working, false],
    [working, notice, true],
  ] as const) {
    const messages = [
      { ...first, ts: "100.6" },
      { ...second, ts: "100.7" },
    ];
    const call = async () => ({ ok: true, messages });
    const look = await createFailedLook(call as unknown as SlackCall, "UBOT")(job);
    expect(look).toEqual({ left: [said ? "100.6" : "100.7"], told: said });
    // A new try replaces both.
    const earlier = await createEarlierFinder(call as unknown as SlackCall, "UBOT")(job);
    expect(earlier).toEqual(["100.6", "100.7"]);
  }
});

it("tells the notice of a lost part apart from an earlier try's failure (NIC-2626)", async () => {
  const said = async (restLost: boolean) => {
    const blocks = [{ type: "section", block_id: failedBlockId(job, restLost) }];
    const call = async () => ({ messages: [{ user: "UBOT", ts: "9.9", blocks }] });
    return (await createFailedLook(call as unknown as SlackCall, "UBOT")(job, true)).told;
  };
  expect([await said(false), await said(true)]).toEqual([false, true]);
});
