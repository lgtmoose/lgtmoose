import { readdirSync, readFileSync } from "node:fs";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createChatHandler, type ChatEndpointDeps } from "../../chat-lambda.js";
import { TurnJobSchema, type TurnJob } from "../../contracts/index.js";
import { signedRequest } from "../../testing/slack/requests.js";

/**
 * Replays the recorded Slack requests in `src/testing/slack/replay/` through the deployed chat
 * endpoint (`createChatHandler`), with a fake Slack Web API, fake SQS and a fake database
 * (NIC-1888). Each file is one case: its requests, sent in order to one endpoint, and what each
 * must do. The test signs each request when it sends it, so no file holds a signature or a secret,
 * and no Slack secret is needed: it runs in every pull request's `vitest run`, forks included.
 * Adding a case is adding a file; `README.md` in that folder describes the format.
 *
 * What a step doesn't list must not happen: no job queued, no wake-up, no Slack call, no export,
 * no database statement outside the queue's, and no request to anywhere but the fake Slack API.
 * That last check holds the endpoint to Slack's three seconds: it answers after queuing the turn,
 * and calls no model or tool while Slack waits.
 */

const signingSecret = "replay-signing-secret";
const turnQueueUrl = "https://sqs.test/turns";
const exportQueueUrl = "https://sqs.test/exports";
const casesDir = new URL("../../testing/slack/replay/", import.meta.url);

const RequestSchema = z
  .object({
    path: z.string().startsWith("/"),
    headers: z.record(z.string(), z.string()).optional(),
    json: z.unknown().optional(),
    form: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((request) => (request.json === undefined) !== (request.form === undefined), {
    message: "a request has a json body or a form body",
  });

const ExpectSchema = z
  .object({
    status: z.number().int(),
    /** The body, exactly. */
    body: z.string().optional(),
    /** The body as JSON, which must hold these fields. */
    bodyJson: z.record(z.string(), z.unknown()).optional(),
    /** Text the body must contain, such as part of a command's reply. */
    bodyIncludes: z.array(z.string()).default([]),
    /** The jobs this request put on the turn queue, without `version`, `platform` and `receivedAt`. */
    queued: z.array(z.record(z.string(), z.unknown())).default([]),
    /** How many times it woke a worker through the SQS turn queue. */
    wakes: z.number().int().default(0),
    /**
     * The Slack Web API methods it called, in order, each with params it must have sent. A param
     * given as an object is compared with the JSON text Slack was sent.
     */
    slack: z
      .array(
        z
          .object({ method: z.string(), params: z.record(z.string(), z.unknown()).default({}) })
          .strict(),
      )
      .default([]),
    /** The statements it ran on the database outside the turn queue: their table and params. */
    database: z
      .array(z.object({ table: z.string(), params: z.array(z.unknown()) }).strict())
      .default([]),
    /** How many messages it sent to the export queue. */
    exports: z.number().int().default(0),
  })
  .strict()
  .refine((expected) => expected.body !== undefined || expected.bodyJson !== undefined, {
    message: "a step expects a body or a bodyJson",
  });

const CaseSchema = z
  .object({
    description: z.string().min(1),
    steps: z
      .array(
        z
          .object({
            note: z.string().optional(),
            request: RequestSchema,
            /** Signs the request with another secret, as a forger would. */
            signedWith: z.string().optional(),
            /** Signs the request this many seconds before the endpoint's now. */
            signedSecondsAgo: z.number().default(0),
            expect: ExpectSchema,
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

type ReplayCase = z.infer<typeof CaseSchema>;

const files = readdirSync(casesDir)
  .filter((name) => name.endsWith(".json"))
  .sort();

function readCase(name: string): ReplayCase {
  return CaseSchema.parse(JSON.parse(readFileSync(new URL(name, casesDir), "utf8")));
}

/** The table a statement reads or writes first. */
function tableOf(text: string): string {
  return /\b(?:insert into|update|delete from|from)\s+(coworker_\w+)/.exec(text)?.[1] ?? text;
}

/**
 * The endpoint as deployed, with fakes behind it. The database fake keeps the turn queue's dedupe
 * keys and jobs across a case's requests, committed or rolled back as the queue's transaction is;
 * every other statement is recorded and finds no rows: an insert reports one row, and an update or
 * delete reports none.
 */
function replayEndpoint(now: Date) {
  const committedKeys = new Set<string>();
  const queued: TurnJob[] = [];
  const statements: { table: string; params: unknown[] }[] = [];
  const wakes: string[] = [];
  const exports: string[] = [];
  const slack: { method: string; params: Record<string, string> }[] = [];
  const outbound: string[] = [];

  const pool = {
    on: () => undefined,
    query: async (text: string, params: unknown[] = []) => {
      // The replay's clock is read as "<now>", since a case can't know it.
      statements.push({
        table: tableOf(text),
        params: params.map((param) =>
          param instanceof Date && param.getTime() === now.getTime() ? "<now>" : param,
        ),
      });
      // An empty database: an insert adds its row, and an update or delete matches none.
      return { rows: [], rowCount: /^insert\b/i.test(text.trim()) ? 1 : 0 };
    },
    connect: async () => {
      let keys: string[] = [];
      let jobs: TurnJob[] = [];
      return {
        query: async (text: string, params: unknown[] = []) => {
          const statement = text.trim();
          if (statement === "begin") {
            keys = [];
            jobs = [];
          } else if (statement === "commit") {
            for (const key of keys) committedKeys.add(key);
            queued.push(...jobs);
          } else if (statement === "rollback") {
            keys = [];
            jobs = [];
          } else if (statement.startsWith("insert into coworker_turn_job_keys")) {
            const fresh = params.map(String).filter((key) => !committedKeys.has(key));
            keys.push(...fresh);
            return { rows: fresh.map((key) => ({ key })), rowCount: fresh.length };
          } else if (statement.startsWith("insert into coworker_turn_jobs")) {
            jobs.push(TurnJobSchema.parse(params[4]));
          } else {
            throw new Error(
              `the replay's database doesn't run this in a transaction: ${statement}`,
            );
          }
          return { rows: [], rowCount: 1 };
        },
        release: () => undefined,
      };
    },
  } as unknown as pg.Pool;

  const deps: ChatEndpointDeps = {
    env: {
      COWORKER_DATABASE_SECRET_ARN: "arn:db",
      COWORKER_DATABASE_NAME: "coworker",
      COWORKER_CHAT_SECRET_ARN: "arn:chat",
      COWORKER_TURN_QUEUE_URL: turnQueueUrl,
      COWORKER_CONFIG: JSON.stringify({ monthlyCapUsd: 50, admins: ["U0ADMIN"] }),
      COWORKER_EXPORT_QUEUE_URL: exportQueueUrl,
    },
    readSecret: async (arn) =>
      ({
        "arn:db": JSON.stringify({ host: "db.test", port: 5432, username: "u", password: "p" }),
        "arn:chat": JSON.stringify({
          slack: { botToken: "xoxb-replay-fake", botUserId: "U0BOT", signingSecret },
        }),
      })[arn],
    makePool: () => pool,
    sendWake: async (queueUrl) => {
      wakes.push(queueUrl);
    },
    sendExport: async (queueUrl) => {
      exports.push(queueUrl);
    },
    now: () => now,
    // The fake Slack Web API: every method answers `ok`, and `users.info` a member of the workspace
    // whose confirmed email is their user id's.
    fetch: async (input, init) => {
      const url = input instanceof Request ? input.url : input.toString();
      const method = /^https:\/\/slack\.com\/api\/([\w.]+)$/.exec(url)?.[1];
      if (method === undefined) {
        outbound.push(url);
        throw new Error(`the replay has no fake for ${url}`);
      }
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
      slack.push({ method, params: Object.fromEntries(body) });
      const id = body.get("user") ?? "";
      const user = {
        id,
        team_id: "T0COWORK",
        is_bot: id === "U0BOT",
        is_email_confirmed: true,
        profile: { email: `${id.toLowerCase()}@example.test` },
      };
      return new Response(JSON.stringify({ ok: true, ...(method === "users.info" && { user }) }));
    },
  };
  return {
    handle: createChatHandler(deps),
    queued,
    statements,
    wakes,
    exports,
    slack,
    outbound,
  };
}

describe("recorded Slack requests replayed through the chat endpoint (NIC-1888)", () => {
  /** Requests that bypass the endpoint's fetch, such as a model SDK's: there must be none. */
  const globalFetches: string[] = [];

  beforeEach(() => {
    globalFetches.length = 0;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : input.toString();
      globalFetches.push(url);
      throw new Error(`the chat endpoint fetched ${url} outside its deps`);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("has cases, and none holds a Slack token or a signature", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const text = readFileSync(new URL(name, casesDir), "utf8");
      expect(text, name).not.toMatch(/xox[a-z]-|xapp-|x-slack-signature|v0=[0-9a-f]{64}/i);
    }
  });

  it.each(files)("%s", async (name) => {
    const replay = readCase(name);
    // A whole second, as Slack's timestamps are.
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const endpoint = replayEndpoint(now);
    for (const [index, step] of replay.steps.entries()) {
      const label = `${name} step ${index + 1}${step.note === undefined ? "" : `: ${step.note}`}`;
      const counts = {
        queued: endpoint.queued.length,
        statements: endpoint.statements.length,
        wakes: endpoint.wakes.length,
        exports: endpoint.exports.length,
        slack: endpoint.slack.length,
      };
      const event = signedRequest(step.request, {
        signingSecret: step.signedWith ?? signingSecret,
        at: new Date(now.getTime() - step.signedSecondsAgo * 1000),
      });
      const response = await endpoint.handle(event);
      // Let work the endpoint started without awaiting reach its next call, so a call made after
      // the answer counts against this step, not the next one or none.
      await settle();
      const expected = step.expect;
      const body = response.body ?? "";

      expect(response.statusCode, label).toBe(expected.status);
      if (expected.body !== undefined) expect(body, label).toBe(expected.body);
      if (expected.bodyJson !== undefined) {
        expect(JSON.parse(body), label).toMatchObject(expected.bodyJson);
      }
      for (const text of expected.bodyIncludes) expect(body, label).toContain(text);

      expect(endpoint.queued.slice(counts.queued), label).toEqual(
        expected.queued.map((job) => ({
          version: 1,
          platform: "slack",
          receivedAt: now.toISOString(),
          ...job,
        })),
      );
      expect(endpoint.wakes.slice(counts.wakes), label).toEqual(
        Array.from({ length: expected.wakes }, () => turnQueueUrl),
      );
      expect(endpoint.exports.slice(counts.exports), label).toEqual(
        Array.from({ length: expected.exports }, () => exportQueueUrl),
      );
      expect(endpoint.statements.slice(counts.statements), label).toEqual(expected.database);

      const calls = endpoint.slack.slice(counts.slack);
      expect(
        calls.map((call) => call.method),
        label,
      ).toEqual(expected.slack.map((call) => call.method));
      for (const [at, call] of expected.slack.entries()) {
        const sent = calls[at]!.params;
        for (const [param, value] of Object.entries(call.params)) {
          if (typeof value === "object" && value !== null) {
            expect(JSON.parse(sent[param] ?? "null"), `${label}: ${param}`).toMatchObject(value);
          } else {
            expect(sent[param], `${label}: ${param}`).toBe(value);
          }
        }
      }

      // Slack's three seconds: nothing slow runs while Slack waits. No model or tool is called,
      // and nothing is fetched but the Slack methods listed above.
      expect(endpoint.outbound, label).toEqual([]);
      expect(globalFetches, label).toEqual([]);
    }
  });
});

/**
 * Runs the event loop through a few turns, so work started without being awaited reaches its next
 * call. Work behind a timer isn't waited for.
 */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
