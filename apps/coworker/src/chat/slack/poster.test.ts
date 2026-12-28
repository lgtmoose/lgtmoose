import { describe, expect, it, vi } from "vitest";

import { noticeReply } from "../../reply/index.js";
import { MessageGoneError, UpdateLimitedError } from "../../turn/index.js";
import { createSlackPoster, SlackApiError, type SlackCall } from "./index.js";
import { RATE_LIMIT_RESET_MS, RATE_LIMIT_WAIT_MS, UPDATE_RETRY_MS } from "./poster.js";

function recorder(answer: (method: string, body: Record<string, unknown>) => Promise<unknown>) {
  const log: Array<{ method: string; body: Record<string, unknown> }> = [];
  const call = (async (method: string, body: Record<string, unknown>) => {
    log.push({ method, body });
    return (await answer(method, body)) as never;
  }) as SlackCall;
  return { call, log };
}

/** A Slack that answers 429 to each request the script says, and the clock the poster waits on. */
function limited(retryAfter: (method: string, at: number) => number | undefined) {
  let clock = 0;
  const { call, log } = recorder(async (method) => {
    const wait = retryAfter(method, clock);
    if (wait !== undefined) throw new SlackApiError(method, "ratelimited", wait);
    return { ok: true, ts: "9.9", channel: { id: "D1" } };
  });
  const poster = createSlackPoster(call, {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  const sent = () => log.map((entry) => `${entry.method} ${String(entry.body.text)}`);
  return { poster, sent, clock: () => clock, tick: (ms: number) => (clock += ms) };
}

describe("a Slack that limits requests (NIC-2061)", () => {
  it("waits as long as Slack asks, then delivers the update, the thread post and the DM", async () => {
    const seen = new Set<string>();
    // The first request to each method is refused.
    const { poster, sent, clock } = limited((method) =>
      seen.has(method) ? undefined : (seen.add(method), 3),
    );
    await poster.update("C1", "5.0", noticeReply("answer"));
    await expect(
      poster.post({ channelId: "C1", threadId: "1.0" }, noticeReply("part two")),
    ).resolves.toBe("9.9");
    await poster.dm({ platform: "slack", workspaceId: "T1", userId: "U1" }, [noticeReply("dm")]);
    expect(sent()).toEqual([
      "chat.update answer",
      "chat.update answer",
      "chat.postMessage part two",
      "chat.postMessage part two",
      "conversations.open undefined",
      "conversations.open undefined",
      "chat.postMessage dm",
    ]);
    expect(clock()).toBe(9000);
  });

  it("gives up once the waits would pass its bound", async () => {
    const { poster, clock } = limited(() => 6);
    await expect(poster.update("C1", "5.0", noticeReply("answer"))).rejects.toThrow(
      UpdateLimitedError,
    );
    expect(clock()).toBeLessThanOrEqual(RATE_LIMIT_WAIT_MS);
  });

  it("shares its bound across the requests of one delivery, and starts afresh a minute later", async () => {
    const { poster, clock, tick } = limited(() => 6);
    await expect(poster.update("C1", "5.0", noticeReply("answer"))).rejects.toThrow("ratelimited");
    await expect(
      poster.dm({ platform: "slack", workspaceId: "T1", userId: "U1" }, [noticeReply("dm")]),
    ).rejects.toThrow("ratelimited");
    expect(clock()).toBe(12_000);
    tick(RATE_LIMIT_RESET_MS);
    await expect(poster.update("C1", "5.0", noticeReply("answer"))).rejects.toThrow("ratelimited");
    expect(clock()).toBe(12_000 + RATE_LIMIT_RESET_MS + 12_000);
  });

  it("counts only the time it waited, not a refused wait or the time between", async () => {
    const waits: (number | undefined)[] = [30, 1, undefined, 1, undefined];
    const { poster, clock, tick } = limited(() => waits.shift());
    const update = () => poster.update("C1", "5.0", noticeReply("answer"));
    await expect(update()).rejects.toThrow("ratelimited");
    tick(20_000);
    await update();
    tick(30_000);
    await update();
    expect(clock()).toBe(52_000);
  });

  it("counts waits that overlap once", async () => {
    const seen = new Set<string>();
    const call: SlackCall = async (method, body) => {
      const id = String(body["ts"]);
      if (seen.has(id)) return { ok: true } as never;
      seen.add(id);
      throw new SlackApiError(method, "ratelimited", 10);
    };
    const poster = createSlackPoster(call, { now: () => 0, sleep: async () => undefined });
    await Promise.all(["5.0", "6.0"].map((id) => poster.update("C1", id, noticeReply(id))));
    expect(seen.size).toBe(2);
  });

  it("waits at least a second, so a Retry-After of 0 can't loop", async () => {
    const { poster, sent } = limited(() => 0);
    await expect(poster.update("C1", "5.0", noticeReply("answer"))).rejects.toThrow("ratelimited");
    expect(sent().length).toBeLessThanOrEqual(RATE_LIMIT_WAIT_MS / 1000 + 1);
  });

  it("keeps a longer wait when a shorter one follows it", async () => {
    const waits = [30, 1];
    const { poster, sent, tick } = limited(() => waits.shift());
    const draft = (id: string) => poster.update("C1", id, noticeReply(id), "draft");
    await Promise.allSettled([draft("5.0"), draft("6.0")]);
    tick(2000);
    await draft("7.0");
    expect(sent()).toHaveLength(2);
  });

  it("drops drafts until the wait is over, and never resends one", async () => {
    const { poster, sent, tick } = limited((_method, at) => (at < 5000 ? 5 : undefined));
    const draft = (text: string) => poster.update("C1", "5.0", noticeReply(text), "draft");
    await expect(draft("one")).rejects.toThrow("ratelimited");
    await draft("two");
    expect(sent()).toEqual(["chat.update one"]);
    tick(5000);
    await draft("three");
    expect(sent()).toEqual(["chat.update one", "chat.update three"]);
  });
});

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

  it.each([
    [1, 0],
    [2, 1],
  ])(
    "says the DM has begun only once its first message landed: post %i fails",
    async (bad, times) => {
      let posts = 0;
      const { call } = recorder(async (method) => {
        if (method === "conversations.open") return { ok: true, channel: { id: "D1" } };
        posts += 1;
        if (posts === bad) throw new Error("http_503");
        return { ok: true, ts: "1" };
      });
      const begun = vi.fn();
      const messages = [noticeReply("one"), noticeReply("two")];
      const account = { platform: "slack", workspaceId: "T1", userId: "U1" } as const;
      await expect(createSlackPoster(call).dm(account, messages, begun)).rejects.toThrow(
        "http_503",
      );
      expect(begun).toHaveBeenCalledTimes(times);
    },
  );

  describe("an update Slack fails (NIC-2247)", () => {
    /** A Slack that fails each request with the next code, each after `takes`, then works. */
    function failing(codes: string[], takes = 0) {
      let clock = 0;
      const { call, log } = recorder(async (method) => {
        const code = codes.shift();
        if (code === undefined) return { ok: true, ts: "9.9" };
        clock += takes;
        throw new SlackApiError(method, code);
      });
      const sleep = async (ms: number) => {
        clock += ms;
      };
      const poster = createSlackPoster(call, { now: () => clock, sleep });
      return { poster, tries: () => log.length, clock: () => clock };
    }

    it("sends it again after a timeout, a network error or an error at Slack", async () => {
      for (const code of [
        "timeout",
        "network",
        "http_503",
        "internal_error",
        "update_failed",
        "rate_limited",
      ]) {
        const { poster, tries, clock } = failing([code]);
        await poster.update("C1", "5.0", noticeReply("answer"));
        expect(tries()).toBe(2);
        expect(clock()).toBe(UPDATE_RETRY_MS[0]);
      }
    });

    it("keeps sending it for 7 seconds while Slack fails at once (NIC-2598)", async () => {
      const down = (count: number) => Array.from({ length: count }, () => "http_503");
      const { poster, tries, clock } = failing(down(3), 100);
      await poster.update("C1", "5.0", noticeReply("answer"));
      expect([tries(), clock()]).toEqual([4, 7300]);
      // Slower to fail: the last wait is cut, so the last try starts 8 seconds after the first failure.
      const slower = failing(down(3), 1500);
      await slower.poster.update("C1", "5.0", noticeReply("answer"));
      expect([slower.tries(), slower.clock()]).toEqual([4, 9500]);

      const longer = failing(down(9), 100);
      await expect(longer.poster.update("C1", "5.0", noticeReply("a"))).rejects.toThrow("http_503");
      expect(longer.tries()).toBe(4);
      // The notice that follows is sent once.
      await expect(longer.poster.update("C1", "5.0", noticeReply("b"))).rejects.toThrow("http_503");
      expect(longer.tries()).toBe(5);
    });

    it("sends an update that is slow to fail again once for each message, whatever other messages used", async () => {
      const { poster, tries } = failing(
        Array.from({ length: 6 }, () => "timeout"),
        10_000,
      );
      for (const [ts, total] of [
        ["5.0", 2],
        ["6.0", 4],
        ["5.0", 5],
      ] as const) {
        await expect(poster.update("C1", ts, noticeReply("a"))).rejects.toThrow("timeout");
        expect(tries()).toBe(total);
      }
    });

    it("doesn't send a refused update, a draft or a new message again", async () => {
      const refused = failing(["channel_not_found"]);
      await expect(refused.poster.update("C1", "5.0", noticeReply("a"))).rejects.toThrow();
      const draft = failing(["http_503"]);
      await expect(draft.poster.update("C1", "5.0", noticeReply("a"), "draft")).rejects.toThrow();
      const posted = failing(["timeout"]);
      const thread = { channelId: "C1", threadId: "1.0" };
      await expect(posted.poster.post(thread, noticeReply("a"))).rejects.toThrow("timeout");
      expect([refused.tries(), draft.tries(), posted.tries()]).toEqual([1, 1, 1]);
    });
  });

  it("deletes a message, again after an outage, and counts one already gone as deleted (NIC-2323)", async () => {
    const codes = ["timeout", "message_not_found"];
    const { call, log } = recorder(async (method) => {
      throw new SlackApiError(method, codes.shift() ?? "unexpected");
    });
    const poster = createSlackPoster(call, { sleep: async () => undefined });
    await expect(poster.remove("C1", "5.0")).resolves.toBeUndefined();
    const sent = { method: "chat.delete", body: { channel: "C1", ts: "5.0" } };
    expect(log).toEqual([sent, sent]);
  });

  it("deletes with one request, and no wait, when asked to try once (NIC-2383)", async () => {
    const { call, log } = recorder(async (method) => {
      throw new SlackApiError(method, "ratelimited", 1);
    });
    const sleep = vi.fn();
    const poster = createSlackPoster(call, { sleep });
    await expect(poster.remove("C1", "5.0", "once")).rejects.toThrow();
    expect(log).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("says when the message to update is gone, and not for another failure (NIC-2182)", async () => {
    for (const [code, gone] of [
      ["message_not_found", true],
      ["channel_not_found", false],
    ] as const) {
      const { call } = recorder(async (method) => {
        throw new SlackApiError(method, code);
      });
      const error: unknown = await createSlackPoster(call)
        .update("C1", "5.0", noticeReply("answer"))
        .catch((thrown: unknown) => thrown);
      expect(error instanceof MessageGoneError).toBe(gone);
      expect(error instanceof SlackApiError).toBe(!gone);
    }
  });

  it("opens the DM and posts each message in order, all in one thread (NIC-2424)", async () => {
    const { call, log } = recorder(async (method) =>
      method === "conversations.open" ? { ok: true, channel: { id: "D1" } } : { ok: true, ts: "1" },
    );
    const poster = createSlackPoster(call);

    await poster.dm({ platform: "slack", workspaceId: "T1", userId: "U1" }, [
      noticeReply("one"),
      noticeReply("two"),
      noticeReply("three"),
    ]);
    const posts = log.filter((entry) => entry.method === "chat.postMessage");
    expect(posts.map(({ body }) => [body.thread_ts, body.reply_broadcast])).toEqual([
      [undefined, undefined],
      ["1", true],
      ["1", true],
    ]);
    const account = { platform: "slack", workspaceId: "T1", userId: "U1" } as const;
    await poster.dm(account, [noticeReply("lost")], undefined, "0.5");
    expect(log.pop()?.body).toMatchObject({ thread_ts: "0.5", reply_broadcast: true });
    log.pop();
    expect(
      log.map((entry) => [entry.method, entry.body.channel ?? entry.body.users, entry.body.text]),
    ).toEqual([
      ["conversations.open", "U1", undefined],
      ["chat.postMessage", "D1", "one"],
      ["chat.postMessage", "D1", "two"],
      ["chat.postMessage", "D1", "three"],
    ]);
  });
});
