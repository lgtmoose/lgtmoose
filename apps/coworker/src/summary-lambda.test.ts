import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { restorePausedBy } from "./pause/index.js";
import {
  createSummaryHandler,
  WEEKLY_SUMMARY_HEADING,
  type SummaryDeps,
} from "./summary-lambda.js";

const now = new Date("2026-12-11T00:00:00.000Z");

const env = {
  COWORKER_DATABASE_SECRET_ARN: "arn:db",
  COWORKER_DATABASE_NAME: "coworker",
  COWORKER_CHAT_SECRET_ARN: "arn:chat",
};

/**
 * A pool that answers the spend report: this month $30 settled, with one channel and one person;
 * the month before (its query has `interval '1 day'`) $60 settled and $1.50 open, with one channel.
 */
function deps(
  config: unknown,
  options: {
    post?: "fail";
    chat?: string;
    asOf?: Date;
    pausedBy?: string;
    pauseRead?: "fail";
  } = {},
) {
  const queries: string[] = [];
  const posts: { token: string; method: string; body: Record<string, unknown> }[] = [];
  const reads: string[] = [];
  let ended = false;
  const all: SummaryDeps = {
    env: { ...env, COWORKER_CONFIG: JSON.stringify(config) },
    readSecret: async (arn) => {
      reads.push(arn);
      return arn === "arn:db"
        ? JSON.stringify({ host: "db", port: 5432, username: "u", password: "p" })
        : (options.chat ??
            JSON.stringify({ slack: { botToken: "xoxb-secret-value", botUserId: "UBOT" } }));
    },
    makePool: () =>
      ({
        on: () => undefined,
        query: async (text: string) => {
          // The pause check, which isn't a spend query.
          if (text.includes("coworker_pauses")) {
            if (options.pauseRead === "fail") throw new Error("connection terminated");
            return {
              rows:
                options.pausedBy === undefined
                  ? []
                  : [{ paused_by: options.pausedBy, paused_at: now }],
            };
          }
          if (!text.includes("count(*)")) throw new Error(`unexpected query: ${text}`);
          queries.push(text);
          if (text.includes("interval '1 day'")) {
            return {
              rows: [
                {
                  period: "2026-11",
                  as_of: options.asOf ?? now,
                  settled: 60,
                  open: 1.5,
                  turns: "40",
                  channels: [{ workspace_id: "T1", channel_id: "C-random", cost_usd: 61.5 }],
                  people: [],
                },
              ],
            };
          }
          return {
            rows: [
              {
                period: "2026-12",
                as_of: options.asOf ?? now,
                settled: 30,
                open: null,
                turns: "12",
                channels: [{ workspace_id: "T1", channel_id: "C-general", cost_usd: 30 }],
                people: [{ workspace_id: "T1", user_id: "U-ana", cost_usd: 30 }],
              },
            ],
          };
        },
        end: async () => {
          ended = true;
        },
      }) as unknown as pg.Pool,
    slackCall:
      (token) =>
      async <T extends Record<string, unknown>>(
        method: string,
        body: Readonly<Record<string, unknown>>,
      ) => {
        if (options.post === "fail") throw new Error("channel_not_found");
        posts.push({ token, method, body: { ...body } });
        return { ok: true } as unknown as T;
      },
  };
  return { all, posts, reads, queries, ended: () => ended };
}

// Restore every console spy after each test, so one that fails doesn't keep console.log mocked
// for the rest of the file (NIC-1846).
afterEach(() => {
  vi.restoreAllMocks();
});

describe("createSummaryHandler (NIC-1634)", () => {
  it("posts the month's report, with the top channels and people, to the alert channel", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { all, posts, ended } = deps({ monthlyCapUsd: 100, alertChannel: "C0ALERTS" });
    await expect(createSummaryHandler(all)()).resolves.toEqual({ posted: true });
    expect(posts).toHaveLength(1);
    const post = posts[0]!;
    expect(post.token).toBe("xoxb-secret-value");
    expect(post.method).toBe("chat.postMessage");
    expect(post.body.channel).toBe("C0ALERTS");
    const text = post.body.text as string;
    expect(
      text.startsWith(`${WEEKLY_SUMMARY_HEADING}\n*The coworker's spend for December 2026*`),
    ).toBe(true);
    expect(text).toContain("Used $30.00 of the $100.00 monthly limit (30%).");
    expect(text).toContain("12 turns (each try counts), about $3.00 a day.");
    expect(text).toContain("<#C-general> $30.00");
    expect(text).toContain("<@U-ana> $30.00");
    expect(ended()).toBe(true);
  });

  it("only logs the report when no alert channel is set, and never reads the chat secret", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { all, posts, reads } = deps({ monthlyCapUsd: 100 });
    await expect(createSummaryHandler(all)()).resolves.toEqual({ posted: false });
    expect(posts).toEqual([]);
    expect(reads).toEqual(["arn:db"]);
    expect(log).toHaveBeenCalledWith(
      "coworker: weekly spend summary (no alertChannel set)",
      expect.objectContaining({ text: expect.stringContaining("Used $30.00") }),
    );
  });

  it("throws when the post fails, so Lambda retries the run", async () => {
    const { all, ended } = deps({ monthlyCapUsd: 100, alertChannel: "C0ALERTS" }, { post: "fail" });
    await expect(createSummaryHandler(all)()).rejects.toThrow(/channel_not_found/);
    expect(ended()).toBe(true);
  });

  it("throws without a bot token, never quoting the secret", async () => {
    const { all } = deps(
      { monthlyCapUsd: 100, alertChannel: "C0ALERTS" },
      { chat: JSON.stringify({ slack: { signingSecret: "s3cret-value" } }) },
    );
    const error = await createSummaryHandler(all)().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/no slack.botToken/);
    expect((error as Error).message).not.toContain("s3cret-value");
  });

  it("throws when its environment is incomplete", async () => {
    const { all } = deps({ monthlyCapUsd: 100 });
    await expect(
      createSummaryHandler({ ...all, env: { ...all.env, COWORKER_CHAT_SECRET_ARN: undefined } })(),
    ).rejects.toThrow(/must be set/);
  });
});

describe("createSummaryHandler in a month's first week (NIC-1645)", () => {
  it("gives last month's final figures first on the month's first Monday", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const firstMonday = new Date("2026-12-07T09:00:00.000Z");
    const { all, posts, queries } = deps(
      { monthlyCapUsd: 100, alertChannel: "C0ALERTS" },
      { asOf: firstMonday },
    );
    await createSummaryHandler(all)();
    expect(queries).toHaveLength(2);
    const text = posts[0]!.body.text as string;
    const final = "*The coworker's final spend for November 2026*";
    expect(text.startsWith(`${WEEKLY_SUMMARY_HEADING}\n${final}`)).toBe(true);
    expect(text).toContain(
      "Used $61.50 of the $100.00 monthly limit (62%).\n40 turns (each try counts), about $2.05 a day.",
    );
    expect(text).toContain("<#C-random> $61.50");
    expect(text.indexOf(final)).toBeLessThan(
      text.indexOf("*The coworker's spend for December 2026*"),
    );
  });

  it("gives only this month from the second Monday on", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const secondMonday = new Date("2026-12-14T09:00:00.000Z");
    const { all, posts, queries } = deps(
      { monthlyCapUsd: 100, alertChannel: "C0ALERTS" },
      { asOf: secondMonday },
    );
    await createSummaryHandler(all)();
    expect(queries).toHaveLength(1);
    expect(posts[0]!.body.text as string).not.toContain("final spend");
  });
});

describe("createSummaryHandler while the coworker is paused (NIC-1754)", () => {
  it("posts nothing after a restore paused it, and never reads the spend or the chat secret", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { all, posts, reads, queries, ended } = deps(
      { monthlyCapUsd: 100, alertChannel: "C0ALERTS" },
      { pausedBy: restorePausedBy("coworker-before-incident") },
    );
    await expect(createSummaryHandler(all)()).resolves.toEqual({ posted: false });
    expect(posts).toEqual([]);
    expect(reads).toEqual(["arn:db"]);
    expect(queries).toEqual([]);
    expect(ended()).toBe(true);
    expect(log).toHaveBeenCalledWith(
      "coworker: skipped the weekly spend summary: a restore paused the coworker",
      { pausedBy: "restore:coworker-before-incident" },
    );
  });

  it("logs only the skip, not the report, after a restore paused it with no alertChannel set", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // The report must not go out through another console method either (NIC-1846).
    const others = (["info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    const { all, posts, reads, queries } = deps(
      { monthlyCapUsd: 100 },
      { pausedBy: restorePausedBy("coworker-before-incident") },
    );
    await expect(createSummaryHandler(all)()).resolves.toEqual({ posted: false });
    expect(posts).toEqual([]);
    expect(reads).toEqual(["arn:db"]);
    expect(queries).toEqual([]);
    expect(log.mock.calls).toEqual([
      [
        "coworker: skipped the weekly spend summary: a restore paused the coworker",
        { pausedBy: "restore:coworker-before-incident" },
      ],
    ]);
    for (const spy of others) expect(spy).not.toHaveBeenCalled();
  });

  it("still posts while a person paused it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { all, posts } = deps(
      { monthlyCapUsd: 100, alertChannel: "C0ALERTS" },
      { pausedBy: "U-admin" },
    );
    await expect(createSummaryHandler(all)()).resolves.toEqual({ posted: true });
    expect(posts).toHaveLength(1);
  });

  it("fails the run, and closes its pool, when it can't read the pause", async () => {
    const { all, posts, ended } = deps(
      { monthlyCapUsd: 100, alertChannel: "C0ALERTS" },
      { pauseRead: "fail" },
    );
    await expect(createSummaryHandler(all)()).rejects.toThrow("connection terminated");
    expect(posts).toEqual([]);
    expect(ended()).toBe(true);
  });
});
