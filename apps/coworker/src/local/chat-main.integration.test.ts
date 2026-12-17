import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CHAT_ROUTES, createChatHandler } from "../chat-lambda.js";
import { runMigrations } from "../queue/index.js";
import { dropTestDatabase } from "../testing/database.js";
import { localChatDeps } from "./chat-main.js";
import { chatListener } from "./http.js";
import { WAKE_CHANNEL } from "./wake.js";

/**
 * The Compose chat service end to end on a real Postgres (NIC-1922): a request signed as Slack
 * signs it goes through the HTTP front and the chat Lambda's handler into the turn queue, and the
 * worker is woken by a notification.
 */
const adminUrl = process.env.LGTMOOSE_TEST_DATABASE_URL;
if (adminUrl === undefined && process.env.CI === "true") {
  throw new Error("LGTMOOSE_TEST_DATABASE_URL must be set in CI");
}

const signingSecret = "test-signing-secret";

describe.skipIf(adminUrl === undefined)("the Compose chat service on Postgres", () => {
  const database = `coworker_test_${randomBytes(4).toString("hex")}`;
  let url: URL;
  let server: Server;
  let port: number;
  let listener: pg.Client;
  let deps: ReturnType<typeof localChatDeps>;
  const notified: string[] = [];

  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${database}`);
    await admin.end();
    url = new URL(adminUrl ?? "");
    url.pathname = `/${database}`;
    await runMigrations({ connectionString: url.toString() });

    // The secrets as Docker would mount them, one file each.
    const secrets = await mkdtemp(join(tmpdir(), "coworker-chat-secrets-"));
    await writeFile(
      join(secrets, "coworker-db"),
      JSON.stringify({
        host: url.hostname,
        port: Number(url.port || 5432),
        username: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
      }),
    );
    await writeFile(
      join(secrets, "coworker-chat"),
      JSON.stringify({ slack: { botToken: "xoxb-test", botUserId: "UBOT", signingSecret } }),
    );
    const env = {
      COWORKER_SECRETS_DIR: secrets,
      COWORKER_DATABASE_SECRET_ARN: "coworker-db",
      COWORKER_DATABASE_NAME: database,
      COWORKER_DATABASE_TLS: "off",
      COWORKER_CHAT_SECRET_ARN: "coworker-chat",
      COWORKER_TURN_QUEUE_URL: "postgres-notify",
      COWORKER_EXPORT_QUEUE_URL: "in-process",
      COWORKER_CONFIG: JSON.stringify({ monthlyCapUsd: 50, admins: ["U0ADMIN"] }),
    };

    listener = new pg.Client({ connectionString: url.toString() });
    await listener.connect();
    listener.on("notification", (message) => notified.push(message.channel));
    await listener.query(`listen ${WAKE_CHANNEL}`);

    deps = localChatDeps(env);
    const handle = chatListener(createChatHandler(deps), "coworker.example.com");
    server = createServer((request, response) => void handle(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
    await listener?.end();
    await deps?.close();
    if (adminUrl !== undefined) await dropTestDatabase(adminUrl, database);
  });

  /** Posts `body` to the events route, signed with `key` at the current time. */
  function postEvent(body: string, key = signingSecret): Promise<number> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", key).update(`v0:${timestamp}:${body}`).digest("hex")}`;
    return new Promise((resolve, reject) => {
      const sent = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: CHAT_ROUTES.slackEvents,
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": timestamp,
            "x-slack-signature": signature,
          },
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode ?? 0));
        },
      );
      sent.on("error", reject);
      sent.end(body);
    });
  }

  it("queues a signed mention and wakes the worker with a notification", async () => {
    const mention = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event_id: "Ev-compose-1",
      event: { type: "app_mention", channel: "C1", user: "U1", ts: "1700000000.000200" },
    });
    expect(await postEvent(mention)).toBe(200);

    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
      const jobs = await pool.query("select count(*)::int as n from coworker_turn_jobs");
      expect(jobs.rows[0]).toEqual({ n: 1 });
    } finally {
      await pool.end();
    }
    const started = Date.now();
    while (notified.length === 0 && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(notified).toEqual([WAKE_CHANNEL]);
  });

  it("refuses a request signed with another secret, and queues nothing", async () => {
    const mention = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      event_id: "Ev-compose-2",
      event: { type: "app_mention", channel: "C1", user: "U1", ts: "1700000000.000300" },
    });
    expect(await postEvent(mention, "another-secret")).toBe(401);
    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
      const jobs = await pool.query("select count(*)::int as n from coworker_turn_jobs");
      expect(jobs.rows[0]).toEqual({ n: 1 });
    } finally {
      await pool.end();
    }
  });
});
