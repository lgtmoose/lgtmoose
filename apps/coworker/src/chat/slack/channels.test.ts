import { describe, expect, it } from "vitest";

import { SlackApiError, slackChannel, type SlackCall } from "./index.js";

function slack(channel: Record<string, unknown> | Error) {
  const log: Array<{ method: string; body: Record<string, unknown> }> = [];
  const call = (async (method: string, body: Record<string, unknown>) => {
    log.push({ method, body });
    if (channel instanceof Error) throw channel;
    return { ok: true, channel };
  }) as SlackCall;
  return { call, log };
}

describe("slackChannel (NIC-1477, NIC-1673)", () => {
  it("reads the channel each time, so a change counts from the next question", async () => {
    const { call, log } = slack({ id: "C1", is_ext_shared: true });
    const read = slackChannel(call);
    expect(await read("C1")).toEqual({
      shared: true,
      orgShared: false,
      archived: false,
      visibility: "public",
    });
    await read("C1");
    expect(log).toEqual([
      { method: "conversations.info", body: { channel: "C1" } },
      { method: "conversations.info", body: { channel: "C1" } },
    ]);
  });

  it("counts a channel invited to Slack Connect as shared", async () => {
    const read = slackChannel(slack({ is_pending_ext_shared: true }).call);
    expect(await read("C1")).toMatchObject({ shared: true });
  });

  it("leaves a channel of this workspace alone, an org-shared one too", async () => {
    for (const channel of [
      { is_ext_shared: false },
      { is_shared: true, is_org_shared: true },
      {},
    ]) {
      const read = slackChannel(slack(channel).call);
      expect(await read("C1")).toMatchObject({ shared: false });
    }
  });

  it("tells a channel shared across the Enterprise Grid org (NIC-1711)", async () => {
    for (const [channel, orgShared] of [
      [{ is_shared: true, is_org_shared: true }, true],
      [{ is_org_shared: false }, false],
      [{}, false],
    ] as const) {
      const read = slackChannel(slack(channel).call);
      expect(await read("C1")).toMatchObject({ orgShared });
    }
  });

  it("tells public and private channels from DMs and group DMs", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ is_private: false }, "public"],
      [{ is_private: true }, "private"],
      [{ is_im: true }, "direct"],
      [{ is_mpim: true, is_private: true }, "direct"],
    ];
    for (const [channel, visibility] of cases) {
      const read = slackChannel(slack(channel).call);
      expect(await read("C1"), JSON.stringify(channel)).toMatchObject({ visibility });
    }
  });

  it("throws when the channel can't be read", async () => {
    const read = slackChannel(slack(new SlackApiError("conversations.info", "missing_scope")).call);
    await expect(read("C1")).rejects.toThrow("missing_scope");
  });
});
