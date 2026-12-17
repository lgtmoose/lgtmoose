import { describe, expect, it } from "vitest";

import type { PendingAction } from "../../contracts/index.js";
import { createApprovalCardSender } from "./cards.js";
import type { SlackCall } from "./web.js";

const action: PendingAction = {
  id: "0b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e",
  runId: "run-1",
  principal: { personId: "p-ana", chat: { platform: "slack", workspaceId: "T1", userId: "U0ANA" } },
  tool: "linear__save_issue",
  args: { title: "Fix login" },
  summary: { title: "Run linear__save_issue", rows: [], consequences: [], destructive: false },
  revision: 1,
  approvers: ["p-ana"],
  state: "pending",
  createdAt: "2030-01-02T03:00:00.000Z",
  expiresAt: "2030-01-02T04:00:00.000Z",
};

describe("createApprovalCardSender (NIC-1895)", () => {
  it("sends the card to the asker's own DM, without unfurling links", async () => {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const call = (async (method: string, body: Record<string, unknown>) => {
      calls.push({ method, body });
      return method === "conversations.open" ? { channel: { id: "D0ANA" } } : { ts: "1.2" };
    }) as unknown as SlackCall;
    await createApprovalCardSender(call)(action);
    expect(calls.map((c) => c.method)).toEqual(["conversations.open", "chat.postMessage"]);
    expect(calls[0]?.body).toEqual({ users: "U0ANA" });
    expect(calls[1]?.body).toMatchObject({
      channel: "D0ANA",
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(JSON.stringify(calls[1]?.body)).toContain(`${action.id}:1`);
  });

  it("throws when Slack opens no DM", async () => {
    const call = (async () => ({})) as unknown as SlackCall;
    await expect(createApprovalCardSender(call)(action)).rejects.toThrow("no channel");
  });
});
