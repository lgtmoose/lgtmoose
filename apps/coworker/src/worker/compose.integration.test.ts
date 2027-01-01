import { randomBytes, randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPendingActionStore, summarizeCall } from "../approvals/index.js";
import { answerBlockId, SlackApiError, type SlackCall } from "../chat/slack/index.js";
import type { TurnJob } from "../contracts/index.js";
import { turnIdFor } from "../gateway/index.js";
import { createPersonStore } from "../identity/index.js";
import type { MetricValue } from "../metrics/index.js";
import { createChannelPauses, createPauseSwitch } from "../pause/index.js";
import { createRoutineStore, CREATOR_REFUSED_REASON } from "../routines/index.js";
import { createSpendBudget, type MessagesClient } from "../model/index.js";
import { createTurnQueue, runMigrations } from "../queue/index.js";
import { workingMessage } from "../reply/index.js";
import { CHECK_DM_NOTICE, CHECK_DM_OR_ASK_NOTICE, wakeWorker } from "../turn/index.js";
import { composeWorker, NOT_ASKER_TEXT, WAITING_TEXT, type WorkerSettings } from "./index.js";
import { dropTestDatabase } from "../testing/database.js";

/**
 * One turn from the queue to its posted reply, through the composed worker on a real Postgres,
 * with Slack and the model provider faked. Set LGTMOOSE_TEST_DATABASE_URL to an admin connection;
 * CI's integration job always sets it.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const BOT = "UBOT";
const ASKER = "U-ana";

const settings: WorkerSettings = {
  slack: {
    botToken: "xoxb-test",
    botUserId: BOT,
    timeoutMs: 5000,
    usersMaxAgeMs: 60_000,
    maxThreadMessages: 20,
    maxMessageChars: 4000,
    maxQuestionChars: 20_000,
  },
  model: {
    provider: { kind: "anthropic", apiKey: "test" },
    settings: { model: "test-model", maxTokens: 1000, effort: "low" },
    pricing: { inputPerMTok: 4, outputPerMTok: 20, cacheWritePerMTok: 5, cacheReadPerMTok: 0.2 },
  },
  sources: [],
  personalSources: [],
  grantKey: undefined,
  allowedTools: [],
  writes: { allow: [], approvalMinutes: 60, undoMinutes: 10, perPersonPerSourcePerHour: 30 },
  linkHosts: [],
  monthlyCapUsd: 100,
  auditRetentionDays: 90,
  system: "You are the coworker.",
  caps: { maxToolCalls: 5, maxTokens: 50_000, maxMs: 30_000, maxCostUsd: 1 },
  maxToolResultChars: 10_000,
  previewIntervalMs: 1000,
  previewSettleMs: 100,
  queue: { leaseSeconds: 60, maxAttempts: 2, retryAfterSeconds: 1, maxRunningPerWorkspace: 2 },
  heartbeatMs: 5000,
};

/**
 * Slack as the turn sees it: a DM with the asker and the coworker, and the asker's question. With
 * `guest` the asker is a guest; with `shared` the channel is shared with another workspace; with
 * `external` the asker is from workspace T9; with `private` the channel is private; with
 * `orgInstall` the coworker's bot is installed org-wide in an Enterprise Grid (team E1ORG); with
 * `dmFails` a DM can't be opened; with `dmLimited` Slack rate-limits the first try at one; with `left` the thread holds the working message of the question
 * with that id. Change
 * `options` between turns to change Slack.
 */
function fakeSlack(
  options: {
    guest?: boolean;
    shared?: boolean;
    external?: boolean;
    private?: boolean;
    orgInstall?: boolean;
    dmFails?: boolean;
    dmLimited?: boolean;
    left?: string;
  } = {},
) {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const teamOf = (user: unknown): string => {
    if (options.orgInstall === true && user === BOT) return "E1ORG";
    if (options.external === true && user === ASKER) return "T9";
    return "T1";
  };
  const call = (async (method: string, args: Record<string, unknown>) => {
    calls.push({ method, args });
    switch (method) {
      case "users.info":
        return {
          ok: true,
          user: {
            id: args.user,
            team_id: teamOf(args.user),
            is_bot: args.user === BOT,
            is_restricted: options.guest === true && args.user === ASKER,
            is_email_confirmed: true,
            profile: { email: args.user === ASKER ? "ana@example.com" : undefined },
          },
        };
      case "conversations.info":
        return {
          ok: true,
          channel: {
            id: args.channel,
            is_ext_shared: options.shared === true,
            is_private: options.private === true,
            // A DM's id starts with D, as Slack's do.
            is_im: String(args.channel).startsWith("D"),
          },
        };
      case "conversations.replies":
        return {
          ok: true,
          messages: [
            { ts: args.ts, user: ASKER, text: "Hi there" },
            ...(options.left === undefined
              ? []
              : [{ ts: "999.9", user: BOT, ...workingMessage(options.left) }]),
          ],
        };
      case "conversations.members":
        return { ok: true, members: [ASKER, BOT] };
      case "conversations.open":
        if (options.dmFails === true) throw new Error("conversations.open failed");
        if (options.dmLimited === true) {
          options.dmLimited = false;
          throw new SlackApiError(method, "ratelimited", 1);
        }
        return { ok: true, channel: { id: "D-ana" } };
      case "chat.postMessage":
        return { ok: true, ts: "200.1" };
      default:
        return { ok: true };
    }
  }) as SlackCall;
  return { call, calls };
}

/** A model that answers every request with `text`. */
function fakeModel(text: string): MessagesClient {
  const final = {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "test-model",
    content: [{ type: "text", text, citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: 100,
      output_tokens: 10,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  } as unknown as Anthropic.Message;
  return {
    messages: {
      stream: (() => {
        const listeners: Array<(delta: string, block: string) => void> = [];
        return {
          on(event: string, listener: (delta: string, block: string) => void) {
            if (event === "text") listeners.push(listener);
            return this;
          },
          async finalMessage() {
            for (const listener of listeners) listener(text, text);
            return final;
          },
        };
      }) as unknown as MessagesClient["messages"]["stream"],
    },
  };
}

const job: TurnJob = {
  version: 1,
  kind: "turn",
  platform: "slack",
  workspaceId: "T1",
  channelId: "D1",
  threadId: "100.1",
  userId: ASKER,
  messageId: "100.1",
  receivedAt: "2026-12-11T12:00:00.000Z",
};

describe.skipIf(adminUrl === undefined)("the composed worker on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    pool = new pg.Pool({ connectionString: url.toString() });
  });

  afterAll(async () => {
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  it("runs a queued turn to its reply in the thread, and records it done and its cost", async () => {
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    await createTurnQueue(pool, settings.queue).enqueue(job, "Ev1");
    const slack = fakeSlack();
    const metrics: Record<string, MetricValue>[] = [];
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
      metrics: (written) => metrics.push({ ...written }),
    });
    // Whether a fresh wake-up is worth sending counts the startable turns (NIC-1680).
    await expect(worker.startableWork()).resolves.toBe(1);

    await expect(
      wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 }),
    ).resolves.toBe("done");
    await expect(worker.startableWork()).resolves.toBe(0);

    // An approved write that waits is worth a wake-up too (NIC-2130).
    await createPendingActionStore(pool).hold({
      runId: randomUUID(),
      principal: {
        personId: randomUUID(),
        chat: { platform: "slack", workspaceId: "T1", userId: "U1" },
      },
      tool: "linear__save_issue",
      args: {},
      summary: summarizeCall("linear__save_issue", {}),
      approvers: [],
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await expect(worker.startableWork()).resolves.toBe(0);
    await pool.query("update coworker_pending_actions set state = 'approved'");
    await expect(worker.startableWork()).resolves.toBe(1);
    await pool.query("delete from coworker_pending_actions");

    // Its reply time and length (NIC-1669): the job arrived before the turn started.
    const replies = metrics.filter((m) => "ReplySeconds" in m);
    expect(replies).toHaveLength(1);
    const { ReplySeconds: reply, TurnSeconds: turn } = replies[0]!;
    expect(reply?.unit).toBe("Seconds");
    expect(turn?.unit).toBe("Seconds");
    expect(turn!.value).toBeGreaterThanOrEqual(0);
    expect(reply!.value).toBeGreaterThanOrEqual(turn!.value);
    // Depth is read after each look for turns: the only turn was started, so none wait. The last
    // look started nothing, so the worker waited for its reading before returning (NIC-1677).
    const depths = metrics.filter((m) => "QueuedTurns" in m);
    expect(depths.length).toBeGreaterThanOrEqual(2);
    expect(depths[0]).toEqual({
      QueuedTurns: { value: 0, unit: "Count" },
      OldestQueuedSeconds: { value: 0, unit: "Seconds" },
    });

    const posted = slack.calls.filter((c) => c.method === "chat.postMessage");
    // The working message in the thread, then Ana's first answer brings the privacy notice by DM
    // (NIC-1697).
    expect(posted).toHaveLength(2);
    expect(posted[0]?.args).toMatchObject({ channel: "D1", thread_ts: "100.1" });
    expect(posted[1]?.args).toMatchObject({ channel: "D-ana" });
    expect(posted[1]?.args).not.toHaveProperty("thread_ts");
    expect(JSON.stringify(posted[1]?.args)).toContain("How I handle what you ask me");
    const finished = slack.calls.filter((c) => c.method === "chat.update").at(-1);
    expect(finished?.args).toMatchObject({ channel: "D1", ts: "200.1" });
    expect(JSON.stringify(finished?.args)).toContain("Hello Ana");

    const jobs = await pool.query("select state from coworker_turn_jobs");
    expect(jobs.rows).toEqual([{ state: "done" }]);
    const spend = await pool.query<{ cost_usd: string }>("select cost_usd from coworker_spend");
    expect(spend.rows).toHaveLength(1);
    expect(Number(spend.rows[0]?.cost_usd)).toBeCloseTo(0.0006, 6);
  });

  it("counts each turn that failed, or ran out of attempts, once (NIC-2513)", async () => {
    await pool.query("delete from coworker_turn_jobs");
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    const metrics: Record<string, MetricValue>[] = [];
    const model = fakeModel("Hello Ana");
    model.messages.stream = (() => {
      throw new Error("401");
    }) as typeof model.messages.stream;
    const worker = composeWorker(pool, settings, {
      slackCall: fakeSlack().call,
      modelClient: model,
      metrics: (written) => metrics.push({ ...written }),
    });
    const wake = () => wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
    const failed = () => metrics.filter((m) => "FailedTurns" in m).map((m) => m.FailedTurns);
    const queue = createTurnQueue(pool, settings.queue);

    await queue.enqueue({ ...job, threadId: "970.1", messageId: "970.1" }, "Ev-970");
    await wake();
    expect(failed()).toEqual([{ value: 1, unit: "Count" }]);

    // A start whose end the queue didn't take runs again, so it doesn't count.
    metrics.length = 0;
    const lost = { ...job, threadId: "973.1", messageId: "973.1" };
    await worker.run(lost, new AbortController().signal, 1);
    await expect(worker.leases.finish({ id: "0", job: lost, attempt: 1 })).resolves.toBe(false);
    expect(failed()).toEqual([]);

    // Its worker crashed on its last attempt.
    metrics.length = 0;
    await queue.enqueue({ ...job, threadId: "971.1", messageId: "971.1" }, "Ev-971");
    await pool.query(
      `update coworker_turn_jobs set state = 'running', attempts = $1, lease_until = now()
       where state = 'queued'`,
      [settings.queue.maxAttempts],
    );
    await wake();
    await wake();
    expect(failed()).toEqual([{ value: 1, unit: "Count" }]);

    // It gave up on its last attempt, and its thread says so.
    metrics.length = 0;
    await queue.enqueue({ ...job, threadId: "972.1", messageId: "972.1" }, "Ev-972");
    for (const [attempt, count] of [
      [settings.queue.maxAttempts - 1, 0],
      [settings.queue.maxAttempts, 1],
    ] as const) {
      const { rows } = await pool.query<{ id: string }>(
        `update coworker_turn_jobs set state = 'running', attempts = $1,
           lease_until = now() + interval '1 minute'
         where state = 'queued' returning id::text`,
        [attempt],
      );
      await expect(worker.leases.fail({ id: rows[0]!.id, attempt }, true)).resolves.toBe(true);
      expect(failed()).toHaveLength(count);
    }
    await pool.query("delete from coworker_turn_jobs");
  });

  it.each([
    ["a guest", { guest: true }, "T1", "Sorry, I only answer staff here"],
    ["a shared channel", { shared: true }, "T1", "Sorry, I don't answer in channels shared"],
    // Slack Connect: the event can name the asker's own workspace, not the coworker's.
    [
      "someone from another workspace, whichever workspace the event names",
      { external: true },
      "T9",
      "Sorry, I only answer people in this workspace",
    ],
    // An install it doesn't support: asking again won't help, so it says so (NIC-1681).
    [
      "everyone in an Enterprise Grid org-wide install",
      { orgInstall: true },
      "T1",
      "An admin needs to install me in one workspace.",
    ],
  ])(
    "refuses %s before reading the thread or calling the model (NIC-1477)",
    async (_, options, eventTeam, reply) => {
      await pool.query("delete from coworker_turn_jobs");
      await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
      // Its own message, so the queue doesn't take it for the first test's.
      const ts = `${String(300 + reply.length)}.1`;
      await createTurnQueue(pool, settings.queue).enqueue(
        { ...job, workspaceId: eventTeam, threadId: ts, messageId: ts },
        `Ev-${ts}`,
      );
      const slack = fakeSlack(options);
      let modelCalled = false;
      const model = fakeModel("Hello Ana");
      const stream = model.messages.stream;
      model.messages.stream = ((...args: Parameters<typeof stream>) => {
        modelCalled = true;
        return stream(...args);
      }) as typeof stream;
      const metrics: Record<string, MetricValue>[] = [];
      const worker = composeWorker(pool, settings, {
        slackCall: slack.call,
        modelClient: model,
        metrics: (written) => metrics.push({ ...written }),
      });

      await expect(
        wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 }),
      ).resolves.toBe("done");

      expect(modelCalled).toBe(false);
      // A refusal doesn't count toward reply time (NIC-1669).
      expect(metrics.filter((m) => "ReplySeconds" in m)).toEqual([]);
      expect(slack.calls.map((c) => c.method)).not.toContain("conversations.replies");
      const posted = slack.calls.filter((c) => c.method === "chat.postMessage");
      expect(posted).toHaveLength(1);
      expect(JSON.stringify(posted[0]?.args)).toContain(reply);
      const jobs = await pool.query("select state from coworker_turn_jobs");
      expect(jobs.rows).toEqual([{ state: "done" }]);
    },
  );

  it("says in the thread that a question stopped when its worker crashed on every try (NIC-2186)", async () => {
    const queue = createTurnQueue(pool, settings.queue);
    const crashing = { ...job, threadId: "700.1", messageId: "700.1" };
    await queue.enqueue(crashing, "Ev-crash");
    for (let attempt = 1; attempt <= settings.queue.maxAttempts; attempt += 1) {
      expect((await queue.schedule()).started).toHaveLength(1);
      await pool.query("update coworker_turn_jobs set lease_until = now() where state = 'running'");
    }
    const slack = fakeSlack();
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
    });
    for (let wake = 1; wake <= 2; wake += 1) {
      await wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
    }
    const posts = slack.calls.filter(({ method }) => method === "chat.postMessage");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.args).toMatchObject({ channel: "D1", thread_ts: "700.1" });
    expect(JSON.stringify(posts[0]?.args)).toContain(
      "If there's no complete answer above, ask again.",
    );
  });

  it.each([
    ["the look for its old message", "conversations.replies", "http_503", 1],
    ["the notice", "chat.postMessage", "http_503", 1],
    ["the notice, with a rate limit,", "chat.postMessage", "ratelimited", 1],
    ["to answer, though it posted the notice,", "chat.postMessage", "timeout", 1],
    ["the notice for good", "chat.postMessage", "is_archived", 0],
    [
      "to find its thread, as the question was deleted,",
      "conversations.replies",
      "thread_not_found",
      0,
    ],
  ])(
    "tells the asker of a failed question once Slack is back, when it failed %s (NIC-2599)",
    async (_what, failing, code, notices) => {
      await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
      const queue = createTurnQueue(pool, settings.queue);
      await queue.enqueue({ ...job, threadId: "740.1", messageId: "740.1" }, "Ev-owed");
      const [started] = (await queue.schedule()).started;
      await queue.fail(started!, false, true);
      const slack = fakeSlack();
      let down = true;
      const call = (async (method: string, args: Record<string, unknown>) => {
        if (down && method === failing) {
          if (code === "timeout") await slack.call(method, args);
          throw new SlackApiError(method, code, 1);
        }
        if (method === "conversations.replies") {
          const messages = posted().map((post) => ({ ...post.args, user: BOT, ts: "999.9" }));
          return { ok: true, messages };
        }
        return slack.call(method, args);
      }) as SlackCall;
      const metrics: Record<string, MetricValue>[] = [];
      // Where writes are on, asking again may hold the same change twice.
      const writes = {
        ...settings.writes,
        allow: [{ tool: "github__create_issue", people: [ASKER] }],
      };
      const withWrites = code === "ratelimited" ? { ...settings, writes } : settings;
      const worker = composeWorker(pool, withWrites, {
        slackCall: call,
        modelClient: fakeModel("Hello Ana"),
        metrics: (written) => metrics.push({ ...written }),
      });
      const posted = () => slack.calls.filter(({ method }) => method === "chat.postMessage");
      const wake = async () => {
        await wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
        await pool.query(
          "update coworker_turn_jobs set notice_due = now() where notice_due is not null",
        );
      };
      await wake();
      expect(posted()).toHaveLength(code === "timeout" ? 1 : 0);
      expect(await queue.untold()).toBe(notices === 1);
      down = false;
      await wake();
      await wake();
      expect(posted()).toHaveLength(notices);
      expect(JSON.stringify(posted())).toContain(notices === 1 ? "ask again" : "[]");
      expect(JSON.stringify(posted()).includes("DM shows neither, ask again")).toBe(
        code === "ratelimited",
      );
      const failures = metrics.map((m) => ("FailedTurns" in m ? (m.FailedTurns?.value ?? 0) : 0));
      expect(failures.reduce((sum, value) => sum + value, 0)).toBe(1);
    },
    30_000,
  );

  it.each([
    [
      "in a channel that is on",
      "restricted_action_read_only_channel",
      false,
      false,
      "no complete answer from me, ask me here",
    ],
    ["while it is paused", "is_archived", true, false, "no complete answer from me, ask me here"],
    [
      "where writes are on",
      "restricted_action_thread_locked",
      false,
      true,
      "waiting for your yes or no",
    ],
  ])(
    "tells the asker by DM when it can't post in the channel, %s (NIC-2703)",
    async (_when, code, paused, writesOn, said) => {
      await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
      await createChannelPauses(pool).turnOn("C-limited", "U-admin");
      const queue = createTurnQueue(pool, settings.queue);
      const asked = { ...job, channelId: "C-limited", threadId: "745.1", messageId: "745.1" };
      await queue.enqueue(asked, "Ev-limited");
      const slack = fakeSlack();
      const call = (async (method: string, args: Record<string, unknown>) => {
        if (method === "chat.postMessage" && args.channel === "C-limited") {
          throw new SlackApiError(method, code);
        }
        return slack.call(method, args);
      }) as SlackCall;
      const allow = writesOn ? [{ tool: "github__create_issue", people: [ASKER] }] : [];
      const worker = composeWorker(
        pool,
        { ...settings, writes: { ...settings.writes, allow } },
        { slackCall: call, modelClient: fakeModel("Hello Ana") },
      );
      const killSwitch = createPauseSwitch(pool);
      if (paused) await killSwitch.pause("U-admin");
      try {
        for (let wake = 1; wake <= 3; wake += 1) {
          await wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
          await pool.query("update coworker_turn_jobs set run_after = now()");
        }
      } finally {
        await killSwitch.resume("U-admin");
      }
      const posts = slack.calls.filter(({ method }) => method === "chat.postMessage");
      expect(posts.map(({ args }) => args.channel)).toEqual(["D-ana"]);
      const text = JSON.stringify(posts[0]?.args);
      expect(text).toContain("your question in <#C-limited>, and I can't reply there");
      expect(text).toContain(said);
      expect(await queue.untold()).toBe(false);
    },
    30_000,
  );

  it("says once Slack is back that part of a long answer may be missing, also after a newer question (NIC-2626)", async () => {
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    const queue = createTurnQueue(pool, settings.queue);
    await queue.enqueue({ ...job, threadId: "760.1", messageId: "760.1" }, "Ev-rest");
    const options: { left?: string } = {};
    const slack = fakeSlack(options);
    let posts = 0;
    let down = false;
    const call = (async (method: string, args: Record<string, unknown>) => {
      if (method === "chat.postMessage") posts += 1;
      // The working message and the answer's first part land, and then Slack goes down.
      if (posts === 2) down = true;
      if (down && method.startsWith("chat.")) throw new SlackApiError(method, "http_503");
      return slack.call(method, args);
    }) as SlackCall;
    const long = ["a", "b"].map((letter) => letter.repeat(2990)).join("\n\n");
    const writes = {
      ...settings.writes,
      allow: [{ tool: "github__create_issue", people: [ASKER] }],
    };
    const worker = composeWorker(
      pool,
      { ...settings, writes },
      { slackCall: call, modelClient: fakeModel(long) },
    );
    const wake = async () => {
      await wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
      await pool.query(
        "update coworker_turn_jobs set notice_due = now() where notice_due is not null",
      );
    };
    const said = () => JSON.stringify(slack.calls).split("may be missing").length - 1;
    await wake();
    expect(JSON.stringify(slack.calls)).toContain("a".repeat(2990));
    await wake();
    expect([said(), await queue.untold()]).toEqual([0, true]);
    down = false;
    posts = 10;
    // The working message stands above the answer, so the notice doesn't go there.
    options.left = "760.1";
    await pool.query(
      `insert into coworker_turn_jobs (kind, message_id, thread_key, received_at, job, state)
       select kind, '761.1', thread_key, received_at + interval '1 minute',
         job || '{"messageId":"761.1"}', 'done' from coworker_turn_jobs`,
    );
    await wake();
    expect(JSON.stringify(slack.calls)).toContain("Check our DM first");
    // Guests may read the thread (NIC-2642).
    expect(`${CHECK_DM_NOTICE} ${CHECK_DM_OR_ASK_NOTICE}`).not.toMatch(/change|approv/);
    expect(slack.calls.filter(({ args }) => args.ts === "999.9").map((c) => c.method)).toEqual([
      "chat.delete",
    ]);
    const notices = said();
    expect(notices).toBeGreaterThan(0);
    await wake();
    expect([said(), await queue.untold()]).toEqual([notices, false]);
  }, 30_000);

  it("ends a look's notices at the first that Slack can't take now (NIC-2599)", async () => {
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
    const queue = createTurnQueue(pool, settings.queue);
    for (const id of ["750.1", "751.1", "752.1"]) {
      await queue.enqueue({ ...job, threadId: id, messageId: id }, `Ev-${id}`);
    }
    await pool.query("update coworker_turn_jobs set state = 'failed', notice_due = now()");
    const slack = fakeSlack();
    let failures = 0;
    const call = (async (method: string, args: Record<string, unknown>) => {
      if (method === "chat.postMessage" && failures === 0) {
        failures += 1;
        throw new SlackApiError(method, "http_503");
      }
      return slack.call(method, args);
    }) as SlackCall;
    const worker = composeWorker(pool, settings, {
      slackCall: call,
      modelClient: fakeModel("Hello Ana"),
    });
    const wake = () => wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
    const posts = () => slack.calls.filter(({ method }) => method === "chat.postMessage").length;
    await wake();
    expect([failures, posts()]).toEqual([1, 0]);
    await pool.query("update coworker_turn_jobs set notice_due = now()");
    await wake();
    expect(posts()).toBe(3);
  });

  it("waits for a crashed turn's notice when it starts nothing, and else only at the end (NIC-2552)", async () => {
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
    const queue = createTurnQueue(pool, settings.queue);
    const slack = fakeSlack();
    let posts = 0;
    const slackCall = (async (method: string, args: Record<string, unknown>) => {
      if (method === "chat.postMessage") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        posts += 1;
      }
      return slack.call(method, args);
    }) as SlackCall;
    const worker = composeWorker(pool, settings, {
      slackCall,
      modelClient: fakeModel("Hello Ana"),
    });
    const crash = async (id: string) => {
      await queue.enqueue({ ...job, threadId: id, messageId: id }, `Ev-${id}`);
      await pool.query(
        `update coworker_turn_jobs set state = 'running', attempts = $1, lease_until = now()
         where state = 'queued'`,
        [settings.queue.maxAttempts],
      );
    };

    await crash("750.1");
    expect((await worker.leases.schedule()).started).toEqual([]);
    expect(posts).toBe(1);

    await crash("751.1");
    await queue.enqueue({ ...job, threadId: "752.1", messageId: "752.1" }, "Ev-752.1");
    expect((await worker.leases.schedule()).started).toHaveLength(1);
    expect(posts).toBe(1);
    await worker.settled();
    expect(posts).toBe(2);
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
  });

  it("measures a reply and its turn in seconds (NIC-2552)", async () => {
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    // The turn starts 3 seconds after its question came, and the model takes 2.
    let clock = Date.parse(job.receivedAt) + 3000;
    const model = fakeModel("Hello Ana");
    const stream = ((...args: Parameters<typeof model.messages.stream>) => {
      clock += 2000;
      return model.messages.stream(...args);
    }) as typeof model.messages.stream;
    const metrics: Record<string, MetricValue>[] = [];
    const worker = composeWorker(pool, settings, {
      slackCall: fakeSlack().call,
      modelClient: { messages: { stream } },
      metrics: (written) => metrics.push({ ...written }),
      now: () => clock,
    });
    const asked = { ...job, kind: "turn" as const, threadId: "760.1", messageId: "760.1" };
    expect(await worker.run(asked, new AbortController().signal, 1)).toMatchObject({
      kind: "answered",
    });
    expect(metrics.filter((m) => "ReplySeconds" in m)).toEqual([
      {
        ReplySeconds: { value: 5, unit: "Seconds" },
        TurnSeconds: { value: 2, unit: "Seconds" },
      },
    ]);
  });

  it("pauses a routine whose run is refused (NIC-2552)", async () => {
    const routines = createRoutineStore(pool);
    const added = await routines.add({
      platform: "slack",
      workspaceId: "T1",
      channelId: "C1",
      createdBy: ASKER,
      schedule: "daily at 09:00",
      timeZone: "UTC",
      prompt: "Say hello",
      nextRunAt: new Date(Date.now() + 86_400_000),
    });
    if (!added.ok) throw new Error("not added");
    const { id } = added;
    const worker = composeWorker(pool, settings, {
      slackCall: fakeSlack({ guest: true }).call,
      modelClient: fakeModel("Hello Ana"),
    });
    const routine = { ...job, kind: "routine" as const, routineId: String(id), channelId: "C1" };
    expect(await worker.run(routine, new AbortController().signal, 1)).toEqual({
      kind: "refused-admission",
      reason: "guest",
    });
    expect((await routines.get("slack", "T1", id))?.pausedReason).toBe(CREATOR_REFUSED_REASON);
  });

  it("reads a custom source for the asker (NIC-2552)", async () => {
    const tool = "crm__find";
    const { turnDeps } = composeWorker(
      pool,
      {
        ...settings,
        personalSources: [{ name: "crm", url: new URL("https://crm.example.test/mcp") }],
        allowedTools: [tool],
        grantKey: Buffer.alloc(32, 1),
      },
      { slackCall: fakeSlack().call, modelClient: fakeModel("Hello Ana") },
    );
    const token = await turnDeps.runs.issue(
      {
        personId: randomUUID(),
        chat: { platform: "slack", workspaceId: "T1", userId: ASKER },
      },
      new Date(Date.now() + 60_000),
      { channelId: "D1", threadId: "770.1" },
      randomUUID(),
    );
    // Nobody signed in to it, so the call stops there, and nothing is sent to the source.
    expect(await turnDeps.gateway.call(token, { name: tool, args: {} })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("/coworker connect crm") },
    });
  });

  it("still names the asker when Slack's limit refuses the second read (NIC-2438)", async () => {
    let limited = false;
    const slackCall = (async (method: string, args: Record<string, unknown>) => {
      if (method !== "users.info") return fakeSlack().call(method, args);
      if (limited) throw new SlackApiError(method, "ratelimited", 30);
      return { ok: true, user: { id: args.user, team_id: "T1", profile: { display_name: "Ana" } } };
    }) as SlackCall;
    const slack = { ...settings.slack, usersMaxAgeMs: 0 };
    const { turnDeps } = composeWorker(pool, { ...settings, slack }, { slackCall });
    await turnDeps.admission(job);
    limited = true;
    expect(JSON.stringify(await turnDeps.thread.read(job))).toContain("Ana");
  });

  it("reads a large channel's members from the listing alone (NIC-2591)", async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `W${i}`);
    let lookups = 0;
    const slackCall = (async (method: string, args: Record<string, unknown>) => {
      if (method === "conversations.members") return { ok: true, members: ids };
      if (method === "users.list") {
        return { ok: true, members: ids.map((id) => ({ id, team_id: "T1", profile: {} })) };
      }
      if (method !== "users.info") return fakeSlack().call(method, args);
      lookups += 1;
      throw new SlackApiError(method, "ratelimited", 30);
    }) as SlackCall;
    const { audience } = composeWorker(pool, settings, { slackCall }).turnDeps;
    const workspace = { platform: "slack" as const, workspaceId: "T1" };
    await audience.members(workspace, "C1");
    await audience.personFor({ ...workspace, userId: "W5" });
    expect(lookups).toBe(0);
  });

  it("tells a routine's run the time in the routine's zone, not its creator's (NIC-2591)", async () => {
    const added = await createRoutineStore(pool).add({
      platform: "slack",
      workspaceId: "T1",
      channelId: "C1",
      createdBy: ASKER,
      schedule: "daily at 09:00",
      timeZone: "Asia/Tokyo",
      prompt: "Say hello",
      nextRunAt: new Date(Date.now() + 86_400_000),
    });
    if (!added.ok) throw new Error("the routine wasn't added");
    const slackCall = (async (method: string, args: Record<string, unknown>) =>
      method === "users.info"
        ? { ok: true, user: { id: args.user, team_id: "T1", tz: "America/New_York" } }
        : fakeSlack().call(method, args)) as SlackCall;
    const { turnDeps } = composeWorker(pool, settings, { slackCall });
    const run: TurnJob = { ...job, kind: "routine", routineId: String(added.id), channelId: "C1" };
    const text = JSON.stringify(await turnDeps.thread.read(run));
    expect(text).toContain("Asia/Tokyo");
    expect(text).not.toContain("America/New_York");
    await pool.query("delete from coworker_routines where id = $1", [added.id]);
  });

  it.each([
    ["earlier there (NIC-2588)", { channelId: "D1", threadId: job.threadId }],
    ["by the question its thread answers (NIC-2633)", { channelId: "C1", threadId: "1.1" }],
  ])("tells a question in a DM what became of a change held %s", async (_, place) => {
    const asked = Date.parse(job.receivedAt);
    const answered = turnIdFor("slack", "T1", "C1", "1.1");
    const question = { ...job, messageId: "100.2" };
    const slackCall = (async (method: string, args: Record<string, unknown>) =>
      method === "conversations.replies"
        ? {
            ok: true,
            messages: [
              {
                ts: "100.1",
                user: BOT,
                text: "Held.",
                blocks: [{ block_id: answerBlockId(answered) }],
              },
              { ts: "100.2", user: ASKER, text: "Was it made?" },
            ],
          }
        : fakeSlack().call(method, args)) as SlackCall;
    const hold = (runId: string) =>
      createPendingActionStore(pool).hold({
        runId,
        principal: {
          personId: "p-ana",
          chat: { platform: "slack", workspaceId: "T1", userId: ASKER },
        },
        place,
        tool: "linear__save_issue",
        args: { title: "Fix login" },
        summary: summarizeCall("linear__save_issue", { title: "Fix login" }),
        approvers: ["p-ana"],
        createdAt: new Date(asked),
        expiresAt: new Date(asked + 3_600_000),
      });
    await hold(answered);
    await pool.query("update coworker_pending_actions set state = 'denied'");
    // As a try of this turn that a crash ended would have.
    await hold(turnIdFor("slack", "T1", "D1", question.messageId));
    const model = fakeModel("No, it was denied.");
    const stream = model.messages.stream;
    const sent: string[] = [];
    model.messages.stream = ((...args: Parameters<typeof stream>) => {
      sent.push(JSON.stringify(args[0].messages));
      return stream(...args);
    }) as typeof stream;
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    const { run } = composeWorker(pool, settings, {
      slackCall,
      modelClient: model,
      now: () => asked + 120_000,
    });
    for (const attempt of [1, 2]) await run(question, new AbortController().signal, attempt);
    expect(sent).toHaveLength(2);
    for (const messages of sent) {
      expect(messages).toContain("denied, so it wasn't made");
      expect(messages).not.toContain("not decided yet");
    }
    await pool.query("delete from coworker_pending_actions");
  });

  it("dates a thread's older messages in the asker's time zone (NIC-2540)", async () => {
    const [asked, sent] = ["2026-12-23T14:00Z", "2026-12-22T11:30Z"].map(
      (time) => `${String(Date.parse(time) / 1000)}.000100`,
    );
    const slackCall = (async (method: string, args: Record<string, unknown>) => {
      if (method === "users.info")
        return { ok: true, user: { id: args.user, team_id: "T1", tz: "Pacific/Auckland" } };
      if (method !== "conversations.replies") return fakeSlack().call(method, args);
      const messages = [
        { ts: sent, user: job.userId, text: "Odd" },
        { ts: asked, user: job.userId, text: "Why?" },
      ];
      return { ok: true, messages };
    }) as SlackCall;
    const { turnDeps } = composeWorker(pool, settings, { slackCall });
    const read = await turnDeps.thread.read({ ...job, threadId: sent!, messageId: asked! });
    // Tuesday the 22nd in UTC, already Wednesday in Auckland.
    expect(JSON.stringify(read)).toContain("[From here on, sent on Wed, 23 Dec 2026.]");
  });

  it("tells an asker once, alone, that their question waits for others (NIC-2355)", async () => {
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
    const queue = createTurnQueue(pool, settings.queue);
    const slack = fakeSlack();
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
    });
    const look = async () => {
      await worker.leases.schedule();
      await worker.settled();
      return slack.calls
        .splice(0)
        .filter(({ method }) => method.startsWith("chat."))
        .map(({ method, args }) => ({ method, args }));
    };
    const place = { ...job, channelId: "C-busy", threadId: "810.1" };
    await queue.enqueue({ ...place, messageId: "810.1" }, "Ev-w1");
    expect(await look()).toEqual([]);

    await queue.enqueue({ ...place, messageId: "810.2", userId: "U-ben" }, "Ev-w2");
    const told = { channel: "C-busy", user: "U-ben", text: WAITING_TEXT };
    expect(await look()).toEqual([
      { method: "chat.postEphemeral", args: { ...told, thread_ts: "810.1" } },
    ]);
    expect(await look()).toEqual([]);

    // The workspace is at its cap of 2, and this question starts its thread.
    await queue.enqueue({ ...place, threadId: "811.1", messageId: "811.1" }, "Ev-w3");
    expect(await look()).toEqual([]);
    const third = { ...place, threadId: "812.1", messageId: "812.1", userId: "U-ben" };
    await queue.enqueue(third, "Ev-w4");
    expect(await look()).toEqual([{ method: "chat.postEphemeral", args: told }]);
  });

  it("tells whoever presses Stop on another person's answer, once and alone, that it goes on (NIC-2640)", async () => {
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
    const queue = createTurnQueue(pool, settings.queue);
    const slack = fakeSlack();
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
    });
    const place = { ...job, channelId: "C-stop", threadId: "820.1", messageId: "820.1" };
    await queue.enqueue(place, "Ev-s1");
    const [running] = (await worker.leases.schedule()).started;
    await queue.enqueue({ ...place, kind: "stop", userId: "U-ben" }, "click-1");
    await worker.leases.schedule();
    await worker.leases.schedule();
    await worker.settled();
    const told = slack.calls.filter(({ method }) => method === "chat.postEphemeral");
    expect(told.map(({ args }) => args)).toEqual([
      { channel: "C-stop", user: "U-ben", text: NOT_ASKER_TEXT, thread_ts: "820.1" },
    ]);
    expect(await worker.leases.heartbeat(running!)).toEqual({ kind: "continue" });
  });

  it("lets a running answer finish when its asker's follow-up would be refused (NIC-2322)", async () => {
    const queue = createTurnQueue(pool, settings.queue);
    const channels = createChannelPauses(pool);
    const pause = createPauseSwitch(pool);
    const place = { ...job, channelId: "C-busy", threadId: "800.1" };
    /** Whether the first turn still runs after a follow-up came. */
    const survives = async (monthlyCapUsd = settings.monthlyCapUsd) => {
      await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
      const worker = composeWorker(
        pool,
        { ...settings, monthlyCapUsd },
        { slackCall: fakeSlack().call, modelClient: fakeModel("Hello Ana") },
      );
      await queue.enqueue({ ...place, messageId: "800.1" }, "Ev-first");
      expect((await worker.leases.schedule()).started).toHaveLength(1);
      await queue.enqueue({ ...place, messageId: "800.2" }, "Ev-second");
      const { started } = await worker.leases.schedule();
      return started.length === 0;
    };

    await channels.turnOn("C-busy", "U-admin");
    await expect(survives()).resolves.toBe(false);
    // Room for one turn a month, and something spent.
    await createSpendBudget(pool, { capUsd: 100 }).reserve(
      { workspaceId: "T1", channelId: "C-busy" },
      0.01,
    );
    await expect(survives(settings.caps.maxCostUsd)).resolves.toBe(true);
    await pause.pause("U-admin");
    await expect(survives()).resolves.toBe(true);
    await pause.resume("U-admin");
    await channels.turnOff("C-busy");
    await expect(survives()).resolves.toBe(true);
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
  });

  it("posts a write's outcome in its thread while it stops and claims no other (NIC-2269)", async () => {
    const actions = createPendingActionStore(pool);
    const slack = fakeSlack();
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
    });
    // One that a crashed worker left, and two that wait: this worker runs the first of them.
    // Each is approved at a time of its own: within one millisecond their random ids would decide.
    for (const [threadId, claimed, ago] of [
      ["720.1", "now() - interval '1 hour'", "3 seconds"],
      ["720.2", "null", "2 seconds"],
      ["720.3", "null", "1 second"],
    ] as const) {
      const { action } = await actions.hold({
        runId: randomUUID(),
        principal: {
          personId: randomUUID(),
          chat: { platform: "slack", workspaceId: "T1", userId: ASKER },
        },
        place: { channelId: "D1", threadId },
        tool: "linear__save_issue",
        args: {},
        summary: summarizeCall("linear__save_issue", {}),
        approvers: [],
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });
      await pool.query(
        `update coworker_pending_actions set state = 'approved', decided_at = now() - interval '${ago}',
           claimed_at = ${claimed} where id = $1`,
        [action.id],
      );
    }

    // Read for the crashed one's thread line, before the first claim and before the second.
    const left = [0, 200_000, 0];
    const remaining = () => left.shift() ?? 0;
    await expect(worker.approvedActions(remaining, undefined, () => 60_000)).resolves.toBe(1);

    const threads = slack.calls.filter(({ args }) => String(args.thread_ts).startsWith("720."));
    expect(threads.map(({ args }) => args.thread_ts)).toEqual(["720.2"]);
    const { rows } = await pool.query("select state from coworker_pending_actions order by state");
    expect(rows).toEqual(["approved", "failed", "failed"].map((state) => ({ state })));
    await pool.query("delete from coworker_pending_actions");
  });

  it("sends a write's result again once Slack is back, with one thread line, then no more (NIC-2624, NIC-2631)", async () => {
    await pool.query("delete from coworker_pending_actions");
    const { action } = await createPendingActionStore(pool).hold({
      runId: randomUUID(),
      principal: {
        personId: randomUUID(),
        chat: { platform: "slack", workspaceId: "T1", userId: ASKER },
      },
      place: { channelId: "D1", threadId: "770.1" },
      tool: "linear__save_issue",
      args: {},
      summary: summarizeCall("linear__save_issue", {}),
      approvers: [],
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await pool.query(
      "update coworker_pending_actions set state = 'approved', decided_at = now() where id = $1",
      [action.id],
    );
    const slack = fakeSlack();
    let down = true;
    const call = (async (method: string, args: Record<string, unknown>) => {
      if (down && method === "conversations.open") throw new SlackApiError(method, "http_503");
      return slack.call(method, args);
    }) as SlackCall;
    const worker = composeWorker(pool, settings, {
      slackCall: call,
      modelClient: fakeModel("Hello Ana"),
    });
    const wake = async () => {
      await worker.approvedActions(() => 200_000);
      await pool.query(
        "update coworker_pending_actions set result_due = now() where result_due is not null",
      );
      return slack.calls.filter(({ method }) => method === "chat.postMessage");
    };
    expect(await wake()).toEqual([]);
    expect(await wake()).toEqual([]);
    down = false;
    // It stops while the DM goes out, and the line still has its time (NIC-2269).
    const left = [200_000, 200_000];
    await worker.approvedActions(
      () => left.shift() ?? 0,
      undefined,
      () => 60_000,
    );
    const sent = await wake();
    expect(sent.map(({ args }) => args.thread_ts)).toEqual([undefined, "770.1"]);
    expect(sent[1]?.args.text).toContain("may repeat an earlier one");
    expect(sent[0]?.args.text).toContain("may not have reached you");
    await pool.query("delete from coworker_pending_actions");
  });

  it("answers nothing while the kill switch is on (NIC-2546)", async () => {
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    const killSwitch = createPauseSwitch(pool);
    const slack = fakeSlack();
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
    });
    await killSwitch.pause("U-admin");
    try {
      const asked = { ...job, threadId: "730.1", messageId: "730.1" };
      await createTurnQueue(pool, settings.queue).enqueue(asked, "Ev-paused");
      await wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
    } finally {
      await killSwitch.resume("U-admin");
    }
    expect(slack.calls.map(({ method }) => method)).not.toContain("conversations.replies");
    const said = JSON.stringify(slack.calls.filter(({ method }) => method.startsWith("chat.")));
    expect(said).toContain("I'm paused right now");
    expect(said).not.toContain("Hello Ana");
  });

  // No source has a write token here, so a write that passes every check ends as `no-write-token`.
  it.each([
    // The thread's only reader is Ana, so it is told only of a write someone else asked for.
    { when: "its asker may still ask", failure: "no-write-token", told: 0 },
    { when: "its asker is a guest now", guest: true, failure: "not-allowed", told: 0 },
    { when: "its asker is someone else now", other: true, failure: "not-allowed", told: 1 },
    { when: "Slack limits its DM", other: true, dmLimited: true, failure: "not-allowed", told: 1 },
    { when: "the kill switch is on", other: true, paused: true, failure: "paused", told: 0 },
  ])(
    "checks an approved write again before it runs: $when (NIC-2546)",
    async ({ guest = false, other = false, paused = false, dmLimited = false, failure, told }) => {
      await pool.query("delete from coworker_pending_actions");
      const tool = "linear__save_issue";
      await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
      const { rows: people } = await pool.query<{ id: string }>(
        "select id from coworker_people where email = 'ana@example.com'",
      );
      const { action } = await createPendingActionStore(pool).hold({
        runId: randomUUID(),
        principal: {
          personId: other ? randomUUID() : people[0]!.id,
          chat: { platform: "slack", workspaceId: "T1", userId: ASKER },
        },
        place: { channelId: "D1", threadId: "740.1" },
        tool,
        args: {},
        summary: summarizeCall(tool, {}),
        approvers: [],
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });
      await pool.query(
        "update coworker_pending_actions set state = 'approved', decided_at = now() where id = $1",
        [action.id],
      );
      const slack = fakeSlack({ guest, dmLimited });
      const allow = [{ tool, people: [ASKER] }];
      const worker = composeWorker(
        pool,
        { ...settings, allowedTools: [tool], writes: { ...settings.writes, allow } },
        { slackCall: slack.call, modelClient: fakeModel("Hello Ana") },
      );
      const killSwitch = createPauseSwitch(pool);
      if (paused) await killSwitch.pause("U-admin");
      try {
        await worker.approvedActions(() => 200_000);
      } finally {
        await killSwitch.resume("U-admin");
      }

      const { rows } = await pool.query("select state, failure from coworker_pending_actions");
      expect(rows).toEqual([{ state: "failed", failure }]);
      expect(slack.calls.filter(({ args }) => args.thread_ts === "740.1")).toHaveLength(told);
      await pool.query("delete from coworker_pending_actions");
    },
  );

  it("ends the working message a crashed worker left (NIC-2321)", async () => {
    const queue = createTurnQueue(pool, settings.queue);
    const crashing: TurnJob = { ...job, threadId: "710.1", messageId: "710.1" };
    const crash = async () => {
      expect((await queue.schedule()).started).toHaveLength(1);
      await pool.query("update coworker_turn_jobs set lease_until = now() where state = 'running'");
    };
    /** What the message says once a worker has looked for turns. */
    const said = async (allow: typeof settings.writes.allow = []) => {
      const slack = fakeSlack({ left: "710.1" });
      const writes = { ...settings.writes, allow };
      const worker = composeWorker(
        pool,
        { ...settings, writes },
        {
          slackCall: slack.call,
          modelClient: fakeModel("Hello Ana"),
        },
      );
      await wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
      const inThread = slack.calls.filter(
        ({ method, args }) => method.startsWith("chat.") && args.channel === "D1",
      );
      const [left, ...others] = inThread.filter(({ args }) => args.ts === "999.9");
      expect(others).toEqual([]);
      return { left: left?.method, last: JSON.stringify(inThread.at(-1)?.args) };
    };
    const fresh = async () => {
      await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
      await queue.enqueue(crashing, "Ev-left");
      await crash();
    };

    await fresh();
    expect(await said()).toEqual({
      left: "chat.delete",
      last: expect.stringContaining("Hello Ana"),
    });
    await fresh();
    await queue.enqueue({ ...crashing, kind: "stop" }, "Ev-left-stop");
    expect(await said()).toEqual({
      left: "chat.update",
      last: expect.not.stringContaining("Check our DM first"),
    });
    await fresh();
    await queue.enqueue({ ...crashing, kind: "stop" }, "Ev-left-stop-writes");
    // Where writes are on, a change may already be held or made (NIC-2621).
    expect(await said([{ tool: "github__create_issue", people: [ASKER] }])).toEqual({
      left: "chat.update",
      last: expect.stringMatching(/_Stopped\._(?!.*ask again).*Check our DM first/),
    });
    await fresh();
    await crash();
    expect(await said()).toEqual({
      left: "chat.update",
      last: expect.stringContaining("Something went wrong while I worked on this question"),
    });
  });

  it.each([
    ["deletes the old message", undefined, 3, 0, ["999.9"]],
    ["deletes the old message after a rate limit", "ratelimited", 3, 2, ["999.9"]],
    ["deletes the old message after a failed look", "http_503", 3, 2, ["999.9"]],
    ["leaves the old message on its last attempt after a failed look", "http_503", 2, 1, []],
    ["finds no old message in an empty thread", "thread_not_found", 3, 1, []],
  ])(
    "answers after Slack failed both the answer and its failure notice, and %s (NIC-2598)",
    async (_what, code, maxAttempts, allLooks, removed) => {
      await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
      const asked: TurnJob = { ...job, threadId: "720.1", messageId: "720.1" };
      await createTurnQueue(pool, settings.queue).enqueue(asked, "Ev-untold");
      const options: { left?: string } = {};
      const slack = fakeSlack(options);
      let down = true;
      let looks = 0;
      const call = (async (method: string, args: Record<string, unknown>) => {
        if (!down && code !== undefined && args.oldest !== undefined && args.limit === 200) {
          looks += 1;
          if (looks === 1) throw new SlackApiError(method, code, 1);
        }
        if (down && method === "chat.update") throw new SlackApiError(method, "http_503");
        return slack.call(method, args);
      }) as SlackCall;
      const metrics: Record<string, MetricValue>[] = [];
      const patient = { ...settings, queue: { ...settings.queue, maxAttempts } };
      const worker = composeWorker(pool, patient, {
        slackCall: call,
        modelClient: fakeModel("Hello Ana"),
        metrics: (written) => metrics.push({ ...written }),
      });
      const wake = () => wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
      const states = async () =>
        (await pool.query("select state, attempts from coworker_turn_jobs")).rows;

      await wake();
      expect(await states()).toEqual([{ state: "queued", attempts: 1 }]);

      down = false;
      options.left = "720.1";
      await pool.query("update coworker_turn_jobs set run_after = now()");
      await wake();
      expect(await states()).toEqual([{ state: "done", attempts: 2 }]);
      const inThread = slack.calls.filter(({ args }) => args.channel === "D1");
      const deleted = inThread.filter(({ method }) => method === "chat.delete");
      expect(deleted.map(({ args }) => args.ts)).toEqual(removed);
      expect(looks).toBe(allLooks);
      expect(JSON.stringify(inThread.findLast(({ method }) => method === "chat.update"))).toContain(
        "Hello Ana",
      );
      expect(metrics.some((m) => "FailedTurns" in m && m.FailedTurns?.value !== 0)).toBe(false);
    },
    30_000,
  );

  it("answers on its first attempt though its first post and every look fail (NIC-2598)", async () => {
    await pool.query("truncate coworker_turn_jobs, coworker_turn_job_keys");
    const asked: TurnJob = { ...job, threadId: "730.1", messageId: "730.1" };
    await createTurnQueue(pool, settings.queue).enqueue(asked, "Ev-first");
    const slack = fakeSlack();
    const failed: string[] = [];
    const call = (async (method: string, args: Record<string, unknown>) => {
      const look = args.oldest !== undefined && args.limit === 200;
      if (look || (method === "chat.postMessage" && !failed.includes(method))) {
        failed.push(method);
        throw new SlackApiError(method, "http_503");
      }
      return slack.call(method, args);
    }) as SlackCall;
    const worker = composeWorker(pool, settings, {
      slackCall: call,
      modelClient: fakeModel("Hello Ana"),
    });
    await wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
    expect(failed).toEqual(["chat.postMessage", "conversations.replies"]);
    const jobs = await pool.query("select state, attempts from coworker_turn_jobs");
    expect(jobs.rows).toEqual([{ state: "done", attempts: 1 }]);
  });

  it("stops answering in a private channel once it's made public (NIC-1673)", async () => {
    await pool.query("delete from coworker_turn_jobs");
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    const queue = createTurnQueue(pool, settings.queue);
    const options = { private: true };
    const slack = fakeSlack(options);
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
    });
    await createChannelPauses(pool).turnOn("G1", "U-admin");
    const ask = async (ts: string) => {
      await queue.enqueue({ ...job, channelId: "G1", threadId: ts, messageId: ts }, `Ev-${ts}`);
      await wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
      const posted = slack.calls.filter((c) => c.method === "chat.postMessage").at(-1);
      return JSON.stringify(posted?.args);
    };

    expect(await ask("400.1")).toContain("G1");
    expect(JSON.stringify(slack.calls.at(-1)?.args)).toContain("Hello Ana");
    options.private = false;
    expect(await ask("401.1")).toContain("I'm paused in this channel because it was made public");
    const updates = slack.calls.filter((c) => c.method === "chat.update").length;
    // Private again: still paused until an admin allows it.
    options.private = true;
    expect(await ask("402.1")).toContain("made public");
    expect(slack.calls.filter((c) => c.method === "chat.update")).toHaveLength(updates);
  });

  it("answers in a channel only once an admin turned it on there, and in a DM always (NIC-1687)", async () => {
    await pool.query("delete from coworker_turn_jobs");
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    const queue = createTurnQueue(pool, settings.queue);
    const slack = fakeSlack();
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
    });
    const ask = async (channelId: string, ts: string) => {
      await queue.enqueue({ ...job, channelId, threadId: ts, messageId: ts }, `Ev-${ts}`);
      await wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 });
      return JSON.stringify(slack.calls.filter((c) => c.method.startsWith("chat.")).at(-1)?.args);
    };

    const reads = () => slack.calls.filter((c) => c.method === "conversations.replies").length;
    expect(await ask("C-off", "500.1")).toContain("I'm not turned on in this channel");
    expect(reads()).toBe(0);

    await createChannelPauses(pool).turnOn("C-off", "U-admin");
    expect(await ask("C-off", "501.1")).toContain("Hello Ana");
    expect(await ask("D2", "502.1")).toContain("Hello Ana");

    await createChannelPauses(pool).turnOff("C-off");
    const before = reads();
    expect(await ask("C-off", "503.1")).toContain("I'm not turned on in this channel");
    expect(reads()).toBe(before);
  });

  it("sends a person the privacy notice after their first answer only, and a failed one later (NIC-1697)", async () => {
    await pool.query("delete from coworker_turn_jobs");
    await pool.query("delete from coworker_privacy_notices");
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    const queue = createTurnQueue(pool, settings.queue);
    const options = { dmFails: true };
    const slack = fakeSlack(options);
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
    });
    const ask = async (ts: string) => {
      const from = slack.calls.length;
      await queue.enqueue({ ...job, threadId: ts, messageId: ts }, `Ev-${ts}`);
      await expect(
        wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 }),
      ).resolves.toBe("done");
      const calls = slack.calls.slice(from);
      return {
        answered: JSON.stringify(calls.filter((c) => c.method === "chat.update").at(-1)?.args),
        notices: calls.filter(
          (c) =>
            c.method === "chat.postMessage" &&
            JSON.stringify(c.args).includes("How I handle what you ask me"),
        ).length,
      };
    };

    // The DM fails: the answer still goes out, and nothing records the notice as sent.
    const failed = await ask("600.1");
    expect(failed.answered).toContain("Hello Ana");
    expect(failed.notices).toBe(0);
    const jobs = await pool.query("select state from coworker_turn_jobs");
    expect(jobs.rows).toEqual([{ state: "done" }]);

    options.dmFails = false;
    expect(await ask("601.1")).toEqual({
      answered: expect.stringContaining("Hello Ana"),
      notices: 1,
    });
    expect(await ask("602.1")).toEqual({
      answered: expect.stringContaining("Hello Ana"),
      notices: 0,
    });
    const rows = await pool.query(
      "select platform, workspace_id, user_id from coworker_privacy_notices",
    );
    expect(rows.rows).toEqual([{ platform: "slack", workspace_id: "T1", user_id: ASKER }]);
  });
});
