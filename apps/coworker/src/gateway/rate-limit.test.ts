import { describe, expect, it, vi } from "vitest";

import {
  RATE_LIMIT_BASE_WAIT_MS,
  RATE_LIMIT_MAX_WAIT_MS,
  RATE_LIMIT_RETRIES,
  retryAfterMs,
  retryOn429,
} from "./rate-limit.js";

const NOW = Date.parse("2026-12-17T12:00:00Z");
const URL_ = "https://mcp.example.com/mcp";

/** A fetch that answers each call with the next status, and the headers given for it. */
function answers(...replies: { status: number; retryAfter?: string }[]) {
  const sent: RequestInit[] = [];
  const fetchFn = vi.fn(async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push(init ?? {});
    const reply = replies[Math.min(sent.length - 1, replies.length - 1)]!;
    return new Response(reply.status === 429 ? "slow down" : "{}", {
      status: reply.status,
      headers: reply.retryAfter === undefined ? {} : { "retry-after": reply.retryAfter },
    });
  });
  return { fetchFn: fetchFn as unknown as typeof fetch, sent, calls: fetchFn };
}

function wrapped(fetchFn: typeof fetch) {
  const waits: number[] = [];
  const log = vi.fn();
  const retrying = retryOn429(fetchFn, {
    sleep: async (ms) => {
      waits.push(ms);
    },
    now: () => NOW,
    log,
  });
  return { retrying, waits, log };
}

const post = { method: "POST", body: '{"jsonrpc":"2.0"}' } as const;

describe("retryAfterMs (NIC-1906)", () => {
  it("reads whole seconds and HTTP dates, and nothing else", () => {
    expect(retryAfterMs("3", NOW)).toBe(3000);
    expect(retryAfterMs(" 0 ", NOW)).toBe(0);
    expect(retryAfterMs("Thu, 17 Dec 2026 12:00:02 GMT", NOW)).toBe(2000);
    // A date already past is no wait.
    expect(retryAfterMs("Thu, 17 Dec 2026 11:00:00 GMT", NOW)).toBe(0);
    for (const odd of [null, "", "-1", "1.5", "soon", "1e3"]) {
      expect(retryAfterMs(odd, NOW)).toBeUndefined();
    }
  });
});

describe("retryOn429 (NIC-1906)", () => {
  it("sends a request again after a 429, waiting what Retry-After asks", async () => {
    const { fetchFn, sent } = answers({ status: 429, retryAfter: "1" }, { status: 200 });
    const { retrying, waits, log } = wrapped(fetchFn);
    const response = await retrying(URL_, post);
    expect(response.status).toBe(200);
    expect(waits).toEqual([1000]);
    // The same request, body and all, goes again.
    expect(sent).toHaveLength(2);
    expect(sent[1]?.body).toBe(post.body);
    expect(log).toHaveBeenCalledWith("coworker: a source asked the coworker to wait (429)", {
      host: "mcp.example.com",
      waitMs: 1000,
      retry: 1,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("jsonrpc");
  });

  it("waits until a Retry-After date", async () => {
    const { fetchFn } = answers(
      { status: 429, retryAfter: "Thu, 17 Dec 2026 12:00:04 GMT" },
      { status: 200 },
    );
    const { retrying, waits } = wrapped(fetchFn);
    expect((await retrying(URL_, post)).status).toBe(200);
    expect(waits).toEqual([4000]);
  });

  it("backs off on its own when the source names no wait", async () => {
    const { fetchFn } = answers({ status: 429 }, { status: 429 }, { status: 200 });
    const { retrying, waits } = wrapped(fetchFn);
    expect((await retrying(URL_, post)).status).toBe(200);
    expect(waits).toEqual([RATE_LIMIT_BASE_WAIT_MS, RATE_LIMIT_BASE_WAIT_MS * 2]);
  });

  it("doesn't wait out a Retry-After past the cap, and returns the 429", async () => {
    const seconds = String(RATE_LIMIT_MAX_WAIT_MS / 1000 + 1);
    const { fetchFn, calls } = answers({ status: 429, retryAfter: seconds }, { status: 200 });
    const { retrying, waits } = wrapped(fetchFn);
    expect((await retrying(URL_, post)).status).toBe(429);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
  });

  it("doesn't wait past the request's budget, so nothing is sent after its call gave up", async () => {
    const { fetchFn, calls } = answers({ status: 429, retryAfter: "3" }, { status: 200 });
    // The 429 came back 28 s into a 30 s budget: a 3 s wait would end after the call has failed.
    let clock = NOW;
    const retrying = retryOn429(
      async (input, init) => {
        const response = await fetchFn(input, init);
        clock += 28_000;
        return response;
      },
      { now: () => clock, budgetMs: 30_000, sleep: async () => undefined, log: () => undefined },
    );
    expect((await retrying(URL_, post)).status).toBe(429);
    expect(calls).toHaveBeenCalledTimes(1);

    // With time left, the same 429 is waited out.
    const early = answers({ status: 429, retryAfter: "3" }, { status: 200 });
    const roomy = retryOn429(early.fetchFn, {
      now: () => NOW,
      budgetMs: 30_000,
      sleep: async () => undefined,
      log: () => undefined,
    });
    expect((await roomy(URL_, post)).status).toBe(200);
  });

  it("gives up after its retries and returns the last 429", async () => {
    const { fetchFn, calls } = answers({ status: 429, retryAfter: "0" });
    const { retrying, waits } = wrapped(fetchFn);
    expect((await retrying(URL_, post)).status).toBe(429);
    expect(calls).toHaveBeenCalledTimes(RATE_LIMIT_RETRIES + 1);
    expect(waits).toHaveLength(RATE_LIMIT_RETRIES);
  });

  it("passes any other answer straight through", async () => {
    for (const status of [200, 401, 500, 503]) {
      const { fetchFn, calls } = answers({ status, retryAfter: "1" });
      const { retrying, waits } = wrapped(fetchFn);
      expect((await retrying(URL_, post)).status).toBe(status);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(waits).toEqual([]);
    }
  });

  it("doesn't send a streamed body twice", async () => {
    const { fetchFn, calls } = answers({ status: 429, retryAfter: "0" }, { status: 200 });
    const { retrying } = wrapped(fetchFn);
    const body = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
    expect((await retrying(URL_, { method: "POST", body })).status).toBe(429);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it("stops waiting, and sends nothing more, when the request is aborted", async () => {
    const { fetchFn, calls } = answers({ status: 429, retryAfter: "5" }, { status: 200 });
    const retrying = retryOn429(fetchFn, { now: () => NOW, log: () => undefined });
    const abort = new AbortController();
    const sending = retrying(URL_, { ...post, signal: abort.signal });
    await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1));
    abort.abort(new Error("closed"));
    await expect(sending).rejects.toThrow("closed");
    expect(calls).toHaveBeenCalledTimes(1);
  });
});
