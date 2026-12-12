import { describe, expect, it } from "vitest";

import { SlackApiError, slackChannelState, type SlackCall } from "./index.js";

function slack(channel: Record<string, unknown> | Error) {
  const log: Array<{ method: string; body: Record<string, unknown> }> = [];
  const call = (async (method: string, body: Record<string, unknown>) => {
    log.push({ method, body });
    if (channel instanceof Error) throw channel;
    return { ok: true, channel };
  }) as SlackCall;
  return { call, log };
}

describe("slackChannelState (NIC-1477)", () => {
  it("reads the channel each time, so sharing it counts from the next question", async () => {
    const { call, log } = slack({ id: "C1", is_ext_shared: true });
    const state = slackChannelState(call);
    expect(await state("C1")).toEqual({ shared: true, paused: false });
    await state("C1");
    expect(log).toEqual([
      { method: "conversations.info", body: { channel: "C1" } },
      { method: "conversations.info", body: { channel: "C1" } },
    ]);
  });

  it("counts a channel invited to Slack Connect as shared", async () => {
    const state = slackChannelState(slack({ is_pending_ext_shared: true }).call);
    expect(await state("C1")).toEqual({ shared: true, paused: false });
  });

  it("leaves a channel of this workspace alone, an org-shared one too", async () => {
    for (const channel of [
      { is_ext_shared: false },
      { is_shared: true, is_org_shared: true },
      {},
    ]) {
      const state = slackChannelState(slack(channel).call);
      expect(await state("C1")).toEqual({ shared: false, paused: false });
    }
  });

  it("throws when the channel can't be read", async () => {
    const state = slackChannelState(
      slack(new SlackApiError("conversations.info", "missing_scope")).call,
    );
    await expect(state("C1")).rejects.toThrow("missing_scope");
  });
});
