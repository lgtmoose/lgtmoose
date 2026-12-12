import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createChatHandler, type ChatEndpointDeps } from "../../chat-lambda.js";
import type { TurnJob } from "../../contracts/index.js";
import { runMigrations } from "../../queue/index.js";
import { dropTestDatabase } from "../../testing/database.js";
import { TURNED_ON_TEXT } from "./commands.js";

/**
 * Replays Slack's requests through the deployed chat endpoint (NIC-1693): the files in
 * `src/testing/slack/`, signed as Slack signs them, with the real turn queue and channel table on
 * Postgres. Secrets Manager and SQS are fakes, and no Slack secret is needed, so it runs on fork
 * pull requests too. Set LGTMOOSE_TEST_DATABASE_URL, as the other integration tests do.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const signingSecret = "replay-signing-secret";
const now = new Date("2026-01-04T09:00:30.000Z");

/** One request as Slack sends it; see `src/testing/slack/README.md`. */
interface Recorded {
  readonly path: string;
  readonly json?: unknown;
  readonly form?: Record<string, unknown>;
  readonly headers?: Record<string, string>;
}

function recorded(name: string): Recorded {
  const file = new URL(`../../testing/slack/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(file, "utf8")) as Recorded;
}

/** The request, signed with `key` at `at`, as API Gateway hands it to the endpoint. */
function signed(name: string, options: { key?: string; at?: Date } = {}): APIGatewayProxyEventV2 {
  const request = recorded(name);
  const rawBody =
    request.form === undefined
      ? JSON.stringify(request.json)
      : new URLSearchParams(
          Object.entries(request.form).map(([field, value]): [string, string] => [
            field,
            typeof value === "string" ? value : JSON.stringify(value),
          ]),
        ).toString();
  const timestamp = String(Math.floor((options.at ?? now).getTime() / 1000));
  const digest = createHmac("sha256", options.key ?? signingSecret)
    .update(`v0:${timestamp}:${rawBody}`)
    .digest("hex");
  return {
    rawPath: request.path,
    requestContext: { http: { method: "POST" }, domainName: "abc123.execute-api.test" },
    headers: {
      "content-type":
        request.form === undefined ? "application/json" : "application/x-www-form-urlencoded",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": `v0=${digest}`,
      ...request.headers,
    },
    body: rawBody,
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2;
}

const workspace = "T0COWORK";
const asker = "U0ASKER";
const channel = "C0GENERAL";
const mentionTs = "1767517200.000100";
/** Slack's acknowledgement: 200 with an empty body. */
const acknowledged = { statusCode: 200, body: "" };

describe.skipIf(adminUrl === undefined)("Slack requests replayed through the chat endpoint", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  /** The test's own pool, for setting up and checking the tables. */
  let pool: pg.Pool;
  /** The pool the endpoint opens on its first request, from its settings and the database secret. */
  let endpointPool: pg.Pool | undefined;
  let handle: ReturnType<typeof createChatHandler>;
  const wakes: string[] = [];

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    const url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });
    pool = new pg.Pool({ connectionString: url.toString() });
    const deps: ChatEndpointDeps = {
      env: {
        COWORKER_DATABASE_SECRET_ARN: "arn:db",
        COWORKER_DATABASE_NAME: database,
        COWORKER_CHAT_SECRET_ARN: "arn:chat",
        COWORKER_TURN_QUEUE_URL: "https://sqs.test/turns",
        COWORKER_CONFIG: JSON.stringify({ monthlyCapUsd: 50, admins: ["U0ADMIN"] }),
        COWORKER_EXPORT_QUEUE_URL: "https://sqs.test/exports",
      },
      readSecret: async (arn) =>
        ({
          "arn:db": JSON.stringify({
            host: url.hostname,
            port: Number(url.port || 5432),
            username: decodeURIComponent(url.username),
            password: decodeURIComponent(url.password),
          }),
          "arn:chat": JSON.stringify({
            slack: { botToken: "xoxb-test", botUserId: "U0BOT", signingSecret },
          }),
        })[arn],
      // As deployed, but without TLS, which the test server doesn't have.
      makePool: (config) => (endpointPool = new pg.Pool({ ...config, ssl: false })),
      sendWake: async (queueUrl) => {
        wakes.push(queueUrl);
      },
      sendExport: async () => {
        throw new Error("no export in these requests");
      },
      now: () => now,
    };
    handle = createChatHandler(deps);
  });

  beforeEach(async () => {
    await pool.query(
      "truncate coworker_turn_jobs, coworker_turn_job_keys, coworker_channel_states",
    );
    wakes.length = 0;
  });

  afterAll(async () => {
    await endpointPool?.end();
    await pool?.end();
    await dropTestDatabase(adminUrl ?? "", database);
  });

  async function jobs(): Promise<TurnJob[]> {
    const result = await pool.query<{ job: TurnJob }>(
      "select job from coworker_turn_jobs order by id",
    );
    return result.rows.map((row) => row.job);
  }

  const turn = (place: Partial<TurnJob>): TurnJob =>
    ({
      version: 1,
      kind: "turn",
      platform: "slack",
      workspaceId: workspace,
      userId: asker,
      receivedAt: now.toISOString(),
      ...place,
    }) as TurnJob;

  it("answers Slack's URL check with its challenge and queues nothing", async () => {
    const response = await handle(signed("url-verification"));
    expect(response).toMatchObject({
      statusCode: 200,
      body: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P",
    });
    expect(await jobs()).toEqual([]);
    expect(wakes).toEqual([]);
  });

  it("queues a mention in a channel as a turn in its own thread, and wakes a worker", async () => {
    expect(await handle(signed("app-mention"))).toMatchObject(acknowledged);
    expect(await jobs()).toEqual([
      turn({ messageId: mentionTs, channelId: channel, threadId: mentionTs }),
    ]);
    expect(wakes).toEqual(["https://sqs.test/turns"]);
  });

  it("queues Slack's retry of a mention once, and wakes a worker again", async () => {
    expect(await handle(signed("app-mention"))).toMatchObject(acknowledged);
    const later = new Date(now.getTime() + 60_000);
    expect(await handle(signed("app-mention-retry", { at: later }))).toMatchObject(acknowledged);
    expect(await jobs()).toHaveLength(1);
    expect(wakes).toHaveLength(2);
  });

  it("queues a mention in a thread in that thread", async () => {
    expect(await handle(signed("app-mention-in-thread"))).toMatchObject(acknowledged);
    expect(await jobs()).toEqual([
      turn({ messageId: "1767517260.000200", channelId: channel, threadId: mentionTs }),
    ]);
    expect(wakes).toHaveLength(1);
  });

  // `dedupeKeys` says a DM that mentions the app also arrives as an `app_mention`, with another
  // event id. Not yet seen in a recording: `dm-mention.json` is that message under a second id.
  it("queues one message once when it arrives under two event ids", async () => {
    expect(await handle(signed("dm-message"))).toMatchObject(acknowledged);
    expect(await handle(signed("dm-mention"))).toMatchObject(acknowledged);
    expect(await jobs()).toEqual([
      turn({ messageId: "1767517320.000300", channelId: "D0ASKER", threadId: "1767517320.000300" }),
    ]);
    expect(wakes).toHaveLength(2);
  });

  it("acknowledges an edit, a file share, its own reply and another click, and queues nothing", async () => {
    for (const name of ["dm-edit", "dm-file-share", "bot-reply", "other-click"]) {
      expect(await handle(signed(name)), name).toMatchObject(acknowledged);
    }
    expect(await jobs()).toEqual([]);
    expect(wakes).toEqual([]);
  });

  it("queues a stop click as a stop for the turn its button names", async () => {
    expect(await handle(signed("stop-click"))).toMatchObject(acknowledged);
    expect(await jobs()).toEqual([
      turn({ kind: "stop", messageId: mentionTs, channelId: channel, threadId: mentionTs }),
    ]);
    expect(wakes).toHaveLength(1);
  });

  it("refuses a request signed with another secret or too long ago, and queues nothing", async () => {
    const stale = new Date(now.getTime() - 301_000);
    for (const name of ["app-mention", "dm-message", "stop-click", "coworker-on"]) {
      expect(await handle(signed(name, { key: "another-secret" })), name).toMatchObject({
        statusCode: 401,
      });
      expect(await handle(signed(name, { at: stale })), name).toMatchObject({ statusCode: 401 });
    }
    expect(await jobs()).toEqual([]);
    expect(wakes).toEqual([]);
    const states = await pool.query("select 1 from coworker_channel_states");
    expect(states.rowCount).toBe(0);
  });

  it("turns the coworker on in a channel when an admin runs /coworker on", async () => {
    const response = await handle(signed("coworker-on"));
    expect(response).toMatchObject({ statusCode: 200 });
    expect(JSON.parse(response.body ?? "")).toEqual({
      response_type: "ephemeral",
      text: TURNED_ON_TEXT,
    });
    const states = await pool.query<{ enabled_by: string; on: boolean }>(
      "select enabled_by, enabled_at is not null as on from coworker_channel_states where channel_id = $1",
      [channel],
    );
    expect(states.rows).toEqual([{ enabled_by: "U0ADMIN", on: true }]);
    expect(await jobs()).toEqual([]);
  });
});
