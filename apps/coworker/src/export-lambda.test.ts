import type { SQSEvent } from "aws-lambda";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SlackApiError, type SlackCall } from "./chat/slack/index.js";
import {
  addedSinceText,
  createExportHandler,
  exportCaveat,
  EXPORT_QUERY_TIMEOUT_MS,
  forgetFailedText,
  forgetText,
  notVisiblePersonText,
  personExportFailedText,
  spendExportFailedText,
  unknownPersonText,
  type ExportDeps,
  type PersonRequest,
} from "./export-lambda.js";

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
      initial_comment: "Coworker spend for 2026-12: 1 turn, one a row.",
    });
    expect(ended()).toBe(true);
  });

  it("reads the month the request names, not the month it runs in (NIC-1931)", async () => {
    const { all } = deps();
    const params: unknown[] = [];
    const makePool = all.makePool.bind(all);
    all.makePool = (config) => {
      const pool = makePool(config);
      const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
      (pool as unknown as { query: unknown }).query = async (...args: unknown[]) => {
        params.push(args[1]);
        return query(...args);
      };
      return pool;
    };
    const january = JSON.stringify({ userId: "U0ADMIN", period: "2027-01" });
    await expect(createExportHandler(all)(event(january))).resolves.toEqual(["sent"]);
    expect(params).toEqual([["2027-01"]]);
  });

  it("drops a spend request whose month isn't YYYY-MM (NIC-1931)", async () => {
    const { all, calls } = deps();
    const bad = JSON.stringify({ userId: "U0ADMIN", period: "2027-13" });
    await expect(createExportHandler(all)(event(bad))).resolves.toEqual(["invalid"]);
    expect(calls).toEqual([]);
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
        body: { channel: "U0ADMIN", text: spendExportFailedText(undefined) },
      });
      expect(calls.map((c) => c.method)).not.toContain("files.completeUploadExternal");
      expect(ended()).toBe(true);
    });
  }

  it("throws when even the failure notice can't be sent, so the queue retries (NIC-2629)", async () => {
    const { all, ended } = deps({ fail: "notice" });
    await expect(createExportHandler(all)(event(ask("U0ADMIN")))).rejects.toThrow(
      "couldn't tell an admin",
    );
    expect(ended()).toBe(true);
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

/**
 * The person jobs against a pool that records its statements: Ana has a confirmed email unless
 * `unconfirmed`. `fail` makes the database fail; `failSummary` makes the forget's summary DM fail, and the
 * export's unknown and not-visible notices.
 */
function personDeps(
  options: {
    unconfirmed?: boolean;
    /** `slack.botUserId` in the chat secret; UBOT unless given. */
    botUserId?: string;
    /** The person's workspace; the bot's is T1. */
    teamId?: string;
    fail?: boolean;
    failSummary?: boolean;
    /** Every Slack call fails, as in an outage. */
    down?: string;
    /** Slack takes a shared file or a post, but answers too late. */
    slowWrites?: boolean;
    unknown?: boolean;
    /** The error `users.info` gives for an unknown user. */
    unknownCode?: string;
    /** Rows kept under the user id: 2 spend rows and a privacy notice. */
    kept?: boolean;
  } = {},
) {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const uploads: string[] = [];
  const statements: { text: string; values: unknown[] }[] = [];
  const query = async (text: string, values: unknown[] = []) => {
    statements.push({ text, values });
    if (options.fail === true && /delete|select id, email/.test(text)) {
      throw new Error("no database in this test");
    }
    if (text.includes("select id, email")) {
      return {
        rows: [{ id: "p-1", email: "ana@example.com", name: "Ana", created_at: now }],
        rowCount: 1,
      };
    }
    if (options.kept === true) {
      if (text.startsWith("update coworker_spend")) return { rows: [], rowCount: 2 };
      if (text.startsWith("delete from coworker_privacy_notices")) return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: text.startsWith("delete from coworker_people") ? 1 : 0 };
  };
  const call = (async (method: string, body: Readonly<Record<string, unknown>>) => {
    calls.push({ method, body: { ...body } });
    if (options.down !== undefined) throw new SlackApiError(method, options.down);
    if (options.slowWrites === true && /completeUpload|postMessage/.test(method)) {
      throw new SlackApiError(method, "timeout");
    }
    if (
      options.failSummary === true &&
      method === "chat.postMessage" &&
      /^(I've forgotten|Slack doesn't know the user id|Slack won't show me the user)/.test(
        String(body.text),
      )
    ) {
      throw new Error("slack is busy");
    }
    if (method === "users.info" && body.user === "U0HIDDEN") {
      throw new SlackApiError("users.info", "user_not_visible");
    }
    if (method === "users.info" && options.unknown === true) {
      throw new SlackApiError("users.info", options.unknownCode ?? "user_not_found");
    }
    if (method === "users.info") {
      return {
        ok: true,
        user: {
          id: body.user,
          team_id: body.user === "UBOT" ? "T1" : (options.teamId ?? "T1"),
          is_email_confirmed: options.unconfirmed !== true,
          profile: { email: "ana@example.com" },
        },
      };
    }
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
        : JSON.stringify({
            slack: { botToken: "xoxb-secret-value", botUserId: options.botUserId ?? "UBOT" },
          }),
    makePool: () =>
      ({
        on: () => undefined,
        query,
        connect: async () => ({ query, release: () => undefined }),
        end: async () => undefined,
      }) as unknown as pg.Pool,
    slackCall: () => call,
    upload: async (_url, content) => {
      uploads.push(content);
    },
  };
  return { all, calls, uploads, statements };
}

const person = (kind: string, userId: string, subject: string) =>
  JSON.stringify({ kind, userId, subject });

describe("a person's export and forget (NIC-1698)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends an admin what it keeps about a person as JSON, found by their confirmed email", async () => {
    const { all, calls, uploads, statements } = personDeps();
    await expect(
      createExportHandler(all)(event(person("person-export", "U0ADMIN", "U0ANA"))),
    ).resolves.toEqual(["sent"]);
    expect(calls[0]).toEqual({ method: "users.info", body: { user: "U0ANA" } });
    expect(statements.find((s) => s.text.includes("select id, email"))?.values).toEqual([
      "ana@example.com",
    ]);
    const record = JSON.parse(uploads[0] ?? "") as Record<string, unknown>;
    expect(record).toMatchObject({ userId: "U0ANA", person: { email: "ana@example.com" } });
    expect(calls.find((c) => c.method === "files.getUploadURLExternal")?.body).toMatchObject({
      filename: "coworker-person-U0ANA.json",
    });
    // Nothing is deleted by an export.
    expect(statements.map((s) => s.text).join("\n")).not.toMatch(/\b(delete|update)\b/);
    // The log names the ids and counts, never the data.
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("ana@example.com");
  });

  it("doesn't match a people-list entry by an email Slack hasn't confirmed", async () => {
    const { all, calls, statements } = personDeps({ unconfirmed: true });
    await createExportHandler(all)(event(person("person-forget", "U0ADMIN", "U0ANA")));
    expect(statements.map((s) => s.text).join("\n")).not.toContain("select id, email");
    expect(String(calls.at(-1)?.body.text)).toContain("I couldn't check the people list");
  });

  it("lets a statement on a large table run for a minute (NIC-2441)", async () => {
    const { all } = personDeps();
    let config: pg.PoolConfig | undefined;
    const makePool = (given: pg.PoolConfig) => {
      config = given;
      return all.makePool(given);
    };
    const run = createExportHandler({ ...all, makePool });
    await run(event(person("person-export", "U0ADMIN", "U0ANA")));
    expect(config).toMatchObject({
      statement_timeout: EXPORT_QUERY_TIMEOUT_MS,
      query_timeout: EXPORT_QUERY_TIMEOUT_MS + 1000,
    });
  });

  it("forgets a person in one transaction and tells the admin what changed", async () => {
    const { all, calls, statements } = personDeps();
    await expect(
      createExportHandler(all)(event(person("person-forget", "U0ADMIN", "U0ANA"))),
    ).resolves.toEqual(["sent"]);
    const texts = statements.map((s) => s.text.trim().split(/\s+/).slice(0, 3).join(" "));
    expect(texts[0]).toBe("begin");
    expect(texts.at(-1)).toBe("commit");
    expect(texts).toContain("delete from coworker_people");
    // A restore of an older database is told from these lines whom to forget again (NIC-2553).
    const logged = expect.objectContaining({ by: "U0ADMIN", subject: "U0ANA" }) as unknown;
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ["coworker: forgetting a person for an admin", logged],
      ["coworker: an admin forgot a person", logged],
    ]);
    expect(calls.at(-1)).toEqual({
      method: "chat.postMessage",
      body: {
        channel: "U0ADMIN",
        text: forgetText("U0ANA", {
          personRemoved: true,
          otherEntries: [],
          otherAccounts: [],
          toolCallsDeleted: 0,
          spendRowsBlanked: 0,
          privacyNoticeDeleted: false,
          sourceSignInsDeleted: 0,
          pendingActionsDeleted: 0,
          routinesDeleted: 0,
        }),
      },
    });
  });

  it("says when the person forgotten is still an admin (NIC-2442)", async () => {
    const { all, calls } = personDeps();
    const run = createExportHandler(all);
    await run(event(person("person-forget", "U0ADMIN", "U0ADMIN")));
    expect(calls.at(-1)?.body.text).toMatch(/\*They are still one of my admins:\* .+$/);
    await run(event(person("person-forget", "U0ADMIN", "U0ANA")));
    expect(calls.at(-1)?.body.text).not.toContain("one of my admins");
  });

  it("exports nothing for a user id Slack doesn't know, and says so", async () => {
    const { all, calls, statements } = personDeps({ unknown: true });
    await expect(
      createExportHandler(all)(event(person("person-export", "U0ADMIN", "U0TYPO"))),
    ).resolves.toEqual(["failed"]);
    expect(statements).toEqual([]);
    expect(calls.filter((c) => c.method === "chat.postMessage").map((c) => c.body)).toEqual([
      { channel: "U0ADMIN", text: unknownPersonText("U0TYPO") },
    ]);
  });

  it("forgets a user id Slack doesn't know by the id alone, and says the people list wasn't checked (NIC-1741)", async () => {
    const { all, calls, statements } = personDeps({ unknown: true, kept: true });
    await expect(
      createExportHandler(all)(event(person("person-forget", "U0ADMIN", "U0GONE"))),
    ).resolves.toEqual(["sent"]);
    const texts = statements.map((s) => s.text.trim());
    expect(texts[0]).toBe("begin");
    expect(texts.at(-1)).toBe("commit");
    // No email, so no people-list entry is looked up or removed.
    expect(texts.join("\n")).not.toContain("select id, email");
    expect(texts.join("\n")).not.toContain("delete from coworker_people");
    expect(statements.find((s) => s.text.includes("from coworker_spend"))?.values).toEqual([
      "U0GONE",
    ]);
    // Last, so its locks are held only until the commit (NIC-2441).
    expect(texts.at(-2)).toMatch(/^update coworker_spend/);
    expect(calls.at(-1)).toEqual({
      method: "chat.postMessage",
      body: {
        channel: "U0ADMIN",
        text: forgetText(
          "U0GONE",
          {
            personRemoved: false,
            otherEntries: [],
            otherAccounts: [],
            toolCallsDeleted: 0,
            spendRowsBlanked: 2,
            privacyNoticeDeleted: true,
            sourceSignInsDeleted: 0,
            pendingActionsDeleted: 0,
            routinesDeleted: 0,
          },
          "unknown",
        ),
      },
    });
    expect(vi.mocked(console.warn).mock.calls.at(-1)?.[1]).toMatchObject({ lookup: "unknown" });
  });

  it("never finds a people-list entry by the email of another workspace's account (NIC-2357)", async () => {
    const forgot = personDeps({ teamId: "T2", kept: true });
    await expect(
      createExportHandler(forgot.all)(event(person("person-forget", "U0ADMIN", "U0AWAY"))),
    ).resolves.toEqual(["sent"]);
    const lookups = (statements: { text: string }[]) =>
      statements.filter((s) => s.text.includes("select id, email"));
    expect(lookups(forgot.statements)).toEqual([]);
    expect(forgot.statements.at(-1)?.text.trim()).toBe("commit");
    expect(vi.mocked(console.warn).mock.calls.at(-1)?.[1]).toMatchObject({ lookup: "outside" });
    const said = forgot.calls.at(-1)?.body.text;
    expect(said).toContain("couldn't confirm that this account is in my workspace");
    expect(said).toContain("2 spend rows");

    const exported = personDeps({ teamId: "T2" });
    await expect(
      createExportHandler(exported.all)(event(person("person-export", "U0ADMIN", "U0AWAY"))),
    ).resolves.toEqual(["sent"]);
    expect(lookups(exported.statements)).toEqual([]);
    expect(JSON.parse(exported.uploads[0] ?? "")).toMatchObject({ person: null });
  });

  it.each(["", "B0BOT", "U0HIDDEN"])(
    "still forgets by user id when the secret's bot user id is %j (NIC-2357)",
    async (botUserId) => {
      const { all, calls, statements } = personDeps({ botUserId, kept: true });
      await expect(
        createExportHandler(all)(event(person("person-forget", "U0ADMIN", "U0ANA"))),
      ).resolves.toEqual(["sent"]);
      const read = calls.filter((call) => call.method === "users.info").map((c) => c.body.user);
      // Only a user id is worth asking Slack about.
      expect(read).toEqual(botUserId === "U0HIDDEN" ? ["U0ANA", "U0HIDDEN"] : ["U0ANA"]);
      expect(statements.at(-1)?.text.trim()).toBe("commit");
      expect(vi.mocked(console.warn).mock.calls.at(-1)?.[1]).toMatchObject({ lookup: "outside" });
    },
  );

  it("forgets a user id Slack won't show (user_not_visible) by the id alone, and says Slack won't show them, but doesn't export it (NIC-1762, NIC-1805)", async () => {
    const forgot = personDeps({ unknown: true, unknownCode: "user_not_visible", kept: true });
    await expect(
      createExportHandler(forgot.all)(event(person("person-forget", "U0ADMIN", "U0GONE"))),
    ).resolves.toEqual(["sent"]);
    expect(forgot.statements.at(-1)?.text.trim()).toBe("commit");
    expect(vi.mocked(console.warn).mock.calls.at(-1)?.[1]).toMatchObject({ lookup: "not-visible" });
    expect(forgot.calls.at(-1)?.body.text).toBe(
      forgetText(
        "U0GONE",
        {
          personRemoved: false,
          otherEntries: [],
          otherAccounts: [],
          toolCallsDeleted: 0,
          spendRowsBlanked: 2,
          privacyNoticeDeleted: true,
          sourceSignInsDeleted: 0,
          pendingActionsDeleted: 0,
          routinesDeleted: 0,
        },
        "not-visible",
      ),
    );
    // With nothing kept under the id, it says nothing changed; Slack knows the id, so it doesn't
    // ask the admin to check it.
    const empty = personDeps({ unknown: true, unknownCode: "user_not_visible" });
    await expect(
      createExportHandler(empty.all)(event(person("person-forget", "U0ADMIN", "U0GONE"))),
    ).resolves.toEqual(["sent"]);
    expect(empty.calls.at(-1)?.body.text).toBe(
      forgetText(
        "U0GONE",
        {
          personRemoved: false,
          otherEntries: [],
          otherAccounts: [],
          toolCallsDeleted: 0,
          spendRowsBlanked: 0,
          privacyNoticeDeleted: false,
          sourceSignInsDeleted: 0,
          pendingActionsDeleted: 0,
          routinesDeleted: 0,
        },
        "not-visible",
      ),
    );
    const exported = personDeps({ unknown: true, unknownCode: "user_not_visible" });
    await expect(
      createExportHandler(exported.all)(event(person("person-export", "U0ADMIN", "U0GONE"))),
    ).resolves.toEqual(["failed"]);
    expect(exported.statements).toEqual([]);
    // A retry fails the same way, so it says why instead of asking for one (NIC-1805).
    expect(exported.calls.at(-1)?.body.text).toBe(notVisiblePersonText("U0GONE"));
    expect(exported.calls.filter((c) => c.method === "chat.postMessage")).toHaveLength(1);
    expect(vi.mocked(console.warn).mock.calls.at(-1)).toEqual([
      "coworker: an admin named a user id Slack won't show",
      { by: "U0ADMIN", subject: "U0GONE" },
    ]);
  });

  it("says Slack won't show the user, not that it doesn't know the id (NIC-1805)", () => {
    const kept = {
      personRemoved: false,
      otherEntries: [],
      otherAccounts: [],
      toolCallsDeleted: 1,
      spendRowsBlanked: 0,
      privacyNoticeDeleted: false,
      sourceSignInsDeleted: 0,
      pendingActionsDeleted: 0,
      routinesDeleted: 0,
    };
    const text = forgetText("U0GONE", kept, "not-visible");
    expect(text).toContain("I've forgotten user id U0GONE:");
    expect(text).toContain("Slack won't show me this user, so I couldn't check the people list");
    expect(text).not.toContain("doesn't know");
    const none = forgetText("U0GONE", { ...kept, toolCallsDeleted: 0 }, "not-visible");
    expect(none).toContain("Slack won't show me the user U0GONE");
    expect(none).toContain(
      "so nothing changed: they may never have used me, or an earlier forget deleted them",
    );
    expect(none).not.toContain("check the id");
    expect(none).not.toContain("doesn't know");
  });

  it("doesn't tell the admin to try again when the export's unknown or not-visible notice fails (NIC-1841)", async () => {
    for (const [unknownCode, notice] of [
      ["user_not_found", unknownPersonText("U0GONE")],
      ["user_not_visible", notVisiblePersonText("U0GONE")],
    ] as const) {
      vi.mocked(console.error).mockClear();
      const { all, calls, statements } = personDeps({
        unknown: true,
        unknownCode,
        failSummary: true,
      });
      await expect(
        createExportHandler(all)(event(person("person-export", "U0ADMIN", "U0GONE"))),
      ).rejects.toThrow("couldn't tell an admin");
      expect(statements).toEqual([]);
      const posted = calls.filter((c) => c.method === "chat.postMessage");
      expect(posted).toHaveLength(1);
      expect(posted[0]?.body.text).toBe(notice);
      expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual([
        "coworker: couldn't tell the admin it failed",
        expect.any(String),
      ]);
    }
  });

  it("fails an export on any other Slack error, reading nothing, and says to try again", async () => {
    const { all, calls, statements } = personDeps({ unknown: true, unknownCode: "ratelimited" });
    await expect(
      createExportHandler(all)(event(person("person-export", "U0ADMIN", "U0GONE"))),
    ).resolves.toEqual(["failed"]);
    expect(statements).toEqual([]);
    const posted = calls.filter((c) => c.method === "chat.postMessage");
    expect(posted.map((c) => c.body.text)).toEqual([personExportFailedText("U0GONE")]);
  });

  it("still fails a forget on any other Slack error, changing nothing", async () => {
    const { all, calls, statements } = personDeps({ unknown: true, unknownCode: "ratelimited" });
    await expect(
      createExportHandler(all)(event(person("person-forget", "U0ADMIN", "U0GONE"))),
    ).resolves.toEqual(["failed"]);
    expect(statements).toEqual([]);
    expect(calls.at(-1)?.body.text).toBe(forgetFailedText("U0GONE"));
  });

  it("says nothing changed, and to check the id, when a user id Slack doesn't know matches nothing", async () => {
    const { all, calls } = personDeps({ unknown: true });
    await expect(
      createExportHandler(all)(event(person("person-forget", "U0ADMIN", "U0TYPO"))),
    ).resolves.toEqual(["sent"]);
    const text = String(calls.at(-1)?.body.text);
    expect(text).toContain(
      "nothing changed: check the id, or an earlier forget already deleted them",
    );
    expect(text).toContain("if this id made any, they still name it");
    expect(text).toContain(
      "if they have an entry, remove it with `/coworker people remove <email>`",
    );
    expect(text).toContain(
      "tool calls under their entry from before the last daily prune of run records",
    );
    expect(text).not.toContain("I've forgotten");
  });

  it("doesn't say nothing changed when only the summary after an unknown id's forget fails", async () => {
    const { all, calls } = personDeps({ unknown: true, failSummary: true });
    await expect(
      createExportHandler(all)(event(person("person-forget", "U0ADMIN", "U0TYPO"))),
    ).resolves.toEqual(["failed"]);
    expect(calls.map((c) => c.body.text)).not.toContain(forgetFailedText("U0TYPO"));
  });

  it("doesn't say nothing changed when only the summary after a forget fails", async () => {
    const { all, calls, statements } = personDeps({ failSummary: true });
    await expect(
      createExportHandler(all)(event(person("person-forget", "U0ADMIN", "U0ANA"))),
    ).resolves.toEqual(["failed"]);
    expect(statements.map((s) => s.text.trim())).toContain("commit");
    expect(calls.map((c) => c.body.text)).not.toContain(forgetFailedText("U0ANA"));
  });

  it("tells the admin when a forget fails, rolls it back, and refuses someone not an admin", async () => {
    const { all, calls, statements } = personDeps({ fail: true });
    await expect(
      createExportHandler(all)(
        event(
          person("person-forget", "U0ADMIN", "U0ANA"),
          person("person-forget", "U0BEN", "U0ANA"),
          JSON.stringify({ kind: "person-forget", userId: "U0ADMIN" }),
        ),
      ),
    ).resolves.toEqual(["failed", "refused", "invalid"]);
    expect(statements.map((s) => s.text)).toContain("rollback");
    // The delete may have worked, so its line is there for a restore (NIC-2387).
    expect(vi.mocked(console.warn)).toHaveBeenCalledWith(
      "coworker: forgetting a person for an admin",
      { by: "U0ADMIN", subject: "U0ANA", lookup: "email" },
    );
    expect(calls.at(-1)).toEqual({
      method: "chat.postMessage",
      body: { channel: "U0ADMIN", text: forgetFailedText("U0ANA") },
    });
  });

  it("runs a forget again when it failed and the admin couldn't be told (NIC-2620)", async () => {
    // `now` is when the person's people-list entry was made.
    const before = String(now.getTime() - 1);
    const after = String(now.getTime() + 1);
    const run = (
      made: ReturnType<typeof personDeps>,
      kind: PersonRequest["kind"],
      attributes = { ApproximateReceiveCount: "1", SentTimestamp: before },
    ) => {
      const { Records } = event(person(kind, "U0ADMIN", "U0ANA"));
      const records = Records.map((record) => ({ ...record, attributes }));
      return createExportHandler(made.all)({ Records: records } as unknown as SQSEvent);
    };
    const again = (SentTimestamp: string) => ({ ApproximateReceiveCount: "2", SentTimestamp });
    const down = personDeps({ down: "http_503" });
    await expect(run(down, "person-forget")).rejects.toThrow("couldn't tell an admin");
    await expect(run(down, "person-export")).rejects.toThrow("couldn't tell an admin");
    // Slack may have posted a DM that timed out, so a later run posts nothing until Slack answers.
    const slow = personDeps({ down: "timeout" });
    await expect(run(slow, "person-export", again(after))).rejects.toThrow("timeout");
    expect(slow.calls.map(({ method }) => method)).toEqual(["auth.test"]);
    await expect(run(slow, "person-forget", again(after))).rejects.toThrow(
      "couldn't tell an admin",
    );
    expect(slow.calls.map(({ method }) => method)).not.toContain("chat.postMessage");
    expect([...down.statements, ...slow.statements]).toEqual([]);

    // Slack answers the check but not the writes it takes: the file goes out twice, not each time.
    const slowWrites = personDeps({ slowWrites: true });
    await expect(run(slowWrites, "person-export")).rejects.toThrow("couldn't tell an admin");
    await expect(run(slowWrites, "person-export", again(after))).resolves.toEqual(["failed"]);

    const back = personDeps();
    await expect(run(back, "person-forget", again(after))).resolves.toEqual(["sent"]);
    expect(back.statements.map(({ text }) => text)).toContain("commit");
    expect(back.calls.at(-1)?.body.text).toContain("I've forgotten <@U0ANA>");

    // Added again since the admin asked: only a later run can tell, and it deletes nothing.
    const added = personDeps();
    vi.mocked(console.warn).mockClear();
    await expect(run(added, "person-forget", again(before))).resolves.toEqual(["failed"]);
    expect(added.statements.map(({ text }) => text).filter((t) => /delete|commit/.test(t))).toEqual(
      [],
    );
    // A forget is run again after a restore from that line, so there is none.
    expect(vi.mocked(console.warn).mock.calls.map(([line]) => line)).toEqual([]);
    expect(added.calls.at(-1)?.body).toEqual({
      channel: "U0ADMIN",
      text: addedSinceText("U0ANA"),
    });
    await expect(run(personDeps(), "person-forget")).resolves.toEqual(["sent"]);
  });

  it("says what forget did, and what it leaves", () => {
    const text = forgetText("U0ANA", {
      personRemoved: false,
      otherEntries: [],
      otherAccounts: [],
      toolCallsDeleted: 1,
      spendRowsBlanked: 2,
      privacyNoticeDeleted: true,
      sourceSignInsDeleted: 0,
      pendingActionsDeleted: 0,
      routinesDeleted: 0,
    });
    expect(text).toContain("there's no people-list entry under the email Slack shows");
    expect(
      forgetText(
        "U0ANA",
        {
          personRemoved: false,
          otherEntries: [],
          otherAccounts: [],
          toolCallsDeleted: 0,
          spendRowsBlanked: 0,
          privacyNoticeDeleted: false,
          sourceSignInsDeleted: 0,
          pendingActionsDeleted: 0,
          routinesDeleted: 0,
        },
        "no-email",
      ),
    ).toContain(
      "Slack shows no confirmed email for them, so I couldn't check the people list, and could find tool calls under their entry, or an earlier one, only through run records the daily prune hasn't deleted yet: if they have an entry, remove it with `/coworker people remove <email>`, and the audit log's retention (`coworker.auditRetentionDays`) deletes any calls left under either;",
    );
    expect(
      forgetText(
        "U0GONE",
        {
          personRemoved: false,
          otherEntries: [],
          otherAccounts: [],
          toolCallsDeleted: 1,
          spendRowsBlanked: 0,
          privacyNoticeDeleted: false,
          sourceSignInsDeleted: 0,
          pendingActionsDeleted: 0,
          routinesDeleted: 0,
        },
        "unknown",
      ),
    ).toContain(
      "Slack doesn't know this user id, so I couldn't check the people list, or tool calls under their entry from before the last daily prune of run records",
    );
    expect(text).toContain("deleted 1 tool call from");
    expect(text).toContain("on 2 spend rows");
    expect(text).toContain(
      "Backups can keep the old rows for up to about 8 days, and a database restore can keep copies longer (see “What the coworker keeps” in the LGTMoose docs).",
    );
  });

  it("names an entry under another email, or says one may be left (NIC-2263)", () => {
    const result = {
      personRemoved: true,
      otherEntries: ["ana@old.example.com"],
      otherAccounts: [],
      toolCallsDeleted: 0,
      spendRowsBlanked: 0,
      privacyNoticeDeleted: false,
      sourceSignInsDeleted: 0,
      pendingActionsDeleted: 0,
      routinesDeleted: 0,
    };
    for (const lookup of ["email", "no-email", "outside", "unknown", "not-visible"] as const) {
      expect(forgetText("U0ANA", { ...result, personRemoved: false }, lookup)).toContain(
        "also used the people list under ana@old.example.com, which I left: unless someone else has",
      );
    }
    expect(forgetText("U0ANA", { ...result, otherEntries: [] })).toContain(
      "if their email changed, an entry under an earlier one may still be there",
    );
    expect(exportCaveat({ person: null, otherEntries: [], otherAccounts: [] })).toContain(
      "I couldn't find a people-list entry for them by a confirmed email, so theirs",
    );
    // Accounts that used the same entry (NIC-2281).
    expect(forgetText("U0ANA", { ...result, otherAccounts: ["U0JAN"] })).toContain(
      "• <@U0JAN> used their people-list entry too. I left those accounts' held writes and recent tool calls, and their sign-ins to sources under any other entry (those under the one I removed went with it): if one",
    );
    expect(
      forgetText("U0ANA", { ...result, personRemoved: false, otherAccounts: ["U0BEN"] }),
    ).toContain("and recent tool calls, and their sign-ins to sources: if one");
    expect(exportCaveat({ person: null, otherEntries: [], otherAccounts: ["U0JAN"] })).toContain(
      "The accounts in `otherAccounts` used their people-list entry too",
    );
  });

  it("says when forget deleted sign-ins to custom sources, and only then (NIC-1871)", () => {
    const nothing = {
      personRemoved: false,
      otherEntries: [],
      otherAccounts: [],
      toolCallsDeleted: 0,
      spendRowsBlanked: 0,
      privacyNoticeDeleted: false,
      sourceSignInsDeleted: 0,
      pendingActionsDeleted: 0,
      routinesDeleted: 0,
    };
    const line =
      "• deleted their sign-ins to 2 custom sources. The sources aren't told: they can remove my access in each source's own settings.";
    expect(forgetText("U0ANA", { ...nothing, sourceSignInsDeleted: 2 })).toContain(line);
    expect(forgetText("U0ANA", nothing)).not.toContain("sign-ins");
    // A user Slack doesn't know whose only rows were sign-ins: something changed.
    const unknown = forgetText("U0GONE", { ...nothing, sourceSignInsDeleted: 1 }, "unknown");
    expect(unknown).toContain("I've forgotten user id U0GONE:");
    expect(unknown).toContain("• deleted their sign-ins to 1 custom source.");
    expect(forgetText("U0GONE", nothing, "unknown")).toContain(
      "I found no tool calls, spend rows, privacy notice, source sign-ins, held writes or routines under it, so nothing changed",
    );
  });

  it("says when forget deleted held writes, and only then (NIC-1890)", () => {
    const nothing = {
      personRemoved: false,
      otherEntries: [],
      otherAccounts: [],
      toolCallsDeleted: 0,
      spendRowsBlanked: 0,
      privacyNoticeDeleted: false,
      sourceSignInsDeleted: 0,
      pendingActionsDeleted: 0,
      routinesDeleted: 0,
    };
    const line =
      "• deleted 2 writes held for their approval, keeping only when each was held, its tool and how it ended.";
    expect(forgetText("U0ANA", { ...nothing, pendingActionsDeleted: 2 })).toContain(line);
    expect(forgetText("U0ANA", nothing)).not.toContain("held for their approval");
    const unknown = forgetText("U0GONE", { ...nothing, pendingActionsDeleted: 1 }, "unknown");
    expect(unknown).toContain(
      "• deleted 1 write held for their approval, keeping only when each was held, its tool and how it ended.",
    );
  });

  it("says when forget deleted routines, and only then (NIC-1972)", () => {
    const nothing = {
      personRemoved: false,
      otherEntries: [],
      otherAccounts: [],
      toolCallsDeleted: 0,
      spendRowsBlanked: 0,
      privacyNoticeDeleted: false,
      sourceSignInsDeleted: 0,
      pendingActionsDeleted: 0,
      routinesDeleted: 0,
    };
    expect(forgetText("U0ANA", { ...nothing, routinesDeleted: 2 })).toContain(
      "• deleted 2 routines they created, which won't run again.",
    );
    expect(forgetText("U0ANA", nothing)).not.toContain("routine");
    // A user Slack doesn't know whose only rows were routines: something changed.
    const unknown = forgetText("U0GONE", { ...nothing, routinesDeleted: 1 }, "unknown");
    expect(unknown).toContain("I've forgotten user id U0GONE:");
    expect(unknown).toContain("• deleted 1 routine they created, which won't run again.");
  });
});
