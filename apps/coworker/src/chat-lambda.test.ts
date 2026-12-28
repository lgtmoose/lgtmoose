import { createHmac } from "node:crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

import { escapeHtml } from "./admin/http.js";
import { ADMIN_ROUTES, SESSION_COOKIE, signInCookieName } from "./admin/index.js";
import { cookieKey, sign } from "./admin/http.js";
import { NO_SOURCES_TEXT, slackAppManifest } from "./chat/slack/index.js";
import { privacyNoticeText } from "./privacy/index.js";
import { WEBHOOKS_UNAVAILABLE_TEXT } from "./routines/index.js";
import { CONNECT_ROUTES } from "./connect/index.js";
import { grantKeyFrom, sealGrant, sealValue } from "./grants/index.js";
import {
  ADMIN_BUTTON_FAILED_TEXT,
  ADMIN_FAILED_TEXT,
  ADMIN_NOT_SET_UP_TEXT,
  CHAT_ROUTES,
  CONNECT_FAILED_TEXT,
  CONNECT_NOT_SET_UP_TEXT,
  createChatHandler,
  MANIFEST_ROUTE,
  NOT_TAKEN_TEXT,
  SIGNING_SECRET_MAX_AGE_MS,
  SIGNING_SECRET_READ_WAIT_MS,
  type ChatEndpointDeps,
} from "./chat-lambda.js";

const signingSecret = "test-signing-secret";
const now = new Date("2027-01-04T09:00:00.000Z");
const timestamp = String(now.getTime() / 1000);

const env = {
  COWORKER_DATABASE_SECRET_ARN: "arn:db",
  COWORKER_DATABASE_NAME: "coworker",
  COWORKER_CHAT_SECRET_ARN: "arn:chat",
  COWORKER_TURN_QUEUE_URL: "https://sqs.example/turns",
  COWORKER_CONFIG: JSON.stringify({ monthlyCapUsd: 50, admins: ["U0ADMIN"] }),
  COWORKER_EXPORT_QUEUE_URL: "https://sqs.example/exports",
};

const chatSecret = JSON.stringify({
  slack: { botToken: "xoxb-secret-value", botUserId: "UBOT", signingSecret },
});

/** Ana's person id, and her sign-in to notion as the grant store keeps it (NIC-1871). */
const anaPersonId = "6f1c2a3e-1b2c-4d5e-8f90-123456789abc";
const grantKey = grantKeyFrom("g".repeat(64));
const anaNotionGrant = sealGrant(grantKey, anaPersonId, "notion", "https://mcp.notion.test/mcp", {
  accessToken: "at-ana",
  refreshToken: "rt-ana",
});
/** The coworker's client at notion, as the connect pages registered it, with a revoke endpoint. */
const notionClient = sealValue(grantKey, "client\nnotion\nhttps://mcp.notion.test/mcp", {
  authorizationServerUrl: "https://auth.notion.test",
  metadata: {
    issuer: "https://auth.notion.test",
    authorization_endpoint: "https://auth.notion.test/authorize",
    token_endpoint: "https://auth.notion.test/token",
    revocation_endpoint: "https://auth.notion.test/revoke",
    response_types_supported: ["code"],
    token_endpoint_auth_methods_supported: ["none"],
  },
  client: {
    client_id: "cw-client",
    redirect_uris: [`https://chat.example.com${CONNECT_ROUTES.callback}`],
  },
});

const actionId = "0b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e";
const undoId = "2b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e";

/** A config whose write `linear__update_deal` is undone by `linear__reopen_deal` (NIC-1909). */
const undoConfig = JSON.stringify({
  monthlyCapUsd: 50,
  admins: ["U0ADMIN"],
  allowedTools: ["linear__update_deal", "linear__reopen_deal"],
  writes: {
    allow: [
      { tool: "linear__update_deal", people: ["U0ANA"], undo: "linear__reopen_deal" },
      { tool: "linear__reopen_deal", people: ["U0ANA"] },
    ],
    undoMinutes: 10,
  },
});

/** A signed click on a done write's Undo button (NIC-1912). */
function undoClick() {
  const payload = {
    type: "block_actions",
    trigger_id: "trig-3",
    team: { id: "T1" },
    user: { id: "U1" },
    channel: { id: "D1" },
    container: { message_ts: "1700000000.000500" },
    response_url: "https://hooks.slack.com/actions/T1/1/undo",
    actions: [{ action_id: "coworker_undo", value: actionId }],
  };
  return request(new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), {
    path: CHAT_ROUTES.slackInteractions,
  });
}

/** A held write's row as Postgres returns it, once decided. */
function heldAction(state: "approved" | "denied") {
  return {
    id: actionId,
    run_id: "1b0c8d5e-6f0a-4c1b-9d2e-3f4a5b6c7d8e",
    person_id: anaPersonId,
    platform: "slack",
    workspace_id: "T1",
    user_id: "U1",
    tool: "linear__update_deal",
    args: { id: "D1" },
    summary: { title: "Update deal D1", rows: [], consequences: [], destructive: false },
    revision: 1,
    approvers: [anaPersonId],
    state,
    created_at: now,
    expires_at: new Date(now.getTime() + 15 * 60_000),
    decided_by: anaPersonId,
    decided_at: now,
  };
}

/** A signed click on an approval card's button (NIC-1891). */
function approvalClick(actionIdValue: "coworker_approve" | "coworker_deny") {
  const payload = {
    type: "block_actions",
    trigger_id: "trig-2",
    team: { id: "T1" },
    user: { id: "U1" },
    channel: { id: "D1" },
    container: { message_ts: "1700000000.000400" },
    response_url: "https://hooks.slack.com/actions/T1/1/abc",
    actions: [{ action_id: actionIdValue, value: `${actionId}:1` }],
  };
  return request(new URLSearchParams({ payload: JSON.stringify(payload) }).toString(), {
    path: CHAT_ROUTES.slackInteractions,
  });
}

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
 * the job is a duplicate; `down` makes every connection fail. `grants` answers the grant store's
 * read of one person's grant for one source.
 */
function deps(
  secrets: Record<string, string | undefined> = {},
  pool: {
    seen?: boolean;
    down?: boolean;
    grants?: (personId: string, source: string) => Buffer | undefined;
    /** How a held write's approval click is stored: the action's state once decided. */
    decided?: "approved" | "denied";
    /** Ana's sign-in is stored under an earlier person entry (NIC-2166). */
    strayGrant?: boolean;
    /** A write that ran this many minutes ago, for an Undo click (NIC-1912). */
    ranMinutesAgo?: number;
  } = {},
) {
  const reads: string[] = [];
  const wakes: string[] = [];
  const exports: { queueUrl: string; body: string }[] = [];
  const queries: string[] = [];
  /** Statements run on the pool itself, outside the queue's transaction. */
  const statements: string[] = [];
  /** Ana's sign-in to notion, until something deletes it. */
  let signedIn = true;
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
        // The spend report's reads (`/coworker spend`, NIC-1633) and the admin page's days.
        query: async (text: string, params: unknown[] = []) => {
          if (pool.down) throw new Error("no database in this test");
          statements.push(text.replace(/\s+/g, " ").trim());
          // The App Home's read of one person's grant for one source (NIC-1887).
          if (text.startsWith("select sealed from coworker_source_grants")) {
            const sealed = pool.grants?.(String(params[0]), String(params[1]));
            return { rows: sealed === undefined ? [] : [{ sealed }] };
          }
          // An Undo click's read of the write, and the undo it stores (NIC-1912).
          if (text.includes("finished_at, undo_of from") && pool.ranMinutesAgo !== undefined) {
            const finished = new Date(now.getTime() - pool.ranMinutesAgo * 60_000);
            return {
              rows: [
                { ...heldAction("approved"), state: "done", finished_at: finished, undo_of: null },
              ],
            };
          }
          if (text.includes("insert into coworker_pending_actions")) {
            return {
              rows: [{ ...heldAction("approved"), id: undoId, tool: "linear__reopen_deal" }],
              rowCount: 1,
            };
          }
          // An approval click's decision (NIC-1891), stored as `decided` says.
          if (text.includes("update coworker_pending_actions") && pool.decided !== undefined) {
            return { rows: [heldAction(pool.decided)], rowCount: 1 };
          }
          // The kill switch: a pause inserts the row, a resume finds it gone.
          if (text.includes("insert into coworker_pauses")) return { rows: [], rowCount: 1 };
          // The person list, for `/coworker connect` (NIC-1871).
          if (text.includes("from coworker_people")) return { rows: [{ id: anaPersonId }] };
          // `/coworker disconnect` and a deactivation (NIC-1919): Ana's sign-in, and the client
          // that revokes it.
          if (text.includes("delete from coworker_source_grants")) {
            // A stray sign-in is found only by the Slack account that asks.
            const found = !pool.strayGrant || params.includes("U0ANA");
            if (!signedIn || !found) return { rows: [], rowCount: 0 };
            signedIn = false;
            return {
              rows: [{ person_id: anaPersonId, source: "notion", sealed: anaNotionGrant }],
              rowCount: 1,
            };
          }
          if (text.includes("from coworker_source_clients"))
            return { rows: [{ sealed: notionClient }] };
          if (text.includes("YYYY-MM-DD")) {
            return { rows: [{ day: "2027-01-04", cost_usd: 10, turns: "3" }] };
          }
          if (text.includes("count(*)")) {
            return {
              rows: [
                {
                  period: "2027-01",
                  as_of: now,
                  settled: 10,
                  open: null,
                  turns: "3",
                  channels: [],
                  people: [],
                },
              ],
            };
          }
          return { rows: [] };
        },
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
    sendExport: async (queueUrl, body) => {
      exports.push({ queueUrl, body });
    },
    now: () => now,
  };
  return { all, reads, wakes, exports, queries, statements };
}

describe("routine webhooks at the endpoint (NIC-1973)", () => {
  /** An endpoint whose database holds routine 1's webhook columns. */
  function endpoint(grantArn: string | undefined = "arn:grant") {
    const secrets: Record<string, string | undefined> = { "arn:grant": "g".repeat(64) };
    const { all, reads, wakes } = deps(secrets);
    const state = {
      sealed: undefined as unknown,
      starts: 0,
      down: false,
      paused: false,
      params: [] as unknown[],
    };
    const handle = createChatHandler({
      ...all,
      env: { ...env, COWORKER_GRANT_KEY_SECRET_ARN: grantArn },
      makePool: () => {
        const client = {
          on: () => undefined,
          release: () => undefined,
          query: async (text: string, params: unknown[] = []) => {
            if (state.down) throw new Error("no database in this test");
            state.params.push(...params);
            if (text.includes("set webhook_secret")) state.sealed = params[3];
            if (text.startsWith("select webhook_secret")) {
              return { rows: [{ webhook_secret: state.sealed ?? null }] };
            }
            if (state.paused && text.includes("from coworker_pauses")) {
              return { rows: [{ paused_by: "U0ADMIN", paused_at: new Date() }] };
            }
            if (text.includes("returning taken.starts")) {
              const starts = params[5] === true;
              if (starts) state.starts += 1;
              return { rows: [{ starts }] };
            }
            return { rows: [], rowCount: 1 };
          },
        };
        return { ...client, connect: async () => client } as unknown as pg.Pool;
      },
    });
    const say = async (text: string) => {
      const form = { command: "/coworker", text, user_id: "U0ADMIN", team_id: "T1" };
      const event = request(new URLSearchParams(form).toString(), {
        path: CHAT_ROUTES.slackCommands,
      });
      Object.assign(event.requestContext, { domainName: "chat.example.com" });
      const reply = await handle(event);
      return (JSON.parse(String(reply.body)) as { text: string }).text;
    };
    const post = (key: string, method = "POST") => {
      const event = request({ text: "a private payload" }, { path: "/routines/1/webhook", key });
      event.requestContext.http.method = method;
      event.headers = {
        "x-coworker-timestamp": event.headers["x-slack-request-timestamp"],
        "x-coworker-signature": event.headers["x-slack-signature"],
      };
      return handle(event);
    };
    return { state, secrets, reads, wakes, say, post };
  }

  it("makes a webhook with the command, then starts the routine for a request signed with its secret", async () => {
    const { state, wakes, say, post } = endpoint();
    const reply = await say("routine webhook 1");
    expect(reply).toContain("https://chat.example.com/routines/1/webhook");
    const secret = /Secret: `([^`]+)`/.exec(reply)?.[1] ?? "";
    expect(secret).toHaveLength(43);
    expect(await post(secret)).toMatchObject({ statusCode: 202, body: "started" });
    expect(state.starts).toBe(1);
    // The scheduler starts the run, so the endpoint queues nothing.
    expect(wakes).toEqual([]);
    const stored = state.params.map(String).join("\n");
    expect(stored).not.toContain("private payload");
    expect(stored).not.toContain(secret);
    // Slack's signing secret, or any other, starts nothing.
    expect(await post(signingSecret)).toMatchObject({ statusCode: 401, body: "" });
    expect(await post(secret, "GET")).toMatchObject({ statusCode: 404 });
    expect(state.starts).toBe(1);
  });

  it("reads the grant key again after a read that failed (NIC-2554)", async () => {
    const { secrets, say } = endpoint();
    const key = secrets["arn:grant"];
    secrets["arn:grant"] = undefined;
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await say("routine webhook 1").catch(() => undefined);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    secrets["arn:grant"] = key;
    expect(await say("routine webhook 1")).toContain("Secret: `");
  });

  it("starts nothing while the kill switch is on (NIC-2546)", async () => {
    const { state, say, post } = endpoint();
    const secret = /Secret: `([^`]+)`/.exec(await say("routine webhook 1"))?.[1] ?? "";
    state.paused = true;
    expect(await post(secret)).toMatchObject({ statusCode: 202, body: "not started" });
    expect(state.starts).toBe(0);
    state.paused = false;
    expect(await post(secret)).toMatchObject({ statusCode: 202, body: "started" });
  });

  it("answers 401 with no webhook, 404 with no grant key and 500 when the database is down", async () => {
    const none = endpoint();
    expect(await none.post("any")).toMatchObject({ statusCode: 401 });
    expect(none.reads).not.toContain("arn:grant");
    const unset = endpoint("");
    expect(await unset.post("any")).toMatchObject({ statusCode: 404 });
    expect(await unset.say("routine webhook 1")).toBe(WEBHOOKS_UNAVAILABLE_TEXT);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    none.state.down = true;
    expect(await none.post("any")).toMatchObject({ statusCode: 500, body: "" });
    error.mockRestore();
  });
});

describe("createChatHandler", () => {
  it("answers 404 for a path or method it doesn't serve, and loads nothing", async () => {
    const { all, reads } = deps();
    const handle = createChatHandler(all);
    expect(await handle(request(mention, { path: "/other" }))).toMatchObject({ statusCode: 404 });
    expect(await handle(request(mention, { method: "GET" }))).toMatchObject({ statusCode: 404 });
    expect(reads).toEqual([]);
  });

  it("serves the Slack app manifest with its own URLs, reading no secret (NIC-1691)", async () => {
    const { all, reads } = deps();
    const handle = createChatHandler(all);
    const get = (path: string, method = "GET") =>
      handle({
        rawPath: path,
        requestContext: {
          http: { method },
          domainName: "abc123.execute-api.eu-west-1.amazonaws.com",
        },
        headers: {},
        isBase64Encoded: false,
      } as unknown as APIGatewayProxyEventV2);
    const response = await get(MANIFEST_ROUTE);
    expect(response).toMatchObject({
      statusCode: 200,
      headers: { "content-type": "application/json" },
    });
    expect(JSON.parse(String(response.body))).toEqual(
      slackAppManifest("https://abc123.execute-api.eu-west-1.amazonaws.com"),
    );
    // Only GET: a POST there is a path the endpoint doesn't serve.
    expect(await get(MANIFEST_ROUTE, "POST")).toMatchObject({ statusCode: 404 });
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

  it("deletes the sign-ins, pauses the routines and expires the held writes of an account Slack says was deactivated, and queues nothing (NIC-1871, NIC-1969, NIC-1970)", async () => {
    const { all, wakes, queries, statements } = deps();
    const deactivated = {
      type: "event_callback",
      team_id: "T1",
      event_id: "Ev9",
      event: { type: "user_change", user: { id: "U0ANA", deleted: true } },
    };
    expect(await createChatHandler(all)(request(deactivated))).toMatchObject({ statusCode: 200 });
    expect(statements).toContain("delete from coworker_source_grants where slack_user_id = $1");
    expect(statements.some((text) => text.startsWith("update coworker_routines"))).toBe(true);
    expect(statements).toContain(
      "update coworker_pending_actions set expires_at = $2 where platform = 'slack' and user_id = $1 and state = 'pending' and expires_at > $2",
    );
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

  it("wakes a worker when a held write is approved, which runs it (NIC-1899)", async () => {
    const { all, wakes } = deps({}, { decided: "approved" });
    const answered: string[] = [];
    all.fetch = (async (url: string) => {
      answered.push(String(url));
      return new Response("ok");
    }) as typeof fetch;
    expect(await createChatHandler(all)(approvalClick("coworker_approve"))).toMatchObject({
      statusCode: 200,
    });
    expect(answered).toEqual(["https://hooks.slack.com/actions/T1/1/abc"]);
    expect(wakes).toEqual([env.COWORKER_TURN_QUEUE_URL]);
  });

  it("wakes no worker for a denied write, and keeps an approval when the wake-up fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const denied = deps({}, { decided: "denied" });
    denied.all.fetch = (async () => new Response("ok")) as typeof fetch;
    expect(await createChatHandler(denied.all)(approvalClick("coworker_deny"))).toMatchObject({
      statusCode: 200,
    });
    expect(denied.wakes).toEqual([]);

    // The decision is stored and the card answered; the action runs on a later wake-up.
    const approved = deps({}, { decided: "approved" });
    approved.all.fetch = (async () => new Response("ok")) as typeof fetch;
    const handle = createChatHandler({
      ...approved.all,
      sendWake: async () => {
        throw new Error("SQS is down");
      },
    });
    expect(await handle(approvalClick("coworker_approve"))).toMatchObject({ statusCode: 200 });
    expect(error).toHaveBeenCalledWith(
      "coworker: couldn't wake a worker for an approved write",
      "Error",
    );
    error.mockRestore();
  });

  it("stores an undo from a click on Undo, answers it and wakes a worker (NIC-1912)", async () => {
    const { all, wakes, statements } = deps({}, { ranMinutesAgo: 3 });
    const answered: { url: string; body: string }[] = [];
    all.fetch = (async (url: string, init: RequestInit) => {
      answered.push({ url: String(url), body: init.body as string });
      return new Response("ok");
    }) as typeof fetch;
    const handle = createChatHandler({ ...all, env: { ...env, COWORKER_CONFIG: undoConfig } });
    expect(await handle(undoClick())).toMatchObject({ statusCode: 200 });
    expect(statements.some((text) => text.startsWith("insert into coworker_pending_actions"))).toBe(
      true,
    );
    expect(answered).toHaveLength(1);
    expect(answered[0]?.url).toBe("https://hooks.slack.com/actions/T1/1/undo");
    expect(answered[0]?.body).toContain("Approved. How it went comes as a new message in this DM");
    expect(wakes).toEqual([env.COWORKER_TURN_QUEUE_URL]);
  });

  it("stores no undo and wakes no worker for a late click, or one the config no longer allows", async () => {
    for (const [config, ranMinutesAgo, said] of [
      [undoConfig, 10, "Too late"],
      [env.COWORKER_CONFIG, 3, "can't be undone"],
    ] as const) {
      const { all, wakes, statements } = deps({}, { ranMinutesAgo });
      const answered: string[] = [];
      all.fetch = (async (_url: string, init: RequestInit) => {
        answered.push(init.body as string);
        return new Response("ok");
      }) as typeof fetch;
      const handle = createChatHandler({ ...all, env: { ...env, COWORKER_CONFIG: config } });
      expect(await handle(undoClick())).toMatchObject({ statusCode: 200 });
      expect(statements.some((text) => text.startsWith("insert into"))).toBe(false);
      expect(answered).toHaveLength(1);
      expect(answered[0]).toContain(said);
      expect(wakes).toEqual([]);
    }
  });

  it("keeps an undo when the wake-up fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all } = deps({}, { ranMinutesAgo: 3 });
    all.fetch = (async () => new Response("ok")) as typeof fetch;
    const handle = createChatHandler({
      ...all,
      env: { ...env, COWORKER_CONFIG: undoConfig },
      sendWake: async () => {
        throw new Error("SQS is down");
      },
    });
    expect(await handle(undoClick())).toMatchObject({ statusCode: 200 });
    expect(error).toHaveBeenCalledWith("coworker: couldn't wake a worker for an undo", "Error");
    error.mockRestore();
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
      "coworker: couldn't handle a chat request",
      "no database in this test",
    );
    error.mockRestore();
  });

  it("tells the asker, alone, when the queue is down at Slack's last try too (NIC-2625)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all } = deps({}, { down: true });
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    all.fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url: String(url), body: Object.fromEntries(init.body as URLSearchParams) });
      return Response.json({ ok: true });
    }) as typeof fetch;
    const handle = createChatHandler(all);
    for (const retry of ["2", "3"]) {
      const event = request(mention);
      const headers = { ...event.headers, "x-slack-retry-num": retry };
      expect(await handle({ ...event, headers })).toMatchObject({ statusCode: 500 });
    }
    expect(sent).toEqual([
      {
        url: "https://slack.com/api/chat.postEphemeral",
        body: { channel: "C1", user: "U1", text: NOT_TAKEN_TEXT },
      },
    ]);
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

  it("answers /coworker spend on the commands path with an ephemeral JSON reply (NIC-1633)", async () => {
    const { all, wakes, queries } = deps();
    const handle = createChatHandler(all);
    const ask = (user: string) =>
      handle(
        request(
          new URLSearchParams({ command: "/coworker", text: "spend", user_id: user }).toString(),
          {
            path: CHAT_ROUTES.slackCommands,
          },
        ),
      );
    const admin = await ask("U0ADMIN");
    expect(admin).toMatchObject({
      statusCode: 200,
      headers: { "content-type": "application/json" },
    });
    const adminText = (JSON.parse(admin.body!) as { text: string }).text;
    expect(adminText).toContain("Used $10.00 of the $50.00 monthly limit (20%).");
    expect(adminText).toContain("3 turns");
    const other = JSON.parse((await ask("U0BEN")).body!) as { response_type: string; text: string };
    expect(other.response_type).toBe("ephemeral");
    expect(other.text).not.toContain("turns");
    expect(queries).toEqual([]);
    expect(wakes).toEqual([]);
  });

  it("queues /coworker spend csv for an admin on the export queue (NIC-1635)", async () => {
    const { all, wakes, exports } = deps();
    const response = await createChatHandler(all)(
      request(new URLSearchParams({ text: "spend csv", user_id: "U0ADMIN" }).toString(), {
        path: CHAT_ROUTES.slackCommands,
      }),
    );
    expect(response).toMatchObject({ statusCode: 200 });
    expect(exports).toEqual([
      {
        queueUrl: env.COWORKER_EXPORT_QUEUE_URL,
        body: JSON.stringify({ userId: "U0ADMIN", period: "2027-01" }),
      },
    ]);
    expect(wakes).toEqual([]);
  });

  it("queues /coworker spend csv last for the UTC month before (NIC-2582)", async () => {
    const { all, exports } = deps();
    const text = new URLSearchParams({ text: "spend csv last", user_id: "U0ADMIN" }).toString();
    await createChatHandler(all)(request(text, { path: CHAT_ROUTES.slackCommands }));
    const body = JSON.stringify({ userId: "U0ADMIN", period: "2026-12" });
    expect(exports).toEqual([{ queueUrl: env.COWORKER_EXPORT_QUEUE_URL, body }]);
  });

  it("queues an admin's export or forget of a person on the export queue (NIC-2554)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { all, exports } = deps();
    const handle = createChatHandler(all);
    for (const text of ["export U0ANA", "forget U0ANA confirm"]) {
      const form = new URLSearchParams({ text, user_id: "U0ADMIN" });
      await handle(request(form.toString(), { path: CHAT_ROUTES.slackCommands }));
    }
    const queueUrl = env.COWORKER_EXPORT_QUEUE_URL;
    const asked = { userId: "U0ADMIN", subject: "U0ANA" };
    expect(exports).toEqual([
      { queueUrl, body: JSON.stringify({ kind: "person-export", ...asked }) },
      { queueUrl, body: JSON.stringify({ kind: "person-forget", ...asked }) },
    ]);
    const logged = { by: "U0ADMIN", subject: "U0ANA" };
    expect(warn.mock.calls).toEqual([
      ["coworker: an admin asked to export a person's data", logged],
      ["coworker: an admin asked to forget a person's data", logged],
    ]);
    warn.mockRestore();
  });

  it("tells the alert channel when an admin pauses, within its time limit (NIC-1666)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const posts: { url: string; body: string; auth: string | null }[] = [];
    const { all } = deps();
    const handle = createChatHandler({
      ...all,
      env: {
        ...env,
        COWORKER_CONFIG: JSON.stringify({
          monthlyCapUsd: 50,
          admins: ["U0ADMIN"],
          alertChannel: "C0ALERTS",
        }),
      },
      fetch: (async (url: string, init: RequestInit) => {
        posts.push({
          url,
          body: init.body as string,
          auth: new Headers(init.headers).get("authorization"),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    const response = await handle(
      request(new URLSearchParams({ text: "pause", user_id: "U0ADMIN" }).toString(), {
        path: CHAT_ROUTES.slackCommands,
      }),
    );
    expect(response).toMatchObject({ statusCode: 200 });
    expect(JSON.parse(response.body!)).toMatchObject({ text: expect.stringContaining("Paused.") });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(posts[0]!.auth).toBe("Bearer xoxb-secret-value");
    const sent = new URLSearchParams(posts[0]!.body);
    expect(sent.get("channel")).toBe("C0ALERTS");
    expect(sent.get("text")).toContain("<@U0ADMIN> paused the coworker.");
    expect(warn).toHaveBeenCalledWith("coworker: kill switch changed", {
      change: "paused",
      by: "U0ADMIN",
    });
    warn.mockRestore();
  });

  it("answers 500 when the spend can't be read, which Slack shows as a failed command", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all } = deps({}, { down: true });
    const response = await createChatHandler(all)(
      request(new URLSearchParams({ text: "spend", user_id: "U0ADMIN" }).toString(), {
        path: CHAT_ROUTES.slackCommands,
      }),
    );
    expect(response).toMatchObject({ statusCode: 500 });
    error.mockRestore();
  });

  it("answers 500 when its environment is incomplete", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { all } = deps();
    for (const missing of [
      "COWORKER_TURN_QUEUE_URL",
      "COWORKER_CONFIG",
      "COWORKER_EXPORT_QUEUE_URL",
    ]) {
      const handle = createChatHandler({ ...all, env: { ...env, [missing]: undefined } });
      expect(await handle(request(mention))).toMatchObject({ statusCode: 500 });
    }
    error.mockRestore();
  });

  describe("a corrected signing secret (NIC-1628)", () => {
    /** A handler whose clock and chat secret the test moves. */
    function moving() {
      const state = {
        at: now.getTime(),
        chat: JSON.stringify({ slack: { signingSecret: "wrong-secret" } }) as
          string | Promise<string> | undefined,
      };
      const { all, reads } = deps();
      const handle = createChatHandler({
        ...all,
        now: () => new Date(state.at),
        readSecret: async (arn) =>
          arn === "arn:chat" ? (reads.push(arn), state.chat) : all.readSecret(arn),
      });
      return { state, handle, chatReads: () => reads.filter((arn) => arn === "arn:chat").length };
    }

    it("takes effect in a warm container once the one it holds is old enough", async () => {
      const { state, handle, chatReads } = moving();
      expect(await handle(request(mention))).toMatchObject({ statusCode: 401 });
      state.chat = chatSecret;
      state.at += SIGNING_SECRET_MAX_AGE_MS - 1;
      expect(await handle(request(mention))).toMatchObject({ statusCode: 401 });
      expect(chatReads()).toBe(1);
      state.at += 1;
      expect(await handle(request(mention))).toMatchObject({ statusCode: 200 });
      expect(chatReads()).toBe(2);
      // And read again once that one is old too (NIC-2554).
      state.at += SIGNING_SECRET_MAX_AGE_MS;
      await handle(request(mention));
      expect(chatReads()).toBe(3);
    });

    it("reads it once for requests that arrive together", async () => {
      const { state, handle, chatReads } = moving();
      await handle(request(mention));
      state.chat = chatSecret;
      state.at += SIGNING_SECRET_MAX_AGE_MS;
      const responses = await Promise.all([handle(request(mention)), handle(request(mention))]);
      expect(responses).toMatchObject([{ statusCode: 200 }, { statusCode: 200 }]);
      expect(chatReads()).toBe(2);
    });

    it("answers with the secret it holds when the read is slow, and uses the read once it ends", async () => {
      const { state, handle, chatReads } = moving();
      await handle(request(mention, { key: "wrong-secret" }));
      let finish: (value: string) => void = () => undefined;
      state.chat = new Promise<string>((resolve) => {
        finish = resolve;
      });
      state.at += SIGNING_SECRET_MAX_AGE_MS;
      vi.useFakeTimers();
      try {
        const answered = handle(request(mention, { key: "wrong-secret" }));
        await vi.advanceTimersByTimeAsync(SIGNING_SECRET_READ_WAIT_MS);
        expect(await answered).toMatchObject({ statusCode: 200 });
      } finally {
        vi.useRealTimers();
      }
      finish(chatSecret);
      await state.chat;
      expect(await handle(request(mention))).toMatchObject({ statusCode: 200 });
      expect(chatReads()).toBe(2);
    });

    it("keeps the one it has when the read fails, and tries again only after the same time", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const { state, handle, chatReads } = moving();
      await handle(request(mention, { key: "wrong-secret" }));
      state.chat = JSON.stringify({ slack: { botToken: "xoxb-secret-value" } });
      state.at += SIGNING_SECRET_MAX_AGE_MS;
      expect(await handle(request(mention, { key: "wrong-secret" }))).toMatchObject({
        statusCode: 200,
      });
      expect(await handle(request(mention, { key: "wrong-secret" }))).toMatchObject({
        statusCode: 200,
      });
      expect(chatReads()).toBe(2);
      expect(JSON.stringify(error.mock.calls)).not.toContain("secret-value");
      error.mockRestore();
    });
  });

  describe("the admin page (NIC-1636)", () => {
    const withClient = {
      "arn:chat": JSON.stringify({
        slack: { signingSecret, clientId: "client-id", clientSecret: "client-secret" },
      }),
    };

    function page(path: string, query = "", cookies: string[] = []): APIGatewayProxyEventV2 {
      return {
        rawPath: path,
        rawQueryString: query,
        requestContext: { http: { method: "GET" }, domainName: "chat.example.com" },
        headers: {},
        cookies,
        isBase64Encoded: false,
      } as unknown as APIGatewayProxyEventV2;
    }

    function cookie(cookies: string[] | undefined, name: string): string {
      const found = (cookies ?? []).find((value) => value.startsWith(`${name}=`))!;
      return found.split(";")[0]!;
    }

    it("answers 404 when the chat secret has no Slack OAuth client", async () => {
      const { all } = deps();
      const handle = createChatHandler(all);
      expect(await handle(page(ADMIN_ROUTES.page))).toMatchObject({
        statusCode: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: expect.stringContaining(escapeHtml(ADMIN_NOT_SET_UP_TEXT)) as unknown,
      });
    });

    it("shows a page, never the cause, when it fails (NIC-2557)", async () => {
      const failed = {
        statusCode: 500,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: expect.stringContaining(escapeHtml(ADMIN_FAILED_TEXT)) as unknown,
      };
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const unset = createChatHandler(deps({ "arn:chat": undefined }).all);
      expect(await unset(page(ADMIN_ROUTES.page))).toMatchObject(failed);
      // An admin who pressed a button isn't left to think that it worked.
      const pressed = page(ADMIN_ROUTES.pause);
      pressed.requestContext.http.method = "POST";
      expect(await unset(pressed)).toMatchObject({
        statusCode: 500,
        body: expect.stringContaining(escapeHtml(ADMIN_BUTTON_FAILED_TEXT)) as unknown,
      });
      const { all } = deps(withClient);
      const handle = createChatHandler(all);
      expect(await handle(page(ADMIN_ROUTES.signIn))).toMatchObject({ statusCode: 302 });
      all.now = () => {
        throw new Error("the cause");
      };
      const response = await handle(page(ADMIN_ROUTES.signIn));
      expect(response).toMatchObject(failed);
      expect(response.body).not.toContain("the cause");
      error.mockRestore();
    });

    it("signs a listed admin in with Slack, shows the page and queues the CSV", async () => {
      const { all, exports } = deps(withClient);
      const claims = (nonce: string) => ({
        iss: "https://slack.com",
        aud: "client-id",
        exp: now.getTime() / 1000 + 300,
        nonce,
        "https://slack.com/user_id": "U0ADMIN",
        "https://slack.com/team_id": "T1",
      });
      let nonce = "";
      all.fetch = vi.fn(async () => {
        const payload = Buffer.from(JSON.stringify(claims(nonce))).toString("base64url");
        return new Response(JSON.stringify({ ok: true, id_token: `h.${payload}.s` }));
      });
      const handle = createChatHandler(all);

      const unsigned = await handle(page(ADMIN_ROUTES.page));
      expect(unsigned).toMatchObject({
        statusCode: 302,
        headers: { location: ADMIN_ROUTES.signIn },
      });

      const started = await handle(page(ADMIN_ROUTES.signIn));
      const slack = new URL(started.headers!.location as string);
      expect(slack.searchParams.get("redirect_uri")).toBe(
        "https://chat.example.com/admin/callback",
      );
      nonce = slack.searchParams.get("nonce")!;
      const state = slack.searchParams.get("state")!;

      const back = await handle(
        page(ADMIN_ROUTES.callback, `code=the-code&state=${state}`, [
          cookie(started.cookies, signInCookieName(state)),
        ]),
      );
      expect(back).toMatchObject({ statusCode: 302, headers: { location: ADMIN_ROUTES.page } });

      const shown = await handle(
        page(ADMIN_ROUTES.page, "", [cookie(back.cookies, SESSION_COOKIE)]),
      );
      expect(shown.statusCode).toBe(200);
      expect(shown.body).toContain("U0ADMIN");
      expect(shown.body).toContain("$10.00</p><p>of the $50.00 monthly limit");

      const post = {
        ...page(ADMIN_ROUTES.exportCsv, "", [cookie(back.cookies, SESSION_COOKIE)]),
        requestContext: { http: { method: "POST" }, domainName: "chat.example.com" },
      } as unknown as APIGatewayProxyEventV2;
      // The browser's Origin header reaches the page's check (NIC-1668).
      expect(await handle({ ...post, headers: { origin: "https://evil.example" } })).toMatchObject({
        statusCode: 403,
      });
      expect(exports).toEqual([]);
      const exported = await handle({ ...post, headers: { origin: "https://chat.example.com" } });
      expect(exported).toMatchObject({ statusCode: 303 });
      expect(exports).toEqual([
        {
          queueUrl: "https://sqs.example/exports",
          body: JSON.stringify({ userId: "U0ADMIN", period: "2027-01" }),
        },
      ]);
      expect(shown.headers).toMatchObject({ "content-type": "text/html; charset=utf-8" });
    });

    it("asks Slack whether a signed-in admin's account is deactivated (NIC-2562)", async () => {
      const { all } = deps({
        "arn:chat": JSON.stringify({
          slack: {
            signingSecret,
            botToken: "xoxb-secret-value",
            clientId: "client-id",
            clientSecret: "client-secret",
          },
        }),
      });
      let deleted = false;
      all.fetch = vi.fn(async () => {
        const user = { id: "U0ADMIN", team_id: "T1", deleted };
        return new Response(JSON.stringify({ ok: true, user }));
      });
      const session = sign(cookieKey("client-secret"), {
        userId: "U0ADMIN",
        exp: now.getTime() + 60_000,
      });
      const open = () =>
        createChatHandler(all)(page(ADMIN_ROUTES.page, "", [`${SESSION_COOKIE}=${session}`]));
      expect(await open()).toMatchObject({ statusCode: 200 });
      deleted = true;
      expect(await open()).toMatchObject({
        statusCode: 403,
        body: expect.stringContaining("is deactivated") as unknown,
      });
    });

    it("still verifies Slack's requests when the secret has an OAuth client", async () => {
      const { all, wakes } = deps(withClient);
      const handle = createChatHandler(all);
      expect(await handle(request(mention))).toMatchObject({ statusCode: 200 });
      expect(wakes).toHaveLength(1);
      expect(await handle(request(mention, { key: "another-secret" }))).toMatchObject({
        statusCode: 401,
      });
    });
  });

  describe("connecting a custom source (NIC-1871)", () => {
    const sources = [{ name: "notion", url: "https://mcp.notion.test/mcp", auth: "per-person" }];
    const ready = {
      env: {
        ...env,
        COWORKER_CONFIG: JSON.stringify({
          monthlyCapUsd: 50,
          admins: ["U0ADMIN"],
          sources,
          allowedTools: ["notion__search"],
        }),
        COWORKER_GRANT_KEY_SECRET_ARN: "arn:grant",
      },
      secrets: {
        "arn:chat": JSON.stringify({
          slack: {
            signingSecret,
            botToken: "xoxb-secret-value",
            botUserId: "UBOT",
            clientId: "client-id",
            clientSecret: "client-secret",
          },
        }),
        "arn:grant": "g".repeat(64),
      },
    };

    /** Slack's `users.info`: the bot and U0ANA are in T1, with Ana's email confirmed. */
    const slackUsers = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      // The Slack client sends a form body (`formBody` in chat/slack/web.ts).
      const id = init?.body instanceof URLSearchParams ? init.body.get("user") : null;
      const user =
        id === "UBOT"
          ? { id, team_id: "T1", is_bot: true }
          : { id, team_id: "T1", is_email_confirmed: true, profile: { email: "ana@example.test" } };
      return new Response(JSON.stringify({ ok: true, user }));
    });

    function command(text: string, user = "U0ANA"): APIGatewayProxyEventV2 {
      const event = request(
        new URLSearchParams({ command: "/coworker", text, user_id: user }).toString(),
        { path: CHAT_ROUTES.slackCommands },
      );
      return {
        ...event,
        requestContext: { http: { method: "POST" }, domainName: "chat.example.com" },
      } as unknown as APIGatewayProxyEventV2;
    }

    function page(url: URL): APIGatewayProxyEventV2 {
      return {
        rawPath: url.pathname,
        rawQueryString: url.search.slice(1),
        requestContext: { http: { method: "GET" }, domainName: url.host },
        headers: {},
        isBase64Encoded: false,
      } as unknown as APIGatewayProxyEventV2;
    }

    function text(response: { body?: string | undefined }): string {
      return (JSON.parse(response.body!) as { text: string }).text;
    }

    it("adds a person to the people list for an admin, reading them from Slack (NIC-2056)", async () => {
      const handle = createChatHandler({
        ...deps(ready.secrets).all,
        env: { ...ready.env, COWORKER_CONFIG: env.COWORKER_CONFIG },
        fetch: slackUsers,
      });
      // The fake database already has Ana under the email Slack shows, so she is found, not added.
      expect(text(await handle(command("people add <@U0ANA|ana>", "U0ADMIN")))).toContain(
        "already on the people list",
      );
      expect(text(await handle(command("people add <@U0ANA|ana>")))).toContain("Only the coworker");
    });

    it("says it needs its bot user id when the secret holds its bot id (NIC-2339)", async () => {
      const chat = ready.secrets["arn:chat"].replace("UBOT", "B0123ABC");
      const handle = createChatHandler({
        ...deps({ ...ready.secrets, "arn:chat": chat }).all,
        env: { ...ready.env, COWORKER_CONFIG: env.COWORKER_CONFIG },
        fetch: slackUsers,
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        expect(text(await handle(command("people add <@U0ANA|ana>", "U0ADMIN")))).toContain(
          "my bot user id (`U…`)",
        );
        expect(error.mock.calls).toEqual([[expect.stringContaining("slack.botUserId")]]);
      } finally {
        error.mockRestore();
      }
    });

    it("replies with a link to its own connect page, which starts the sign-in with Slack", async () => {
      const handle = createChatHandler({
        ...deps(ready.secrets).all,
        env: ready.env,
        fetch: slackUsers,
      });

      const reply = text(await handle(command("connect notion")));
      const link = new URL(/<([^|>]+)\|/.exec(reply)![1]!);
      expect(link.origin + link.pathname).toBe(`https://chat.example.com${CONNECT_ROUTES.start}`);

      const started = await handle(page(link));
      expect(started.statusCode).toBe(302);
      const slack = new URL(started.headers!.location as string);
      expect(slack.origin).toBe("https://slack.com");
      expect(slack.searchParams.get("redirect_uri")).toBe(
        `https://chat.example.com${CONNECT_ROUTES.slack}`,
      );
    });

    it("deletes the person's grant on disconnect, and asks the source to revoke it", async () => {
      for (const status of [200, 503]) {
        const revokes: string[] = [];
        const handle = createChatHandler({
          ...deps(ready.secrets).all,
          env: ready.env,
          fetch: async (url, init) => {
            if (
              (url instanceof Request ? url.url : url.toString()) !==
              "https://auth.notion.test/revoke"
            )
              return slackUsers(url, init);
            const body = init?.body instanceof URLSearchParams ? init.body : undefined;
            revokes.push(`${body?.get("token_type_hint")} ${body?.get("token")}`);
            return new Response(null, { status });
          },
        });
        const reply = text(await handle(command("disconnect notion")));
        expect(revokes.sort()).toEqual(["access_token at-ana", "refresh_token rt-ana"]);
        expect(reply).toBe(
          status === 200
            ? "Disconnected notion. I no longer read it as you, and notion has ended my latest sign-in. If you connected it more than once, an earlier one may still work: to be sure, remove my access in your notion account's settings."
            : "Disconnected notion. I no longer read it as you. notion didn't confirm it ended my sign-in, so to be sure, remove my access in your notion account's settings.",
        );
      }
    });

    it.each([
      ["whose email changed and was added again", {}],
      ["who became a guest", { is_restricted: true }],
    ])("disconnects someone %s, by their Slack account (NIC-2166)", async (_, changes) => {
      const revokes: string[] = [];
      const { all, statements } = deps(ready.secrets, { strayGrant: true });
      const handle = createChatHandler({
        ...all,
        env: ready.env,
        fetch: async (url, init) => {
          const body = init?.body instanceof URLSearchParams ? init.body : undefined;
          if (
            (url instanceof Request ? url.url : url.toString()) ===
            "https://auth.notion.test/revoke"
          ) {
            revokes.push(`${body?.get("token_type_hint")} ${body?.get("token")}`);
            return new Response(null, { status: 200 });
          }
          const answer = (await (await slackUsers(url, init)).json()) as { user: object };
          const asked = body?.get("user") === "UBOT" ? {} : changes;
          return new Response(JSON.stringify({ ok: true, user: { ...answer.user, ...asked } }));
        },
      });
      expect(text(await handle(command("disconnect notion")))).toContain("Disconnected notion.");
      expect(revokes.sort()).toEqual(["access_token at-ana", "refresh_token rt-ana"]);
      expect(statements).toContain(
        "delete from coworker_source_grants where source = $1 and (slack_user_id = $2 or person_id = $3::uuid) returning person_id, sealed",
      );
      // Nothing is left: a second disconnect says so, or gives the refusal.
      expect(text(await handle(command("disconnect notion")))).not.toContain("Disconnected");
    });

    it("revokes a deactivated account's sign-ins at their sources, and still acknowledges a revoke that fails (NIC-1919)", async () => {
      const deactivated = {
        type: "event_callback",
        team_id: "T1",
        event_id: "Ev9",
        event: { type: "user_change", user: { id: "U0ANA", deleted: true } },
      };
      for (const answer of [200, 503, "timeout"] as const) {
        const revokes: string[] = [];
        const { all, statements, wakes } = deps(ready.secrets);
        const handle = createChatHandler({
          ...all,
          env: ready.env,
          fetch: async (url, init) => {
            expect(url instanceof Request ? url.url : url.toString()).toBe(
              "https://auth.notion.test/revoke",
            );
            const body = init?.body instanceof URLSearchParams ? init.body : undefined;
            revokes.push(`${body?.get("token_type_hint")} ${body?.get("token")}`);
            if (answer === "timeout") throw new DOMException("timed out", "TimeoutError");
            return new Response(null, { status: answer });
          },
        });
        expect(await handle(request(deactivated))).toMatchObject({ statusCode: 200 });
        expect(statements).toContain(
          "delete from coworker_source_grants where slack_user_id = $1 returning person_id, source, sealed",
        );
        expect(revokes.sort()).toEqual(["access_token at-ana", "refresh_token rt-ana"]);
        expect(wakes).toEqual([]);
      }
    });

    it.each([
      ["ends a sign-in finished after the account was deactivated", "deactivated"],
      ["keeps a sign-in when Slack can't say whether the account is active", "silent"],
      ["keeps an active account's sign-in", "active"],
      ["revokes a sign-in when the database fails before it is stored (NIC-2569)", "unstored"],
    ] as const)("%s (NIC-2566)", async (_, slack) => {
      const revokes: string[] = [];
      let nonce = "";
      let finished = false;
      const pool = { down: false };
      const { all, statements } = deps(ready.secrets, pool);
      const handle = createChatHandler({
        ...all,
        env: ready.env,
        fetch: async (url, init) => {
          const to = new URL(url instanceof Request ? url.url : url.toString());
          const body = init?.body instanceof URLSearchParams ? init.body : undefined;
          if (to.href === "https://auth.notion.test/revoke") {
            revokes.push(`${body?.get("token_type_hint")}`);
            return new Response(null, { status: 200 });
          }
          if (to.host === "auth.notion.test") {
            finished = true;
            pool.down = slack === "unstored";
            return Response.json({ access_token: "at-new", token_type: "Bearer" });
          }
          if (to.pathname.endsWith("openid.connect.token")) {
            const claims = {
              iss: "https://slack.com",
              aud: "client-id",
              exp: now.getTime() / 1000 + 300,
              nonce,
              "https://slack.com/user_id": "U0ANA",
              "https://slack.com/team_id": "T1",
            };
            const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
            return Response.json({ ok: true, id_token: `h.${payload}.s` });
          }
          // The first answer, for the link, is from before the deactivation.
          if (!finished) return slackUsers(url, init);
          if (slack === "silent") throw new DOMException("timed out", "TimeoutError");
          return Response.json({
            ok: true,
            user: { id: "U0ANA", team_id: "T1", deleted: slack === "deactivated" },
          });
        },
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const follow = async (url: URL, cookies: string[] | undefined) =>
        handle({ ...page(url), cookies: (cookies ?? []).map((value) => value.split(";")[0]!) });
      const back = (path: string, from: Awaited<ReturnType<typeof handle>>) => {
        const sent = new URL(from.headers!.location as string);
        nonce = sent.searchParams.get("nonce") ?? nonce;
        const state = sent.searchParams.get("state")!;
        return new URL(`https://chat.example.com${path}?code=c&state=${state}`);
      };
      const link = /<([^|>]+)\|/.exec(text(await handle(command("connect notion"))))![1]!;
      const toSlack = await handle(page(new URL(link)));
      const toSource = await follow(back(CONNECT_ROUTES.slack, toSlack), toSlack.cookies);
      const done = await follow(back(CONNECT_ROUTES.callback, toSource), toSource.cookies);

      const gone = statements.includes(
        "delete from coworker_source_grants where slack_user_id = $1 returning person_id, source, sealed",
      );
      const ended = slack === "deactivated";
      const unstored = slack === "unstored";
      expect(done.statusCode).toBe(
        { deactivated: 400, unstored: 500, silent: 200, active: 200 }[slack],
      );
      expect(gone).toBe(ended);
      expect(revokes.length > 0).toBe(ended || unstored);
      expect(error).toHaveBeenCalledTimes(unstored ? 1 : 0);
      expect(warn).toHaveBeenCalledTimes(slack === "silent" ? 1 : 0);
      warn.mockRestore();
      error.mockRestore();
    });

    it("serves no connect page and offers nothing to connect without the grant key", async () => {
      const handle = createChatHandler({
        ...deps(ready.secrets).all,
        env: { ...ready.env, COWORKER_GRANT_KEY_SECRET_ARN: "" },
        fetch: slackUsers,
      });
      expect(text(await handle(command("connect notion")))).toBe(NO_SOURCES_TEXT);
      for (const path of Object.values(CONNECT_ROUTES)) {
        expect(await handle(page(new URL(`https://chat.example.com${path}`)))).toMatchObject({
          statusCode: 404,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: expect.stringContaining(escapeHtml(CONNECT_NOT_SET_UP_TEXT)) as unknown,
        });
      }
    });

    it("shows a page, never the cause, when it fails (NIC-2557)", async () => {
      const failed = {
        statusCode: 500,
        // The connect pages' own headers: their addresses carry codes.
        headers: {
          "content-type": "text/html; charset=utf-8",
          "referrer-policy": "no-referrer",
        },
        body: expect.stringContaining(escapeHtml(CONNECT_FAILED_TEXT)) as unknown,
      };
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const start = new URL(`https://chat.example.com${CONNECT_ROUTES.start}`);
      const unset = createChatHandler({ ...deps({ "arn:chat": undefined }).all, env: ready.env });
      expect(await unset(page(start))).toMatchObject(failed);
      const all = { ...deps(ready.secrets).all, env: ready.env, fetch: slackUsers };
      const handle = createChatHandler(all);
      const link = /<(https:[^|>]+)/.exec(text(await handle(command("connect notion"))))?.[1] ?? "";
      expect(await handle(page(new URL(link)))).toMatchObject({ statusCode: 302 });
      all.now = () => {
        throw new Error("the cause");
      };
      const response = await handle(page(new URL(link)));
      expect(response).toMatchObject(failed);
      expect(response.body).not.toContain("the cause");
      error.mockRestore();
    });

    it("refuses a POST to a connect page", async () => {
      const handle = createChatHandler({ ...deps(ready.secrets).all, env: ready.env });
      const post = {
        ...page(new URL(`https://chat.example.com${CONNECT_ROUTES.start}`)),
        requestContext: { http: { method: "POST" }, domainName: "chat.example.com" },
      } as unknown as APIGatewayProxyEventV2;
      expect((await handle(post)).statusCode).not.toBe(200);
    });
  });

  describe("the App Home (NIC-1887)", () => {
    const sources = [
      { name: "notion", url: "https://mcp.notion.test/mcp", auth: "per-person" },
      { name: "acme", url: "https://mcp.acme.test/mcp", auth: "per-person" },
    ];
    const config = {
      monthlyCapUsd: 50,
      admins: ["U0ADMIN"],
      sources,
      allowedTools: ["notion__search", "acme__list_orders"],
      auditRetentionDays: 30,
    };
    const homeEnv = {
      ...env,
      COWORKER_CONFIG: JSON.stringify(config),
      COWORKER_GRANT_KEY_SECRET_ARN: "arn:grant",
    };
    const secrets = {
      "arn:chat": JSON.stringify({
        slack: {
          signingSecret,
          botToken: "xoxb-secret-value",
          botUserId: "UBOT",
          clientId: "client-id",
          clientSecret: "client-secret",
        },
      }),
      "arn:grant": "g".repeat(64),
    };
    const benPersonId = "7a2b3c4d-2c3d-4e5f-9a01-23456789abcd";
    /** The person list: Ana and Ben, by email. */
    const peopleByEmail: Record<string, string> = {
      "ana@example.test": anaPersonId,
      "ben@example.test": benPersonId,
    };
    /** Slack's `users.info`: the bot, Ana and Ben in T1 with confirmed emails, and a guest. */
    const slackUser = (id: string | null) => {
      if (id === "UBOT") return { id, team_id: "T1", is_bot: true };
      if (id === "U0GUEST") return { id, team_id: "T1", is_restricted: true };
      const name = id === "U0BEN" ? "ben" : "ana";
      return {
        id,
        team_id: "T1",
        is_email_confirmed: true,
        profile: { email: `${name}@example.test` },
      };
    };

    /**
     * The endpoint with Ana's notion sign-in stored. Slack's answers are recorded: each
     * `views.publish` body, and `users.info`; `publishError` makes `views.publish` fail.
     */
    function homeHandler(
      options: {
        publishError?: string;
        grantKeyArn?: string;
        notionGrant?: Buffer;
        allowedTools?: string[];
        sources?: typeof sources;
        /** Makes `users.info` fail with this error. */
        usersError?: string;
      } = {},
    ) {
      const published: { user_id: string | null; view: Record<string, unknown> }[] = [];
      const base = deps(secrets, {
        grants: (personId, source) =>
          personId === anaPersonId && source === "notion"
            ? (options.notionGrant ?? anaNotionGrant)
            : undefined,
      });
      const handle = createChatHandler({
        ...base.all,
        env: {
          ...homeEnv,
          ...(options.grantKeyArn === undefined
            ? {}
            : { COWORKER_GRANT_KEY_SECRET_ARN: options.grantKeyArn }),
          COWORKER_CONFIG: JSON.stringify({
            ...config,
            allowedTools: options.allowedTools ?? config.allowedTools,
            sources: options.sources ?? config.sources,
          }),
        },
        makePool: (poolConfig) => {
          const inner = base.all.makePool(poolConfig);
          return {
            on: inner.on.bind(inner),
            connect: inner.connect.bind(inner),
            query: async (text: string, params: unknown[] = []) =>
              text.includes("from coworker_people")
                ? { rows: [{ id: peopleByEmail[String(params[0])] }].filter((row) => row.id) }
                : inner.query(text, params),
          } as unknown as pg.Pool;
        },
        fetch: async (url, init) => {
          const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
          const method = (url instanceof Request ? url.url : url.toString()).split("/").pop();
          if (method === "views.publish") {
            if (options.publishError !== undefined) {
              return new Response(JSON.stringify({ ok: false, error: options.publishError }));
            }
            published.push({
              user_id: body.get("user_id"),
              view: JSON.parse(body.get("view") ?? "{}") as Record<string, unknown>,
            });
            return new Response(JSON.stringify({ ok: true }));
          }
          if (options.usersError !== undefined) {
            return new Response(JSON.stringify({ ok: false, error: options.usersError }));
          }
          return new Response(JSON.stringify({ ok: true, user: slackUser(body.get("user")) }));
        },
      });
      return { handle, published, statements: base.statements, wakes: base.wakes };
    }

    /** Slack's `app_home_opened` event, as it sends it when `user` opens a tab of the app. */
    function opened(user: string, tab: "home" | "messages", eventId = "EvHome1") {
      const event = request({
        type: "event_callback",
        team_id: "T1",
        api_app_id: "A1",
        event_id: eventId,
        event_time: 1798966800,
        event: {
          type: "app_home_opened",
          user,
          channel: "D0HOME",
          tab,
          event_ts: "1798966800.000100",
          view: { id: "V0OLD", type: "home", blocks: [] },
        },
      });
      return {
        ...event,
        requestContext: { http: { method: "POST" }, domainName: "chat.example.com" },
      } as unknown as APIGatewayProxyEventV2;
    }

    /** Each source's line and its connect link, from a published view. */
    function sourceLines(view: Record<string, unknown>) {
      const blocks = view.blocks as {
        type: string;
        text?: { text: string };
        accessory?: { url: string; text: { text: string } };
      }[];
      return blocks
        .filter((block) => block.accessory !== undefined)
        .map((block) => ({
          text: block.text!.text,
          button: block.accessory!.text.text,
          url: new URL(block.accessory!.url),
        }));
    }

    function allText(view: Record<string, unknown>): string {
      return JSON.stringify(view.blocks);
    }

    it("publishes the opener's App Home: how to ask, what it keeps, and their sign-in to each source", async () => {
      const { handle, published, wakes } = homeHandler();
      expect(await handle(opened("U0ANA", "home"))).toMatchObject({ statusCode: 200, body: "" });
      expect(wakes).toEqual([]);
      expect(published).toHaveLength(1);
      const { user_id, view } = published[0]!;
      expect(user_id).toBe("U0ANA");
      expect(view.type).toBe("home");
      const text = allText(view);
      expect(text).toContain("How to ask me");
      expect(text).toContain("/coworker on");
      // The privacy notice's facts, with this deployment's retention.
      expect(text).toContain(JSON.stringify(privacyNoticeText(30)).slice(1, -1));
      expect(text).toContain("for 30 days");
      const lines = sourceLines(view);
      expect(lines.map((line) => line.text.split(":")[0])).toEqual(["*notion*", "*acme*"]);
      expect(lines[0]!.text).toContain(
        "signed in. When you ask me something, I try to read it as you",
      );
      expect(lines[1]!.text).toContain("not connected");
      for (const line of lines) {
        expect(line.url.origin + line.url.pathname).toBe(
          `https://chat.example.com${CONNECT_ROUTES.start}`,
        );
      }
    });

    it("offers no sign-in to a source with no allowed tool (NIC-2458)", async () => {
      const { handle, published } = homeHandler({
        allowedTools: ["notion__search", "acmeplus__x"],
      });
      expect(await handle(opened("U0ANA", "home"))).toMatchObject({ statusCode: 200 });
      const view = published[0]!.view;
      expect(sourceLines(view).map((line) => line.text.split(":")[0])).toEqual(["*notion*"]);
      expect(allText(view)).toContain("*acme*: I can't read it yet");
    });

    it("shows a sign-in whose token expired with no refresh token as not connected, as the gateway does", async () => {
      const lapsed = sealGrant(grantKey, anaPersonId, "notion", "https://mcp.notion.test/mcp", {
        accessToken: "at-ana",
        expiresAt: new Date(now.getTime() - 60_000).toISOString(),
      });
      const { handle, published } = homeHandler({ notionGrant: lapsed });
      expect(await handle(opened("U0ANA", "home"))).toMatchObject({ statusCode: 200 });
      const lines = sourceLines(published[0]!.view);
      expect(lines[0]!.text).toBe(
        "*notion*: not connected. I can't read it for you until you connect it.",
      );
      expect(lines[0]!.button).toBe("Connect");
    });

    it("shows each source as not connected to a person with no sign-ins, reading only their own grants", async () => {
      const { handle, published, statements } = homeHandler();
      expect(await handle(opened("U0BEN", "home"))).toMatchObject({ statusCode: 200 });
      expect(published.map((p) => p.user_id)).toEqual(["U0BEN"]);
      const lines = sourceLines(published[0]!.view);
      expect(lines.map((line) => line.text)).toEqual([
        "*notion*: not connected. I can't read it for you until you connect it.",
        "*acme*: not connected. I can't read it for you until you connect it.",
      ]);
      expect(lines.map((line) => line.button)).toEqual(["Connect", "Connect"]);
      // Grants are read one person and one source at a time, by the opener's person id and account.
      const reads = statements.filter((text) => text.includes("from coworker_source_grants"));
      expect(reads).toHaveLength(2);
      expect(
        reads.every((text) =>
          text.includes("where person_id = $1::uuid and source = $2 and slack_user_id = $3"),
        ),
      ).toBe(true);
    });

    it("tells someone the coworker wouldn't answer why, with no sources or links", async () => {
      const { handle, published, statements } = homeHandler();
      expect(await handle(opened("U0GUEST", "home"))).toMatchObject({ statusCode: 200 });
      const view = published[0]!.view;
      expect(sourceLines(view)).toEqual([]);
      expect(allText(view)).toContain("I only answer staff here");
      expect(statements.filter((text) => text.includes("coworker_source_grants"))).toEqual([]);
    });

    it("lists nothing to connect when connecting isn't set up, and still publishes", async () => {
      const { handle, published } = homeHandler({ grantKeyArn: "" });
      expect(await handle(opened("U0ANA", "home"))).toMatchObject({ statusCode: 200 });
      expect(sourceLines(published[0]!.view)).toEqual([]);
      expect(allText(published[0]!.view)).toContain(JSON.stringify(NO_SOURCES_TEXT).slice(1, -1));
    });

    it("mentions no source when there is none to connect, and still refuses a guest (NIC-2459)", async () => {
      const { handle, published } = homeHandler({ sources: [], allowedTools: [] });
      for (const user of ["U0ANA", "U0GUEST"]) {
        expect(await handle(opened(user, "home"))).toMatchObject({ statusCode: 200 });
      }
      const [ana, guest] = published.map((p) => allText(p.view));
      expect(ana).toContain("How to ask me");
      expect(ana).not.toContain("source");
      expect(guest).toContain("I only answer staff here");
      expect(guest).not.toContain("How to ask me");
    });

    it("still publishes with nothing to connect when the opener can't be looked up (NIC-2459)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const { handle, published } = homeHandler({
          sources: [],
          allowedTools: [],
          usersError: "internal_error",
        });
        expect(await handle(opened("U0ANA", "home"))).toMatchObject({ statusCode: 200 });
        expect(allText(published[0]!.view)).toContain("How to ask me");
        expect(warn).toHaveBeenCalledWith("coworker: couldn't look up who opened the App Home", {
          error: "SlackApiError",
        });
      } finally {
        warn.mockRestore();
      }
    });

    it("refuses a guest also when connecting isn't set up (NIC-2459)", async () => {
      const { handle, published } = homeHandler({ grantKeyArn: "" });
      expect(await handle(opened("U0GUEST", "home"))).toMatchObject({ statusCode: 200 });
      expect(allText(published[0]!.view)).toContain("I only answer staff here");
      expect(allText(published[0]!.view)).not.toContain(
        JSON.stringify(NO_SOURCES_TEXT).slice(1, -1),
      );
    });

    it("publishes nothing when the Messages tab is opened", async () => {
      const { handle, published, wakes } = homeHandler();
      expect(await handle(opened("U0ANA", "messages"))).toMatchObject({ statusCode: 200 });
      expect(published).toEqual([]);
      expect(wakes).toEqual([]);
    });

    it("logs a failed publish and still acknowledges the event", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const { handle, wakes } = homeHandler({ publishError: "invalid_auth" });
        expect(await handle(opened("U0ANA", "home"))).toMatchObject({ statusCode: 200, body: "" });
        expect(warn).toHaveBeenCalledWith("coworker: couldn't publish a person's App Home", {
          error: "invalid_auth",
        });
        expect(wakes).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });
  });
});
