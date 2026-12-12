import type { SQSEvent } from "aws-lambda";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SlackCall } from "./chat/slack/index.js";
import { createExportHandler, SPEND_EXPORT_FAILED_TEXT, type ExportDeps } from "./export-lambda.js";

const now = new Date("2026-12-11T09:00:00.000Z");

const env = {
  COWORKER_DATABASE_SECRET_ARN: "arn:db",
  COWORKER_DATABASE_NAME: "coworker",
  COWORKER_CHAT_SECRET_ARN: "arn:chat",
  COWORKER_CONFIG: JSON.stringify({ admins: ["U0ADMIN"] }),
};

function event(...bodies: string[]): SQSEvent {
  return { Records: bodies.map((body) => ({ body })) } as unknown as SQSEvent;
}

const ask = (userId: string) => JSON.stringify({ userId });

/** One settled turn this month. `fail` makes a step fail: the database, Slack, or the upload. */
function deps(options: { fail?: "db" | "slack" | "upload" | "notice" } = {}) {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const uploads: string[] = [];
  let ended = false;
  const call = (async (method: string, body: Readonly<Record<string, unknown>>) => {
    calls.push({ method, body: { ...body } });
    if (options.fail === "slack" && method === "conversations.open") throw new Error("im_write");
    if (options.fail === "notice" && method === "chat.postMessage") throw new Error("not_allowed");
    return {
      ok: true,
      channel: { id: "D1" },
      upload_url: "https://files.example/up",
      file_id: "F1",
    };
  }) as SlackCall;
  const all: ExportDeps = {
    env,
    readSecret: async (arn) =>
      arn === "arn:db"
        ? JSON.stringify({ host: "db", port: 5432, username: "u", password: "p" })
        : JSON.stringify({ slack: { botToken: "xoxb-secret-value", botUserId: "UBOT" } }),
    makePool: () =>
      ({
        on: () => undefined,
        query: async () => {
          if (options.fail === "db") throw new Error("no database in this test");
          return {
            rows: [
              {
                period: "2026-12",
                created_at: now,
                workspace_id: "T1",
                channel_id: "C1",
                user_id: "U1",
                reserved_usd: 1,
                cost_usd: 0.25,
              },
            ],
          };
        },
        end: async () => {
          ended = true;
        },
      }) as unknown as pg.Pool,
    slackCall: () => call,
    upload: async (_url, content) => {
      if (options.fail === "upload" || options.fail === "notice") throw new Error("upload refused");
      uploads.push(content);
    },
  };
  return { all, calls, uploads, ended: () => ended };
}

describe("createExportHandler (NIC-1635)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends an admin this month's CSV by DM, then closes its pool", async () => {
    const { all, calls, uploads, ended } = deps();
    await expect(createExportHandler(all)(event(ask("U0ADMIN")))).resolves.toEqual(["sent"]);
    expect(uploads).toEqual([
      "started_at,workspace,channel,person,reserved_usd,cost_usd,state\r\n" +
        "2026-12-11T09:00:00.000Z,T1,C1,U1,1,0.25,settled\r\n",
    ]);
    expect(calls[0]).toEqual({ method: "conversations.open", body: { users: "U0ADMIN" } });
    expect(calls[1]?.body).toEqual({
      filename: "coworker-spend-2026-12.csv",
      length: Buffer.byteLength(uploads[0]!),
    });
    expect(calls[2]?.body).toMatchObject({
      channel_id: "D1",
      initial_comment: "This month's coworker spend: 1 turn, one a row.",
    });
    expect(ended()).toBe(true);
  });

  it("refuses someone not in coworker.admins, and drops a request that isn't valid", async () => {
    const { all, calls, uploads } = deps();
    await expect(
      createExportHandler(all)(event(ask("U0BEN"), "not json", ask("not-a-user"))),
    ).resolves.toEqual(["refused", "invalid", "invalid"]);
    expect(calls).toEqual([]);
    expect(uploads).toEqual([]);
  });

  for (const fail of ["db", "slack", "upload"] as const) {
    it(`tells the person when the export fails (${fail}), without throwing`, async () => {
      const { all, calls, ended } = deps({ fail });
      await expect(createExportHandler(all)(event(ask("U0ADMIN")))).resolves.toEqual(["failed"]);
      expect(calls.at(-1)).toEqual({
        method: "chat.postMessage",
        body: { channel: "U0ADMIN", text: SPEND_EXPORT_FAILED_TEXT },
      });
      expect(calls.map((c) => c.method)).not.toContain("files.completeUploadExternal");
      expect(ended()).toBe(true);
    });
  }

  it("goes on to the next request when even the failure notice can't be sent", async () => {
    const { all } = deps({ fail: "notice" });
    await expect(createExportHandler(all)(event(ask("U0ADMIN"), ask("U0BEN")))).resolves.toEqual([
      "failed",
      "refused",
    ]);
  });

  it("throws when its environment is incomplete, so the queue retries", async () => {
    const { all } = deps();
    await expect(
      createExportHandler({ ...all, env: { ...env, COWORKER_CHAT_SECRET_ARN: undefined } })(
        event(ask("U0ADMIN")),
      ),
    ).rejects.toThrow(/must be set/);
  });
});
