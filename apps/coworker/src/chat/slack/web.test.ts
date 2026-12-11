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
  it("posts JSON with the bot token and returns Slack's answer", async () => {
    const { f, calls } = fakeFetch(() => Response.json({ ok: true, ts: "1.2" }));
    const call = createSlackCall({ token: "xoxb-1", timeoutMs: 1000, fetch: f });

    await expect(call("chat.postMessage", { channel: "C1" })).resolves.toEqual({
      ok: true,
      ts: "1.2",
    });
    expect(calls[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe("Bearer xoxb-1");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ channel: "C1" });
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
