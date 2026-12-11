import { describe, expect, it } from "vitest";

import { createSlackCall, SlackApiError } from "./index.js";

function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond(url, init);
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("createSlackCall", () => {
  it("posts a form with the bot token and returns Slack's answer", async () => {
    const { f, calls } = fakeFetch(() => Response.json({ ok: true, ts: "1.2" }));
    const call = createSlackCall({ token: "xoxb-1", timeoutMs: 1000, fetch: f });

    await expect(
      call("conversations.replies", {
        channel: "C1",
        inclusive: true,
        limit: 200,
        cursor: undefined,
      }),
    ).resolves.toEqual({ ok: true, ts: "1.2" });
    expect(calls[0]!.url).toBe("https://slack.com/api/conversations.replies");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("authorization")).toBe("Bearer xoxb-1");
    expect(headers.get("content-type")).toMatch(/^application\/x-www-form-urlencoded/);
    expect(Object.fromEntries(calls[0]!.init.body as URLSearchParams)).toEqual({
      channel: "C1",
      inclusive: "true",
      limit: "200",
    });
  });

  it("sends nested values such as blocks as JSON text", async () => {
    const { f, calls } = fakeFetch(() => Response.json({ ok: true }));
    const call = createSlackCall({ token: "t", timeoutMs: 1000, fetch: f });
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "Hi" } }];

    await call("chat.update", { channel: "C1", ts: "1.0", text: "Hi", blocks });
    const body = calls[0]!.init.body as URLSearchParams;
    expect(JSON.parse(body.get("blocks")!)).toEqual(blocks);
  });

  it("throws Slack's error code on ok: false", async () => {
    const { f } = fakeFetch(() => Response.json({ ok: false, error: "channel_not_found" }));
    const call = createSlackCall({ token: "t", timeoutMs: 1000, fetch: f });

    await expect(call("chat.update", {})).rejects.toMatchObject({
      name: "SlackApiError",
      code: "channel_not_found",
    });
  });

  it("throws a 429 with its Retry-After, without retrying", async () => {
    const { f, calls } = fakeFetch(
      () => new Response("", { status: 429, headers: { "retry-after": "7" } }),
    );
    const call = createSlackCall({ token: "t", timeoutMs: 1000, fetch: f });

    const error = await call("chat.update", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SlackApiError);
    expect(error).toMatchObject({ code: "ratelimited", retryAfter: 7 });
    expect(calls).toHaveLength(1);
  });

  it("leaves the wait unset when a 429 names none", async () => {
    const { f } = fakeFetch(() => new Response("", { status: 429 }));
    const call = createSlackCall({ token: "t", timeoutMs: 1000, fetch: f });

    const error = await call("chat.update", {}).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "ratelimited", retryAfter: undefined });
  });

  it("throws a Slack error when the answer isn't JSON", async () => {
    const { f } = fakeFetch(() => new Response("<html>", { status: 200 }));
    const call = createSlackCall({ token: "t", timeoutMs: 1000, fetch: f });

    await expect(call("chat.update", {})).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("gives up after its time limit", async () => {
    const { f } = fakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const call = createSlackCall({ token: "t", timeoutMs: 20, fetch: f });

    await expect(call("chat.update", {})).rejects.toMatchObject({ code: "timeout" });
  });
});
