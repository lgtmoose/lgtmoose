import { describe, expect, it } from "vitest";

import type { PendingAction } from "../../contracts/index.js";
import {
  createActionResultSender,
  createApprovalCardSender,
  createThreadOutcomePoster,
  threadOutcomeText,
} from "./cards.js";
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

describe("createActionResultSender (NIC-1899)", () => {
  function recording() {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const call = (async (method: string, body: Record<string, unknown>) => {
      calls.push({ method, body });
      return method === "conversations.open" ? { channel: { id: "D0ANA" } } : { ts: "1.3" };
    }) as unknown as SlackCall;
    return { calls, call };
  }

  it("tells the asker by DM that the change ran, with no buttons", async () => {
    const { calls, call } = recording();
    await createActionResultSender(call)({ ...action, state: "approved" }, { state: "done" });
    expect(calls.map((c) => c.method)).toEqual(["conversations.open", "chat.postMessage"]);
    expect(calls[0]?.body).toEqual({ users: "U0ANA" });
    expect(calls[1]?.body).toMatchObject({
      channel: "D0ANA",
      text: "A change you asked for (`linear__save_issue`): Approved, and it ran.",
      unfurl_links: false,
      unfurl_media: false,
    });
    expect(JSON.stringify(calls[1]?.body)).not.toContain('"actions"');
  });

  it("tells the asker that it failed, and why, in fixed wording", async () => {
    const { calls, call } = recording();
    await createActionResultSender(call)(
      { ...action, state: "approved" },
      { state: "failed", failure: "no-write-token" },
    );
    expect(calls[1]?.body).toMatchObject({
      text: "A change you asked for (`linear__save_issue`): Approved, but it failed when it ran. Its source has no write access set up, so nothing was sent.",
    });
    expect(JSON.stringify(calls[1]?.body)).toContain("Its source has no write access set up");
  });

  it("adds an Undo button and until when, for a write that may be undone (NIC-1912)", async () => {
    const { calls, call } = recording();
    const asked: string[] = [];
    await createActionResultSender(call, async (ran) => {
      asked.push(ran.id);
      return { writeId: ran.id, until: new Date("2030-01-02T04:10:00.000Z") };
    })({ ...action, state: "approved" }, { state: "done" });
    expect(asked).toEqual([action.id]);
    const body = JSON.stringify(calls[1]?.body);
    expect(body).toContain("You can undo it until 2030-01-02T04:10:00.000Z.");
    expect(body).toContain(`"action_id":"coworker_undo"`);
    expect(body).toContain(`"value":"${action.id}"`);
  });

  it("sends no Undo button when the write can't be undone, or when that can't be read", async () => {
    for (const undoOffer of [
      async () => undefined,
      async () => {
        throw new Error("database down");
      },
    ]) {
      const { calls, call } = recording();
      const logs: unknown[] = [];
      await createActionResultSender(call, undoOffer, (message, detail) =>
        logs.push({ message, detail }),
      )({ ...action, state: "approved" }, { state: "done" });
      expect(calls[1]?.body).toMatchObject({
        text: "A change you asked for (`linear__save_issue`): Approved, and it ran.",
      });
      expect(JSON.stringify(calls[1]?.body)).not.toContain('"actions"');
      expect(JSON.stringify(logs)).not.toContain("database down");
    }
  });

  it("offers a failed undo again, for its write, when nothing was sent (NIC-2261)", async () => {
    const { calls, call } = recording();
    await createActionResultSender(call, async () => ({
      writeId: "the-write",
      until: new Date("2030-01-02T04:10:00.000Z"),
    }))({ ...action, state: "approved" }, { state: "failed", failure: "writes-off" });
    const body = JSON.stringify(calls[1]?.body);
    expect(body).toContain("An admin turned writes off, for this source or for every source");
    expect(body).toContain("You can try the undo again until 2030-01-02T04:10:00.000Z.");
    expect(body).toContain(`"value":"the-write"`);
  });

  it("never asks about undo for a write that may have been sent", async () => {
    const { calls, call } = recording();
    await createActionResultSender(call, async () => {
      throw new Error("asked about a failed write");
    })({ ...action, state: "approved" }, { state: "failed", failure: "source-failed" });
    expect(JSON.stringify(calls[1]?.body)).not.toContain('"actions"');
  });
});

describe("an approved write's outcome line in its thread (NIC-1896)", () => {
  const place = { channelId: "C1", threadId: "100.0" };

  it("posts it in the thread, with no blocks and no unfurls", async () => {
    const calls: { method: string; body: Record<string, unknown> }[] = [];
    const call = (async (method: string, body: Record<string, unknown>) => {
      calls.push({ method, body });
      return {};
    }) as SlackCall;
    await createThreadOutcomePoster(call)({
      place,
      askerUserId: "U0ANA",
      tool: "linear__save_issue",
      outcome: "done",
    });
    expect(calls).toEqual([
      {
        method: "chat.postMessage",
        body: {
          channel: "C1",
          thread_ts: "100.0",
          text: "<@U0ANA>'s write `linear__save_issue` was approved and ran.",
          unfurl_links: false,
          unfurl_media: false,
        },
      },
    ]);
  });

  it("says only that something went wrong with a failed write, which may still have run, and escapes a tool name a source chose", () => {
    expect(
      threadOutcomeText({
        place,
        askerUserId: "U0ANA",
        tool: "custom__a`b<!channel>&",
        outcome: "failed",
      }),
    ).toBe(
      "<@U0ANA>'s write `custom__a'b&lt;!channel&gt;&amp;` was approved, but something went wrong. They have the details by DM.",
    );
  });
});
