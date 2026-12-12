import { randomBytes } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SlackCall } from "../chat/slack/index.js";
import type { TurnJob } from "../contracts/index.js";
import { createPersonStore } from "../identity/index.js";
import type { MessagesClient } from "../model/index.js";
import { createTurnQueue, runMigrations } from "../queue/index.js";
import { wakeWorker } from "../turn/index.js";
import { composeWorker, type WorkerSettings } from "./index.js";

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
  },
  model: {
    provider: { kind: "anthropic", apiKey: "test" },
    settings: { model: "test-model", maxTokens: 1000, effort: "low" },
    pricing: { inputPerMTok: 4, outputPerMTok: 20, cacheWritePerMTok: 5, cacheReadPerMTok: 0.2 },
  },
  sources: [],
  allowedTools: [],
  linkHosts: [],
  monthlyCapUsd: 100,
  system: "You are the coworker.",
  caps: { maxToolCalls: 5, maxTokens: 50_000, maxMs: 30_000, maxCostUsd: 1 },
  maxToolResultChars: 10_000,
  previewIntervalMs: 1000,
  previewSettleMs: 100,
  queue: { leaseSeconds: 60, maxAttempts: 2, retryAfterSeconds: 1, maxRunningPerWorkspace: 2 },
  drive: { heartbeatMs: 5000, leaseMs: 60_000 },
};

/** Slack as the turn sees it: a DM with the asker and the coworker, and the asker's question. */
function fakeSlack() {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const call = (async (method: string, args: Record<string, unknown>) => {
    calls.push({ method, args });
    switch (method) {
      case "users.info":
        return {
          ok: true,
          user: {
            id: args.user,
            team_id: "T1",
            is_bot: args.user === BOT,
            is_email_confirmed: true,
            profile: { email: args.user === ASKER ? "ana@example.com" : undefined },
          },
        };
      case "conversations.replies":
        return { ok: true, messages: [{ ts: "100.1", user: ASKER, text: "Hi there" }] };
      case "conversations.members":
        return { ok: true, members: [ASKER, BOT] };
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
        const listeners: Array<(delta: string) => void> = [];
        return {
          on(event: string, listener: (delta: string) => void) {
            if (event === "text") listeners.push(listener);
            return this;
          },
          async finalMessage() {
            for (const listener of listeners) listener(text);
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
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${database} with (force)`);
    await admin.end();
  });

  it("runs a queued turn to its reply in the thread, and records it done and its cost", async () => {
    await createPersonStore(pool).add({ email: "ana@example.com", name: "Ana" });
    await createTurnQueue(pool, settings.queue).enqueue(job, "Ev1");
    const slack = fakeSlack();
    const worker = composeWorker(pool, settings, {
      slackCall: slack.call,
      modelClient: fakeModel("Hello Ana"),
    });

    await expect(
      wakeWorker({ ...worker, remainingMs: () => 60_000, minRemainingMs: 1000 }),
    ).resolves.toBe("done");

    const posted = slack.calls.filter((c) => c.method === "chat.postMessage");
    expect(posted).toHaveLength(1);
    expect(posted[0]?.args).toMatchObject({ channel: "D1", thread_ts: "100.1" });
    const finished = slack.calls.filter((c) => c.method === "chat.update").at(-1);
    expect(finished?.args).toMatchObject({ channel: "D1", ts: "200.1" });
    expect(JSON.stringify(finished?.args)).toContain("Hello Ana");

    const jobs = await pool.query("select state from coworker_turn_jobs");
    expect(jobs.rows).toEqual([{ state: "done" }]);
    const spend = await pool.query<{ cost_usd: string }>("select cost_usd from coworker_spend");
    expect(spend.rows).toHaveLength(1);
    expect(Number(spend.rows[0]?.cost_usd)).toBeCloseTo(0.0006, 6);
  });
});
