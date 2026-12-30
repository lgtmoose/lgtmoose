import type { Judgement } from "@lgtmoose/core";
import { GitHubError } from "@lgtmoose/poster";
import { THREAD_NOT_RESOLVED } from "@lgtmoose/summary";
import { describe, expect, it } from "vitest";
import {
  confirmFixes,
  replyWritesSchema,
  settleReplies,
  writeReplies,
  type JudgedReply,
  type ReplyWrites,
  type SettleDeps,
} from "./judged-replies.js";
import { JUDGE_REPLY_MARKER } from "./replies.js";
import { GraphQlError } from "./threads.js";

const reply = (overrides: Partial<JudgedReply> = {}): JudgedReply => ({
  index: 3,
  replyId: "r1",
  findingId: "f1",
  commentId: 501,
  author: "dev",
  fileChanged: true,
  ...overrides,
});

function settleDeps(judgements: Record<number, Judgement | undefined>) {
  const closed: { id: string; status: string }[] = [];
  const deps: SettleDeps = {
    judgement: async (index) => judgements[index],
    findings: [
      {
        id: "f1",
        severity: "should_fix",
        ruleCategory: "bug",
        path: "a.ts",
        status: "open",
        fingerprint: "p1",
        githubCommentId: 100,
      },
      {
        id: "f2",
        severity: "blocking",
        ruleCategory: "bug",
        path: "b.ts",
        status: "open",
        fingerprint: "p2",
        githubCommentId: 200,
      },
    ],
    threadId: (root) => `thread-${root}`,
    prAuthor: "dev",
    permission: async () => "write",
    close: async (id, status) => {
      closed.push({ id, status });
      return true;
    },
    disputesAnswered: async () => new Set(),
    log: () => {},
  };
  return { deps, closed };
}

describe("settleReplies", () => {
  it("closes what the policy allows, holds fixes for the review, and lists the writes", async () => {
    const { deps, closed } = settleDeps({
      3: { kind: "fixed", fixed_at_head: true },
      4: { kind: "declined" },
      5: { kind: "question", text: "Because it retries." },
    });
    const { writes, fixes } = await settleReplies(
      [
        reply(),
        // The PR's author can't decline a blocking finding: held, with one reply.
        reply({ index: 4, replyId: "r2", findingId: "f2", commentId: 502 }),
        reply({ index: 5, replyId: "r3", findingId: "f1", commentId: 503 }),
        // Its finding isn't open any more.
        reply({ index: 6, replyId: "r4", findingId: "gone", commentId: 504 }),
      ],
      deps,
    );
    // The fix isn't closed yet: the run's review decides (`confirmFixes`).
    expect(closed).toEqual([]);
    expect(fixes).toEqual([
      {
        findingId: "f1",
        fingerprint: "p1",
        path: "a.ts",
        commentId: 501,
        author: "dev",
        threadRootId: 100,
        threadId: "thread-100",
      },
    ]);
    expect(writes.closed).toBe(0);
    expect(writes.skipped).toEqual(["r4"]);
    expect(writes.judged).toEqual(["r1", "r2", "r3"]);
    expect(writes.writes).toMatchObject([
      { findingId: "f2", threadRootId: 200, replyEvent: "replied" },
      { findingId: "f1", threadRootId: 100, replyEvent: "replied" },
    ]);
    expect(writes.writes[0]?.threadId).toBeUndefined();
    // NIC-1202: the held decline is the blocking finding's reason it can't close yet.
    expect(writes.authorDeclined).toEqual([{ findingId: "f2", detail: "blocking" }]);
    expect(replyWritesSchema.parse(JSON.parse(JSON.stringify(writes)))).toEqual(writes);
  });

  it("lists the findings it rejected, and offers `remember` on a plain decline (NIC-1081)", async () => {
    const { deps } = settleDeps({ 3: { kind: "declined" } });
    const { writes } = await settleReplies([reply()], { ...deps, slug: "lgtmoose" });
    expect(writes.rejected).toEqual([{ findingId: "f1", commentId: 501 }]);
    expect(writes.writes).toMatchObject([
      { findingId: "f1", threadRootId: 100, threadId: "thread-100", replyEvent: "replied" },
    ]);
    expect(writes.writes[0]?.reply).toContain("`@lgtmoose remember`");
    expect(replyWritesSchema.parse(JSON.parse(JSON.stringify(writes)))).toEqual(writes);
  });

  it("counts a failed judge as an attempt and writes nothing for it", async () => {
    const { deps, closed } = settleDeps({});
    const { writes } = await settleReplies([reply()], deps);
    expect(writes).toMatchObject({ failed: ["r1"], judged: [], writes: [], closed: 0 });
    expect(closed).toEqual([]);
  });
});

describe("confirmFixes", () => {
  const fix = (findingId: string, fingerprint: string, path: string) => ({
    findingId,
    fingerprint,
    path,
    commentId: 501,
    author: "dev",
    threadRootId: 100,
    threadId: `thread-${findingId}`,
  });
  const empty = () => ({
    version: 1 as const,
    judged: [],
    failed: [],
    skipped: [],
    writes: [],
    closed: 0,
  });

  it("closes a fix only when the run reviewed its file and didn't raise it again", async () => {
    const closed: string[] = [];
    const writes = empty();
    const ids = await confirmFixes(
      [fix("ok", "p1", "a.ts"), fix("again", "p2", "a.ts"), fix("unread", "p3", "b.ts")],
      { reraised: ["p2"], reviewedNow: ["a.ts"] },
      writes,
      async (id) => {
        closed.push(id);
        return true;
      },
    );
    expect(ids).toEqual(["ok"]);
    expect(closed).toEqual(["ok"]);
    expect(writes.closed).toBe(1);
    // What outcome learning reinforces (NIC-1081): only the fix that held up.
    expect((writes as ReplyWrites).fixed).toEqual([{ findingId: "ok", commentId: 501 }]);
    expect(writes.writes).toMatchObject([
      { findingId: "ok", threadId: "thread-ok" },
      { findingId: "again", reply: expect.stringContaining("found this again") },
      { findingId: "unread", reply: expect.stringContaining("wasn't reviewed again") },
    ]);
  });
});

describe("writeReplies", () => {
  it("resolves, replies with our marker, records the reply and marks the replies", async () => {
    const calls: string[] = [];
    const marked: Record<string, string[]> = {};
    const { replied } = await writeReplies(
      {
        version: 1,
        judged: ["r1"],
        failed: ["r2"],
        skipped: ["r3"],
        closed: 1,
        writes: [
          { findingId: "f1", threadId: "t1", threadRootId: 100, commentId: 501, author: "dev" },
          {
            findingId: "f2",
            threadRootId: 200,
            reply: "Still here.",
            replyEvent: "dispute_answered",
            commentId: 502,
            author: "dev",
            learning: "We allow this in scripts.",
          },
        ],
      },
      {
        reply: async (root, body) => {
          calls.push(`reply ${root}`);
          expect(body).toContain(JUDGE_REPLY_MARKER);
        },
        resolveThread: async (id) => {
          calls.push(`resolve ${id}`);
          throw new Error("GraphQL down");
        },
        threadResolved: () => false,
        resolveRefused: () => {},
        recordReply: async (id, type) => {
          calls.push(`record ${id} ${type}`);
        },
        proposeLearning: async (write) => {
          calls.push(`learn ${write.learning}`);
        },
        replies: {
          finish: async (ids, status) => {
            marked[status] = [...ids];
          },
          failed: async (ids) => {
            marked.failed = [...ids];
          },
        },
        runId: "run-1",
        log: () => {},
      },
    );
    expect(replied).toBe(1);
    expect(calls).toEqual([
      "resolve t1",
      "reply 200",
      "record f2 dispute_answered",
      "learn We allow this in scripts.",
    ]);
    expect(marked).toEqual({ judged: ["r1"], skipped: ["r3"], failed: ["r2"] });
  });

  it("marks the replies with the run, so the store leaves those another run holds (NIC-1210)", async () => {
    const marked: { what: string; ids: readonly string[]; runId: string | undefined }[] = [];
    await writeReplies(
      { version: 1, judged: ["r1"], failed: ["r2"], skipped: ["r3"], closed: 0, writes: [] },
      {
        reply: async () => {},
        resolveThread: async () => {},
        threadResolved: () => false,
        resolveRefused: () => {},
        recordReply: async () => {},
        replies: {
          finish: async (ids, status, runId) => {
            marked.push({ what: status, ids, runId });
          },
          failed: async (ids, runId) => {
            marked.push({ what: "failed", ids, runId });
          },
        },
        runId: "run-1",
        log: () => {},
      },
    );
    expect(marked).toEqual([
      { what: "judged", ids: ["r1"], runId: "run-1" },
      { what: "skipped", ids: ["r3"], runId: "run-1" },
      { what: "failed", ids: ["r2"], runId: "run-1" },
    ]);
  });

  it("checks each write right before it, and skips one another run took (NIC-1210)", async () => {
    const calls: string[] = [];
    await writeReplies(
      {
        version: 1,
        judged: [],
        failed: [],
        skipped: [],
        closed: 1,
        writes: [
          { findingId: "f1", threadId: "t1", threadRootId: 100, commentId: 501, author: "dev" },
          { findingId: "f2", threadRootId: 200, reply: "Ours.", commentId: 502, author: "dev" },
        ],
      },
      {
        reply: async (root) => {
          calls.push(`reply ${root}`);
        },
        resolveThread: async (id) => {
          calls.push(`resolve ${id}`);
        },
        threadResolved: () => false,
        resolveRefused: () => {},
        recordReply: async (id) => {
          calls.push(`record ${id}`);
        },
        replies: {
          finish: async () => {},
          failed: async () => {},
          stillHeld: async (runId, commentIds) => {
            calls.push(`check ${runId} ${commentIds.join(",")}`);
            return new Set(commentIds.filter((id) => id !== 501));
          },
        },
        runId: "run-1",
        log: () => {},
      },
    );
    expect(calls).toEqual(["check run-1 501", "check run-1 502", "reply 200", "record f2"]);
  });

  describe("when GitHub won't let the App resolve a thread (NIC-2654)", () => {
    /** Writes one closed finding whose resolve fails with `error`, and one with a reply too. */
    async function writeTwo(error: Error, options: { resolved?: boolean; locked?: boolean } = {}) {
      const bodies: string[] = [];
      const logs: string[] = [];
      let refused = 0;
      let judged: readonly string[] = [];
      const write = { threadRootId: 100, commentId: 501, author: "dev" };
      await writeReplies(
        {
          version: 1,
          judged: ["r1", "r2"],
          failed: [],
          skipped: [],
          closed: 2,
          writes: [
            { ...write, findingId: "f1", threadId: "t1" },
            { ...write, findingId: "f2", threadId: "t2", reply: "Say `remember`." },
          ],
        },
        {
          reply: async (_root, body) => {
            if (options.locked === true && !body.startsWith("Say")) throw new Error("locked");
            bodies.push(body);
          },
          resolveThread: async () => {
            throw error;
          },
          threadResolved: () => options.resolved === true,
          resolveRefused: () => {
            refused += 1;
          },
          recordReply: async () => {},
          replies: {
            finish: async (ids, status) => {
              if (status === "judged") judged = ids;
            },
            failed: async () => {},
          },
          runId: "run-1",
          log: (message) => logs.push(message),
        },
      );
      return { bodies, logs, refused, judged };
    }
    const refusal = new GraphQlError([{ message: "Resource not accessible by integration" }]);
    const asked = `${THREAD_NOT_RESOLVED}\n\n${JUDGE_REPLY_MARKER}`;

    it("asks a person to, in its reply or in one of its own", async () => {
      const { bodies, logs, refused } = await writeTwo(refusal);
      expect(bodies).toEqual([
        `Say \`remember\`.\n\n${asked}`,
        `This no longer counts against this pull request.\n\n${asked}`,
      ]);
      expect(refused).toBe(2);
      expect(logs).toEqual([]);
    });

    it("says nothing for a thread that's resolved already, or a resolve that failed otherwise", async () => {
      const plain = [`Say \`remember\`.\n\n${JUDGE_REPLY_MARKER}`];
      expect((await writeTwo(refusal, { resolved: true })).bodies).toEqual(plain);
      const other = await writeTwo(new Error("GraphQL down"));
      expect(other.bodies).toEqual(plain);
      expect(other.refused).toBe(0);
      expect(other.logs).toEqual(["review thread not resolved", "review thread not resolved"]);
    });

    it("asks once when another reply fails and the step runs again", async () => {
      const events: string[] = [];
      let down = true;
      const write = { commentId: 501, author: "dev" };
      const attempt = () =>
        writeReplies(
          {
            version: 1,
            judged: ["r1", "r2"],
            failed: ["r3"],
            skipped: [],
            closed: 1,
            writes: [
              { ...write, findingId: "f1", threadRootId: 100, threadId: "t1" },
              { ...write, findingId: "f2", threadRootId: 200, reply: "Still here." },
            ],
          },
          {
            reply: async (root) => {
              if (root === 200 && down) {
                down = false;
                throw new GitHubError(502, "Bad Gateway", "POST", "/replies");
              }
              events.push(`reply ${root}`);
            },
            resolveThread: async () => {
              throw refusal;
            },
            threadResolved: () => false,
            resolveRefused: () => {},
            recordReply: async () => {},
            replies: {
              finish: async (_ids, status) => {
                events.push(status);
              },
              failed: async () => {
                events.push("failed");
              },
            },
            runId: "run-1",
            log: () => {},
          },
        );
      await expect(attempt()).rejects.toThrow("Bad Gateway");
      await attempt();
      // The note goes out last, once nothing is left that could run the step again.
      expect(events).toEqual(["reply 200", "judged", "skipped", "failed", "reply 100"]);
    });

    it("goes on when a reply of its own can't be written", async () => {
      const { bodies, logs, judged } = await writeTwo(refusal, { locked: true });
      expect(bodies).toHaveLength(1);
      expect(logs).toEqual(["not said that the thread is left to resolve"]);
      expect(judged).toEqual(["r1", "r2"]);
    });
  });
});
