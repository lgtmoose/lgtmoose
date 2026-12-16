import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TurnJobSchema, type TurnJob } from "../../contracts/index.js";
import { handleSlackInteractions } from "./handler.js";
import { readSlackInteraction, STOP_ACTION_ID } from "./interactions.js";

const secret = "test-signing-secret";
const now = new Date("2027-01-04T09:00:00.000Z");
const nowSeconds = String(now.getTime() / 1000);

function form(payload: unknown): string {
  return new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
}

function signed(rawBody: string, timestamp = nowSeconds) {
  const digest = createHmac("sha256", secret).update(`v0:${timestamp}:${rawBody}`).digest("hex");
  return { timestamp, signature: `v0=${digest}`, rawBody };
}

function click(actions: { action_id: string; value?: string }[], threadTs?: string) {
  return {
    type: "block_actions",
    trigger_id: "13345224609.738474920.8088930838d88f008e0",
    team: { id: "T1" },
    user: { id: "U1" },
    channel: { id: "C1" },
    container: { message_ts: "1700000000.000300", ...(threadTs ? { thread_ts: threadTs } : {}) },
    actions,
  };
}

const stopClick = click(
  [{ action_id: STOP_ACTION_ID, value: "1700000000.000200" }],
  "1700000000.000100",
);

describe("readSlackInteraction", () => {
  it("turns a stop click into a stop job for the turn it names", () => {
    const action = readSlackInteraction(form(stopClick), now);
    expect(action).toEqual({
      kind: "stop",
      eventId: "click:13345224609.738474920.8088930838d88f008e0",
      job: {
        version: 1,
        kind: "stop",
        messageId: "1700000000.000200",
        platform: "slack",
        workspaceId: "T1",
        channelId: "C1",
        threadId: "1700000000.000100",
        userId: "U1",
        receivedAt: "2027-01-04T09:00:00.000Z",
      },
    });
    if (action.kind === "stop") {
      expect(TurnJobSchema.parse(action.job)).toEqual(action.job);
    }
  });

  it("reads the thread from the message when the container doesn't name it", () => {
    const payload = {
      ...click([{ action_id: STOP_ACTION_ID, value: "1.0" }]),
      message: { thread_ts: "1700000000.000100" },
    };
    const action = readSlackInteraction(form(payload), now);
    expect(action.kind === "stop" && action.job.threadId).toBe("1700000000.000100");
  });

  it("uses the reply's own message as the thread when it isn't in one", () => {
    const action = readSlackInteraction(
      form(click([{ action_id: STOP_ACTION_ID, value: "1.0" }])),
      now,
    );
    expect(action.kind === "stop" && action.job.threadId).toBe("1700000000.000300");
  });

  it("ignores other buttons, a stop without its turn, other payloads and a body without one", () => {
    const ignored = [
      form(click([{ action_id: "something_else", value: "1.0" }])),
      form(click([{ action_id: STOP_ACTION_ID }])),
      form(click([{ action_id: STOP_ACTION_ID, value: "" }])),
      form({ type: "view_submission" }),
      new URLSearchParams({ payload: "{not json" }).toString(),
      "token=x",
    ];
    for (const body of ignored) {
      expect(readSlackInteraction(body, now)).toEqual({ kind: "ignore" });
    }
  });
});

describe("handleSlackInteractions", () => {
  function deps() {
    const enqueued: { job: TurnJob; eventId: string }[] = [];
    return {
      enqueued,
      deps: {
        signingSecret: secret,
        now: () => now,
        enqueue: async (job: TurnJob, eventId: string) => {
          enqueued.push({ job, eventId });
        },
        deactivated: async () => {
          throw new Error("a click never deletes sign-ins");
        },
      },
    };
  }

  it("enqueues a signed stop click and acknowledges it", async () => {
    const { enqueued, deps: d } = deps();
    expect(await handleSlackInteractions(signed(form(stopClick)), d)).toEqual({
      status: 200,
      body: "",
    });
    expect(enqueued.map((e) => e.job.kind)).toEqual(["stop"]);
  });

  it("refuses an unsigned click with 401 and enqueues nothing", async () => {
    const { enqueued, deps: d } = deps();
    const forged = { ...signed(form(stopClick)), signature: "v0=00" };
    expect((await handleSlackInteractions(forged, d)).status).toBe(401);
    expect(enqueued).toEqual([]);
  });
});
