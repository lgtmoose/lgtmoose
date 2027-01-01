import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { TurnJobSchema, type TurnJob } from "../../contracts/index.js";
import { handleSlackEvents } from "./handler.js";
import { readSlackEvent } from "./events.js";
import { signedBySlack, verifySlackRequest } from "./verify.js";
import { SlackApiError } from "./web.js";

const secret = "test-signing-secret";
const now = new Date("2027-01-04T09:00:00.000Z");
const nowSeconds = String(now.getTime() / 1000);

function signed(body: unknown, timestamp = nowSeconds, key = secret) {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  const digest = createHmac("sha256", key).update(`v0:${timestamp}:${rawBody}`).digest("hex");
  return { timestamp, signature: `v0=${digest}`, rawBody };
}

function callback(event: Record<string, unknown>, eventId = "Ev1") {
  return { type: "event_callback", team_id: "T1", event_id: eventId, event };
}

const mention = { type: "app_mention", channel: "C1", user: "U1", ts: "1700000000.000200" };

/** A Slack account change, as Slack sends it when an account is deactivated (`deleted`). */
function userChange(deleted: boolean, id = "U0ANA") {
  return callback({ type: "user_change", user: { id, deleted, profile: { real_name: "Ana" } } });
}

/** Slack's `app_home_opened`, as it sends it when `user` opens a tab of the app (NIC-1887). */
function homeOpened(tab: string, user = "U0ANA") {
  return callback(
    { type: "app_home_opened", user, channel: "D0HOME", tab, event_ts: "1798966800.000100" },
    "EvHome",
  );
}

function deps(options: { failDeactivated?: boolean } = {}) {
  const enqueued: { job: TurnJob; eventId: string }[] = [];
  const deactivated: string[] = [];
  return {
    enqueued,
    deactivated,
    deps: {
      signingSecret: secret,
      now: () => now,
      enqueue: async (job: TurnJob, eventId: string) => {
        enqueued.push({ job, eventId });
      },
      deactivated: async (userId: string) => {
        if (options.failDeactivated === true) throw new Error("no database in this test");
        deactivated.push(userId);
      },
    },
  };
}

describe("signedBySlack (NIC-2514)", () => {
  it("logs why a signed request was refused, once a minute each, with nothing from it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const at = (seconds: number) => new Date(now.getTime() + 86_400_000 + seconds * 1000);
    const stamp = (seconds: number) => String(Math.floor(at(seconds).getTime() / 1000));
    const forged = (seconds: number) => signed({ a: "hello" }, stamp(seconds), "other");
    expect(signedBySlack({ ...forged(0), signature: undefined }, secret, at(0))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(signedBySlack(forged(0), secret, at(0))).toBe(false);
    expect(signedBySlack(forged(59), secret, at(59))).toBe(false);
    expect(signedBySlack(signed({ a: "hello" }, stamp(-600)), secret, at(59))).toBe(false);
    const line = "coworker: refused a request with a Slack signature";
    expect(warn.mock.calls).toEqual([
      [line, { reason: "bad-signature" }],
      [line, { reason: "stale" }],
    ]);
    expect(signedBySlack(signed({ a: "hello" }, stamp(120)), secret, at(120))).toBe(true);
    warn.mockRestore();
  });
});

describe("verifySlackRequest", () => {
  it("accepts a request signed with the secret", () => {
    expect(verifySlackRequest(signed({ a: 1 }), secret, now)).toEqual({ ok: true });
  });

  it("refuses another secret, a changed body and a missing header", () => {
    expect(verifySlackRequest(signed({ a: 1 }, nowSeconds, "other"), secret, now)).toMatchObject({
      reason: "bad-signature",
    });
    const changed = { ...signed({ a: 1 }), rawBody: JSON.stringify({ a: 2 }) };
    expect(verifySlackRequest(changed, secret, now)).toMatchObject({ reason: "bad-signature" });
    const noSignature = { ...signed({ a: 1 }), signature: undefined };
    expect(verifySlackRequest(noSignature, secret, now)).toMatchObject({
      reason: "missing-headers",
    });
  });

  it("throws on an empty secret, which would let anyone sign", () => {
    expect(() => verifySlackRequest(signed({ a: 1 }, nowSeconds, ""), "", now)).toThrow(/empty/);
  });

  it("refuses a timestamp more than five minutes away, either way", () => {
    for (const offset of [-301, 301]) {
      const request = signed({ a: 1 }, String(Number(nowSeconds) + offset));
      expect(verifySlackRequest(request, secret, now)).toMatchObject({ reason: "stale" });
    }
    expect(
      verifySlackRequest(signed({ a: 1 }, String(Number(nowSeconds) - 300)), secret, now).ok,
    ).toBe(true);
  });
});

describe("readSlackEvent", () => {
  it("turns a mention in a thread into a turn job for that thread", () => {
    const action = readSlackEvent(
      JSON.stringify(callback({ ...mention, thread_ts: "1700000000.000100" })),
      now,
    );
    expect(action).toEqual({
      kind: "turn",
      eventId: "Ev1",
      job: {
        version: 1,
        kind: "turn",
        messageId: "1700000000.000200",
        platform: "slack",
        workspaceId: "T1",
        channelId: "C1",
        threadId: "1700000000.000100",
        userId: "U1",
        receivedAt: "2027-01-04T09:00:00.000Z",
      },
    });
    if (action.kind === "turn") {
      expect(TurnJobSchema.parse(action.job)).toEqual(action.job);
    }
  });

  it("starts a thread on a message outside one, and takes a person's DM", () => {
    const action = readSlackEvent(JSON.stringify(callback(mention)), now);
    expect(action.kind === "turn" && action.job.threadId).toBe(mention.ts);
    const dm = { type: "message", channel_type: "im", channel: "D1", user: "U1", ts: "1.0" };
    expect(readSlackEvent(JSON.stringify(callback(dm)), now).kind).toBe("turn");
  });

  it("takes a DM thread reply also sent to the DM, in its thread (NIC-2164)", () => {
    const reply = {
      type: "message",
      channel_type: "im",
      subtype: "thread_broadcast",
      channel: "D1",
      user: "U1",
      ts: "2.0",
      thread_ts: "1.0",
    };
    expect(readSlackEvent(JSON.stringify(callback(reply)), now)).toMatchObject({
      kind: "turn",
      job: { messageId: "2.0", threadId: "1.0" },
    });
    for (const other of [
      { ...reply, bot_id: "B1" },
      { ...reply, channel_type: "channel" },
    ]) {
      expect(readSlackEvent(JSON.stringify(callback(other)), now)).toEqual({ kind: "ignore" });
    }
  });

  it("takes a DM with a file attached, also as a reply sent to the DM (NIC-2214)", () => {
    const dm = { type: "message", channel_type: "im", channel: "D1", user: "U1", ts: "2.0" };
    for (const subtype of ["file_share", "thread_broadcast"]) {
      const event = callback({ ...dm, subtype, files: [{ id: "F1" }] });
      expect(readSlackEvent(JSON.stringify(event), now)).toMatchObject({ kind: "turn" });
    }
    const own = {
      ...callback({ ...dm, user: "UBOT", subtype: "file_share", files: [{ id: "F1" }] }),
      authorizations: [{ user_id: "UBOT", is_bot: true }],
    };
    expect(readSlackEvent(JSON.stringify(own), now)).toEqual({ kind: "ignore" });
    const channel = callback({ ...dm, channel_type: "channel", subtype: "file_share" });
    expect(readSlackEvent(JSON.stringify(channel), now)).toEqual({ kind: "ignore" });
  });

  it("takes the workspace the app is installed in, not the one the person is signed in to (NIC-2695)", () => {
    const read = (authorizations: object[]) => {
      const body = { ...callback(mention), team_id: "T2", authorizations };
      const action = readSlackEvent(JSON.stringify(body), now);
      return action.kind === "turn" ? action.job.workspaceId : undefined;
    };
    expect(read([{ team_id: "T1", user_id: "UBOT", is_bot: true }])).toBe("T1");
    expect(read([{ team_id: null, user_id: "UBOT", is_bot: true }])).toBe("T2");
    expect(read([])).toBe("T2");
  });

  it("ignores bots, edits, channel messages without a mention, other events and bad JSON", () => {
    const ignored = [
      callback({ ...mention, bot_id: "B1" }),
      callback({
        type: "message",
        channel_type: "im",
        subtype: "message_changed",
        channel: "D1",
        user: "U1",
        ts: "1.0",
      }),
      callback({ type: "message", channel_type: "channel", channel: "C1", user: "U1", ts: "1.0" }),
      callback({ type: "reaction_added", channel: "C1", user: "U1", ts: "1.0" }),
      { type: "app_rate_limited" },
    ];
    for (const body of ignored) {
      expect(readSlackEvent(JSON.stringify(body), now)).toEqual({ kind: "ignore" });
    }
    expect(readSlackEvent("{not json", now)).toEqual({ kind: "ignore" });
  });

  it("reads an account Slack marks deleted as deactivated, and ignores any other change (NIC-1871)", () => {
    expect(readSlackEvent(JSON.stringify(userChange(true)), now)).toEqual({
      kind: "deactivated",
      userId: "U0ANA",
    });
    expect(readSlackEvent(JSON.stringify(userChange(false)), now)).toEqual({ kind: "ignore" });
    const unmarked = callback({ type: "user_change", user: { id: "U0ANA" } });
    expect(readSlackEvent(JSON.stringify(unmarked), now)).toEqual({ kind: "ignore" });
    const noId = callback({ type: "user_change", user: { deleted: true } });
    expect(readSlackEvent(JSON.stringify(noId), now)).toEqual({ kind: "ignore" });
  });

  it("reads the Home tab opened as the opener's App Home, and ignores the Messages tab (NIC-1887)", () => {
    expect(readSlackEvent(JSON.stringify(homeOpened("home")), now)).toEqual({
      kind: "home",
      workspaceId: "T1",
      userId: "U0ANA",
    });
    for (const body of [
      homeOpened("messages"),
      callback({ type: "app_home_opened", tab: "home" }),
      callback({ type: "app_home_opened", user: "U0ANA" }),
    ]) {
      expect(readSlackEvent(JSON.stringify(body), now)).toEqual({ kind: "ignore" });
    }
  });
});

describe("handleSlackEvents", () => {
  it("enqueues a valid mention and acknowledges it", async () => {
    const { enqueued, deps: d } = deps();
    expect(await handleSlackEvents(signed(callback(mention)), d)).toEqual({
      status: 200,
      body: "",
    });
    expect(enqueued.map((e) => e.eventId)).toEqual(["Ev1"]);
  });

  it("says which try is Slack's last (NIC-2625)", async () => {
    const { deps: d } = deps();
    const tries: boolean[] = [];
    const enqueue = async (_job: TurnJob, _eventId: string, last: boolean) => {
      tries.push(last);
    };
    for (const retry of [undefined, "1", "2", "3"]) {
      await handleSlackEvents({ ...signed(callback(mention)), retry }, { ...d, enqueue });
    }
    expect(tries).toEqual([false, false, false, true]);
  });

  it("answers Slack's URL check", async () => {
    const { deps: d } = deps();
    const response = await handleSlackEvents(
      signed({ type: "url_verification", challenge: "abc" }),
      d,
    );
    expect(response).toEqual({ status: 200, body: "abc" });
  });

  it("refuses a bad signature or an old timestamp with 401 and enqueues nothing", async () => {
    const { enqueued, deps: d } = deps();
    const forged = { ...signed(callback(mention)), signature: "v0=00" };
    const old = signed(callback(mention), String(Number(nowSeconds) - 600));
    expect((await handleSlackEvents(forged, d)).status).toBe(401);
    expect((await handleSlackEvents(old, d)).status).toBe(401);
    expect(enqueued).toEqual([]);
  });

  it("deletes a deactivated account's sign-ins, and enqueues nothing (NIC-1871)", async () => {
    const { enqueued, deactivated, deps: d } = deps();
    expect(await handleSlackEvents(signed(userChange(true)), d)).toEqual({ status: 200, body: "" });
    expect(await handleSlackEvents(signed(userChange(false, "U0BEN")), d)).toEqual({
      status: 200,
      body: "",
    });
    expect(deactivated).toEqual(["U0ANA"]);
    expect(enqueued).toEqual([]);
  });

  it("deletes nothing for a deactivation it can't verify", async () => {
    const { deactivated, deps: d } = deps();
    const forged = { ...signed(userChange(true)), signature: "v0=00" };
    expect((await handleSlackEvents(forged, d)).status).toBe(401);
    expect(deactivated).toEqual([]);
  });

  it("throws when the sign-ins can't be deleted, so Slack sends the event again", async () => {
    const { deps: d } = deps({ failDeactivated: true });
    await expect(handleSlackEvents(signed(userChange(true)), d)).rejects.toThrow();
  });

  it("passes a retried event to the queue under the same event id, for it to drop", async () => {
    const { enqueued, deps: d } = deps();
    await handleSlackEvents(signed(callback(mention)), d);
    await handleSlackEvents(signed(callback(mention)), d);
    expect(enqueued.map((e) => e.eventId)).toEqual(["Ev1", "Ev1"]);
    expect(enqueued[0]?.job).toEqual(enqueued[1]?.job);
  });

  describe("the App Home (NIC-1887)", () => {
    it("publishes for the opener of the Home tab, and for no other tab", async () => {
      const opened: { workspaceId: string; userId: string }[] = [];
      const { enqueued, deps: d } = deps();
      const withHome = {
        ...d,
        homeOpened: async (account: (typeof opened)[number]) => {
          opened.push(account);
        },
      };
      expect(await handleSlackEvents(signed(homeOpened("home")), withHome)).toEqual({
        status: 200,
        body: "",
      });
      expect(await handleSlackEvents(signed(homeOpened("messages")), withHome)).toEqual({
        status: 200,
        body: "",
      });
      expect(opened).toEqual([{ workspaceId: "T1", userId: "U0ANA" }]);
      expect(enqueued).toEqual([]);
      // Without a way to publish, the event is still acknowledged.
      expect((await handleSlackEvents(signed(homeOpened("home")), d)).status).toBe(200);
    });

    it("logs a failed publish by its code only, and still acknowledges the event", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const { deps: d } = deps();
        for (const [error, logged] of [
          [new SlackApiError("views.publish", "not_enabled"), "not_enabled"],
          [new Error("secret text from an answer"), "Error"],
        ] as const) {
          const failing = { ...d, homeOpened: async () => Promise.reject(error) };
          expect(await handleSlackEvents(signed(homeOpened("home")), failing)).toEqual({
            status: 200,
            body: "",
          });
          expect(warn).toHaveBeenLastCalledWith("coworker: couldn't publish a person's App Home", {
            error: logged,
          });
        }
      } finally {
        warn.mockRestore();
      }
    });

    it("publishes nothing for an event it can't verify", async () => {
      const { deps: d } = deps();
      const homeOpenedSpy = vi.fn(async () => undefined);
      const forged = { ...signed(homeOpened("home")), signature: "v0=00" };
      expect((await handleSlackEvents(forged, { ...d, homeOpened: homeOpenedSpy })).status).toBe(
        401,
      );
      expect(homeOpenedSpy).not.toHaveBeenCalled();
    });
  });
});
