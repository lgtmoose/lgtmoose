import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import { SlackApiError } from "./chat/slack/index.js";
import { FOLLOWUP_OFFER } from "./followups/index.js";
import { createRoutineHandler, type RoutineDeps } from "./routine-lambda.js";
import { RUN_BUDGET_MS } from "./routines/index.js";

const now = new Date("2027-01-04T08:00:20.000Z");

const env = {
  COWORKER_DATABASE_SECRET_ARN: "arn:db",
  COWORKER_DATABASE_NAME: "coworker",
  COWORKER_CHAT_SECRET_ARN: "arn:chat",
  COWORKER_CONFIG: JSON.stringify({ monthlyCapUsd: 40 }),
};

/** The id of a question asked two hours and ten minutes before `now`. */
const question = String(now.getTime() / 1000 - 130 * 60);

const routineRow = {
  id: "7",
  platform: "slack",
  workspace_id: "T1",
  channel_id: "C1",
  created_by: "U-admin",
  schedule: "daily at 08:00",
  time_zone: "UTC",
  prompt: "What changed overnight?",
  next_run_at: new Date("2027-01-04T08:00:00.000Z"),
  paused_at: null,
  paused_reason: null,
  capped_period: null,
};

/** A pool that holds one due routine in a channel that is on, unless told otherwise. */
function deps(
  options: {
    due?: boolean;
    chat?: string;
    paused?: boolean;
    /** Whether an approved write has stalled, or can't be checked. */
    stalled?: boolean | "unreadable";
    channelRow?: boolean;
    storedOff?: boolean;
    slack?: Record<string, unknown>;
    /** What the routine has spent this month (NIC-1978). */
    spentUsd?: number;
    /** What the coworker has spent this month (NIC-2138). */
    monthUsd?: number;
    /** A channel that is due for follow-ups (NIC-1982), told of them two hours and a bit ago. */
    followUps?: boolean;
    /** The follow-ups channel was seen private before and is public now (NIC-1996). */
    madePublic?: boolean;
    /** A turn's worker crashed on its last attempt, and nobody has been told. */
    untold?: boolean;
    /** A turn waits whose wake-up was lost. */
    unwoken?: boolean;
    /** What Slack says of the question's author, beyond a confirmed email. */
    asker?: Record<string, unknown>;
    /** The author isn't on the people list. */
    unlisted?: boolean;
    /** Header posts Slack rate-limits before one goes through. */
    rateLimited?: number;
    /** The bot isn't in the routine's channel. */
    gone?: boolean;
  } = {},
) {
  const queries: string[] = [];
  const posts: { token: string; method: string; body: Record<string, unknown> }[] = [];
  const reads: string[] = [];
  let wakes = 0;
  let ended = false;
  let claimed = false;
  let limited = options.rateLimited ?? 0;
  const followUps = options.followUps
    ? [{ channel_id: "C7", announced_at: new Date("2027-01-04T05:00:00.000Z") }]
    : [];
  const query = async (text: string) => {
    queries.push(text.replace(/\s+/g, " ").trim());
    if (text.includes("as stalled")) {
      if (options.stalled === "unreadable") throw new Error("db down");
      return { rows: [{ stalled: options.stalled === true }], rowCount: 1 };
    }
    if (text.includes("as untold")) {
      return { rows: [{ untold: options.untold === true }], rowCount: 1 };
    }
    if (text.includes("as unwoken")) {
      return { rows: [{ unwoken: options.unwoken === true }], rowCount: 1 };
    }
    if (text.includes("routine_id = $1")) {
      return { rows: [{ period: "2027-01", spent: options.spentUsd ?? null }], rowCount: 1 };
    }
    if (text.includes("sum(coalesce(cost_usd, reserved_usd))")) {
      return { rows: [{ spent: options.monthUsd ?? null }], rowCount: 1 };
    }
    if (text.includes("from coworker_routines")) {
      // The routine is claimed once; the pass's next claim finds nothing due.
      if (options.due === false || claimed) return { rows: [], rowCount: 0 };
      claimed = true;
      return { rows: [routineRow], rowCount: 1 };
    }
    if (text.includes("update coworker_followups set checked_at")) {
      const channel = followUps.shift();
      return { rows: channel === undefined ? [] : [channel], rowCount: 0 };
    }
    if (text.includes("from coworker_people")) {
      return { rows: options.unlisted ? [] : [{ id: "p1" }], rowCount: 1 };
    }
    if (text.includes("insert into coworker_followup_offers")) return { rows: [], rowCount: 1 };
    if (text.includes("coworker_pauses")) {
      return { rows: options.paused ? [{ paused_by: "U-admin", paused_at: now }] : [] };
    }
    if (text.includes("select was_private or")) {
      return { rows: [{ paused: options.madePublic === true }], rowCount: 1 };
    }
    if (text.includes("coworker_channel_states")) {
      if (options.channelRow === false) return { rows: [], rowCount: 0 };
      return { rows: [{ on: options.storedOff !== true }], rowCount: 1 };
    }
    if (text.includes("insert into coworker_turn_job_keys")) return { rows: [], rowCount: 2 };
    return { rows: [], rowCount: 1 };
  };
  const all: RoutineDeps = {
    env,
    readSecret: async (arn) => {
      reads.push(arn);
      return arn === "arn:db"
        ? JSON.stringify({ host: "db", port: 5432, username: "u", password: "p" })
        : (options.chat ?? JSON.stringify({ slack: { botToken: "xoxb-secret-value" } }));
    },
    makePool: () =>
      ({
        on: () => undefined,
        query,
        connect: async () => ({ query, release: () => undefined }),
        end: async () => {
          ended = true;
        },
      }) as unknown as pg.Pool,
    slackCall:
      (token) =>
      async <T>(method: string, body: Record<string, unknown>) => {
        posts.push({ token, method, body });
        if (method === "conversations.info") return { ok: true, channel: options.slack ?? {} } as T;
        if (method === "users.info") {
          const profile = { email: "ada@example.com" };
          const user = { id: "U1", team_id: "T1", is_email_confirmed: true, profile };
          return { ok: true, user: { ...user, ...options.asker } } as T;
        }
        if (method === "conversations.history") {
          const asked = { ts: question, user: "U1", text: "Who owns billing?" };
          return { ok: true, messages: [asked] } as T;
        }
        if (method === "conversations.open") return { ok: true, channel: { id: "D9" } } as T;
        if (options.gone && body.channel === "C1")
          throw new SlackApiError(method, "not_in_channel");
        if (limited > 0) {
          limited -= 1;
          throw new SlackApiError(method, "ratelimited", 0);
        }
        return { ok: true, ts: "900.1" } as T;
      },
    wake: async () => {
      wakes += 1;
    },
    now: () => now,
  };
  return {
    deps: all,
    queries,
    posts,
    reads,
    wakes: () => wakes,
    ended: () => ended,
  };
}

describe("the routine scheduler Lambda (NIC-1961)", () => {
  it("tells a routine's creator by DM that it stopped, its channel gone (NIC-2704)", async () => {
    const d = deps({ gone: true });
    expect(await createRoutineHandler(d.deps)()).toMatchObject({ failed: 0, paused: 1 });
    const [, opened, sent] = d.posts;
    expect(opened).toMatchObject({ method: "conversations.open", body: { users: "U-admin" } });
    expect(sent?.body).toMatchObject({
      channel: "D9",
      text: expect.stringContaining("has stopped"),
    });
  });

  it("offers on an unanswered question after the routines, in its thread (NIC-1982)", async () => {
    const d = deps({ due: false, followUps: true });
    await createRoutineHandler(d.deps)();
    expect(d.posts.map(({ method, body }) => ({ method, body }))).toEqual([
      { method: "conversations.info", body: { channel: "C7" } },
      {
        method: "conversations.history",
        body: {
          channel: "C7",
          oldest: String(Date.parse("2027-01-04T05:00:00.000Z") / 1000),
          latest: String(now.getTime() / 1000),
          limit: 200,
        },
      },
      { method: "users.info", body: { user: "U1" } },
      {
        method: "chat.postMessage",
        body: { channel: "C7", text: FOLLOWUP_OFFER, thread_ts: question },
      },
    ]);
  });

  it.each([
    ["a guest", { asker: { is_restricted: true } }],
    ["someone not on the people list", { unlisted: true }],
  ])("offers nothing to %s, whom it would refuse (NIC-2253)", async (_who, options) => {
    const d = deps({ due: false, followUps: true, ...options });
    await createRoutineHandler(d.deps)();
    expect(d.posts.map((post) => post.method)).toEqual([
      "conversations.info",
      "conversations.history",
      "users.info",
    ]);
    expect(d.queries.some((q) => q.includes("insert into coworker_followup_offers"))).toBe(false);
  });

  it.each(["is_ext_shared", "is_org_shared"])(
    "reads no follow-up channel that is shared (%s) (NIC-1982)",
    async (flag) => {
      const d = deps({ due: false, followUps: true, slack: { [flag]: true } });
      await createRoutineHandler(d.deps)();
      expect(d.posts.map((post) => post.method)).toEqual(["conversations.info"]);
    },
  );

  it("reads no channel and offers nothing once an answer could pass the month's cap (NIC-2211)", async () => {
    const spent = deps({ due: false, followUps: true, monthUsd: 39.01 });
    await createRoutineHandler(spent.deps)();
    expect(spent.posts).toEqual([]);
    const under = deps({ due: false, followUps: true, monthUsd: 39 });
    await createRoutineHandler(under.deps)();
    expect(under.posts.map(({ body }) => body.text)).toContain(FOLLOWUP_OFFER);
  });

  it("reads no follow-up channel that was made public (NIC-1996)", async () => {
    const d = deps({ due: false, followUps: true, madePublic: true });
    await createRoutineHandler(d.deps)();
    expect(d.posts.map((post) => post.method)).toEqual(["conversations.info"]);
  });

  it("reads no archived channel, and turns follow-ups off there (NIC-1996)", async () => {
    const d = deps({ due: false, followUps: true, slack: { is_archived: true } });
    await createRoutineHandler(d.deps)();
    expect(d.posts.map((post) => post.method)).toEqual(["conversations.info"]);
    expect(d.queries).toContain("delete from coworker_followups where channel_id = $1");
  });

  it.each(["not_in_channel", "is_archived", "channel_not_found"])(
    "turns follow-ups off when Slack says %s (NIC-1996)",
    async (code) => {
      const d = deps({ due: false, followUps: true });
      const gone: RoutineDeps = {
        ...d.deps,
        slackCall: () => async (method) => {
          throw new SlackApiError(method, code);
        },
      };
      await createRoutineHandler(gone)();
      expect(d.queries).toContain("delete from coworker_followups where channel_id = $1");
    },
  );

  it("doesn't fail the pass when follow-ups fail (NIC-1982)", async () => {
    const d = deps({ due: false, followUps: true });
    const failing: RoutineDeps = {
      ...d.deps,
      slackCall: () => async (method) => {
        throw new SlackApiError(method, "internal_error");
      },
    };
    expect(await createRoutineHandler(failing)()).toMatchObject({ failed: 0 });
    expect(d.queries).not.toContain("delete from coworker_followups where channel_id = $1");
  });

  it("posts a due routine's header with the bot token, queues its run, wakes a worker and closes its pool", async () => {
    const d = deps();
    expect(await createRoutineHandler(d.deps)()).toEqual({
      started: 1,
      skipped: 0,
      failed: 0,
      paused: 0,
    });
    expect(d.posts).toEqual([
      {
        token: "xoxb-secret-value",
        method: "chat.postMessage",
        body: { channel: "C1", text: expect.stringContaining("*Routine 7*") },
      },
    ]);
    expect(d.queries.some((q) => q.startsWith("insert into coworker_turn_jobs"))).toBe(true);
    expect(d.wakes()).toBe(1);
    expect(d.ended()).toBe(true);
  });

  it("claims nothing when the Lambda has less than a run's time left (NIC-1966)", async () => {
    const d = deps();
    const context = { getRemainingTimeInMillis: () => RUN_BUDGET_MS - 1 };
    expect(await createRoutineHandler(d.deps)(undefined, context)).toEqual({
      started: 0,
      skipped: 0,
      failed: 0,
      paused: 0,
    });
    expect(d.queries.some((q) => q.includes("from coworker_routines"))).toBe(false);
    expect(d.posts).toEqual([]);
  });

  it("posts a header Slack rate-limits once more, after Slack's wait (NIC-1966)", async () => {
    const d = deps({ rateLimited: 1 });
    expect(await createRoutineHandler(d.deps)()).toEqual({
      started: 1,
      skipped: 0,
      failed: 0,
      paused: 0,
    });
    expect(d.posts.filter((post) => post.method === "chat.postMessage")).toHaveLength(2);
  });

  it("wakes a worker for a stalled approved write, though no routine is due (NIC-2067)", async () => {
    const d = deps({ due: false, stalled: true });
    await createRoutineHandler(d.deps)();
    expect(d.wakes()).toBe(1);
  });

  it("wakes a worker to tell the asker of a turn whose worker crashed for the last time (NIC-2248)", async () => {
    const d = deps({ due: false, untold: true });
    await createRoutineHandler(d.deps)();
    expect(d.wakes()).toBe(1);
  });

  it.each([
    ["a notice", "NIC-2599", { untold: true }],
    ["a question", "NIC-2632", { unwoken: true }],
  ])("lets the next pass try again when the wake-up for %s can't be sent (%s)", async (...test) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const d = deps({ due: false, ...test[2] });
    const wake = async () => Promise.reject(new Error("SQS timed out"));
    await createRoutineHandler({ ...d.deps, wake })();
    const spaced = d.queries.filter((q) => q.endsWith("where notice_due <= now()"));
    expect(spaced.map((q) => q.includes("interval"))).toEqual([true, false]);
    expect(d.queries.filter((q) => q.includes("= any($1::text[])"))).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("wakes a worker for a turn whose wake-up was lost (NIC-2385)", async () => {
    const d = deps({ due: false, unwoken: true });
    let countedFirst = false;
    const wake = async () => {
      countedFirst = d.queries.some((q) => q.startsWith("update coworker_turn_jobs set run_after"));
      return d.deps.wake();
    };
    await createRoutineHandler({ ...d.deps, wake })();
    expect([d.wakes(), countedFirst]).toEqual([1, true]);
  });

  it("still runs the routines when the approved writes can't be checked (NIC-2067)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const d = deps({ stalled: "unreadable" });
    await expect(createRoutineHandler(d.deps)()).resolves.toMatchObject({ started: 1 });
    expect(error).toHaveBeenCalledWith(
      "coworker: couldn't check for work a crashed worker left",
      expect.anything(),
    );
    error.mockRestore();
  });

  it("wakes no one when nothing is due", async () => {
    const d = deps({ due: false });
    expect(await createRoutineHandler(d.deps)()).toEqual({
      started: 0,
      skipped: 0,
      failed: 0,
      paused: 0,
    });
    expect(d.wakes()).toBe(0);
  });

  it("runs a routine in a group DM, which has no channel row, as Slack says it is direct", async () => {
    const d = deps({ channelRow: false, slack: { is_mpim: true } });
    expect(await createRoutineHandler(d.deps)()).toEqual({
      started: 1,
      skipped: 0,
      failed: 0,
      paused: 0,
    });
    expect(d.posts.map((post) => post.method)).toEqual(["conversations.info", "chat.postMessage"]);
  });

  it("skips a routine in a channel that is off, which Slack says isn't direct", async () => {
    const d = deps({ channelRow: false, slack: { is_private: true } });
    expect(await createRoutineHandler(d.deps)()).toEqual({
      started: 0,
      skipped: 1,
      failed: 0,
      paused: 0,
    });
    expect(d.posts.map((post) => post.method)).toEqual(["conversations.info"]);
  });

  it("doesn't ask Slack about a channel stored as off, and fails a run Slack can't describe", async () => {
    const failing = (d: ReturnType<typeof deps>): RoutineDeps => ({
      ...d.deps,
      slackCall: () => async () => {
        throw new Error("Slack answered channel_not_found");
      },
    });
    const stored = deps({ storedOff: true });
    expect(await createRoutineHandler(failing(stored))()).toEqual({
      started: 0,
      skipped: 1,
      failed: 0,
      paused: 0,
    });
    const none = deps({ channelRow: false });
    await expect(createRoutineHandler(failing(none))()).rejects.toThrow(
      "1 due routine runs couldn't start",
    );
  });

  it("skips a due run while the kill switch is on", async () => {
    const d = deps({ paused: true });
    expect(await createRoutineHandler(d.deps)()).toEqual({
      started: 0,
      skipped: 1,
      failed: 0,
      paused: 0,
    });
    expect(d.posts).toEqual([]);
  });

  it("throws and claims nothing, without quoting the secret, when the chat secret has no bot token", async () => {
    const d = deps({ chat: JSON.stringify({ slack: {} }) });
    await expect(createRoutineHandler(d.deps)()).rejects.toThrow(
      "the coworker's chat secret has no slack.botToken",
    );
    expect(d.queries.some((q) => q.includes("from coworker_routines"))).toBe(false);
    expect(d.ended()).toBe(true);
  });

  it("stops a routine at a quarter of the month's cap, without queueing a run (NIC-1978)", async () => {
    const d = deps({ spentUsd: 10 });
    expect(await createRoutineHandler(d.deps)()).toMatchObject({ started: 0, skipped: 1 });
    expect(d.queries.some((q) => q.includes("insert into coworker_turn"))).toBe(false);
    expect(d.queries.some((q) => q.includes("set capped_period"))).toBe(true);
    const under = deps({ spentUsd: 9.99 });
    expect(await createRoutineHandler(under.deps)()).toMatchObject({ started: 1, skipped: 0 });
    expect(under.queries.some((q) => q.includes("insert into coworker_turn"))).toBe(true);
  });

  it("posts and queues nothing once a run could pass the month's cap (NIC-2138)", async () => {
    const d = deps({ monthUsd: 39.01 });
    expect(await createRoutineHandler(d.deps)()).toMatchObject({ started: 0, skipped: 1 });
    expect(d.posts).toEqual([]);
    const under = deps({ monthUsd: 39 });
    expect(await createRoutineHandler(under.deps)()).toMatchObject({ started: 1, skipped: 0 });
  });

  it("throws after the pass when a run couldn't start, so the error alarm fires", async () => {
    const d = deps();
    const failing: RoutineDeps = {
      ...d.deps,
      slackCall: () => async () => {
        throw new Error("Slack answered ratelimited");
      },
    };
    await expect(createRoutineHandler(failing)()).rejects.toThrow(
      "1 due routine runs couldn't start",
    );
    expect(d.ended()).toBe(true);
  });

  it.each([
    ["conversations.info", "channel_not_found", false],
    ["chat.postMessage", "restricted_action_read_only_channel", true],
    ["chat.postMessage", "restricted_action_thread_only_channel", true],
  ])(
    "pauses a routine when %s answers %s, and doesn't fail the run (NIC-1962)",
    async (method, code, channelRow) => {
      const d = deps({ channelRow });
      const gone: RoutineDeps = {
        ...d.deps,
        slackCall: () => async () => {
          throw new SlackApiError(method, code);
        },
      };
      expect(await createRoutineHandler(gone)()).toEqual({
        started: 0,
        skipped: 0,
        failed: 0,
        paused: 1,
      });
      expect(
        d.queries.some((q) => q.startsWith("update coworker_routines set paused_at = now()")),
      ).toBe(true);
    },
  );

  it("throws when its settings are missing", async () => {
    const d = deps();
    await expect(createRoutineHandler({ ...d.deps, env: {} })()).rejects.toThrow(
      "COWORKER_DATABASE_SECRET_ARN",
    );
  });
});
