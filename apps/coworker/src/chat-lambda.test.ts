import { createHmac } from "node:crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import { CHAT_ROUTES, createChatHandler, type ChatEndpointDeps } from "./chat-lambda.js";

const signingSecret = "test-signing-secret";
const now = new Date("2027-01-04T09:00:00.000Z");
const timestamp = String(now.getTime() / 1000);

const env = {
  COWORKER_DATABASE_SECRET_ARN: "arn:db",
  COWORKER_DATABASE_NAME: "coworker",
  COWORKER_CHAT_SECRET_ARN: "arn:chat",
  COWORKER_TURN_QUEUE_URL: "https://sqs.example/turns",
};

const chatSecret = JSON.stringify({
  slack: { botToken: "xoxb-secret-value", botUserId: "UBOT", signingSecret },
});

const mention = {
  type: "event_callback",
  team_id: "T1",
  event_id: "Ev1",
  event: { type: "app_mention", channel: "C1", user: "U1", ts: "1700000000.000200" },
};

function request(
  body: unknown,
  options: { path?: string; method?: string; key?: string; base64?: boolean } = {},
): APIGatewayProxyEventV2 {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  const digest = createHmac("sha256", options.key ?? signingSecret)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest("hex");
  return {
    rawPath: options.path ?? CHAT_ROUTES.slackEvents,
    requestContext: { http: { method: options.method ?? "POST" } },
    headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${digest}` },
    body: options.base64 ? Buffer.from(rawBody).toString("base64") : rawBody,
    isBase64Encoded: options.base64 ?? false,
  } as unknown as APIGatewayProxyEventV2;
}

/**
 * A pool that answers the queue's enqueue queries. `seen` makes the dedupe keys already taken, so
 * the job is a duplicate; `down` makes every connection fail.
 */
function deps(
  secrets: Record<string, string | undefined> = {},
  pool: { seen?: boolean; down?: boolean } = {},
) {
  const reads: string[] = [];
  const wakes: string[] = [];
  const queries: string[] = [];
  const all: ChatEndpointDeps = {
    env,
    readSecret: async (arn) => {
      reads.push(arn);
      return {
        "arn:db": JSON.stringify({ host: "db", port: 5432, username: "u", password: "p" }),
        "arn:chat": chatSecret,
        ...secrets,
      }[arn];
    },
    makePool: () =>
      ({
        on: () => undefined,
        connect: async () => {
          if (pool.down) throw new Error("no database in this test");
          return {
            query: async (text: string) => {
              queries.push(text.trim().split(/\s+/).slice(0, 3).join(" "));
              return { rowCount: text.includes("coworker_turn_job_keys") && pool.seen ? 0 : 2 };
            },
            release: () => undefined,
          };
        },
      }) as unknown as pg.Pool,
    sendWake: async (queueUrl) => {
      wakes.push(queueUrl);
    },
    now: () => now,
  };
  return { all, reads, wakes, queries };
}

describe("createChatHandler", () => {
  it("answers 404 for a path or method it doesn't serve, and loads nothing", async () => {
    const { all, reads } = deps();
    const handle = createChatHandler(all);
    expect(await handle(request(mention, { path: "/other" }))).toMatchObject({ statusCode: 404 });
    expect(await handle(request(mention, { method: "GET" }))).toMatchObject({ statusCode: 404 });
    expect(reads).toEqual([]);
  });

  it("answers Slack's URL check with its challenge", async () => {
    const { all, wakes } = deps();
    const response = await createChatHandler(all)(
      request({ type: "url_verification", challenge: "abc123" }),
    );
    expect(response).toMatchObject({ statusCode: 200, body: "abc123" });
    expect(wakes).toEqual([]);
  });

  it("refuses a request signed with another secret, and queues nothing", async () => {
    const { all, wakes, queries } = deps();
    const response = await createChatHandler(all)(request(mention, { key: "other" }));
    expect(response).toMatchObject({ statusCode: 401 });
    expect(queries).toEqual([]);
    expect(wakes).toEqual([]);
  });

  it("queues a mention in Postgres and wakes a worker, loading its settings once", async () => {
    const { all, reads, wakes, queries } = deps();
    const handle = createChatHandler(all);
    expect(await handle(request(mention))).toMatchObject({ statusCode: 200, body: "" });
    expect(queries).toContain("insert into coworker_turn_jobs");
    expect(wakes).toEqual([env.COWORKER_TURN_QUEUE_URL]);
    // A body the HTTP API passed on base64-encoded is checked as Slack signed it.
    expect(await handle(request(mention, { base64: true }))).toMatchObject({ statusCode: 200 });
    expect(reads.sort()).toEqual(["arn:chat", "arn:db"]);
  });

  it("wakes a worker for a retried event the queue already holds", async () => {
    const { all, wakes, queries } = deps({}, { seen: true });
    expect(await createChatHandler(all)(request(mention))).toMatchObject({ statusCode: 200 });
    expect(queries).not.toContain("insert into coworker_turn_jobs");
    expect(wakes).toEqual([env.COWORKER_TURN_QUEUE_URL]);
  });

  it("takes a click on the interactivity path", async () => {
    const { all, wakes } = deps();
    const payload = {
      type: "block_actions",
      trigger_id: "trig-1",
      team: { id: "T1" },
      user: { id: "U1" },
      channel: { id: "C1" },
      container: { message_ts: "1700000000.000300", thread_ts: "1700000000.000200" },
      actions: [{ action_id: "coworker_stop", value: "1700000000.000200" }],
    };
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    const response = await createChatHandler(all)(
      request(body, { path: CHAT_ROUTES.slackInteractions }),
    );
    expect(response).toMatchObject({ statusCode: 200 });
    expect(wakes).toEqual([env.COWORKER_TURN_QUEUE_URL]);
  });

  it("answers 500 when the wake-up fails, and the retry, a duplicate, wakes a worker", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = { seen: false };
    const failing = deps({}, pool);
    let fail = true;
    const handle = createChatHandler({
      ...failing.all,
      sendWake: async (queueUrl) => {
        if (fail) throw new Error("SQS is down");
        failing.wakes.push(queueUrl);
      },
    });
    expect(await handle(request(mention))).toMatchObject({ statusCode: 500 });
    expect(failing.queries).toContain("insert into coworker_turn_jobs");
    // Slack's retry finds the job already queued.
    fail = false;
    pool.seen = true;
    expect(await handle(request(mention))).toMatchObject({ statusCode: 200 });
    expect(failing.queries.filter((q) => q === "insert into coworker_turn_jobs")).toHaveLength(1);
    expect(failing.wakes).toEqual([env.COWORKER_TURN_QUEUE_URL]);
    error.mockRestore();
  });

  it("answers 500 when the queue is down, so Slack retries", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all, wakes } = deps({}, { down: true });
    expect(await createChatHandler(all)(request(mention))).toMatchObject({ statusCode: 500 });
    expect(wakes).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      "coworker: couldn't queue a chat request",
      "no database in this test",
    );
    error.mockRestore();
  });

  it("answers 500 without a signing secret, never quoting the secret, and loads again next time", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all, reads } = deps({
      "arn:chat": JSON.stringify({ slack: { botToken: "xoxb-secret-value" } }),
    });
    const handle = createChatHandler(all);
    expect(await handle(request(mention))).toMatchObject({ statusCode: 500 });
    expect(await handle(request(mention))).toMatchObject({ statusCode: 500 });
    expect(reads.filter((arn) => arn === "arn:chat")).toHaveLength(2);
    expect(JSON.stringify(error.mock.calls)).not.toContain("secret-value");
    expect(JSON.stringify(error.mock.calls)).toContain("slack.signingSecret");
    error.mockRestore();
  });

  it("answers 500 when its environment is incomplete", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all } = deps();
    const handle = createChatHandler({
      ...all,
      env: { ...env, COWORKER_TURN_QUEUE_URL: undefined },
    });
    expect(await handle(request(mention))).toMatchObject({ statusCode: 500 });
    error.mockRestore();
  });
});
