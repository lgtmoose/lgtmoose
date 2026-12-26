import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { findingEvents, findings, pullRequests, verifyRuns } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { memoryLearningStore } from "@lgtmoose/learnings";
import { GitHubClient } from "@lgtmoose/poster";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzleFindingStore } from "./aws.js";
import { drizzleConversationStore, githubConversation } from "./conversation-aws.js";
import { handleConversation, type CommentInfo, type ConversationDeps } from "./conversation.js";
import { drizzleDashboardStore } from "./dashboard-store.js";
import type { Permission } from "./thread-policy.js";
import { recordVerifyFindings } from "./verify-findings.js";
import { readVerifyResult } from "./verify-run-task.js";
import { drizzleVerifyFindingStore } from "./verify-runs-aws.js";

/**
 * `@lgtmoose decline <scenario-id> <reason>` (NIC-1397), from the comment to the database: the
 * real parser, conversation store, and the dashboard's own answer code and SQL function. Only
 * GitHub is a fake.
 */

const HEAD = "a".repeat(40);
const MAIN_TIP = "d".repeat(40);
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const verifyFindings = drizzleVerifyFindingStore(db);
let pullId = "";

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.delete(pullRequests);
  await db.delete(verifyRuns);
  pullId = await addPull(4);
});

async function addPull(number: number, repo = "Acme/Web"): Promise<string> {
  const [row] = await db
    .insert(pullRequests)
    .values({ installationId: 1, repo, number, author: "dev", headSha: HEAD, baseSha: "b" })
    .returning({ id: pullRequests.id });
  if (row === undefined) throw new Error("no pull request");
  return row.id;
}

/** A completed verify run that found `scenarios`, recorded as finish records one. */
async function verifyRun(
  scenarios: Record<string, "pass" | "fail">,
  options: { blocking?: boolean; app?: string; number?: number } = {},
): Promise<void> {
  const app = options.app ?? "";
  const number = options.number ?? 4;
  const [run] = await db
    .insert(verifyRuns)
    .values({
      repo: "acme/web",
      prNumber: number,
      headSha: HEAD,
      environment: "staging",
      baseRef: "main",
      configSha: MAIN_TIP,
      requestedBy: "maint",
      requestKey: crypto.randomUUID(),
      app,
      setup: {},
      blocking: options.blocking ?? true,
      status: "running",
    })
    .returning({ id: verifyRuns.id });
  const result = readVerifyResult(
    JSON.stringify({
      version: 1,
      status: "completed",
      scenarios: Object.entries(scenarios).map(([id, verdict]) => ({
        id,
        verdict,
        steps: [],
        evidence: { consoleErrors: [], failedRequests: [] },
      })),
    }),
  );
  if (run === undefined || result === undefined) throw new Error("no run");
  await recordVerifyFindings(
    { verifyFindings, log: () => undefined },
    {
      id: run.id,
      repo: "acme/web",
      prNumber: number,
      headSha: HEAD,
      app,
      blocking: options.blocking ?? true,
    },
    result,
  );
}

interface Options {
  permissions?: Record<string, Permission>;
  permissionFails?: boolean;
  /** `decline.blocking_by` at the default branch's tip, or a failed read. */
  blockingBy?: string[] | "unreadable";
  multiTenant?: boolean;
  baseRef?: string;
  prAuthor?: string;
  comment?: Partial<CommentInfo>;
  kind?: "comment" | "review_comment" | "review";
  shadow?: boolean;
  /** Runs after the checks and before the decline is stored. */
  meanwhile?: () => Promise<void>;
}

/** Runs the comment `body` by `login`, and gives the reply and what was asked and logged. */
async function say(login: string, body: string, options: Options = {}) {
  const replies: string[] = [];
  const reactions: string[] = [];
  const asked: string[] = [];
  const queued: unknown[] = [];
  const logs: string[] = [];
  const log = (message: string, fields?: Record<string, unknown>) =>
    void logs.push(`${message} ${JSON.stringify(fields ?? {})}`);
  const comment: CommentInfo = {
    body,
    author: login,
    authorIsBot: false,
    edited: false,
    ...options.comment,
  };
  const store = drizzleDashboardStore(db, { live: options.shadow !== true });
  const deps: ConversationDeps = {
    github: async () => ({
      slug: async () => "moose",
      comment: async () => comment,
      review: async () => comment,
      pull: async () => ({
        headSha: HEAD,
        baseSha: "b".repeat(40),
        baseRef: options.baseRef ?? "main",
        defaultBranch: "main",
        author: options.prAuthor ?? "dev",
        open: true,
        headRepo: "someone/fork",
      }),
      trustedBots: async () => ["agent[bot]"],
      branchTip: async () => MAIN_TIP,
      declineBlockingBy: async (_repo, sha) => {
        asked.push(`list@${sha}`);
        if (options.blockingBy === "unreadable") throw new Error("GitHub answered 502");
        return sha === MAIN_TIP ? (options.blockingBy ?? []) : ["dev"];
      },
      files: async () => [],
      permission: async () => "none",
      permissionOrThrow: async (repo, who) => {
        asked.push(`permission ${repo} ${who}`);
        if (options.permissionFails === true) throw new Error("GitHub answered 502");
        return options.permissions?.[who] ?? (who === "stranger" ? "read" : "write");
      },
      orgRole: async () => "none",
      react: async (_kind, _repo, _id, content) => void reactions.push(content),
      reply: async (_kind, _repo, _number, _id, text) => void replies.push(text),
    }),
    store: drizzleConversationStore(db),
    answers: {
      store: {
        ...store,
        declineFinding: async (...args) => {
          await options.meanwhile?.();
          return store.declineFinding(...args);
        },
      },
      log,
      now: () => new Date(),
      ...(options.multiTenant === undefined ? {} : { multiTenant: options.multiTenant }),
    },
    learnings: memoryLearningStore(),
    queue: { send: async (job) => void queued.push(job) },
    commandAliases: ["lgtmoose"],
    shadow: options.shadow ?? false,
    log,
  };
  const result = await handleConversation(deps, {
    kind: options.kind ?? "comment",
    deliveryId: "d-1",
    installationId: 1,
    repo: "acme/web",
    prNumber: 4,
    actor: login,
    // One comment is answered once, so each has its own ID.
    commentId: (nextComment += 1),
    ...(options.kind === "review" ? { reviewId: 9 } : {}),
    receivedAt: "2026-12-24T00:00:00.000Z",
    eventAt: "2026-12-24T00:00:00.000Z",
  });
  return { reply: replies.join("\n"), reactions, asked, queued, logs, result };
}
let nextComment = 100;

async function statuses(): Promise<Record<string, string>> {
  const rows = await db.select().from(findings);
  return Object.fromEntries(rows.map((row) => [row.fingerprint, row.status]));
}
const checkout = async () => (await statuses())["verify:checkout"];

const DECLINE = "@lgtmoose decline checkout The test shop has no stock";

describe("decline: who may", () => {
  beforeEach(() => verifyRun({ checkout: "fail" }));

  it("lets someone with write access other than the author decline a blocking finding", async () => {
    const f = await say("maint", DECLINE);
    expect(f.reply).toContain("Declined `checkout`.");
    expect(f.reactions).toEqual(["+1"]);
    expect(f.asked).toEqual(["permission acme/web maint"]);
    expect(await checkout()).toBe("declined");
    // As a dashboard decline is recorded: by whom, why, and for outcome learning to read.
    const events = await db.select().from(findingEvents).where(eq(findingEvents.type, "declined"));
    expect(events).toMatchObject([
      {
        actor: "human",
        actorLogin: "maint",
        reason: "The test shop has no stock",
        learnPending: true,
      },
    ]);
    expect(await drizzleFindingStore(db).openVerifyBlocking?.(pullId)).toBe(0);
  });

  it("refuses anyone without write access, the PR's author and a fork's author included", async () => {
    for (const permission of ["triage", "read", "none"] as const) {
      const f = await say("stranger", DECLINE, { permissions: { stranger: permission } });
      expect(f.reply).toContain("Not declined: needs write access on acme/web.");
      expect(f.reactions).toEqual(["confused"]);
    }
    const author = await say("dev", DECLINE, {
      permissions: { dev: "read" },
      blockingBy: ["dev"],
    });
    expect(author.reply).toContain("needs write access");
    expect(await checkout()).toBe("open");
  });

  it("refuses, and says so, when GitHub can't say what they may do", async () => {
    const f = await say("maint", DECLINE, { permissionFails: true });
    expect(f.reply).toContain("Not declined: GitHub couldn't say whether you have write access");
    expect(await checkout()).toBe("open");
  });

  it("holds the PR's author to decline.blocking_by, read at the default branch's tip", async () => {
    const unlisted = await say("Dev", DECLINE);
    expect(unlisted.reply).toContain("can't be declined by the pull request's author");
    expect(unlisted.reply).toContain("`decline.blocking_by`");
    expect(unlisted.asked).toContain(`list@${MAIN_TIP}`);
    const otherBase = await say("dev", DECLINE, { blockingBy: ["dev"], baseRef: "dev-branch" });
    expect(otherBase.reply).toContain("only applies to pull requests based on the default branch");
    const unread = await say("dev", DECLINE, { blockingBy: "unreadable" });
    expect(unread.reply).toContain("try again");
    expect(await checkout()).toBe("open");
    const listed = await say("dev", DECLINE, { blockingBy: ["dev"] });
    expect(listed.reply).toContain("Declined `checkout`.");
    expect(await checkout()).toBe("declined");
  });

  it("goes by the author GitHub names now, not the login the row was saved with", async () => {
    const f = await say("dev-renamed", DECLINE, { prAuthor: "dev-renamed" });
    expect(f.reply).toContain("can't be declined by the pull request's author");
    expect(await checkout()).toBe("open");
  });

  it("never lets the author decline a protected one, whatever the list says", async () => {
    await db.update(findings).set({ ruleCategory: "authz" });
    const f = await say("dev", DECLINE, { blockingBy: ["dev"] });
    expect(f.reply).toContain("a protected finding can't be declined by the pull request's author");
    expect(await checkout()).toBe("open");
  });

  it("lets the author with write access decline one that doesn't block, as the dashboard does", async () => {
    await db.update(findings).set({ severity: "should_fix" });
    expect((await say("dev", DECLINE)).reply).toContain("Declined `checkout`.");
  });

  it("ignores bots, a trusted one too, and a deleted user", async () => {
    for (const login of ["agent[bot]", "ghost"]) {
      const f = await say(login, DECLINE, { comment: { authorIsBot: true } });
      expect(f.result.action).toBe("ignored");
      expect(f.reply).toBe("");
    }
    expect(await checkout()).toBe("open");
  });

  it("refuses an edited comment: GitHub doesn't say who edited it", async () => {
    const f = await say("maint", DECLINE, { comment: { edited: true } });
    expect(f.reply).toContain("the comment was edited");
    expect(await checkout()).toBe("open");
  });

  it("works only in a comment on the PR", async () => {
    for (const kind of ["review_comment", "review"] as const) {
      const f = await say("maint", DECLINE, { kind });
      expect(f.reply).toContain("in a comment on the pull request");
      expect(f.reply).toContain("`@moose ignore`");
    }
    expect(await checkout()).toBe("open");
  });

  it("declines in shadow mode and posts nothing", async () => {
    const f = await say("maint", DECLINE, { shadow: true });
    expect(f.reply).toBe("");
    expect(f.reactions).toEqual([]);
    expect(f.logs.join("\n")).toContain("Declined `checkout`.");
    expect(await checkout()).toBe("declined");
  });
});

describe("decline: which finding", () => {
  it("refuses an unknown ID, another PR's, and a review finding's ID", async () => {
    await addPull(5);
    await verifyRun({ elsewhere: "fail" }, { number: 5 });
    const [review] = await db
      .insert(findings)
      .values({
        pullRequestId: pullId,
        fingerprint: "self-1",
        ruleCategory: "correctness",
        severity: "blocking",
        title: "A bug",
        body: "Body.",
        raisedAtSha: HEAD,
        // Never set on a review's: the lookup goes by source all the same.
        scenarioId: "self-scenario",
      })
      .returning({ id: findings.id });
    for (const id of ["elsewhere", "self-scenario"]) {
      const f = await say("maint", `@lgtmoose decline ${id} not a bug`);
      expect(f.reply).toContain(`has the scenario ID \`${id}\``);
      expect(f.reply).toContain("To decline a review finding, reply in its thread");
    }
    const f = await say("maint", `@lgtmoose decline ${review?.id ?? ""} not a bug`);
    expect(f.reply).toContain("no verify finding on this pull request");
    expect(f.reply).toContain("To decline a review finding, reply in its thread");
    expect(Object.values(await statuses())).toEqual(["open", "open"]);
  });

  it("asks for the app when two have the ID, and declines only the one named", async () => {
    await verifyRun({ checkout: "fail" }, { app: "web" });
    // Alone, it needs no app.
    await verifyRun({ search: "fail" }, { app: "web" });
    expect((await say("maint", "@lgtmoose decline search flaky")).reply).toContain("Declined");
    await verifyRun({ checkout: "fail" }, { app: "api" });
    // The other app's being closed already doesn't make the bare ID mean this one.
    await verifyRun({ checkout: "pass" }, { app: "api" });
    const both = await say("maint", DECLINE);
    expect(both.reply).toContain("more than one app");
    expect(both.reply).toContain("`@moose decline <app>/checkout <reason>`");
    expect(both.reply).toContain("`lgtmoose findings ack`");
    // With several tenants, `ack` needs the organization (NIC-2509).
    expect((await say("maint", DECLINE, { multiTenant: true })).reply).toContain(
      "`lgtmoose findings ack --org acme`",
    );
    expect((await say("maint", "@lgtmoose decline admin/checkout flaky")).reply).toContain(
      "has the scenario ID `admin/checkout`",
    );
    expect((await statuses())["verify:web:checkout"]).toBe("open");
    expect((await say("maint", "@lgtmoose decline web/checkout flaky")).reply).toContain(
      "Declined `web/checkout`.",
    );
    expect(await statuses()).toMatchObject({
      "verify:web:checkout": "declined",
      "verify:api:checkout": "fixed",
    });
  });

  it("says one is closed already, and changes nothing", async () => {
    await verifyRun({ checkout: "fail" });
    await say("maint", DECLINE);
    expect((await say("lead", DECLINE)).reply).toContain("`checkout` is already declined.");
    await verifyRun({ search: "fail" });
    await verifyRun({ search: "pass" });
    expect((await say("maint", "@lgtmoose decline search flaky")).reply).toContain(
      "`search` is already fixed.",
    );
    const events = await db.select().from(findingEvents).where(eq(findingEvents.type, "declined"));
    expect(events).toHaveLength(1);
  });
});

describe("decline: the reason", () => {
  beforeEach(() => verifyRun({ checkout: "fail" }));

  it("needs one, of at most 2,000 characters", async () => {
    expect((await say("maint", "@lgtmoose decline checkout")).reply).toContain(
      "say why: `@moose decline checkout <reason>`",
    );
    for (const length of [2_001, 60_000]) {
      const f = await say("maint", `@lgtmoose decline checkout ${"x".repeat(length)}`);
      expect(f.reply).toContain("the reason must be 1 to 2,000 characters");
    }
    expect(await checkout()).toBe("open");
  });

  it("keeps it redacted, and never repeats or logs it", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const f = await say("maint", `@lgtmoose decline checkout cc @team ${token} <img src=x>`);
    expect(f.reply).toContain("Declined");
    for (const text of [f.reply, ...f.logs]) {
      expect(text).not.toContain("@team");
      expect(text).not.toContain(token);
    }
    const [event] = await db.select().from(findingEvents).where(eq(findingEvents.type, "declined"));
    expect(event?.reason).toContain("cc @team");
    expect(event?.reason).not.toContain(token);
  });
});

describe("decline: later runs and the decision", () => {
  it("stays declined when a later run fails or passes the scenario", async () => {
    await verifyRun({ checkout: "fail" });
    await say("maint", DECLINE);
    await verifyRun({ checkout: "fail" });
    expect(await checkout()).toBe("declined");
    expect(await drizzleFindingStore(db).openVerifyBlocking?.(pullId)).toBe(0);
    await verifyRun({ checkout: "pass" });
    expect(await checkout()).toBe("declined");
  });

  it("refuses the author when a run makes it blocking while they decline", async () => {
    await verifyRun({ checkout: "fail" }, { blocking: false });
    // The checks read should_fix; the run then raised it as blocking.
    const f = await say("dev", DECLINE, {
      meanwhile: () => verifyRun({ checkout: "fail" }, { blocking: true }),
    });
    expect(f.reply).toContain("can't decline a blocking");
    expect(await checkout()).toBe("open");
  });

  it("asks for no decision, as a dashboard decline doesn't, and says how to get one", async () => {
    await verifyRun({ checkout: "fail" });
    const f = await say("maint", DECLINE);
    expect(f.queued).toEqual([]);
    expect(f.reply).toContain("stays as it is until the next review: `@moose full review`");
  });
});

describe("decline: what GitHub says", () => {
  const github = (reply: () => Response) =>
    githubConversation(
      new GitHubClient({
        token: async () => "t",
        fetch: async () => reply(),
      }),
      async () => "moose",
      () => undefined,
    );

  it("counts a comment as edited unless its two times show it wasn't", async () => {
    const edited = async (
      times: Record<string, string>,
      kind: "comment" | "review_comment" = "comment",
    ) =>
      (
        await github(() =>
          Response.json({ id: 1, body: "x", user: { login: "maint" }, ...times }),
        ).comment(kind, "acme/web", 1)
      )?.edited;
    const at = "2026-12-24T00:00:00Z";
    expect(await edited({ created_at: at, updated_at: at })).toBe(false);
    expect(await edited({ created_at: at, updated_at: "2026-12-24T00:00:09Z" })).toBe(true);
    expect(await edited({ created_at: at })).toBe(true);
    expect(await edited({})).toBe(true);
    expect(await edited({ created_at: at, updated_at: "2026-12-24T00:00:01Z" })).toBe(true);
    // GitHub moves a review comment's `updated_at` a second or so as it posts it (NIC-2278).
    const inThread = (updated_at: string) =>
      edited({ created_at: at, updated_at }, "review_comment");
    expect(await inThread(at)).toBe(false);
    expect(await inThread("2026-12-24T00:00:02Z")).toBe(false);
    expect(await inThread("2026-12-24T00:00:03Z")).toBe(true);
    expect(await inThread("not a time")).toBe(true);
    expect(await edited({ created_at: at }, "review_comment")).toBe(true);
  });

  it("counts a reply sent with a pending review as edited only by a change after it (NIC-2278)", async () => {
    const ask = async (
      times: { created_at: string; updated_at: string },
      review: () => Response = () =>
        Response.json({ user: { login: "dev" }, submitted_at: "2026-12-24T00:10:00Z" }),
    ) => {
      const reads: string[] = [];
      const client = new GitHubClient({
        token: async () => "t",
        fetch: async (input) => {
          const { pathname } = new URL(input instanceof Request ? input.url : input);
          reads.push(pathname);
          return pathname.endsWith("/pulls/7/reviews/9")
            ? review()
            : Response.json({
                id: 1,
                body: "x",
                user: { login: "dev" },
                pull_request_review_id: 9,
                ...times,
              });
        },
      });
      const comment = await githubConversation(
        client,
        async () => "moose",
        () => undefined,
      ).comment("review_comment", "acme/web", 1, 7);
      return { edited: comment?.edited, reads: reads.length };
    };
    const created_at = "2026-12-24T00:00:00Z";
    const submitted = { created_at, updated_at: "2026-12-24T00:10:00Z" };
    expect(await ask(submitted)).toEqual({ edited: false, reads: 2 });
    // Changed after the review was submitted.
    expect(await ask({ created_at, updated_at: "2026-12-24T00:10:03Z" })).toEqual({
      edited: true,
      reads: 2,
    });
    // One that doesn't look edited costs no second read.
    expect(await ask({ created_at, updated_at: "2026-12-24T00:00:01Z" })).toEqual({
      edited: false,
      reads: 1,
    });
    // A review that's gone, or gives no time, can't show it unedited. A failed read is retried.
    const failing = (status: number) => () => Response.json({ message: "no" }, { status });
    expect((await ask(submitted, failing(404))).edited).toBe(true);
    expect((await ask(submitted, () => Response.json({ user: null }))).edited).toBe(true);
    await expect(ask(submitted, failing(502))).rejects.toThrow();
  });

  it("throws when the permission can't be read, and has none for a login it doesn't know", async () => {
    const answer = (status: number) =>
      github(() => Response.json({ message: "no" }, { status })).permissionOrThrow(
        "acme/web",
        "maint",
      );
    await expect(answer(403)).rejects.toThrow();
    expect(await answer(404)).toBe("none");
  });
});
