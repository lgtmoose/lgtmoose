import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TurnJobSchema, type TurnJob } from "../../contracts/index.js";
import { handleSlackInteractions } from "./handler.js";
import { APPROVE_ACTION_ID, DENY_ACTION_ID, UNDO_ACTION_ID } from "../../approvals/index.js";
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

describe("approval card clicks (NIC-1891)", () => {
  const id = "0b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e";
  const responseUrl = "https://hooks.slack.com/actions/T1/1/abc";

  function approval(actionId: string, value: string, url = responseUrl) {
    return { ...click([{ action_id: actionId, value }]), ...(url ? { response_url: url } : {}) };
  }

  it("reads an approve or deny click as a decision by the account that clicked", () => {
    for (const [actionId, decision] of [
      [APPROVE_ACTION_ID, "approved"],
      [DENY_ACTION_ID, "denied"],
    ] as const) {
      expect(readSlackInteraction(form(approval(actionId, `${id}:2`)), now)).toEqual({
        kind: "decide",
        responseUrl,
        click: {
          actionId: id,
          revision: 2,
          decision,
          by: { platform: "slack", workspaceId: "T1", userId: "U1" },
        },
      });
    }
  });

  it("ignores a click with a bad value or a response URL that isn't Slack's", () => {
    for (const body of [
      approval(APPROVE_ACTION_ID, id),
      approval(APPROVE_ACTION_ID, `${id}:0`),
      approval(APPROVE_ACTION_ID, `${id}:1:2`),
      approval(APPROVE_ACTION_ID, `${id}:1`, ""),
      approval(APPROVE_ACTION_ID, `${id}:1`, "https://evil.example/actions"),
      approval(APPROVE_ACTION_ID, `${id}:1`, "http://hooks.slack.com/actions"),
    ]) {
      expect(readSlackInteraction(form(body), now)).toEqual({ kind: "ignore" });
    }
  });

  it("hands a signed click to decideClick, and an unsigned one to nothing", async () => {
    const decided: unknown[] = [];
    const d = {
      signingSecret: secret,
      now: () => now,
      enqueue: async () => {
        throw new Error("a decision queues no turn");
      },
      deactivated: async () => {},
      decideClick: async (clicked: unknown, url: string) => {
        decided.push({ clicked, url });
      },
    };
    const body = form(approval(APPROVE_ACTION_ID, `${id}:1`));
    expect((await handleSlackInteractions({ ...signed(body), signature: "v0=00" }, d)).status).toBe(
      401,
    );
    expect(decided).toEqual([]);
    expect((await handleSlackInteractions(signed(body), d)).status).toBe(200);
    expect(decided).toHaveLength(1);
  });

  it("reads an Undo click as an undo of the write it names, by the account that clicked (NIC-1912)", () => {
    expect(readSlackInteraction(form(approval(UNDO_ACTION_ID, id)), now)).toEqual({
      kind: "undo",
      responseUrl,
      click: { actionId: id, by: { platform: "slack", workspaceId: "T1", userId: "U1" } },
    });
  });

  it("ignores an Undo click with a bad value or a response URL that isn't Slack's", () => {
    for (const body of [
      approval(UNDO_ACTION_ID, `${id}:1`),
      approval(UNDO_ACTION_ID, id.toUpperCase()),
      approval(UNDO_ACTION_ID, ""),
      { ...click([{ action_id: UNDO_ACTION_ID }]), response_url: responseUrl },
      approval(UNDO_ACTION_ID, id, ""),
      approval(UNDO_ACTION_ID, id, "https://evil.example/actions"),
    ]) {
      expect(readSlackInteraction(form(body), now)).toEqual({ kind: "ignore" });
    }
  });

  it("hands a signed Undo click to undoClick, and an unsigned one to nothing", async () => {
    const undone: unknown[] = [];
    const d = {
      signingSecret: secret,
      now: () => now,
      enqueue: async () => {
        throw new Error("an undo queues no turn");
      },
      deactivated: async () => {},
      decideClick: async () => {
        throw new Error("an undo decides nothing");
      },
      undoClick: async (clicked: unknown, url: string) => {
        undone.push({ clicked, url });
      },
    };
    const body = form(approval(UNDO_ACTION_ID, id));
    expect((await handleSlackInteractions({ ...signed(body), signature: "v0=00" }, d)).status).toBe(
      401,
    );
    expect(undone).toEqual([]);
    expect((await handleSlackInteractions(signed(body), d)).status).toBe(200);
    expect(undone).toEqual([
      {
        clicked: { actionId: id, by: { platform: "slack", workspaceId: "T1", userId: "U1" } },
        url: responseUrl,
      },
    ]);
  });
});
