import { describe, expect, it } from "vitest";

import { noticeReply } from "../../reply/index.js";
import { createSlackPoster, type SlackCall } from "./index.js";

function recorder(answer: (method: string, body: Record<string, unknown>) => Promise<unknown>) {
  const log: Array<{ method: string; body: Record<string, unknown> }> = [];
  const call = (async (method: string, body: Record<string, unknown>) => {
    log.push({ method, body });
    return (await answer(method, body)) as never;
  }) as SlackCall;
  return { call, log };
}

describe("createSlackPoster", () => {
  it("posts in the thread and returns the message's ts", async () => {
    const { call, log } = recorder(async () => ({ ok: true, ts: "9.9" }));
    const poster = createSlackPoster(call);

    await expect(
      poster.post({ channelId: "C1", threadId: "1.0" }, noticeReply("Hi")),
    ).resolves.toBe("9.9");
    expect(log[0]).toMatchObject({
      method: "chat.postMessage",
      body: { channel: "C1", thread_ts: "1.0", text: "Hi", unfurl_links: false },
    });
  });

  it("sends updates to one message in order, each after the last settles, even when one fails", async () => {
    const releases: Array<() => void> = [];
    const order: string[] = [];
    const { call } = recorder(async (_method, body) => {
      order.push(`start ${String(body.text)}`);
      await new Promise<void>((resolve) => releases.push(resolve));
      order.push(`end ${String(body.text)}`);
      if (body.text === "preview") throw new Error("slow and failed");
      return { ok: true };
    });
    const poster = createSlackPoster(call);

    const first = poster.update("C1", "5.0", noticeReply("preview")).catch(() => "failed");
    const second = poster.update("C1", "5.0", noticeReply("final"));
    const other = poster.update("C1", "6.0", noticeReply("elsewhere"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The final update waits; another message's update doesn't.
    expect(order).toEqual(["start preview", "start elsewhere"]);

    releases.shift()!();
    await expect(first).resolves.toBe("failed");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toContain("start final");
    releases.shift()!();
    releases.shift()!();
    await Promise.all([second, other]);
    expect(order.indexOf("end preview")).toBeLessThan(order.indexOf("start final"));
  });

  it("opens the DM and posts each message in order", async () => {
    const { call, log } = recorder(async (method) =>
      method === "conversations.open" ? { ok: true, channel: { id: "D1" } } : { ok: true, ts: "1" },
    );
    const poster = createSlackPoster(call);

    await poster.dm({ platform: "slack", workspaceId: "T1", userId: "U1" }, [
      noticeReply("one"),
      noticeReply("two"),
    ]);
    expect(
      log.map((entry) => [entry.method, entry.body.channel ?? entry.body.users, entry.body.text]),
    ).toEqual([
      ["conversations.open", "U1", undefined],
      ["chat.postMessage", "D1", "one"],
      ["chat.postMessage", "D1", "two"],
    ]);
  });
});
