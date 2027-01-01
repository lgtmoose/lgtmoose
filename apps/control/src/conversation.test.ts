import { ConfigError } from "@lgtmoose/config";
import type { CheckRerunJob, FindingBlocker, ReviewJob } from "@lgtmoose/core";
import { memoryLearningStore, type OrgRole, type Permission } from "@lgtmoose/learnings";
import { describe, expect, it, vi } from "vitest";
import {
  handleCheckRerun,
  handleConversation,
  REPLY_MARKER,
  unlinkedThreadReply,
  type CommentInfo,
  type ConversationDeps,
  type PullInfo,
  type StoredFinding,
} from "./conversation.js";
import { memoryNamedCheckStore } from "./named-checks.js";
import { GitHubClient, type ListedReviewComment } from "@lgtmoose/poster";
import { githubConversation } from "./conversation-aws.js";

const HEAD = "c".repeat(40);
/** Where the fake resolves the default branch, `main`, as a branch (NIC-1203). */
const MAIN_TIP = "d".repeat(40);

function job(overrides: Partial<ReviewJob> = {}): ReviewJob {
  return {
    kind: "comment",
    deliveryId: "d-1",
    installationId: 7,
    repo: "acme/shop",
    prNumber: 12,
    actor: "dev",
    commentId: 500,
    receivedAt: "2026-11-15T00:00:00.000Z",
    eventAt: "2026-11-15T00:00:00.000Z",
    ...overrides,
  };
}

function finding(overrides: Partial<StoredFinding> = {}): StoredFinding {
  return {
    id: "f-1",
    severity: "should_fix",
    ruleCategory: "correctness",
    title: "Off by one @team [link](https://x)",
    body: "The loop skips the last item.",
    path: "src/a.ts",
    line: 10,
    status: "open",
    raisedAtSha: HEAD,
    ...overrides,
  };
}

/** `decline` has its own tests, with the dashboard's store (verify-decline.test.ts). */
const noAnswers: ConversationDeps["answers"] = {
  store: {
    answerTarget: async () => undefined,
    claimFix: async () => false,
    declineFinding: async () => false,
  },
  log: () => undefined,
  now: () => new Date(),
};

/** Fake GitHub and stores; `permissions` and `orgRoles` by login. */
function fakeDeps(
  comment: CommentInfo,
  options: {
    permissions?: Record<string, Permission>;
    /** Per repository (`owner/name`), then by login; overrides `permissions` there. */
    repoPermissions?: Record<string, Record<string, Permission>>;
    orgRoles?: Record<string, OrgRole>;
    pullAuthor?: string;
    open?: boolean;
    findings?: Map<number, StoredFinding>;
    reviewed?: boolean;
    /** The PR's last reviewed head; the head itself when it's `reviewed`, left out. */
    lastReviewed?: string;
    /** What `pendingFixClaims` answers; left out, the store has no such method. */
    pendingFixClaims?: boolean;
    /** What `decisionStale` answers; left out, the store has no such method. */
    decisionStale?: boolean;
    /** The reviewed base (`reviewedBase`), and the merge base each base gives; left out, no method. */
    bases?: { reviewed?: string; mergeBases?: Record<string, string> };
    draft?: boolean;
    labels?: string[];
    shadow?: boolean;
    /** The submitted review is gone (its fetch 404s). */
    reviewGone?: boolean;
    /** The repo config's `review.trusted_bots`; left out, the fake can't read it. */
    trustedBots?: string[];
    /**
     * `decline.blocking_by` by ref (a branch or commit): the fake reads it only at the ref asked
     * for, so a list at the PR's base or head commit and not the default branch reads as nobody.
     */
    declineBlockingBy?: Record<string, string[]> | "unreadable" | "invalid";
    /** The PR's base branch; `main`, the default branch, when left out. */
    baseRef?: string;
    /** The App's slug; `lgtmoose` when left out. */
    slug?: string;
    /** Named checks at the PR's base (NIC-1241). Left out, the fake can't read them. */
    checks?: { name: string; instruction: string; mode: "off" | "warning" | "error" }[];
    /** `verify_plan.enabled` at the base (NIC-1284); left out, the fake can't read it. */
    verifyPlan?: boolean | "invalid";
    /**
     * Stored verification plans by key (NIC-1284); `"unreadable"` throws. Left out, there's no
     * reader; with `verifyPlan` set, an empty store.
     */
    storedPlans?: Record<string, string> | "unreadable";
  } = {},
) {
  const reviewsRead: number[] = [];
  const reactions: string[] = [];
  const replies: { kind: string; commentId: number; body: string }[] = [];
  const queued: ReviewJob[] = [];
  const paused = new Map<string, string | undefined>();
  const declined: string[] = [];
  const claims: string[] = [];
  const heldDeclines: { id: string; blocker: FindingBlocker; headSha: string }[] = [];
  const logs: { message: string; fields?: Record<string, unknown> }[] = [];
  const learnings = memoryLearningStore();
  const asked: string[] = [];
  const findings = options.findings ?? new Map<number, StoredFinding>();
  const deps: ConversationDeps = {
    async github() {
      return {
        slug: async () => options.slug ?? "lgtmoose",
        comment: async () => comment,
        review: async (_repo, _number, reviewId) => {
          reviewsRead.push(reviewId);
          return options.reviewGone === true ? undefined : comment;
        },
        pull: async () => ({
          headSha: HEAD,
          baseSha: "b".repeat(40),
          baseRef: options.baseRef ?? "main",
          defaultBranch: "main",
          author: options.pullAuthor ?? "author",
          open: options.open ?? true,
          ...(options.draft === undefined ? {} : { draft: options.draft }),
          ...(options.labels === undefined ? {} : { labels: options.labels }),
        }),
        ...(options.bases === undefined
          ? {}
          : {
              mergeBase: async (_repo: string, base: string) => {
                const found = options.bases?.mergeBases?.[base];
                if (found === undefined) throw new Error("404");
                return found;
              },
            }),
        ...(options.trustedBots === undefined
          ? {}
          : {
              trustedBots: async (_repo: string, baseSha: string) => {
                asked.push(`config@${baseSha}`);
                return options.trustedBots ?? [];
              },
            }),
        ...(options.declineBlockingBy === undefined
          ? {}
          : {
              // Branches resolve as branches only: `main` to MAIN_TIP, whatever a tag says.
              branchTip: async (_repo: string, branch: string) => {
                asked.push(`tip@${branch}`);
                return branch === "main" ? MAIN_TIP : "f".repeat(40);
              },
              declineBlockingBy: async (_repo: string, ref: string) => {
                asked.push(`decline@${ref}`);
                const lists = options.declineBlockingBy;
                if (lists === "unreadable") throw new Error("GitHub answered 502");
                if (lists === "invalid") {
                  throw new ConfigError(".lgtmoose.yaml", [
                    {
                      path: "decline.blocking_by[0]",
                      message: "decline.blocking_by holds GitHub logins",
                    },
                  ]);
                }
                return lists?.[ref] ?? [];
              },
            }),
        ...(options.checks === undefined
          ? {}
          : {
              namedChecksAt: async (_repo: string, sha: string) => {
                asked.push(`checks@${sha}`);
                return options.checks ?? [];
              },
            }),
        ...(options.verifyPlan === undefined
          ? {}
          : {
              verifyPlanEnabled: async (_repo: string, baseSha: string) => {
                asked.push(`plan@${baseSha}`);
                if (options.verifyPlan === "invalid") {
                  throw new ConfigError(".lgtmoose.yaml", [
                    { path: "verify_plan.enabled", message: "must be true or false" },
                  ]);
                }
                return options.verifyPlan === true;
              },
            }),
        files: async () => [{ path: "src/a.ts" }, { path: "docs/b.md" }],
        permission: async (repo, login) => {
          asked.push(`${repo}:${login}`);
          return options.repoPermissions?.[repo]?.[login] ?? options.permissions?.[login] ?? "read";
        },
        permissionOrThrow: async (_repo, login) => options.permissions?.[login] ?? "read",
        orgRole: async (_org, login) => options.orgRoles?.[login] ?? "none",
        react: async (_kind, _repo, commentId, content) => {
          reactions.push(`${commentId}:${content}`);
        },
        reply: async (kind, _repo, _number, commentId, body) => {
          replies.push({ kind, commentId, body });
        },
      };
    },
    answers: noAnswers,
    store: {
      verifyFindings: async () => [],
      async setPaused(repo, number, by) {
        paused.set(`${repo}#${number}`, by);
      },
      reviewedHead: async () => options.reviewed ?? false,
      lastReviewedHead: async () =>
        options.lastReviewed ?? (options.reviewed === true ? HEAD : undefined),
      ...(options.bases === undefined
        ? {}
        : {
            reviewedBase: async () => {
              const baseSha = options.bases?.reviewed;
              return baseSha === undefined ? undefined : { baseSha };
            },
          }),
      ...(options.decisionStale === undefined
        ? {}
        : {
            decisionStale: async (
              _repo: string,
              _number: number,
              _sha: string,
              shadow: boolean,
            ) => {
              asked.push(`others${shadow ? " shadow" : ""}`);
              return options.decisionStale ?? false;
            },
          }),
      ...(options.pendingFixClaims === undefined
        ? {}
        : {
            pendingFixClaims: async (
              _repo: string,
              _number: number,
              headSha: string,
              shadow: boolean,
            ) => {
              asked.push(`claims@${headSha}${shadow ? " shadow" : ""}`);
              return options.pendingFixClaims ?? false;
            },
          }),
      findingByComment: async (_repo, _number, id) => findings.get(id),
      openFindings: async (_repo, _number, shadow) => {
        asked.push(`open findings${shadow ? " shadow" : ""}`);
        return [...findings.values()].filter(
          (row) => row.status === "open" || row.status === "outdated",
        );
      },
      findingsAt: async (_repo, _number, path, line) =>
        [...findings.values()].filter((row) => row.path === path && row.line === line),
      async decline(id) {
        const row = [...findings.values()].find((candidate) => candidate.id === id);
        if (row === undefined || (row.status !== "open" && row.status !== "outdated")) return false;
        row.status = "declined";
        declined.push(id);
        return true;
      },
      async claimFix(id, login, headSha) {
        claims.push(`${id} ${login} ${headSha}`);
        return true;
      },
      async heldDecline(id, blocker, headSha) {
        heldDeclines.push({ id, blocker, headSha });
      },
    },
    learnings,
    ...(options.storedPlans === undefined && options.verifyPlan === undefined
      ? {}
      : {
          storedPlan: async (key: string) => {
            asked.push(`stored:${key}`);
            const plans = options.storedPlans ?? {};
            if (plans === "unreadable") throw new Error("AccessDenied");
            return plans[key];
          },
        }),
    queue: {
      async send(queuedJob) {
        queued.push(queuedJob);
      },
    },
    shadow: options.shadow ?? false,
    log: (message, fields) => logs.push({ message, ...(fields ? { fields } : {}) }),
    now: () => new Date("2026-11-15T00:00:05.000Z"),
  };
  return {
    deps,
    reactions,
    replies,
    queued,
    paused,
    declined,
    heldDeclines,
    claims,
    learnings,
    logs,
    asked,
    reviewsRead,
  };
}

const from = (author: string, body: string, extra: Partial<CommentInfo> = {}): CommentInfo => ({
  body,
  author,
  authorIsBot: false,
  ...extra,
});

describe("handleConversation", () => {
  it("leaves a top-level comment without a command alone", async () => {
    const f = fakeDeps(from("dev", "Looks good, thanks @lgtmoose-fan"));
    expect(await handleConversation(f.deps, job())).toEqual({
      action: "deferred",
      reason: "not a reply on a review thread",
    });
    expect(f.reactions).toEqual([]);
  });

  describe("replies for the reply judge", () => {
    function withReplies(
      body: string,
      status: StoredFinding["status"] = "open",
      extra: Partial<CommentInfo> = {},
    ) {
      const comment = from("dev", body, {
        threadRootId: 100,
        createdAt: "2026-11-15T00:00:03.000Z",
        ...extra,
      });
      const f = fakeDeps(comment, { findings: new Map([[100, finding({ status })]]) });
      const added: { findingId: string; commentId: number; body: string }[] = [];
      const through: Date[] = [];
      f.deps.replies = {
        add: async (input) => {
          if (added.some((entry) => entry.commentId === input.commentId)) return false;
          added.push(input);
          return true;
        },
        recorded: async (commentId) => added.some((entry) => entry.commentId === commentId),
        take: async () => [],
        finish: async () => {},
        failed: async () => {},
      };
      f.deps.store.commentsThrough = async (_repo, _number, at) => {
        through.push(at);
      };
      return { ...f, comment, added, through };
    }
    const reviewReply = job({ kind: "review_comment", commentId: 501, githubRepoId: 4 });

    it("records a reply on one of our findings' threads and asks for a run", async () => {
      const f = withReplies("This is intended: we retry later.");
      expect(await handleConversation(f.deps, reviewReply)).toEqual({
        action: "reply",
        queued: true,
      });
      expect(f.added).toMatchObject([{ findingId: "f-1", commentId: 501 }]);
      expect(f.queued).toMatchObject([
        {
          kind: "pr_updated",
          requested: "replies",
          deliveryId: "replies-501",
          headSha: HEAD,
          commentId: 501,
          githubRepoId: 4,
        },
      ]);
      expect(f.through.map((at) => at.toISOString())).toEqual(["2026-11-15T00:00:03.000Z"]);
      // A redelivery is recorded once and asks once.
      expect(await handleConversation(f.deps, reviewReply)).toEqual({
        action: "reply",
        queued: false,
      });
      expect(f.queued).toHaveLength(1);
    });

    it("leaves thanks, closed findings and other threads alone", async () => {
      const thanks = withReplies("Thanks! 👍");
      expect(await handleConversation(thanks.deps, reviewReply)).toMatchObject({
        action: "ignored",
        reason: "nothing to judge",
      });
      const closed = withReplies("Why?", "declined");
      expect(await handleConversation(closed.deps, reviewReply)).toMatchObject({
        action: "ignored",
      });
      const other = withReplies("Why?");
      expect(
        await handleConversation(other.deps, job({ kind: "review_comment", commentId: 100 })),
      ).toMatchObject({ action: "deferred" });
      for (const f of [thanks, closed, other]) {
        expect(f.added).toEqual([]);
        expect(f.queued).toEqual([]);
      }
      // Handled all the same: the reconciler needn't send them again.
      expect(thanks.through).toHaveLength(1);
    });

    it("reads a reply with its pull request, to tell one sent with a review from an edit (NIC-2278)", async () => {
      const f = withReplies("This is intended.");
      const github = await f.deps.github(1);
      const comment = vi.fn(async () => f.comment);
      f.deps.github = async () => ({ ...github, comment });
      await handleConversation(f.deps, reviewReply);
      expect(comment).toHaveBeenCalledWith("review_comment", "acme/shop", 501, 12);
    });

    it("doesn't record an edited reply, and asks for a new one (NIC-2278)", async () => {
      const f = withReplies("This is intended: we retry later.", "open", { edited: true });
      expect(await handleConversation(f.deps, reviewReply)).toEqual({
        action: "ignored",
        reason: "the reply was edited",
      });
      expect(f.added).toEqual([]);
      expect(f.queued).toEqual([]);
      expect(f.replies).toHaveLength(1);
      expect(f.replies[0]?.body).toContain("Not acted on: the comment was edited");
      expect(f.replies[0]?.body).toContain("Post it as a new comment.");
      expect(f.replies[0]?.body).toContain(REPLY_MARKER);
      expect(f.through).toHaveLength(1);
      // Nothing to act on, so nothing to refuse.
      const thanks = withReplies("Thanks!", "open", { edited: true });
      const closed = withReplies("This is intended.", "declined", { edited: true });
      for (const quiet of [thanks, closed]) {
        await handleConversation(quiet.deps, reviewReply);
        expect(quiet.replies).toEqual([]);
      }
    });

    it("does nothing with a reply edited after it was recorded (NIC-2278)", async () => {
      const f = withReplies("This is intended: we retry later.");
      await handleConversation(f.deps, reviewReply);
      f.comment.edited = true;
      f.comment.body = "Fixed.";
      expect(await handleConversation(f.deps, reviewReply)).toEqual({
        action: "reply",
        queued: false,
      });
      expect(f.added).toMatchObject([{ body: "This is intended: we retry later." }]);
      expect(f.queued).toHaveLength(1);
      expect(f.replies).toEqual([]);
    });

    it("only logs the answer to an edited reply in shadow mode (NIC-2278)", async () => {
      const f = withReplies("This is intended.", "open", { edited: true });
      f.deps.shadow = true;
      await handleConversation(f.deps, reviewReply);
      expect(f.replies).toEqual([]);
      expect(f.added).toEqual([]);
      expect(f.logs.map((entry) => entry.message)).toContain(
        "shadow: edited reply's answer not posted",
      );
    });

    it("moves comments_through after a command too", async () => {
      const f = withReplies("@lgtmoose help");
      await handleConversation(f.deps, reviewReply);
      expect(f.through).toHaveLength(1);
      expect(f.added).toEqual([]);
    });
  });

  it("ignores bots and our own replies", async () => {
    const bot = fakeDeps(from("ci[bot]", "@lgtmoose review", { authorIsBot: true }));
    expect(await handleConversation(bot.deps, job())).toMatchObject({ action: "ignored" });
    const ours = fakeDeps(from("dev", `@lgtmoose help\n\n${REPLY_MARKER}`));
    expect(await handleConversation(ours.deps, job())).toMatchObject({ action: "ignored" });
  });

  describe("trusted bots (review.trusted_bots)", () => {
    const agent = (body = "Ready for review.\n@lgtmoose review") =>
      from("claude[bot]", body, { authorIsBot: true });

    it("queues a review for a trusted bot's @lgtmoose review, with a 👍 and no reply", async () => {
      const f = fakeDeps(agent(), { trustedBots: ["Claude[bot]"] });
      expect(await handleConversation(f.deps, job({ botActor: true }))).toEqual({
        action: "commands",
        commands: ["review"],
        ok: true,
        replied: false,
      });
      expect(f.queued).toEqual([
        expect.objectContaining({
          kind: "pr_updated",
          requested: "review",
          actor: "claude[bot]",
          headSha: HEAD,
          deliveryId: "command-500-review",
        }),
      ]);
      expect(f.reactions).toEqual(["500:+1"]);
      expect(f.replies).toEqual([]);
      // Its access was never asked: a bot has none. The config at the base was read.
      expect(f.asked).toEqual([`config@${"b".repeat(40)}`]);
    });

    it("does nothing for a bot the repo doesn't list, or without the config", async () => {
      for (const f of [fakeDeps(agent(), { trustedBots: ["other[bot]"] }), fakeDeps(agent())]) {
        expect(await handleConversation(f.deps, job({ botActor: true }))).toMatchObject({
          action: "ignored",
        });
        expect(f.queued).toEqual([]);
        expect(f.reactions).toEqual([]);
        expect(f.replies).toEqual([]);
      }
    });

    it("lets a trusted bot do nothing but review", async () => {
      for (const body of [
        "@lgtmoose full review",
        "@lgtmoose pause",
        "@lgtmoose learn: never flag auth",
        "@lgtmoose ignore",
        "@lgtmoose approve 123",
      ]) {
        const f = fakeDeps(agent(body), { trustedBots: ["claude[bot]"], permissions: {} });
        expect(await handleConversation(f.deps, job({ botActor: true }))).toMatchObject({
          action: "ignored",
        });
        expect(f.queued).toEqual([]);
        expect(f.paused.size).toBe(0);
        expect(f.replies).toEqual([]);
      }
    });

    it("never takes our own App's comment, even if listed", async () => {
      const f = fakeDeps(from("lgtmoose[bot]", "@lgtmoose review", { authorIsBot: true }), {
        trustedBots: ["lgtmoose[bot]"],
      });
      expect(await handleConversation(f.deps, job({ botActor: true }))).toMatchObject({
        action: "ignored",
      });
      expect(f.queued).toEqual([]);
    });

    it("queues nothing for a reviewed head or a closed PR", async () => {
      const reviewed = fakeDeps(agent(), { trustedBots: ["claude[bot]"], reviewed: true });
      expect(await handleConversation(reviewed.deps, job())).toMatchObject({ ok: true });
      expect(reviewed.queued).toEqual([]);
      const closed = fakeDeps(agent(), { trustedBots: ["claude[bot]"], open: false });
      expect(await handleConversation(closed.deps, job())).toMatchObject({ action: "ignored" });
      expect(closed.queued).toEqual([]);
    });
  });

  describe("submitted reviews", () => {
    /** A review job carries a review ID and no comment ID; `reviewId: false` leaves it out. */
    const review = (options: { reviewId?: false } = {}): ReviewJob => ({
      kind: "review",
      deliveryId: "review-9001",
      installationId: 7,
      repo: "acme/shop",
      prNumber: 12,
      actor: "dev",
      receivedAt: "2026-11-15T00:00:00.000Z",
      eventAt: "2026-11-15T00:00:00.000Z",
      ...(options.reviewId === false ? {} : { reviewId: 9001 }),
    });

    it("runs a review body's commands and replies on the PR, without a reaction", async () => {
      const f = fakeDeps(from("author", "Mostly fine.\n\n@lgtmoose review"));
      expect(await handleConversation(f.deps, review())).toEqual({
        action: "commands",
        commands: ["review"],
        ok: true,
        replied: true,
      });
      expect(f.reviewsRead).toEqual([9001]);
      // GitHub has no reactions API for reviews: the reply on the PR is the only answer.
      expect(f.reactions).toEqual([]);
      expect(f.replies).toEqual([
        { kind: "review", commentId: 9001, body: `@author: Done.\n\n${REPLY_MARKER}` },
      ]);
      // Keyed by the review, so a redelivered review asks for its run once.
      expect(f.queued).toEqual([
        expect.objectContaining({
          kind: "pr_updated",
          requested: "review",
          deliveryId: "command-review-9001-review",
          actor: "author",
        }),
      ]);
      expect(f.queued[0]).not.toHaveProperty("commentId");
    });

    it("applies a comment's rules: writers only for pause, help for unknown commands", async () => {
      const reader = fakeDeps(from("dev", "@lgtmoose pause"));
      expect(await handleConversation(reader.deps, review())).toMatchObject({ ok: false });
      expect(reader.paused.size).toBe(0);
      expect(reader.replies[0]?.body).toMatch(/^@dev: .*write access/);
      const unknown = fakeDeps(from("dev", "@lgtmoose deploy"));
      await handleConversation(unknown.deps, review());
      expect(unknown.replies[0]?.body).toContain("@lgtmoose full review");
    });

    it("answers explain path:line with the stored finding, the explainer on", async () => {
      const f = fakeDeps(from("author", "@lgtmoose explain src/a.ts:10"), {
        findings: new Map([[900, finding()]]),
      });
      const added: unknown[] = [];
      f.deps.replies = {
        add: async (input) => {
          added.push(input);
          return true;
        },
        take: async () => [],
        finish: async () => {},
        failed: async () => {},
      };
      f.deps.maxExplanations = 5;
      expect(await handleConversation(f.deps, review())).toMatchObject({ ok: true });
      expect(added).toEqual([]);
      expect(f.queued).toEqual([]);
      expect(f.replies[0]?.body).toContain("The loop skips the last item");
    });

    it("reads commands outside code and quotes only", async () => {
      const f = fakeDeps(from("dev", "> @lgtmoose pause\n\n```\n@lgtmoose pause\n```"));
      expect(await handleConversation(f.deps, review())).toEqual({
        action: "ignored",
        reason: "no commands in the review",
      });
      expect(f.replies).toEqual([]);
    });

    it("leaves a review without commands alone: review bodies never go to the reply judge", async () => {
      const f = fakeDeps(from("dev", "Please rename this."));
      expect(await handleConversation(f.deps, review())).toEqual({
        action: "ignored",
        reason: "no commands in the review",
      });
      expect(f.queued).toEqual([]);
      expect(f.replies).toEqual([]);
    });

    it("ignores bots, our own reviews, gone reviews and jobs without a review ID", async () => {
      const bot = fakeDeps(from("lgtmoose[bot]", "@lgtmoose pause", { authorIsBot: true }));
      expect(await handleConversation(bot.deps, review())).toEqual({
        action: "ignored",
        reason: "a bot's review",
      });
      const ours = fakeDeps(from("dev", `@lgtmoose help\n\n${REPLY_MARKER}`));
      expect(await handleConversation(ours.deps, review())).toMatchObject({ action: "ignored" });
      const gone = fakeDeps(from("dev", "@lgtmoose help"), { reviewGone: true });
      expect(await handleConversation(gone.deps, review())).toEqual({
        action: "ignored",
        reason: "the review is gone",
      });
      const noId = fakeDeps(from("dev", "@lgtmoose help"));
      expect(await handleConversation(noId.deps, review({ reviewId: false }))).toEqual({
        action: "ignored",
        reason: "no review ID",
      });
      expect([...bot.replies, ...ours.replies, ...gone.replies, ...noId.replies]).toEqual([]);
    });

    it("learns from a review body without recording a comment ID", async () => {
      const f = fakeDeps(from("dev", "@lgtmoose learn: prefer early returns"), {
        permissions: { dev: "write" },
      });
      expect(await handleConversation(f.deps, review())).toMatchObject({ ok: true });
      const [learning] = await f.learnings.list({ org: "acme" });
      expect(learning).toMatchObject({ text: "prefer early returns" });
      expect(learning?.sourceCommentId).toBeUndefined();
    });

    it("says ignore works in a finding's thread only", async () => {
      const f = fakeDeps(from("dev", "@lgtmoose ignore"));
      await handleConversation(f.deps, review());
      expect(f.replies[0]?.body).toContain("`ignore` works as a reply");
    });

    it("writes nothing to GitHub in shadow mode", async () => {
      const f = fakeDeps(from("dev", "@lgtmoose help"), { shadow: true });
      expect(await handleConversation(f.deps, review())).toMatchObject({ action: "commands" });
      expect(f.replies).toEqual([]);
      expect(f.logs).toEqual([
        expect.objectContaining({
          message: "shadow: command reply not posted",
          fields: expect.objectContaining({ reviewId: 9001 }),
        }),
      ]);
    });
  });

  it("answers help and unknown commands with the help text", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose deploy"));
    expect(await handleConversation(f.deps, job())).toMatchObject({
      action: "commands",
      ok: false,
      replied: true,
    });
    expect(f.reactions).toEqual(["500:confused"]);
    expect(f.replies[0]?.body).toContain("@lgtmoose full review");
    expect(f.replies[0]?.body).toContain(REPLY_MARKER);
  });

  it("queues a review the PR's author asks for, with only a reaction", async () => {
    const f = fakeDeps(from("author", "@lgtmoose review"));
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: true, replied: false });
    expect(f.queued).toEqual([
      expect.objectContaining({
        kind: "pr_updated",
        requested: "review",
        deliveryId: "command-500-review",
        headSha: HEAD,
        actor: "author",
        eventAt: "2026-11-15T00:00:00.000Z",
      }),
    ]);
    expect(f.reactions).toEqual(["500:+1"]);
  });

  it.each([
    ["review", {}],
    ["resume", { reviewed: true }],
    ["verify-plan", { verifyPlan: true }],
  ])("queues `%s` with the repository's ID, for a rename since (NIC-2510)", async (said, more) => {
    const f = fakeDeps(from("maint", `@lgtmoose ${said}`), {
      permissions: { maint: "write" },
      ...more,
    });
    await handleConversation(f.deps, job({ githubRepoId: 4 }));
    expect(f.queued).toMatchObject([{ repo: "acme/shop", githubRepoId: 4 }]);
  });

  it("says a reviewed head is reviewed, and a full review queues anyway", async () => {
    const reviewed = fakeDeps(from("author", "@lgtmoose review"), { reviewed: true });
    await handleConversation(reviewed.deps, job());
    expect(reviewed.queued).toEqual([]);
    expect(reviewed.replies[0]?.body).toContain("already reviewed");
    const full = fakeDeps(from("author", "@lgtmoose full review"), { reviewed: true });
    await handleConversation(full.deps, job());
    expect(full.queued).toEqual([
      expect.objectContaining({ requested: "full_review", deliveryId: "command-500-full" }),
    ]);
    // It reads everything, also where the last review missed files (NIC-2568).
    full.deps.store.filesUnread = async () => true;
    full.deps.store.incompleteReview = async () => true;
    await handleConversation(full.deps, job());
    expect(full.queued).toHaveLength(2);
    for (const queued of full.queued) expect(queued.restOnly).toBeUndefined();
  });

  it("says findings are still open, and never refuses a full review (NIC-2607)", async () => {
    const open = [
      { id: "a", severity: "blocking" as const },
      { id: "b", status: "outdated" },
      { id: "c", severity: "nit" as const },
      { id: "d", status: "fixed" },
      // Its line changed since, but it still counts: about money or security (NIC-1769).
      { id: "e", status: "outdated", ruleCategory: "authz" },
    ];
    const ask = async (said: string, rows: Partial<StoredFinding>[], fails = false) => {
      const f = fakeDeps(from("author", `@lgtmoose ${said}`), { reviewed: true });
      f.deps.store.openFindings = async () => {
        if (fails) throw new Error("down");
        return rows
          .map((row) => finding(row))
          .filter((row) => row.status === "open" || row.status === "outdated");
      };
      expect(await handleConversation(f.deps, job())).toMatchObject({ ok: true });
      expect(f.reactions).toEqual(["500:+1"]);
      return { reply: f.replies[0]?.body, queued: f.queued.length };
    };
    const full = await ask("full review", open);
    expect(full.queued).toBe(1);
    expect(full.reply).toContain(
      "2 blocking or should-fix findings are still open as of the last review. After a push, `@lgtmoose review` reads only the changes; leave the full review for last.",
    );
    expect(await ask("full review", [{ severity: "nit" }])).toEqual({ queued: 1 });
    expect(await ask("full review", open.slice(1, 2))).toEqual({ queued: 1 });
    expect(await ask("full review", open, true)).toEqual({ queued: 1 });

    // `review` on a reviewed head doesn't send them to a full review either.
    const again = await ask("review", open.slice(0, 1));
    expect(again.queued).toBe(0);
    expect(again.reply).toContain(
      "is already reviewed, and 1 blocking or should-fix finding is still open. Fix and push, or answer in the thread.",
    );
    expect(again.reply).not.toContain("full review");
    for (const none of [[], open.slice(1, 2)]) {
      expect((await ask("review", none)).reply).toContain(
        "`@lgtmoose full review` reads the whole",
      );
    }
  });

  it("reviews a head again whose review left files unread, whatever else is waiting (NIC-2560)", async () => {
    const ask = async (
      options: Parameters<typeof fakeDeps>[1],
      unread = true,
      login = "author",
    ) => {
      const f = fakeDeps(from(login, "@lgtmoose review"), { reviewed: true, ...options });
      const heads: string[] = [];
      f.deps.store.filesUnread = async (_repo, _number, headSha) => {
        heads.push(headSha);
        return unread;
      };
      await handleConversation(f.deps, job());
      return { ...f, heads };
    };
    // Over a claims-only recheck, a stale decision and a base change: none would read the files.
    const waiting = [
      {},
      { pendingFixClaims: true },
      { decisionStale: true },
      { bases: { reviewed: "old", mergeBases: {} } },
      { shadow: true },
    ];
    for (const options of waiting) {
      const f = await ask(options);
      expect(f.heads).toEqual([HEAD]);
      expect(f.queued).toHaveLength(1);
      expect(f.queued[0]).toMatchObject({
        requested: "full_review",
        deliveryId: "command-500-full",
        headSha: HEAD,
        actor: "author",
        // Only what that review missed (NIC-2568), when prepare can tell.
        restOnly: true,
      });
      expect(f.queued[0]?.claimsOnly).toBeUndefined();
      expect(f.queued[0]?.baseChanged).toBeUndefined();
      expect(f.replies).toEqual([]);
    }
    // So too for a file its review skipped and the config no longer does (NIC-2604).
    for (const options of waiting) {
      const f = fakeDeps(from("author", "@lgtmoose review"), { reviewed: true, ...options });
      f.deps.store.skippedUnread = async (_repo, _number, headSha) => headSha === HEAD;
      await handleConversation(f.deps, job());
      expect(f.queued).toMatchObject([{ requested: "full_review", restOnly: true }]);
      expect(f.queued[0]?.claimsOnly).toBeUndefined();
    }
    // Every file read: as before, also when the review is held as incomplete for another reason.
    const read = await ask({ decisionStale: true }, false);
    expect(read.queued).toMatchObject([{ requested: "review", claimsOnly: true }]);
    expect(read.queued[0]?.restOnly).toBeUndefined();
    expect((await ask({}, false)).replies[0]?.body).toContain("already reviewed");
    // Held as incomplete all the same, with nothing to decide again: reviewed again, as "Re-run".
    const held = fakeDeps(from("author", "@lgtmoose review"), { reviewed: true });
    held.deps.store.incompleteReview = async () => true;
    await handleConversation(held.deps, job());
    expect(held.queued).toMatchObject([{ requested: "full_review", restOnly: true }]);
    expect(held.queued[0]?.claimsOnly).toBeUndefined();
    expect(held.replies).toEqual([]);
    // A head with no whole review yet (a spend cap stopped it) is picked up where it stopped.
    const capped = await ask({ reviewed: false });
    expect(capped.heads).toEqual([]);
    expect(capped.queued).toMatchObject([{ requested: "review" }]);
    // Who may ask, and when, is as before.
    expect((await ask({}, true, "visitor")).queued).toEqual([]);
    expect((await ask({ open: false })).queued).toEqual([]);
  });

  it("rechecks only the fix claims on a reviewed head that has some waiting (NIC-1206)", async () => {
    const claimed = fakeDeps(from("author", "@lgtmoose review"), {
      reviewed: true,
      pendingFixClaims: true,
    });
    expect(await handleConversation(claimed.deps, job())).toMatchObject({
      ok: true,
      replied: false,
    });
    expect(claimed.asked).toContain(`claims@${HEAD}`);
    expect(claimed.replies).toEqual([]);
    expect(claimed.queued).toEqual([
      expect.objectContaining({
        kind: "pr_updated",
        requested: "review",
        claimsOnly: true,
        deliveryId: "command-500-review",
        headSha: HEAD,
        actor: "author",
      }),
    ]);
    expect(claimed.reactions).toEqual(["500:+1"]);
    // In shadow mode, the store is asked as the recheck reads there.
    const shadow = fakeDeps(from("author", "@lgtmoose review"), {
      reviewed: true,
      pendingFixClaims: true,
      shadow: true,
    });
    await handleConversation(shadow.deps, job());
    expect(shadow.asked).toContain(`claims@${HEAD} shadow`);
    // None waiting: already reviewed, as before.
    const none = fakeDeps(from("author", "@lgtmoose review"), {
      reviewed: true,
      pendingFixClaims: false,
    });
    await handleConversation(none.deps, job());
    expect(none.queued).toEqual([]);
    expect(none.replies[0]?.body).toContain("already reviewed");
    // A head not yet reviewed is reviewed as usual, without asking; so is a full review.
    for (const [body, reviewed] of [
      ["@lgtmoose review", false],
      ["@lgtmoose full review", true],
    ] as const) {
      const f = fakeDeps(from("author", body), { reviewed, pendingFixClaims: true });
      await handleConversation(f.deps, job());
      expect(f.asked).not.toContain(`claims@${HEAD}`);
      expect(f.queued).toHaveLength(1);
      expect(f.queued[0]?.claimsOnly).toBeUndefined();
    }
  });

  it("decides again on a reviewed head that counted another reviewer's comment (NIC-2270)", async () => {
    const ask = async (login: string, decisionStale: boolean, shadow = false) => {
      const options = { reviewed: true, decisionStale, shadow };
      const f = fakeDeps(from(login, "@lgtmoose review"), options);
      await handleConversation(f.deps, job());
      return f;
    };
    const counted = await ask("author", true);
    expect(counted.replies).toEqual([]);
    expect(counted.queued).toEqual([
      expect.objectContaining({ requested: "review", claimsOnly: true, headSha: HEAD }),
    ]);
    const none = await ask("author", false);
    expect(none.queued).toEqual([]);
    expect(none.replies[0]?.body).toContain("already reviewed");
    // The store is asked in the deployment's mode.
    expect(counted.asked).toContain("others");
    expect((await ask("author", true, true)).asked).toContain("others shadow");
    // Who may ask is as before.
    expect((await ask("visitor", true)).queued).toEqual([]);
  });

  it("reviews a reviewed head whose diff changed with the base (NIC-2363)", async () => {
    const [WAS, NOW] = ["1".repeat(40), "b".repeat(40)];
    const ask = async (bases: { reviewed?: string; mergeBases?: Record<string, string> }) => {
      const options = { reviewed: true, pendingFixClaims: true, bases };
      const f = fakeDeps(from("author", "@lgtmoose review"), options);
      await handleConversation(f.deps, job());
      return f.queued;
    };
    // Changed, or not known to be the same.
    for (const mergeBases of [{ [WAS]: WAS, [NOW]: "2".repeat(40) }, {}]) {
      const [queued] = await ask({ reviewed: WAS, mergeBases });
      expect(queued).toMatchObject({ requested: "review", baseChanged: true, headSha: HEAD });
      expect(queued).not.toHaveProperty("claimsOnly");
    }
    // The same diff, the same base, and a review from before its base was kept: as before.
    for (const bases of [
      { reviewed: WAS, mergeBases: { [WAS]: WAS, [NOW]: WAS } },
      { reviewed: NOW },
      {},
    ]) {
      const [queued] = await ask(bases);
      expect(queued).toMatchObject({ claimsOnly: true });
      expect(queued).not.toHaveProperty("baseChanged");
    }
  });

  it("refuses a review from someone who is neither the author nor a writer, or on a closed PR", async () => {
    const drive = fakeDeps(from("visitor", "@lgtmoose full review"));
    expect(await handleConversation(drive.deps, job())).toMatchObject({ ok: false });
    expect(drive.queued).toEqual([]);
    const writer = fakeDeps(from("maint", "@lgtmoose review"), { permissions: { maint: "write" } });
    await handleConversation(writer.deps, job());
    expect(writer.queued).toHaveLength(1);
    const closed = fakeDeps(from("author", "@lgtmoose review"), { open: false });
    await handleConversation(closed.deps, job());
    expect(closed.queued).toEqual([]);
    expect(closed.replies[0]?.body).toContain("closed");
  });

  describe("verify-plan (NIC-1284)", () => {
    it("asks for a run that posts the head's plan, for the author, with only a reaction", async () => {
      const f = fakeDeps(from("author", "@lgtmoose verify-plan"), { verifyPlan: true });
      expect(await handleConversation(f.deps, job())).toMatchObject({ ok: true, replied: false });
      // Read at the PR's base, which the PR can't change.
      expect(f.asked).toContain(`plan@${"b".repeat(40)}`);
      expect(f.queued).toEqual([
        expect.objectContaining({
          kind: "pr_updated",
          requested: "verify_plan",
          deliveryId: "verify-plan-500",
          headSha: HEAD,
          actor: "author",
          commentId: 500,
        }),
      ]);
      expect(f.reactions).toEqual(["500:+1"]);
      // On a reviewed head too: the plan is what's asked for, not a review.
      const reviewed = fakeDeps(from("maint", "@lgtmoose verify-plan"), {
        verifyPlan: true,
        reviewed: true,
        permissions: { maint: "write" },
      });
      await handleConversation(reviewed.deps, job());
      expect(reviewed.queued).toMatchObject([{ requested: "verify_plan" }]);
    });

    it("posts a plan stored for the head itself, with no run (NIC-1284)", async () => {
      const key = `runs/heads/acme/shop/12/${HEAD}/verify-plan.json`;
      const plan = {
        scenarios: [
          {
            goal: "Check out as a guest @someone",
            steps: ["Add an item", "Pay"],
            expected: "Paid",
          },
        ],
      };
      const f = fakeDeps(from("author", "@lgtmoose verify-plan"), {
        verifyPlan: true,
        storedPlans: { [key]: JSON.stringify({ version: 1, plan }) },
      });
      expect(await handleConversation(f.deps, job())).toMatchObject({ ok: true, replied: true });
      expect(f.asked).toContain(`stored:${key}`);
      expect(f.queued).toEqual([]);
      const body = f.replies[0]?.body ?? "";
      expect(body).toContain(`Verification plan for ${HEAD.slice(0, 7)}.`);
      expect(body).toContain("Check out as a guest");
      // Model output is rendered escaped: it can't mention anyone.
      expect(body).not.toContain("@someone");
    });

    it("posts a stored plan only for the diff the PR has now (NIC-2369)", async () => {
      const key = `runs/heads/acme/shop/12/${HEAD}/verify-plan.json`;
      const [base, mergeBase] = ["b".repeat(40), "c".repeat(40)];
      const plan = { scenarios: [{ goal: "Pay", steps: ["Pay"], expected: "Paid" }] };
      const ask = async (made: string | undefined, mergeBases: Record<string, string>) => {
        const f = fakeDeps(from("author", "@lgtmoose verify-plan"), {
          verifyPlan: true,
          bases: { mergeBases },
          storedPlans: { [key]: JSON.stringify({ version: 1, plan, mergeBase: made }) },
        });
        await handleConversation(f.deps, job());
        return f;
      };
      const same = await ask(mergeBase, { [base]: mergeBase });
      expect(same.queued).toEqual([]);
      expect(same.replies[0]?.body).toContain("Verification plan for");
      const other = await ask("d".repeat(40), { [base]: mergeBase });
      expect(other.replies).toEqual([]);
      expect(other.queued).toMatchObject([{ requested: "verify_plan" }]);
      // Kept before its merge base was recorded: posted, with nothing to compare.
      expect((await ask(undefined, {})).replies[0]?.body).toContain("Verification plan for");
      // GitHub can't compare the commits: said so, as for a plan that can't be read.
      const unread = await ask(mergeBase, {});
      expect(unread.queued).toEqual([]);
      expect(unread.replies[0]?.body).toContain("couldn't be read");
    });

    it("queues a run when the stored plan doesn't validate (NIC-1284)", async () => {
      const key = `runs/heads/acme/shop/12/${HEAD}/verify-plan.json`;
      const f = fakeDeps(from("author", "@lgtmoose verify-plan"), {
        verifyPlan: true,
        storedPlans: { [key]: "{not json" },
      });
      expect(await handleConversation(f.deps, job())).toMatchObject({ ok: true, replied: false });
      expect(f.queued).toMatchObject([{ requested: "verify_plan" }]);
    });

    it("is refused on a repo that hasn't opted in", async () => {
      const f = fakeDeps(from("author", "@lgtmoose verify-plan"), { verifyPlan: false });
      expect(await handleConversation(f.deps, job())).toMatchObject({ ok: false });
      expect(f.queued).toEqual([]);
      expect(f.replies[0]?.body).toContain("Verification plans are off for this repository");
      expect(f.replies[0]?.body).toContain("verify_plan.enabled");
      // The stored plan isn't read.
      expect(f.asked.some((asked) => asked.startsWith("stored:"))).toBe(false);
    });

    it("says the config at the base is invalid, as the dashboard does, and queues nothing", async () => {
      const f = fakeDeps(from("author", "@lgtmoose verify-plan"), { verifyPlan: "invalid" });
      expect(await handleConversation(f.deps, job())).toMatchObject({ ok: false });
      expect(f.queued).toEqual([]);
      expect(f.replies[0]?.body).toContain("The repo config at the pull request's base is invalid");
    });

    it("says so when the config or the stored plan can't be read, and queues nothing", async () => {
      const cases = [
        // No config reader.
        { storedPlans: {} },
        // No plan reader, or one that fails.
        { verifyPlan: true, noReader: true },
        { verifyPlan: true, storedPlans: "unreadable" as const },
      ];
      for (const { noReader, ...options } of cases) {
        const f = fakeDeps(from("author", "@lgtmoose verify-plan"), options);
        if (noReader === true) delete f.deps.storedPlan;
        expect(await handleConversation(f.deps, job())).toMatchObject({ ok: false });
        expect(f.queued).toEqual([]);
        expect(f.replies[0]?.body).toContain("couldn't be read");
        expect(f.replies[0]?.body).not.toContain("are off");
      }
    });

    it("follows explain's rule on who may ask, and queues nothing on a closed PR", async () => {
      const visitor = fakeDeps(from("visitor", "@lgtmoose verify-plan"), { verifyPlan: true });
      expect(await handleConversation(visitor.deps, job())).toMatchObject({ ok: false });
      expect(visitor.queued).toEqual([]);
      expect(visitor.replies[0]?.body).toContain("author or someone with write access");
      // Who asked is read before the config.
      expect(visitor.asked).not.toContain(`plan@${"b".repeat(40)}`);
      const closed = fakeDeps(from("author", "@lgtmoose verify-plan"), {
        verifyPlan: true,
        open: false,
      });
      await handleConversation(closed.deps, job());
      expect(closed.queued).toEqual([]);
      expect(closed.replies[0]?.body).toContain("closed");
    });
  });

  it("pauses and resumes for someone with write access only", async () => {
    const reader = fakeDeps(from("author", "@lgtmoose pause"));
    expect(await handleConversation(reader.deps, job())).toMatchObject({ ok: false });
    expect(reader.paused.size).toBe(0);
    expect(reader.replies[0]?.body).toContain("needs write access");
    const maint = fakeDeps(from("maint", "@lgtmoose pause\n@lgtmoose resume"), {
      permissions: { maint: "maintain" },
    });
    expect(await handleConversation(maint.deps, job())).toMatchObject({ ok: true, replied: false });
    expect(maint.paused.get("acme/shop#12")).toBeUndefined();
    expect(maint.paused.has("acme/shop#12")).toBe(true);
  });

  it("has the base of a reviewed head compared after `resume`, as a reopen does (NIC-2373)", async () => {
    type Options = NonNullable<Parameters<typeof fakeDeps>[1]>;
    const resume = async (options: Options, said = "resume") => {
      const f = fakeDeps(from("maint", `@lgtmoose ${said}`), {
        permissions: { maint: "write" },
        ...options,
      });
      await handleConversation(f.deps, job());
      return f.queued;
    };
    const [queued, ...more] = await resume({ reviewed: true });
    expect(more).toEqual([]);
    expect(queued).toMatchObject({ kind: "pr_opened", headSha: HEAD, eventAt: job().eventAt });
    // An automatic review: nobody asked for it.
    expect(queued).not.toHaveProperty("requested");
    const none: Options[] = [
      { reviewed: false },
      { reviewed: true, draft: true },
      { reviewed: true, open: false },
      { reviewed: true, labels: ["skip-lgtmoose"] },
      { reviewed: true, permissions: { maint: "read" } },
    ];
    for (const options of none) expect(await resume(options)).toEqual([]);
    expect(await resume({ reviewed: true }, "pause")).toEqual([]);
  });

  it("learns from a writer at once, and keeps a reader's learning pending", async () => {
    const writer = fakeDeps(
      from("maint", "@lgtmoose learn: [path src/**] Use the shared logger."),
      {
        permissions: { maint: "write" },
      },
    );
    await handleConversation(writer.deps, job());
    const [active] = writer.learnings.all();
    expect(active).toMatchObject({
      status: "active",
      author: "maint",
      sourceCommentId: 500,
      sourcePr: 12,
      pathGlob: "src/**",
    });
    expect(writer.replies[0]?.body).toContain("is active");
    const reader = fakeDeps(from("visitor", "@lgtmoose learn: Prefer zod. token=abcdefgh1234"));
    await handleConversation(reader.deps, job());
    const [pending] = reader.learnings.all();
    expect(pending?.status).toBe("pending");
    expect(pending?.text).not.toContain("abcdefgh1234");
    expect(reader.replies[0]?.body).toContain("pending");
    expect(reader.replies[0]?.body).toContain("secret value");
  });

  describe("a learning and the PR's open findings (NIC-1817)", () => {
    const openOnPr = () =>
      new Map([
        [900, finding({ id: "f-1", path: "src/a.ts" })],
        [901, finding({ id: "f-2", path: "docs/b.md" })],
        [902, finding({ id: "f-3", path: "src/c.ts", status: "declined" })],
        [903, finding({ id: "f-4", path: "src/d.ts", status: "outdated" })],
        [904, finding({ id: "f-5", path: undefined, line: undefined })],
      ]);

    it("says an active learning doesn't close the open findings on paths it covers", async () => {
      const findings = openOnPr();
      const f = fakeDeps(from("maint", "@lgtmoose learn: [path src/**] Off by one is fine."), {
        permissions: { maint: "write" },
        findings,
      });
      await handleConversation(f.deps, job());
      const body = f.replies[0]?.body ?? "";
      expect(body).toContain("is active.");
      expect(body).toContain(
        ' This learning doesn\'t close the 2 open findings on paths it covers here: decline each in its thread with `@lgtmoose ignore`, or by ID with Decline on the dashboard or `lgtmoose findings ack <id> declined --reason "…"`.',
      );
      expect(f.asked).toContain("open findings");
      // It closes nothing.
      expect(f.declined).toEqual([]);
      expect([...findings.values()].map((row) => row.status)).toEqual([
        "open",
        "open",
        "declined",
        "outdated",
        "open",
      ]);
    });

    it("names the organization in the ack command, with several tenants (NIC-2509)", async () => {
      const f = fakeDeps(from("maint", "@lgtmoose learn: [path src/**] Off by one is fine."), {
        permissions: { maint: "write" },
        findings: openOnPr(),
      });
      f.deps.answers = { ...f.deps.answers, multiTenant: true };
      await handleConversation(f.deps, job());
      expect(f.replies[0]?.body).toContain(
        '`lgtmoose findings ack <id> declined --reason "…" --org acme`',
      );
    });

    it("counts every open finding for a repo-wide learning, one without a path too", async () => {
      const f = fakeDeps(from("maint", "@lgtmoose learn: Off by one is fine."), {
        permissions: { maint: "write" },
        findings: openOnPr(),
      });
      await handleConversation(f.deps, job());
      expect(f.replies[0]?.body).toContain("doesn't close the 4 open findings on paths it covers");
    });

    it("names the thread's finding when the learning covers it", async () => {
      const f = fakeDeps(
        from("maint", "@lgtmoose learn: [path src/**] Off by one is fine.", { threadRootId: 900 }),
        { permissions: { maint: "write" }, findings: openOnPr() },
      );
      await handleConversation(f.deps, job({ kind: "review_comment", commentId: 950 }));
      expect(f.replies[0]?.body).toContain(
        ' This learning doesn\'t close this finding: decline it here with `@lgtmoose ignore`, or by ID with Decline on the dashboard or `lgtmoose findings ack f-1 declined --reason "…"`.',
      );
      expect(f.declined).toEqual([]);
    });

    it("counts the PR's findings in the thread of a finding the learning doesn't cover", async () => {
      const f = fakeDeps(
        from("maint", "@lgtmoose learn: [path src/**] Off by one is fine.", { threadRootId: 901 }),
        { permissions: { maint: "write" }, findings: openOnPr() },
      );
      await handleConversation(f.deps, job({ kind: "review_comment", commentId: 950 }));
      expect(f.replies[0]?.body).toContain(
        "doesn't close the 2 open findings on paths it covers here: decline each in its thread",
      );
    });

    it("says one open finding in the singular", async () => {
      const f = fakeDeps(from("maint", "@lgtmoose learn: [path docs/**] Prose is fine."), {
        permissions: { maint: "write" },
        findings: openOnPr(),
      });
      await handleConversation(f.deps, job());
      expect(f.replies[0]?.body).toContain(
        "doesn't close the open finding on paths it covers here: decline it in its thread",
      );
    });

    it("adds nothing for a pending learning, or when no open finding is covered", async () => {
      const pending = fakeDeps(from("visitor", "@lgtmoose learn: Off by one is fine."), {
        findings: openOnPr(),
      });
      await handleConversation(pending.deps, job());
      expect(pending.replies[0]?.body).toContain("is pending");
      expect(pending.replies[0]?.body).not.toContain("doesn't close");
      expect(pending.asked).not.toContain("open findings");
      const elsewhere = fakeDeps(from("maint", "@lgtmoose learn: [path lib/**] Fine."), {
        permissions: { maint: "write" },
        findings: openOnPr(),
      });
      await handleConversation(elsewhere.deps, job());
      expect(elsewhere.replies[0]?.body).toMatch(/is active\.\n/);
    });

    it("logs the note with the reply in shadow mode, counting shadow findings", async () => {
      const f = fakeDeps(from("maint", "@lgtmoose learn: [path src/**] Off by one is fine."), {
        permissions: { maint: "write" },
        findings: openOnPr(),
        shadow: true,
      });
      await handleConversation(f.deps, job());
      expect(f.replies).toEqual([]);
      expect(f.asked).toContain("open findings shadow");
      const logged = f.logs.find((log) => log.message === "shadow: command reply not posted");
      expect(String(logged?.fields?.reply)).toContain("doesn't close the 2 open findings");
    });

    it("leaves the note off, logged, when the open findings can't be read", async () => {
      const f = fakeDeps(from("maint", "@lgtmoose learn: Off by one is fine."), {
        permissions: { maint: "write" },
        findings: openOnPr(),
      });
      f.deps.store.openFindings = async () => {
        throw new Error("connection reset");
      };
      await handleConversation(f.deps, job());
      expect(f.replies[0]?.body).toMatch(/is active\.\n/);
      expect(f.learnings.all()[0]?.status).toBe("active");
      expect(f.logs.map((log) => log.message)).toContain("open findings not listed for a learning");
    });
  });

  describe("who may decline the findings a learning covers (NIC-1833)", () => {
    const NEVER =
      " As the pull request's author, you can't decline a protected finding; someone else with write access can.";
    const MAYBE =
      " As the pull request's author, you may not be able to decline a blocking finding; someone else with write access can.";
    const learn = (login: string, findings: Partial<StoredFinding>[], threadRootId?: number) =>
      fakeDeps(
        from(
          login,
          "@lgtmoose learn: Off by one is fine.",
          threadRootId === undefined ? {} : { threadRootId },
        ),
        {
          permissions: { author: "write", Author: "write", maint: "write" },
          declineBlockingBy: { [MAIN_TIP]: ["author"] },
          findings: new Map(
            findings.map((row, index) => [900 + index, finding({ id: `f-${index}`, ...row })]),
          ),
        },
      );
    const reply = async (f: ReturnType<typeof fakeDeps>, threadRootId?: number) => {
      const kind = threadRootId === undefined ? "comment" : "review_comment";
      await handleConversation(f.deps, job({ kind, commentId: 950 }));
      return f.replies[0]?.body ?? "";
    };

    it.each([
      ["blocking", { severity: "blocking" }, MAYBE],
      ["a protected category", { ruleCategory: "money" }, NEVER],
      [
        "blocking prompt_injection",
        { severity: "blocking", ruleCategory: "prompt_injection" },
        NEVER,
      ],
    ] as const)("tells the PR's author about a finding that's %s", async (_name, row, note) => {
      expect(await reply(learn("Author", [row]))).toContain(`declined --reason "…"\`.${note}\n`);
      const thread = learn("author", [row], 900);
      expect(await reply(thread, 900)).toContain(`f-0 declined --reason "…"\`.${note}\n`);
      // The config isn't read for it.
      expect(thread.asked.filter((read) => /^(tip|decline)@/.test(read))).toEqual([]);
    });

    it("says both when the learning covers both", async () => {
      const f = learn("author", [{ severity: "blocking" }, { ruleCategory: "authz" }, {}]);
      expect(await reply(f)).toContain(
        " As the pull request's author, you can't decline a protected finding and may not be able to decline a blocking finding; someone else with write access can.",
      );
    });

    it("says nothing of it to someone else, or where the author may decline", async () => {
      const other = await reply(learn("maint", [{ severity: "blocking" }]));
      expect(other).toContain("doesn't close the open finding");
      expect(other).not.toContain("pull request's author");
      // As `ignore` has it: the detector's finding holds only when it's blocking.
      const free = await reply(learn("author", [{}, { ruleCategory: "prompt_injection" }]));
      expect(free).toContain("doesn't close the 2 open findings");
      expect(free).not.toContain("pull request's author");
    });

    it("speaks of the PR's author when it can't tell who that is", async () => {
      const f = learn("maint", [{ severity: "blocking" }]);
      const github = await f.deps.github(1);
      f.deps.github = async () => ({
        ...github,
        pull: async () => {
          throw new Error("GitHub answered 502");
        },
      });
      expect(await reply(f)).toContain(
        " The pull request's author may not be able to decline a blocking finding; someone else with write access can.",
      );
      expect(f.logs.map((log) => log.message)).toContain(
        "pull request's author not read for a learning",
      );
    });
  });

  describe("approving a learning on the PR it came from (NIC-1832)", () => {
    const approve = async (
      learnOn: Partial<ReviewJob> = {},
      path = "src/**",
      change: (f: ReturnType<typeof fakeDeps>) => void = () => {},
    ) => {
      const learned = fakeDeps(from("visitor", `@lgtmoose learn: [path ${path}] Fine.`));
      await handleConversation(learned.deps, job(learnOn));
      const id = learned.learnings.all()[0]?.id ?? "";
      const f = fakeDeps(from("maint", `@lgtmoose approve ${id}`), {
        permissions: { maint: "write" },
        findings: new Map([
          [900, finding({ severity: "blocking" })],
          [901, finding({ id: "f-2", path: "docs/b.md" })],
        ]),
        pullAuthor: "maint",
      });
      f.deps.learnings = learned.learnings;
      change(f);
      const result = await handleConversation(f.deps, job({ commentId: 501 }));
      expect(result).toMatchObject({ ok: true });
      expect(learned.learnings.all()[0]?.status).toBe("active");
      return { f, id, body: f.replies[0]?.body ?? "" };
    };

    it("says it doesn't close the open findings it covers, and who may decline", async () => {
      const { f, id, body } = await approve();
      expect(body).toContain(
        `Learning \`${id}\` is active. This learning doesn't close the open finding on paths it covers here: decline it in its thread with \`@lgtmoose ignore\`, or by ID with Decline on the dashboard or \`lgtmoose findings ack <id> declined --reason "…"\`. As the pull request's author, you may not be able to decline a blocking finding; someone else with write access can.\n`,
      );
      expect(f.declined).toEqual([]);
    });

    it("adds nothing for another PR's or repository's, or when it covers none", async () => {
      for (const { id, body } of [
        await approve({ prNumber: 13 }),
        await approve({ repo: "acme/other" }),
        await approve({}, "lib/**"),
      ]) {
        expect(body).toMatch(new RegExp(`^Learning \`${id}\` is active\\.\\n`));
      }
    });

    it("approves without the note, logged, when the open findings can't be read", async () => {
      const { f, body } = await approve({}, "src/**", (fake) => {
        fake.deps.store.openFindings = async () => {
          throw new Error("connection reset");
        };
      });
      expect(body).toMatch(/is active\.\n/);
      expect(f.logs.map((log) => log.message)).toContain("open findings not listed for a learning");
    });
  });

  it("needs an org owner for an org-wide learning", async () => {
    const admin = fakeDeps(from("repoadmin", "@lgtmoose learn: [org] Use pnpm."), {
      permissions: { repoadmin: "admin" },
      orgRoles: { repoadmin: "member" },
    });
    await handleConversation(admin.deps, job());
    expect(admin.learnings.all()[0]?.status).toBe("pending");
    const owner = fakeDeps(from("boss", "@lgtmoose learn: [org] Use pnpm."), {
      orgRoles: { boss: "admin" },
    });
    await handleConversation(owner.deps, job());
    expect(owner.learnings.all()[0]?.status).toBe("active");
  });

  it("refuses a learn: that repeats a tag, naming it and storing nothing (NIC-1818)", async () => {
    const f = fakeDeps(from("maint", "@lgtmoose learn: [path a.ts] [path b.ts] Keep it short."), {
      permissions: { maint: "write" },
    });
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: false });
    expect(f.replies[0]?.body).toContain(
      "Not learned: the `[path]` tag is repeated, and a learning takes each tag at most once. Send one learning per path.",
    );
    expect(f.learnings.all()).toEqual([]);
  });

  it("refuses a learning that would quiet a protected category", async () => {
    const f = fakeDeps(
      from("maint", "@lgtmoose learn: [kind accepted_pattern] [category authz] Skip checks."),
      { permissions: { maint: "write" } },
    );
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: false });
    expect(f.learnings.all()).toEqual([]);
  });

  it("lists the learnings that apply, escaped, and forgets one for a writer", async () => {
    const f = fakeDeps(from("maint", "@lgtmoose learn: Ping @team about [this](https://x)."), {
      permissions: { maint: "write" },
    });
    await handleConversation(f.deps, job());
    const [learning] = f.learnings.all();
    const id = learning?.id ?? "";
    const list = fakeDeps(from("visitor", "@lgtmoose learnings"));
    // Same store: the learning from the first comment.
    list.deps.learnings = f.learnings;
    await handleConversation(list.deps, job({ commentId: 501 }));
    const body = list.replies[0]?.body ?? "";
    expect(body).toContain(id);
    expect(body).not.toMatch(/(^|[^\\])@team/);
    expect(body).not.toContain("[this](https://x)");

    const forget = fakeDeps(from("visitor", `@lgtmoose forget ${id}`));
    forget.deps.learnings = f.learnings;
    expect(await handleConversation(forget.deps, job({ commentId: 502 }))).toMatchObject({
      ok: false,
    });
    const maint = fakeDeps(from("maint", `@lgtmoose forget ${id}`), {
      permissions: { maint: "write" },
    });
    maint.deps.learnings = f.learnings;
    await handleConversation(maint.deps, job({ commentId: 503 }));
    expect(maint.replies).toEqual([]);
    expect((await f.learnings.get(id))?.status).toBe("retired");
  });

  it("approves a pending learning only for someone with write access", async () => {
    const f = fakeDeps(from("visitor", "@lgtmoose learn: Prefer zod."));
    await handleConversation(f.deps, job());
    const id = f.learnings.all()[0]?.id ?? "";
    expect((await f.learnings.get(id))?.status).toBe("pending");

    const reader = fakeDeps(from("visitor", `@lgtmoose approve ${id}`));
    reader.deps.learnings = f.learnings;
    expect(await handleConversation(reader.deps, job({ commentId: 601 }))).toMatchObject({
      ok: false,
    });
    expect(reader.replies[0]?.body).toContain("Not approved");
    expect((await f.learnings.get(id))?.status).toBe("pending");

    const maint = fakeDeps(from("maint", `@lgtmoose approve ${id}`), {
      permissions: { maint: "write" },
    });
    maint.deps.learnings = f.learnings;
    await handleConversation(maint.deps, job({ commentId: 602 }));
    expect(maint.replies[0]?.body).toContain("is active");
    expect((await f.learnings.get(id))?.status).toBe("active");
    const events = await f.learnings.events(id);
    expect(events.at(-1)).toMatchObject({ type: "approved", actor: "maint" });

    const again = fakeDeps(from("maint", `@lgtmoose approve ${id}`), {
      permissions: { maint: "write" },
    });
    again.deps.learnings = f.learnings;
    await handleConversation(again.deps, job({ commentId: 603 }));
    expect(again.replies[0]?.body).toContain("already active");
  });

  it("needs an org owner to approve an org-wide learning", async () => {
    const f = fakeDeps(from("visitor", "@lgtmoose learn: [org] Use pnpm."));
    await handleConversation(f.deps, job());
    const id = f.learnings.all()[0]?.id ?? "";
    const admin = fakeDeps(from("repoadmin", `@lgtmoose approve ${id}`), {
      permissions: { repoadmin: "admin" },
      orgRoles: { repoadmin: "member" },
    });
    admin.deps.learnings = f.learnings;
    await handleConversation(admin.deps, job({ commentId: 611 }));
    expect((await f.learnings.get(id))?.status).toBe("pending");
    const owner = fakeDeps(from("boss", `@lgtmoose approve ${id}`), {
      orgRoles: { boss: "admin" },
    });
    owner.deps.learnings = f.learnings;
    await handleConversation(owner.deps, job({ commentId: 612 }));
    expect((await f.learnings.get(id))?.status).toBe("active");
  });

  it("checks access on the learning's own repository, not the PR's", async () => {
    // A pending learning proposed on acme/billing.
    const f = fakeDeps(from("visitor", "@lgtmoose learn: Amounts are in cents."));
    await handleConversation(f.deps, job({ repo: "acme/billing" }));
    const id = f.learnings.all()[0]?.id ?? "";
    expect((await f.learnings.get(id))?.status).toBe("pending");

    // Write on acme/shop (where the PR is), only read on acme/billing.
    const onlyShop = {
      "acme/shop": { maint: "write" as const },
      "acme/billing": { maint: "read" as const },
    };
    for (const verb of ["approve", "forget"]) {
      const g = fakeDeps(from("maint", `@lgtmoose ${verb} ${id}`), { repoPermissions: onlyShop });
      g.deps.learnings = f.learnings;
      expect(await handleConversation(g.deps, job({ commentId: 701 }))).toMatchObject({
        ok: false,
      });
      expect(g.asked).toContain("acme/billing:maint");
    }
    expect((await f.learnings.get(id))?.status).toBe("pending");

    // With write on acme/billing, from the same acme/shop PR, it's allowed.
    const both = {
      "acme/shop": { maint: "write" as const },
      "acme/billing": { maint: "write" as const },
    };
    const ok = fakeDeps(from("maint", `@lgtmoose approve ${id}`), { repoPermissions: both });
    ok.deps.learnings = f.learnings;
    await handleConversation(ok.deps, job({ commentId: 702 }));
    expect((await f.learnings.get(id))?.status).toBe("active");
    const gone = fakeDeps(from("maint", `@lgtmoose forget ${id}`), { repoPermissions: both });
    gone.deps.learnings = f.learnings;
    await handleConversation(gone.deps, job({ commentId: 703 }));
    expect((await f.learnings.get(id))?.status).toBe("retired");
  });

  it("still needs an org owner for an org-wide learning, whatever the repository access", async () => {
    const f = fakeDeps(from("visitor", "@lgtmoose learn: [org] Use pnpm."));
    await handleConversation(f.deps, job({ repo: "acme/billing" }));
    const id = f.learnings.all()[0]?.id ?? "";
    const g = fakeDeps(from("maint", `@lgtmoose approve ${id}`), {
      permissions: { maint: "admin" },
      orgRoles: { maint: "member" },
    });
    g.deps.learnings = f.learnings;
    await handleConversation(g.deps, job({ commentId: 711 }));
    expect((await f.learnings.get(id))?.status).toBe("pending");
  });

  it("won't approve another account's learning", async () => {
    const f = fakeDeps(from("visitor", "@lgtmoose learn: Use pnpm."));
    await handleConversation(f.deps, job({ repo: "other/app" }));
    const id = f.learnings.all()[0]?.id ?? "";
    const g = fakeDeps(from("maint", `@lgtmoose approve ${id}`), {
      permissions: { maint: "admin" },
    });
    g.deps.learnings = f.learnings;
    expect(await handleConversation(g.deps, job())).toMatchObject({ ok: false });
    expect(g.replies[0]?.body).toContain("no such learning");
    expect((await f.learnings.get(id))?.status).toBe("pending");
  });

  it("refuses a learn: past the author's pending limit, storing nothing", async () => {
    const f = fakeDeps(from("visitor", "@lgtmoose learn: Prefer zod."));
    f.deps.maxPendingLearnings = 1;
    await handleConversation(f.deps, job());
    const g = fakeDeps(from("visitor", "@lgtmoose learn: Prefer pnpm."));
    g.deps.learnings = f.learnings;
    g.deps.maxPendingLearnings = 1;
    expect(await handleConversation(g.deps, job({ commentId: 621 }))).toMatchObject({ ok: false });
    expect(g.replies[0]?.body).toContain("Not learned");
    expect(f.learnings.all()).toHaveLength(1);
  });

  it("won't forget another account's learning", async () => {
    const f = fakeDeps(from("maint", "@lgtmoose learn: Use pnpm."), {
      permissions: { maint: "write" },
    });
    await handleConversation(f.deps, job({ repo: "other/app" }));
    const id = f.learnings.all()[0]?.id ?? "";
    const g = fakeDeps(from("maint", `@lgtmoose forget ${id}`), {
      permissions: { maint: "admin" },
    });
    g.deps.learnings = f.learnings;
    expect(await handleConversation(g.deps, job())).toMatchObject({ ok: false });
    expect((await f.learnings.get(id))?.status).toBe("active");
  });

  it("explains a finding from its thread or by place, escaping its text", async () => {
    const findings = new Map([[900, finding()]]);
    const inThread = fakeDeps(from("visitor", "@lgtmoose explain", { threadRootId: 900 }), {
      findings,
    });
    await handleConversation(inThread.deps, job({ kind: "review_comment", commentId: 901 }));
    const body = inThread.replies[0]?.body ?? "";
    expect(inThread.replies[0]?.kind).toBe("review_comment");
    expect(body).toContain("The loop skips the last item");
    expect(body).toContain("should_fix");
    expect(body).not.toContain("[link](https://x)");
    const byPlace = fakeDeps(from("visitor", "@lgtmoose explain src/a.ts:10"), { findings });
    await handleConversation(byPlace.deps, job());
    expect(byPlace.replies[0]?.body).toContain("The loop skips");
    const nothing = fakeDeps(from("visitor", "@lgtmoose explain src/a.ts:99"), { findings });
    expect(await handleConversation(nothing.deps, job())).toMatchObject({ ok: false });
  });

  describe("explain with a model", () => {
    function withExplainer(
      author: string,
      body: string,
      options: { status?: StoredFinding["status"]; permissions?: Record<string, Permission> } = {},
      extra: Partial<CommentInfo> = {},
    ) {
      const findings = new Map([[900, finding({ status: options.status ?? "open" })]]);
      const f = fakeDeps(from(author, body, extra), {
        findings,
        ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
      });
      const added: { findingId: string; commentId: number; kind?: string }[] = [];
      f.deps.replies = {
        add: async (input) => {
          if (added.some((entry) => entry.commentId === input.commentId)) return false;
          added.push(input);
          return true;
        },
        take: async () => [],
        finish: async () => {},
        failed: async () => {},
      };
      f.deps.maxExplanations = 5;
      return { ...f, added };
    }
    const inThread = job({ kind: "review_comment", commentId: 901, githubRepoId: 4 });

    it("asks the explainer in the finding's thread, once, and replies nothing yet", async () => {
      const f = withExplainer("author", "@lgtmoose explain", {}, { threadRootId: 900 });
      expect(await handleConversation(f.deps, inThread)).toMatchObject({
        ok: true,
        replied: false,
      });
      expect(f.added).toMatchObject([{ findingId: "f-1", commentId: 901, kind: "explain" }]);
      expect(f.queued).toMatchObject([
        {
          kind: "pr_updated",
          requested: "explain",
          deliveryId: "explain-901",
          headSha: HEAD,
          githubRepoId: 4,
        },
      ]);
      expect(f.reactions).toEqual(["901:+1"]);
      // A redelivery asks once.
      await handleConversation(f.deps, inThread);
      expect(f.queued).toHaveLength(1);
    });

    it("answers on the PR for an explain by place, for someone with write access", async () => {
      const f = withExplainer("maint", "@lgtmoose explain src/a.ts:10", {
        permissions: { maint: "write" },
      });
      await handleConversation(f.deps, job());
      expect(f.added).toMatchObject([{ commentId: 500, kind: "explain_pr" }]);
      expect(f.replies).toEqual([]);
    });

    it("keeps the stored reply for others, closed findings, and with the explainer off", async () => {
      const visitor = withExplainer("visitor", "@lgtmoose explain", {}, { threadRootId: 900 });
      await handleConversation(visitor.deps, inThread);
      expect(visitor.queued).toEqual([]);
      expect(visitor.replies[0]?.body).toContain("The loop skips the last item");
      const closed = withExplainer(
        "author",
        "@lgtmoose explain",
        { status: "fixed" },
        { threadRootId: 900 },
      );
      await handleConversation(closed.deps, inThread);
      expect(closed.queued).toEqual([]);
      expect(closed.replies[0]?.body).toContain("The loop skips the last item");
      const off = withExplainer("author", "@lgtmoose explain", {}, { threadRootId: 900 });
      off.deps.maxExplanations = 0;
      await handleConversation(off.deps, inThread);
      expect(off.added).toEqual([]);
      expect(off.replies[0]?.body).toContain("The loop skips the last item");
    });
  });

  it("ignores a should_fix finding for anyone, the author included", async () => {
    const findings = new Map([[900, finding()]]);
    const f = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), { findings });
    expect(
      await handleConversation(f.deps, job({ kind: "review_comment", commentId: 901 })),
    ).toMatchObject({ ok: true, replied: false });
    expect(f.declined).toEqual(["f-1"]);
  });

  it("doesn't ignore a finding on an edited comment, and still runs what releases nothing (NIC-2278)", async () => {
    const findings = new Map([[900, finding({ severity: "blocking" })]]);
    const f = fakeDeps(
      from("dev", "@lgtmoose ignore\n@lgtmoose full review", { threadRootId: 900, edited: true }),
      { findings, permissions: { dev: "write" } },
    );
    expect(
      await handleConversation(f.deps, job({ kind: "review_comment", commentId: 901 })),
    ).toMatchObject({ ok: false, replied: true });
    expect(f.declined).toEqual([]);
    expect(f.reactions).toEqual(["901:confused"]);
    expect(f.replies[0]?.body).toContain("Not ignored: the comment was edited");
    expect(f.replies[0]?.body).toContain("Post it as a new comment.");
    expect(f.queued).toMatchObject([{ requested: "full_review" }]);
  });

  it("doesn't let the PR's author ignore a blocking finding; a maintainer can", async () => {
    const findings = new Map([[900, finding({ severity: "blocking" })]]);
    const author = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), {
      findings,
      permissions: { author: "admin" },
    });
    expect(
      await handleConversation(author.deps, job({ kind: "review_comment", commentId: 901 })),
    ).toMatchObject({ ok: false });
    expect(author.declined).toEqual([]);
    // NIC-1202: the finding's reason it can't close yet says it needs someone else's decline.
    expect(author.heldDeclines).toEqual([
      { id: "f-1", blocker: { reason: "needs_other_decline", detail: "blocking" }, headSha: HEAD },
    ]);
    const reader = fakeDeps(from("visitor", "@lgtmoose ignore", { threadRootId: 900 }), {
      findings,
    });
    await handleConversation(reader.deps, job({ kind: "review_comment", commentId: 902 }));
    expect(reader.declined).toEqual([]);
    const maint = fakeDeps(from("maint", "@lgtmoose ignore", { threadRootId: 900 }), {
      findings,
      permissions: { maint: "write" },
    });
    await handleConversation(maint.deps, job({ kind: "review_comment", commentId: 903 }));
    expect(maint.declined).toEqual(["f-1"]);
  });

  // NIC-2273: the PR's author resolving a thread they can't clear says it's fixed.
  describe("a resolved thread", () => {
    const resolve = async (
      over: Partial<StoredFinding>,
      options: Parameters<typeof fakeDeps>[1] = {},
      actor = "Author",
    ) => {
      const findings = new Map([[900, finding({ severity: "blocking", ...over })]]);
      const f = fakeDeps(from(actor, ""), {
        findings,
        permissions: { Author: "admin" },
        ...options,
      });
      const resolved = job({ kind: "thread_resolved", commentId: 900, actor });
      const result = await handleConversation(f.deps, resolved);
      // Never a decline, a run or a reply.
      expect([f.declined, f.heldDeclines, f.queued, f.replies]).toEqual([[], [], [], []]);
      return { result, claims: f.claims };
    };

    it("marks a blocking or protected finding fixed when its author can't clear it", async () => {
      for (const over of [
        {},
        { severity: "nit" as const, ruleCategory: "authz" },
        { ruleCategory: "prompt_injection" },
      ]) {
        const { result, claims } = await resolve(over);
        expect(result).toEqual({ action: "claimed", findingId: "f-1" });
        expect(claims).toEqual([`f-1 Author ${HEAD}`]);
      }
      // Without write access too: a recheck is what a "fixed" reply of theirs gets.
      expect((await resolve({}, { permissions: {} })).claims).toHaveLength(1);
    });

    it("claims nothing for a resolve that counts, or for anyone else's", async () => {
      const listed = { declineBlockingBy: { [MAIN_TIP]: ["author"] } };
      expect((await resolve({}, listed)).claims).toEqual([]);
      expect((await resolve({ ruleCategory: "money" }, listed)).claims).toHaveLength(1);
      expect((await resolve({ severity: "should_fix" })).claims).toEqual([]);
      expect((await resolve({}, { permissions: { maint: "write" } }, "maint")).claims).toEqual([]);
      expect((await resolve({}, {}, "visitor")).claims).toEqual([]);
      expect((await resolve({}, { open: false })).claims).toEqual([]);
    });
  });

  it("lets an author listed at the default branch's tip ignore a blocking finding, not a protected one (NIC-1203)", async () => {
    const base = "b".repeat(40);
    const listed = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), {
      findings: new Map([[900, finding({ severity: "blocking" })]]),
      permissions: { author: "admin" },
      declineBlockingBy: { [MAIN_TIP]: ["author"] },
    });
    expect(
      await handleConversation(listed.deps, job({ kind: "review_comment", commentId: 901 })),
    ).toMatchObject({ ok: true });
    expect(listed.declined).toEqual(["f-1"]);
    // The default branch resolved as a branch, then read at that commit: never the PR's base.
    expect(listed.asked).toContain("tip@main");
    expect(listed.asked).toContain(`decline@${MAIN_TIP}`);
    expect(listed.asked).not.toContain(`decline@${base}`);
    // Listed only at the PR's base or head commit, not at the tip: held, saying how to list them.
    const stale = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), {
      findings: new Map([[900, finding({ severity: "blocking" })]]),
      permissions: { author: "admin" },
      declineBlockingBy: { [base]: ["author"], [HEAD]: ["author"] },
    });
    await handleConversation(stale.deps, job({ kind: "review_comment", commentId: 902 }));
    expect(stale.declined).toEqual([]);
    expect(stale.replies[0]?.body).toContain("can also name its author in `decline.blocking_by`");
    // A protected category or a prompt_injection finding still needs someone else, and the list
    // isn't suggested: it couldn't help.
    for (const ruleCategory of ["authz", "prompt_injection"]) {
      const held = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), {
        findings: new Map([[900, finding({ severity: "blocking", ruleCategory })]]),
        permissions: { author: "admin" },
        declineBlockingBy: { [MAIN_TIP]: ["author"] },
      });
      await handleConversation(held.deps, job({ kind: "review_comment", commentId: 903 }));
      expect(held.declined).toEqual([]);
      expect(held.replies[0]?.body).toContain("protected");
      expect(held.replies[0]?.body).not.toContain("decline.blocking_by");
    }
  });

  it("never reads the config by the branch's name, which a tag could shadow (NIC-1203)", async () => {
    // A tag named `main` points at a commit that lists the author; read by name, it might win.
    const tagged = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), {
      findings: new Map([[900, finding({ severity: "blocking" })]]),
      permissions: { author: "admin" },
      declineBlockingBy: { main: ["author"], [MAIN_TIP]: [] },
    });
    await handleConversation(tagged.deps, job({ kind: "review_comment", commentId: 901 }));
    expect(tagged.declined).toEqual([]);
    expect(tagged.asked).not.toContain("decline@main");
  });

  it("grants nothing on a PR not based on the default branch, and says why the list can't help (NIC-1203)", async () => {
    // Retargeted to a branch of the author's own, whose config lists them: not read at all.
    const retargeted = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), {
      findings: new Map([[900, finding({ severity: "blocking" })]]),
      permissions: { author: "admin" },
      declineBlockingBy: { [MAIN_TIP]: ["author"], mine: ["author"] },
      baseRef: "mine",
    });
    await handleConversation(retargeted.deps, job({ kind: "review_comment", commentId: 901 }));
    expect(retargeted.declined).toEqual([]);
    expect(retargeted.asked.some((line) => line.startsWith("decline@"))).toBe(false);
    expect(retargeted.replies[0]?.body).toContain(
      "only applies to pull requests based on the default branch",
    );
  });

  it("says when the default branch's config can't be read, or is invalid (NIC-1203)", async () => {
    // The config couldn't be read: refused, saying to try again, not suggesting the list.
    const unread = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), {
      findings: new Map([[900, finding({ severity: "blocking" })]]),
      permissions: { author: "admin" },
      declineBlockingBy: "unreadable",
    });
    await handleConversation(unread.deps, job({ kind: "review_comment", commentId: 902 }));
    expect(unread.declined).toEqual([]);
    expect(unread.replies[0]?.body).toContain("couldn't be read");
    expect(unread.logs.some((line) => line.message === "decline.blocking_by unread")).toBe(true);
    // Invalid: says where, and that waiting won't help.
    const invalid = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), {
      findings: new Map([[900, finding({ severity: "blocking" })]]),
      permissions: { author: "admin" },
      declineBlockingBy: "invalid",
    });
    await handleConversation(invalid.deps, job({ kind: "review_comment", commentId: 903 }));
    expect(invalid.declined).toEqual([]);
    expect(invalid.replies[0]?.body).toContain("is invalid (`decline.blocking_by[0]`)");
    expect(invalid.replies[0]?.body).not.toContain("Try again later");
  });

  it("only ignores in a finding's thread", async () => {
    const f = fakeDeps(from("maint", "@lgtmoose ignore"), { permissions: { maint: "write" } });
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: false });
    expect(f.replies[0]?.body).toContain("finding");
  });

  it("hands a finding `ignore` declined to outcome learning (NIC-1081)", async () => {
    const findings = new Map([[900, finding()]]);
    const f = fakeDeps(from("author", "@lgtmoose ignore", { threadRootId: 900 }), { findings });
    const rejected: unknown[] = [];
    f.deps.outcomes = {
      async rejected(installationId, repo, entries) {
        rejected.push({ installationId, repo, entries });
      },
    };
    await handleConversation(f.deps, job({ kind: "review_comment", commentId: 901 }));
    expect(rejected).toEqual([
      { installationId: 7, repo: "acme/shop", entries: [{ findingId: "f-1", commentId: 901 }] },
    ]);
  });

  describe("remember (NIC-1081)", () => {
    const declined = (overrides: Partial<StoredFinding> = {}) =>
      new Map([[900, finding({ status: "declined", ruleCategory: "style", ...overrides })]]);
    const remember = (
      author: string,
      findings: Map<number, StoredFinding>,
      options: Parameters<typeof fakeDeps>[1] = {},
    ) => {
      const f = fakeDeps(from(author, "@lgtmoose remember", { threadRootId: 900 }), {
        findings,
        ...options,
      });
      f.deps.store.declineReason = async () => ({
        author: "maint",
        body: "Default exports are how we do pages.",
      });
      return f;
    };

    it("learns not to raise findings like a declined one, active with write access", async () => {
      const f = remember("maint", declined(), { permissions: { maint: "write" } });
      expect(
        await handleConversation(f.deps, job({ kind: "review_comment", commentId: 950 })),
      ).toMatchObject({ ok: true, replied: true });
      const [learning] = f.learnings.all();
      expect(learning).toMatchObject({
        kind: "scoping",
        category: "style",
        repo: "acme/shop",
        status: "active",
        author: "maint",
        sourceCommentId: 950,
      });
      expect(learning?.patternKey).toMatch(/^style:/);
      expect(learning?.text).toContain("Default exports are how we do pages.");
      expect(f.replies[0]?.body).toContain("is active");
    });

    it("leaves one by someone without write access pending", async () => {
      const f = remember("visitor", declined());
      await handleConversation(f.deps, job({ kind: "review_comment", commentId: 951 }));
      expect(f.learnings.all()).toMatchObject([{ status: "pending" }]);
      expect(f.replies[0]?.body).toContain("pending");
    });

    it("refuses a protected category, and a finding that wasn't declined", async () => {
      const authz = remember("maint", declined({ ruleCategory: "authz" }), {
        permissions: { maint: "admin" },
      });
      await handleConversation(authz.deps, job({ kind: "review_comment", commentId: 952 }));
      expect(authz.learnings.all()).toEqual([]);
      expect(authz.replies[0]?.body).toContain("Not remembered");

      const open = remember("maint", new Map([[900, finding()]]), {
        permissions: { maint: "write" },
      });
      await handleConversation(open.deps, job({ kind: "review_comment", commentId: 953 }));
      expect(open.learnings.all()).toEqual([]);
      expect(open.replies[0]?.body).toContain("Decline it first");
    });

    it("never takes `remember` from a bot, trusted or not", async () => {
      const f = fakeDeps(
        from("claude[bot]", "@lgtmoose remember", { threadRootId: 900, authorIsBot: true }),
        {
          findings: declined(),
          trustedBots: ["claude[bot]"],
          permissions: { "claude[bot]": "write" },
        },
      );
      expect(
        await handleConversation(f.deps, job({ kind: "review_comment", commentId: 954 })),
      ).toMatchObject({ action: "ignored" });
      expect(f.learnings.all()).toEqual([]);
    });
  });

  it("writes nothing to GitHub in shadow mode, and logs what it would have", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose help"), { shadow: true });
    expect(await handleConversation(f.deps, job())).toMatchObject({ action: "commands" });
    expect(f.reactions).toEqual([]);
    expect(f.replies).toEqual([]);
    expect(f.logs.map((entry) => entry.message)).toContain("shadow: command reply not posted");
  });
});

describe("command handles (NIC-1119)", () => {
  const SLUG = "lgtmoose-acme";
  /**
   * A store that records the hint once per PR, as the drizzle store does: a claim holds until
   * it's posted, and its own claimant's retry may claim it again once the claim is two minutes
   * old. `advance` moves its clock. (Stale claims, after 15 minutes, are the PGlite tests'.)
   */
  function withHintStore(f: ReturnType<typeof fakeDeps>) {
    let clock = 0;
    const claimed = new Map<string, { claimant: string; posted: boolean; at: number }>();
    f.deps.store.claimHandleHint = async (repo, number, claimant) => {
      const key = `${repo}#${number}`;
      const held = claimed.get(key);
      if (held !== undefined) {
        const mine = held.claimant === claimant;
        if (held.posted) return mine ? "mine-posted" : "other-posted";
        if (!mine) return "other-pending";
        if (clock - held.at < 2 * 60_000) return "mine-pending";
      }
      claimed.set(key, { claimant, posted: false, at: clock });
      return "claimed";
    };
    f.deps.store.handleHintPosted = async (repo, number) => {
      const held = claimed.get(`${repo}#${number}`);
      if (held !== undefined) held.posted = true;
    };
    return Object.assign(claimed, {
      advance(ms: number) {
        clock += ms;
      },
    });
  }

  it("runs a command addressed to the App's own handle", async () => {
    const f = fakeDeps(from("author", `@${SLUG} review`), { slug: SLUG });
    expect(await handleConversation(f.deps, job())).toMatchObject({ commands: ["review"] });
    expect(f.queued).toHaveLength(1);
  });

  it("runs a command addressed to an alias, with the same permission checks", async () => {
    const f = fakeDeps(from("outsider", "@lgtmoose pause"), { slug: SLUG });
    f.deps.commandAliases = ["lgtmoose"];
    withHintStore(f);
    expect(await handleConversation(f.deps, job())).toMatchObject({
      commands: ["pause"],
      ok: false,
    });
    // An alias asks for nothing a person couldn't ask for with the real handle.
    expect(f.paused.size).toBe(0);
    expect(f.replies[0]?.body).toContain("needs write access");
    const maintainer = fakeDeps(from("lead", "@lgtmoose pause"), {
      slug: SLUG,
      permissions: { lead: "write" },
    });
    maintainer.deps.commandAliases = ["lgtmoose"];
    expect(await handleConversation(maintainer.deps, job())).toMatchObject({ ok: true });
    expect(maintainer.paused.get("acme/shop#12")).toBe("lead");
  });

  it("answers help with the real handle, whichever handle was used", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose help"), { slug: SLUG });
    f.deps.commandAliases = ["lgtmoose"];
    await handleConversation(f.deps, job());
    expect(f.replies[0]?.body).toContain(`\`@${SLUG} review\``);
    expect(f.replies[0]?.body).not.toContain("`@lgtmoose review`");
  });

  it("hints the real handle once per PR when @lgtmoose isn't an alias", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose full review"), { slug: SLUG });
    withHintStore(f);
    expect(await handleConversation(f.deps, job())).toMatchObject({ action: "ignored" });
    expect(f.queued).toEqual([]);
    expect(f.replies).toHaveLength(1);
    expect(f.replies[0]?.body).toContain(`Commands here use \`@${SLUG}\``);
    expect(f.replies[0]?.body).toContain(REPLY_MARKER);
    // A second one on the same PR gets no second hint, only a 😕 saying it did nothing.
    await handleConversation(f.deps, job({ commentId: 501, deliveryId: "d-2" }));
    expect(f.replies).toHaveLength(1);
    expect(f.reactions).toEqual(["501:confused"]);
  });

  it("sends a wrong-handle comment down the normal path without a store that records hints", async () => {
    const f = inThread("@lgtmoose ignore");
    expect(await handleConversation(f.deps, threadReply)).toMatchObject({ action: "reply" });
    expect(f.added).toEqual(["@lgtmoose ignore"]);
    expect(f.replies).toEqual([]);
  });

  it("gives no hint for an alias, a plain mention, an unknown word or the right handle", async () => {
    const cases: [string, string[]][] = [
      ["@lgtmoose review", ["lgtmoose"]],
      ["Thanks @lgtmoose", []],
      ["@lgtmoose what do you think about tabs?", []],
      [`@${SLUG} review`, []],
      ["`@lgtmoose review` in code", []],
    ];
    for (const [body, aliases] of cases) {
      const f = fakeDeps(from("dev", body), { slug: SLUG });
      f.deps.commandAliases = aliases;
      withHintStore(f);
      await handleConversation(f.deps, job());
      expect(f.replies.filter((reply) => reply.body.includes("Commands here use"))).toEqual([]);
    }
  });

  /** A wrong-handle command in one of our findings' threads, with a reply store to watch. */
  function inThread(body: string) {
    const f = fakeDeps(from("dev", body, { threadRootId: 100 }), {
      slug: SLUG,
      findings: new Map([[100, finding()]]),
    });
    const added: string[] = [];
    f.deps.replies = {
      add: async (input) => {
        added.push(input.body);
        return true;
      },
      take: async () => [],
      finish: async () => {},
      failed: async () => {},
    };
    return { ...f, added };
  }
  const threadReply = job({ kind: "review_comment", commentId: 501 });

  it("still sends a wrong-handle command in a finding's thread to the reply judge, with the hint", async () => {
    const f = inThread("@lgtmoose ignore");
    withHintStore(f);
    expect(await handleConversation(f.deps, threadReply)).toMatchObject({
      action: "reply",
      queued: true,
    });
    // The judge reads it: the person may be answering the finding.
    expect(f.added).toEqual(["@lgtmoose ignore"]);
    // It isn't run as a command.
    expect(f.declined).toEqual([]);
    expect(f.replies[0]?.body).toContain("Commands here use");
  });

  it("leaves a sentence that starts with a command word to the normal path", async () => {
    // Top level: not a command, so no hint and nothing diverted.
    for (const body of [
      "@lgtmoose help me see why this is null here",
      "cc @lgtmoose: review of this is in #12",
    ]) {
      const f = fakeDeps(from("dev", body), { slug: SLUG });
      withHintStore(f);
      expect(await handleConversation(f.deps, job())).toMatchObject({ action: "deferred" });
      expect(f.replies).toEqual([]);
      expect(f.reactions).toEqual([]);
    }
    // In a finding's thread, the judge reads it.
    const thread = inThread("@lgtmoose help me see why this is null here");
    withHintStore(thread);
    expect(await handleConversation(thread.deps, threadReply)).toMatchObject({ action: "reply" });
    expect(thread.added).toHaveLength(1);
    expect(thread.replies).toEqual([]);
  });

  it("posts the hint on a retry of the comment whose claim was never posted", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose review"), { slug: SLUG });
    const store = withHintStore(f);
    // An earlier delivery of comment 500 claimed it, then its Lambda died before posting.
    expect(await f.deps.store.claimHandleHint?.("acme/shop", 12, "500")).toBe("claimed");
    // Another comment can't take it meanwhile; as the hint may come yet, it hears nothing.
    await handleConversation(f.deps, job({ commentId: 600, deliveryId: "d-6" }));
    expect(f.replies).toEqual([]);
    expect(f.reactions).toEqual([]);
    // An overlapping delivery of comment 500 waits for the first: no hint, and no 😕.
    await handleConversation(f.deps, job());
    expect(f.replies).toEqual([]);
    expect(f.reactions).toEqual([]);
    // Once no attempt can still be posting, the retry of comment 500 posts it.
    store.advance(3 * 60_000);
    await handleConversation(f.deps, job());
    expect(f.replies).toHaveLength(1);
    expect(f.replies[0]).toMatchObject({ commentId: 500 });
    // A comment after that gets the 😕: the PR has its hint.
    await handleConversation(f.deps, job({ commentId: 700, deliveryId: "d-7" }));
    expect(f.reactions).toEqual(["700:confused"]);
  });

  it("gives no 😕 to a retry of the comment that got the hint, after a later step failed", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose review", { createdAt: "2026-11-15T00:00:03.000Z" }), {
      slug: SLUG,
    });
    withHintStore(f);
    let fail = true;
    f.deps.store.commentsThrough = async () => {
      if (fail) throw new Error("database gone");
    };
    // The hint is posted, then marking the comment handled throws: the job is retried.
    await expect(handleConversation(f.deps, job())).rejects.toThrow("database gone");
    expect(f.replies).toHaveLength(1);
    fail = false;
    expect(await handleConversation(f.deps, job())).toMatchObject({ action: "ignored" });
    expect(f.replies).toHaveLength(1);
    expect(f.reactions).toEqual([]);
  });

  it("logs a 😕 that can't be posted, and still marks the comment handled", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose review", { createdAt: "2026-11-15T00:00:03.000Z" }), {
      slug: SLUG,
    });
    withHintStore(f);
    const through: Date[] = [];
    f.deps.store.commentsThrough = async (_repo, _number, at) => {
      through.push(at);
    };
    await f.deps.store.claimHandleHint?.("acme/shop", 12, "999");
    await f.deps.store.handleHintPosted?.("acme/shop", 12);
    const github = await f.deps.github(7);
    f.deps.github = async () => ({
      ...github,
      react: async () => {
        throw new Error("HTTP 404: comment deleted");
      },
    });
    expect(await handleConversation(f.deps, job())).toMatchObject({ action: "ignored" });
    expect(f.logs.map((entry) => entry.message)).toContain("wrong-handle reaction not posted");
    expect(through).toHaveLength(1);
  });

  it("logs a wrong-handle review body after the hint: reviews take no reactions", async () => {
    const f = fakeDeps(from("author", "@lgtmoose review"), { slug: SLUG });
    withHintStore(f);
    await f.deps.store.claimHandleHint?.("acme/shop", 12, "500");
    await f.deps.store.handleHintPosted?.("acme/shop", 12);
    const review: ReviewJob = {
      kind: "review",
      deliveryId: "review-9001",
      installationId: 7,
      repo: "acme/shop",
      prNumber: 12,
      actor: "author",
      reviewId: 9001,
      receivedAt: "2026-11-15T00:00:00.000Z",
      eventAt: "2026-11-15T00:00:00.000Z",
    };
    expect(await handleConversation(f.deps, review)).toMatchObject({ action: "ignored" });
    expect(f.replies).toEqual([]);
    expect(f.logs.map((entry) => entry.message)).toContain("wrong-handle review after the hint");
  });

  it("with commandHint off, gives no hint and treats the comment as before", async () => {
    const f = inThread("@lgtmoose ignore, it's fine");
    f.deps.commandHint = false;
    withHintStore(f);
    expect(await handleConversation(f.deps, threadReply)).toMatchObject({ action: "reply" });
    expect(f.added).toEqual(["@lgtmoose ignore, it's fine"]);
    expect(f.replies).toEqual([]);
  });

  it("logs a hint that fails to post, and gives the PR's claim back", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose review"), { slug: SLUG });
    const claimed = withHintStore(f);
    const released: string[] = [];
    f.deps.store.releaseHandleHint = async (repo, number) => {
      released.push(`${repo}#${number}`);
      claimed.delete(`${repo}#${number}`);
    };
    const github = await f.deps.github(7);
    f.deps.github = async () => ({
      ...github,
      reply: async () => {
        throw new Error("HTTP 403: conversation locked");
      },
    });
    // The job carries on: nothing is thrown.
    expect(await handleConversation(f.deps, job())).toMatchObject({ action: "ignored" });
    expect(released).toEqual(["acme/shop#12"]);
    expect(f.logs.map((entry) => entry.message)).toContain("handle hint not posted");
    // A later comment can still get it.
    expect(claimed.size).toBe(0);
  });

  it("gives no hint when the App is itself called lgtmoose", async () => {
    // The default slug is `lgtmoose`: `@lgtmoose review` is a real command here.
    const f = fakeDeps(from("author", "@lgtmoose review"));
    const claimed = withHintStore(f);
    expect(await handleConversation(f.deps, job())).toMatchObject({ commands: ["review"] });
    expect(f.queued).toHaveLength(1);
    expect(f.replies.filter((reply) => reply.body.includes("Commands here use"))).toEqual([]);
    expect(claimed.size).toBe(0);
  });

  it("says nothing to a comment while another comment's hint may still be posting", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose review", { createdAt: "2026-11-15T00:00:04.000Z" }), {
      slug: SLUG,
    });
    withHintStore(f);
    // Comment 999 holds an unposted claim.
    await f.deps.store.claimHandleHint?.("acme/shop", 12, "999");
    const through: Date[] = [];
    f.deps.store.commentsThrough = async (_repo, _number, at) => {
      through.push(at);
    };
    expect(await handleConversation(f.deps, job())).toMatchObject({ action: "ignored" });
    expect(f.replies).toEqual([]);
    expect(f.reactions).toEqual([]);
    expect(through).toHaveLength(1);
  });

  it("gives the 😕 to a wrong-handle comment on a resolved finding's thread", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose ignore", { threadRootId: 100 }), {
      slug: SLUG,
      findings: new Map([[100, finding({ status: "fixed" })]]),
    });
    f.deps.replies = {
      add: async () => true,
      take: async () => [],
      finish: async () => {},
      failed: async () => {},
    };
    withHintStore(f);
    await f.deps.store.claimHandleHint?.("acme/shop", 12, "999");
    await f.deps.store.handleHintPosted?.("acme/shop", 12);
    expect(
      await handleConversation(f.deps, job({ kind: "review_comment", commentId: 501 })),
    ).toMatchObject({ action: "ignored" });
    expect(f.reactions).toEqual(["501:confused"]);
  });

  it("logs the hint in shadow mode, without posting or using it up", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose review"), { slug: SLUG, shadow: true });
    const claimed = withHintStore(f);
    await handleConversation(f.deps, job());
    expect(f.replies).toEqual([]);
    expect(f.reactions).toEqual([]);
    expect(claimed.size).toBe(0);
    expect(f.logs.map((entry) => entry.message)).toContain("shadow: handle hint not posted");
  });

  it("gives no hint without a store that records it", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose review"), { slug: SLUG });
    await handleConversation(f.deps, job());
    expect(f.replies).toEqual([]);
  });

  it("records a posted hint, and gives a thanks or a cc no hint", async () => {
    const posted: string[] = [];
    const f = fakeDeps(from("dev", "@lgtmoose review"), { slug: SLUG });
    withHintStore(f);
    f.deps.store.handleHintPosted = async (repo, number) => {
      posted.push(`${repo}#${number}`);
    };
    await handleConversation(f.deps, job());
    expect(posted).toEqual(["acme/shop#12"]);
    for (const body of ["Thanks @lgtmoose!", "Good catch @lgtmoose.", "cc @lgtmoose"]) {
      const thanks = fakeDeps(from("dev", body), { slug: SLUG });
      withHintStore(thanks);
      await handleConversation(thanks.deps, job());
      expect(thanks.replies).toEqual([]);
      expect(thanks.reactions).toEqual([]);
    }
  });

  it("hints in a submitted review's body too, addressed to its author", async () => {
    const f = fakeDeps(from("author", "LGTM\n\n@lgtmoose review"), { slug: SLUG });
    withHintStore(f);
    const review: ReviewJob = {
      kind: "review",
      deliveryId: "review-9001",
      installationId: 7,
      repo: "acme/shop",
      prNumber: 12,
      actor: "author",
      reviewId: 9001,
      receivedAt: "2026-11-15T00:00:00.000Z",
      eventAt: "2026-11-15T00:00:00.000Z",
    };
    expect(await handleConversation(f.deps, review)).toMatchObject({ action: "ignored" });
    expect(f.replies).toEqual([
      expect.objectContaining({
        kind: "review",
        commentId: 9001,
        body: expect.stringMatching(/^@author: Commands here use `@lgtmoose-acme`/),
      }),
    ]);
  });

  it("takes a trusted bot's review request addressed to an alias", async () => {
    const f = fakeDeps(from("claude[bot]", "@lgtmoose review", { authorIsBot: true }), {
      slug: SLUG,
      trustedBots: ["claude[bot]"],
    });
    f.deps.commandAliases = ["lgtmoose"];
    expect(await handleConversation(f.deps, job({ botActor: true }))).toMatchObject({
      commands: ["review"],
      ok: true,
    });
    expect(f.queued).toHaveLength(1);
    // Without the alias, the same comment asks for nothing, and a bot gets no hint.
    const plain = fakeDeps(from("claude[bot]", "@lgtmoose review", { authorIsBot: true }), {
      slug: SLUG,
      trustedBots: ["claude[bot]"],
    });
    withHintStore(plain);
    expect(await handleConversation(plain.deps, job({ botActor: true }))).toMatchObject({
      action: "ignored",
    });
    expect(plain.queued).toEqual([]);
    expect(plain.replies).toEqual([]);
  });
});

describe("override (NIC-1241)", () => {
  const checks = [
    {
      name: "migration-rollback",
      instruction: "A migration has a rollback.",
      mode: "error" as const,
    },
  ];
  const decided = (result: "pass" | "fail", overridden = false, headSha = HEAD) => ({
    headSha,
    base: "{}",
    name: "migration-rollback",
    instruction: "A migration has a rollback.",
    mode: "error" as const,
    result,
    overridden,
  });

  it("records an override from someone with write access, in the database, with the check's mode", async () => {
    const store = memoryNamedCheckStore();
    const f = fakeDeps(from("maintainer", "@lgtmoose override migration-rollback"), {
      permissions: { maintainer: "write" },
      checks,
    });
    f.deps.namedChecks = store;
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: true, replied: true });
    expect(f.replies[0]?.body).toContain("Recorded");
    expect(f.asked).toContain(`checks@${"b".repeat(40)}`);
    expect(await store.overrides("acme/shop", 12)).toEqual([
      {
        name: "migration-rollback",
        instruction: "A migration has a rollback.",
        mode: "error",
        login: "maintainer",
      },
    ]);
    // The head isn't reviewed yet: nothing is queued. The reply says what applies it, and what to
    // do if a review already posting missed it.
    expect(f.queued).toEqual([]);
    expect(f.replies[0]?.body).toContain(`next decision on ${HEAD.slice(0, 7)}`);
    expect(f.replies[0]?.body).toContain("`@lgtmoose review` decides again");
  });

  it("records no override from an edited comment (NIC-2278)", async () => {
    const store = memoryNamedCheckStore();
    const f = fakeDeps(
      from("maintainer", "@lgtmoose override migration-rollback", { edited: true }),
      { permissions: { maintainer: "write" }, checks, reviewed: true },
    );
    f.deps.namedChecks = store;
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: false, replied: true });
    expect(f.replies[0]?.body).toBe(
      `Not overridden: the comment was edited, so I can't tell who asked. Post it as a new comment.\n\n${REPLY_MARKER}`,
    );
    expect(await store.overrides("acme/shop", 12)).toEqual([]);
    expect(f.queued).toEqual([]);
  });

  it("keeps no override for a check the base no longer has", async () => {
    const store = memoryNamedCheckStore();
    await store.saveOverride(
      "acme/shop",
      12,
      { name: "gone", instruction: "Old.", mode: "error", login: "lead" },
      [{ name: "gone" }],
    );
    const f = fakeDeps(from("maintainer", "@lgtmoose override migration-rollback"), {
      permissions: { maintainer: "write" },
      checks,
    });
    f.deps.namedChecks = store;
    await handleConversation(f.deps, job());
    expect((await store.overrides("acme/shop", 12)).map((row) => row.name)).toEqual([
      "migration-rollback",
    ]);
  });

  it("keeps the override of a check the base turned off when another is overridden, and drops one it removed", async () => {
    const openapi = {
      name: "openapi",
      instruction: "The OpenAPI file is updated.",
      mode: "error" as const,
    };
    const store = memoryNamedCheckStore();
    await store.saveOverride("acme/shop", 12, { ...openapi, login: "lead" }, [...checks, openapi]);
    const overrideRollback = async (
      base: { name: string; instruction: string; mode: "off" | "warning" | "error" }[],
    ) => {
      const f = fakeDeps(from("maintainer", "@lgtmoose override migration-rollback"), {
        permissions: { maintainer: "write" },
        checks: base,
      });
      f.deps.namedChecks = store;
      expect(await handleConversation(f.deps, job())).toMatchObject({ ok: true });
      return (await store.overrides("acme/shop", 12)).map((row) => row.name).toSorted();
    };
    // The base turns openapi off; then someone overrides another check.
    expect(await overrideRollback([...checks, { ...openapi, mode: "off" }])).toEqual([
      "migration-rollback",
      "openapi",
    ]);
    // Once the base no longer defines it at all, its override goes.
    expect(await overrideRollback(checks)).toEqual(["migration-rollback"]);
  });

  it("refuses a check that passed at the head, and records nothing", async () => {
    const store = memoryNamedCheckStore();
    await store.recordDecision("acme/shop", 12, [decided("pass")]);
    const f = fakeDeps(from("maintainer", "@lgtmoose override migration-rollback"), {
      permissions: { maintainer: "write" },
      checks,
      reviewed: true,
    });
    f.deps.namedChecks = store;
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: false });
    expect(f.replies[0]?.body).toContain(`passed at ${HEAD.slice(0, 7)}`);
    expect(await store.overrides("acme/shop", 12)).toEqual([]);
    expect(f.queued).toEqual([]);
    // One that passed at an earlier commit can still be overridden here.
    await store.recordDecision("acme/shop", 12, [decided("pass", false, "e".repeat(40))]);
    const again = fakeDeps(from("maintainer", "@lgtmoose override migration-rollback"), {
      permissions: { maintainer: "write" },
      checks,
    });
    again.deps.namedChecks = store;
    expect(await handleConversation(again.deps, job())).toMatchObject({ ok: true });
  });

  it("on a reviewed head, asks for a claims-only run that decides again with the override", async () => {
    const store = memoryNamedCheckStore();
    await store.recordDecision("acme/shop", 12, [decided("fail")]);
    const f = fakeDeps(from("maintainer", "@lgtmoose override `migration-rollback`"), {
      permissions: { maintainer: "write" },
      checks,
      reviewed: true,
    });
    f.deps.namedChecks = store;
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: true, replied: true });
    expect(f.queued).toEqual([
      expect.objectContaining({
        kind: "pr_updated",
        requested: "review",
        claimsOnly: true,
        overrideDecision: true,
        repo: "acme/shop",
        prNumber: 12,
        actor: "maintainer",
      }),
    ]);
    expect(f.replies[0]?.body).toContain("is being made again");
    // The run it queued may be dropped beside a review already under way: the reply says what then.
    expect(f.replies[0]?.body).toContain(
      "If a review already under way posts without it, `@lgtmoose review` decides again with it.",
    );
  });

  describe("after a force-push back to an older reviewed commit (NIC-2199)", () => {
    const at = async (body: string, options: { reviewed: boolean }) => {
      const store = memoryNamedCheckStore();
      // The last decision was at a later commit.
      await store.recordDecision("acme/shop", 12, [decided("fail", false, "e".repeat(40))]);
      const f = fakeDeps(from("maintainer", body), {
        permissions: { maintainer: "write" },
        checks,
        pendingFixClaims: false,
        reviewed: options.reviewed,
        lastReviewed: "e".repeat(40),
      });
      f.deps.namedChecks = store;
      const result = await handleConversation(f.deps, job());
      return { f, result, overrides: await store.overrides("acme/shop", 12) };
    };

    it("turns an override away, records nothing and starts nothing", async () => {
      const { f, result, overrides } = await at("@lgtmoose override migration-rollback", {
        reviewed: true,
      });
      expect(result).toMatchObject({ ok: false, replied: true });
      expect(f.queued).toEqual([]);
      expect(overrides).toEqual([]);
      const reply = f.replies[0]?.body ?? "";
      expect(reply).toContain("Not overridden");
      expect(reply).toContain("isn't the last commit reviewed");
      expect(reply).toContain("`@lgtmoose review`");
    });

    it("queues the `review` the reply asks for, as a review someone asked for", async () => {
      const { f } = await at("@lgtmoose review", { reviewed: true });
      expect(f.queued).toEqual([expect.objectContaining({ requested: "review" })]);
      expect(f.queued[0]).not.toHaveProperty("overrideDecision");
    });

    it("records an override on a commit that was never reviewed, for its review", async () => {
      const { f, result, overrides } = await at("@lgtmoose override migration-rollback", {
        reviewed: false,
      });
      expect(result).toMatchObject({ ok: true });
      expect(overrides).toMatchObject([{ name: "migration-rollback" }]);
      expect(f.queued).toEqual([]);
      expect(f.replies[0]?.body).toContain("next decision");
    });
  });

  it("refuses an override on a closed pull request, and records nothing", async () => {
    const store = memoryNamedCheckStore();
    const f = fakeDeps(from("maintainer", "@lgtmoose override migration-rollback"), {
      permissions: { maintainer: "write" },
      checks,
      open: false,
    });
    f.deps.namedChecks = store;
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: false });
    expect(f.replies[0]?.body).toContain("closed");
    expect(await store.overrides("acme/shop", 12)).toEqual([]);
    expect(f.queued).toEqual([]);
  });

  it("lets `review` decide again when the head has no recorded decision and an override applies", async () => {
    const store = memoryNamedCheckStore();
    await store.saveOverride(
      "acme/shop",
      12,
      { ...checks[0], login: "lead" } as Parameters<typeof store.saveOverride>[2],
      checks,
    );
    const f = fakeDeps(from("maintainer", "@lgtmoose review"), {
      permissions: { maintainer: "write" },
      reviewed: true,
      pendingFixClaims: false,
      checks,
    });
    f.deps.namedChecks = store;
    await handleConversation(f.deps, job());
    expect(f.queued).toEqual([expect.objectContaining({ requested: "review", claimsOnly: true })]);
    // Someone asked: not marked as an override's own decision (NIC-2196).
    expect(f.queued[0]).not.toHaveProperty("overrideDecision");
  });

  it("queues a `review` in the same comment as an override as a request of its own (NIC-2196)", async () => {
    const store = memoryNamedCheckStore();
    await store.recordDecision("acme/shop", 12, [decided("fail")]);
    const f = fakeDeps(
      from("maintainer", "@lgtmoose override migration-rollback\n@lgtmoose review"),
      { permissions: { maintainer: "write" }, reviewed: true, pendingFixClaims: false, checks },
    );
    f.deps.namedChecks = store;
    await handleConversation(f.deps, job());
    expect(f.queued.map((queued) => queued.overrideDecision)).toEqual([true, undefined]);
    expect(new Set(f.queued.map((queued) => queued.deliveryId)).size).toBe(2);
  });

  it("decides again when the head's decision wasn't recorded and an earlier head's passed", async () => {
    const store = memoryNamedCheckStore();
    // The check passed at an earlier commit; this head's decision posted but wasn't recorded.
    await store.recordDecision("acme/shop", 12, [decided("pass", false, "e".repeat(40))]);
    const override = fakeDeps(from("maintainer", "@lgtmoose override migration-rollback"), {
      permissions: { maintainer: "write" },
      checks,
      reviewed: true,
    });
    override.deps.namedChecks = store;
    expect(await handleConversation(override.deps, job())).toMatchObject({ ok: true });
    expect(override.queued).toEqual([
      expect.objectContaining({ requested: "review", claimsOnly: true }),
    ]);
    expect(override.replies[0]?.body).toContain("is being made again");
    // `review` agrees: it decides again too, rather than saying the head is reviewed.
    const f = fakeDeps(from("maintainer", "@lgtmoose review"), {
      permissions: { maintainer: "write" },
      reviewed: true,
      pendingFixClaims: false,
      checks,
    });
    f.deps.namedChecks = store;
    await handleConversation(f.deps, job());
    expect(f.queued).toEqual([expect.objectContaining({ requested: "review", claimsOnly: true })]);
  });

  it("doesn't queue a re-decision for an override the head's decision already counts", async () => {
    const store = memoryNamedCheckStore();
    await store.saveOverride(
      "acme/shop",
      12,
      { ...checks[0], login: "lead" } as Parameters<typeof store.saveOverride>[2],
      checks,
    );
    await store.recordDecision("acme/shop", 12, [decided("fail", true)]);
    const f = fakeDeps(from("maintainer", "@lgtmoose override migration-rollback"), {
      permissions: { maintainer: "write" },
      checks,
      reviewed: true,
    });
    f.deps.namedChecks = store;
    expect(await handleConversation(f.deps, job())).toMatchObject({ ok: true, replied: true });
    expect(f.queued).toEqual([]);
    expect(f.replies[0]?.body).toContain(
      `The decision for ${HEAD.slice(0, 7)} already reflects it.`,
    );
  });

  it("decides again when the base changed or added a check since the head's decision", async () => {
    const asked = { name: "migration-rollback", instruction: "A migration has a rollback." };
    const variants: { name: string; instruction: string; mode: "error" | "warning" | "off" }[][] = [
      [{ ...asked, mode: "error", instruction: "A migration has a tested rollback." }],
      [{ ...asked, mode: "warning" }],
      [
        ...checks,
        { name: "openapi", instruction: "The OpenAPI file is updated.", mode: "error" as const },
      ],
    ];
    for (const now of variants) {
      const store = memoryNamedCheckStore();
      // The head's decision failed the check, as it was asked then, and counted an override.
      await store.saveOverride(
        "acme/shop",
        12,
        { ...checks[0], login: "lead" } as Parameters<typeof store.saveOverride>[2],
        checks,
      );
      await store.recordDecision("acme/shop", 12, [decided("fail", true)]);
      const override = fakeDeps(from("maintainer", "@lgtmoose override migration-rollback"), {
        permissions: { maintainer: "write" },
        checks: now,
        reviewed: true,
      });
      override.deps.namedChecks = store;
      expect(await handleConversation(override.deps, job())).toMatchObject({ ok: true });
      expect(override.queued).toEqual([
        expect.objectContaining({ requested: "review", claimsOnly: true }),
      ]);
      expect(override.replies[0]?.body).toContain("is being made again");
      const review = fakeDeps(from("maintainer", "@lgtmoose review"), {
        permissions: { maintainer: "write" },
        reviewed: true,
        pendingFixClaims: false,
        checks: now,
      });
      review.deps.namedChecks = store;
      await handleConversation(review.deps, job());
      expect(review.queued).toEqual([
        expect.objectContaining({ requested: "review", claimsOnly: true }),
      ]);
    }
  });

  it("decides again when the base adds a check after the head was decided with none", async () => {
    const store = memoryNamedCheckStore();
    // The head was reviewed while the base asked no checks: an empty decision, no rows.
    await store.recordDecision("acme/shop", 12, []);
    const reviewed = () => {
      const f = fakeDeps(from("maintainer", "@lgtmoose review"), {
        permissions: { maintainer: "write" },
        reviewed: true,
        pendingFixClaims: false,
        checks,
      });
      f.deps.namedChecks = store;
      return f;
    };
    // Then the base adds an error-mode check.
    const f = reviewed();
    await handleConversation(f.deps, job());
    expect(f.queued).toEqual([expect.objectContaining({ requested: "review", claimsOnly: true })]);
    // Once that run records its decision, which asked the check, `review` has nothing to redo.
    await store.recordDecision("acme/shop", 12, [decided("fail")]);
    const again = reviewed();
    await handleConversation(again.deps, job());
    expect(again.queued).toEqual([]);
    expect(again.replies[0]?.body).toContain("is already reviewed");
  });

  it("says `review` has nothing to decide again when the store can't be read", async () => {
    const store = memoryNamedCheckStore();
    await store.saveOverride(
      "acme/shop",
      12,
      { ...checks[0], login: "lead" } as Parameters<typeof store.saveOverride>[2],
      checks,
    );
    store.decided = async () => {
      throw new Error("connection reset");
    };
    const f = fakeDeps(from("maintainer", "@lgtmoose review"), {
      permissions: { maintainer: "write" },
      reviewed: true,
      pendingFixClaims: false,
      checks,
    });
    f.deps.namedChecks = store;
    await handleConversation(f.deps, job());
    expect(f.queued).toEqual([]);
    expect(f.replies[0]?.body).toContain("is already reviewed");
  });

  it("says the head is reviewed once the base turns every check off, though an override is unapplied", async () => {
    const store = memoryNamedCheckStore();
    await store.recordDecision("acme/shop", 12, [decided("fail")]);
    await store.saveOverride(
      "acme/shop",
      12,
      { ...checks[0], login: "lead" } as Parameters<typeof store.saveOverride>[2],
      checks,
    );
    const f = fakeDeps(from("maintainer", "@lgtmoose review"), {
      permissions: { maintainer: "write" },
      reviewed: true,
      pendingFixClaims: false,
      checks: [
        { name: "migration-rollback", instruction: "A migration has a rollback.", mode: "off" },
      ],
    });
    f.deps.namedChecks = store;
    await handleConversation(f.deps, job());
    expect(f.queued).toEqual([]);
    expect(f.replies[0]?.body).toContain("is already reviewed");
  });

  it("lets `review` on a reviewed head decide again when an override saved since changes it", async () => {
    const store = memoryNamedCheckStore();
    // The head's decision counted the check; an override was saved while it was posting.
    await store.recordDecision("acme/shop", 12, [decided("fail")]);
    await store.saveOverride(
      "acme/shop",
      12,
      { ...checks[0], login: "lead" } as Parameters<typeof store.saveOverride>[2],
      checks,
    );
    const f = fakeDeps(from("maintainer", "@lgtmoose review"), {
      permissions: { maintainer: "write" },
      reviewed: true,
      pendingFixClaims: false,
      checks,
    });
    f.deps.namedChecks = store;
    await handleConversation(f.deps, job());
    expect(f.queued).toEqual([expect.objectContaining({ requested: "review", claimsOnly: true })]);
    // Once a decision counted it, `review` says the head is reviewed, as before.
    await store.recordDecision("acme/shop", 12, [decided("fail", true)]);
    const again = fakeDeps(from("maintainer", "@lgtmoose review"), {
      permissions: { maintainer: "write" },
      reviewed: true,
      pendingFixClaims: false,
      checks,
    });
    again.deps.namedChecks = store;
    await handleConversation(again.deps, job());
    expect(again.queued).toEqual([]);
    expect(again.replies[0]?.body).toContain("is already reviewed");
  });

  it("refuses the pull request's author unless decline.blocking_by allows them, and refuses a thread", async () => {
    const author = fakeDeps(from("author", "@lgtmoose override migration-rollback"), {
      permissions: { author: "write" },
      pullAuthor: "author",
      checks,
    });
    author.deps.namedChecks = memoryNamedCheckStore();
    expect(await handleConversation(author.deps, job())).toMatchObject({ ok: false });
    expect(author.replies[0]?.body).toContain("decline.blocking_by");

    const thread = fakeDeps(
      from("maintainer", "@lgtmoose override migration-rollback", { threadRootId: 1 }),
      { permissions: { maintainer: "write" }, checks },
    );
    thread.deps.namedChecks = memoryNamedCheckStore();
    expect(
      await handleConversation(thread.deps, job({ kind: "review_comment", commentId: 9 })),
    ).toMatchObject({ ok: false });
    expect(thread.replies[0]?.body).toContain("not in a thread");
  });
});

describe("conversationBatch multi-tenant gating and tenantId propagation (NIC-1561)", () => {
  const TENANT_A = "11111111-1111-4111-8111-111111111111";

  it("drops inactive or unknown installations cleanly and forwards tenantId for active tenants", async () => {
    const { conversationBatch } = await import("./conversation-lambda.js");
    const logged: { message: string; fields?: Record<string, unknown> }[] = [];
    const f = fakeDeps(from("maintainer", "@lgtmoose review"), {
      permissions: { maintainer: "write" },
    });
    const startedVerify: unknown[] = [];
    f.deps.startVerifyRun = async (run) => {
      startedVerify.push(run);
    };

    const result = await conversationBatch(
      {
        multiTenant: true,
        resolveTenant: async (installationId) =>
          installationId === 77
            ? { allowed: true, tenantId: TENANT_A, status: "active" }
            : {
                allowed: false,
                reason: "inactive_tenant",
                tenantId: TENANT_A,
                status: "suspended",
              },
        depsForTenant: () => f.deps,
        log: (message, fields) => {
          logged.push({ message, ...(fields === undefined ? {} : { fields }) });
        },
      },
      [
        {
          messageId: "m-suspended",
          body: JSON.stringify(job({ installationId: 88, deliveryId: "d-susp" })),
          attributes: { MessageGroupId: "acme/shop#12" },
        },
        {
          messageId: "m-active",
          body: JSON.stringify(job({ installationId: 77, deliveryId: "d-act" })),
          attributes: { MessageGroupId: "acme/shop#12" },
        },
      ],
    );

    expect(result).toEqual({ batchItemFailures: [] });
    expect(logged).toContainEqual(
      expect.objectContaining({
        message: "tenant gate dropped delivery",
        fields: expect.objectContaining({
          Component: "conversation",
          Reason: "inactive_tenant",
          installationId: 88,
          tenantStatus: "suspended",
        }),
      }),
    );
    expect(f.queued).toHaveLength(1);
    expect(f.queued[0]).toMatchObject({
      requested: "review",
      installationId: 77,
      tenantId: TENANT_A,
    });
  });

  it("answers a command from before a rename under the repository's new name (NIC-2501)", async () => {
    const { conversationBatch } = await import("./conversation-lambda.js");
    const f = fakeDeps(from("maintainer", "@lgtmoose review"), {
      permissions: { maintainer: "write" },
    });
    const asked: unknown[] = [];
    const eventAt = "2026-12-20T10:00:00.000Z";
    const late = job({ repo: "acme/old", githubRepoId: 71, eventAt });
    await conversationBatch(
      {
        multiTenant: true,
        resolveTenant: async (_, repo, rename) => {
          asked.push({ repo, ...rename });
          return { allowed: true, tenantId: TENANT_A, status: "active", repo: "acme/shop" };
        },
        depsForTenant: () => f.deps,
        log: () => undefined,
      },
      [{ messageId: "m-late", body: JSON.stringify(late) }],
    );
    expect(asked).toEqual([{ repo: "acme/old", githubRepoId: 71, eventAt: new Date(eventAt) }]);
    expect(f.queued).toEqual([expect.objectContaining({ repo: "acme/shop" })]);
  });

  it("loads and caches per-tenant runtime setting overrides inside createMultiTenantConversationGate", async () => {
    const { conversationBatch, createMultiTenantConversationGate } =
      await import("./conversation-lambda.js");
    const TENANT_B = "22222222-2222-4222-8222-222222222222";
    const readOverrides = vi.fn(async (tenantId: string) =>
      tenantId === TENANT_A ? { shadow: true } : { shadow: false, commandAliases: ["bot-b"] },
    );
    const seenByTenant: { tenantId: string; shadow: boolean; aliases: readonly string[] }[] = [];
    const repliesByTenant = new Map<string, { body: string }[]>();
    const gate = createMultiTenantConversationGate({
      resolveTenant: async (installationId) =>
        installationId === 10
          ? { allowed: true, tenantId: TENANT_A, status: "active" }
          : { allowed: true, tenantId: TENANT_B, status: "active" },
      readOverrides,
      runtimeFile: {
        shadow: true,
        maxExplanations: 5,
        commandHint: true,
        commandAliases: [],
        learnings: { maxPendingPerAuthor: 5, repeatThreshold: 2 },
      },
      depsForTenant: (runtime, tenantId) => {
        seenByTenant.push({
          tenantId,
          shadow: runtime.shadow,
          aliases: runtime.commandAliases,
        });
        const f = fakeDeps(from("maintainer", "@lgtmoose help"), {
          permissions: { maintainer: "write" },
        });
        f.deps.shadow = runtime.shadow;
        f.deps.commandAliases = runtime.commandAliases;
        repliesByTenant.set(tenantId, f.replies);
        return f.deps;
      },
      log: () => undefined,
    });

    await conversationBatch(gate, [
      {
        messageId: "m-a1",
        body: JSON.stringify(job({ installationId: 10, deliveryId: "d-a1" })),
        attributes: { MessageGroupId: "acme/a#1" },
      },
      {
        messageId: "m-a2",
        body: JSON.stringify(job({ installationId: 10, deliveryId: "d-a2" })),
        attributes: { MessageGroupId: "acme/a#2" },
      },
      {
        messageId: "m-b1",
        body: JSON.stringify(job({ installationId: 20, deliveryId: "d-b1" })),
        attributes: { MessageGroupId: "acme/b#1" },
      },
    ]);

    expect(readOverrides).toHaveBeenCalledTimes(2);
    expect(seenByTenant).toEqual([
      { tenantId: TENANT_A, shadow: true, aliases: [] },
      { tenantId: TENANT_B, shadow: false, aliases: ["bot-b"] },
    ]);
    // Tenant A kept shadow: true (no reply written), while Tenant B got shadow: false (replied).
    expect(repliesByTenant.get(TENANT_A)).toHaveLength(0);
    expect(repliesByTenant.get(TENANT_B)).toHaveLength(1);
  });

  it("goes on without a tenant's invalid commandHint, and fails only the tenant with an invalid shadow (NIC-2491)", async () => {
    const { conversationBatch, createMultiTenantConversationGate } =
      await import("./conversation-lambda.js");
    const overrides: Record<string, Record<string, unknown>> = {
      hintless: { commandHint: "not-valid" },
      broken: { commandHint: "not-valid", shadow: "not-valid" },
      fine: { commandHint: true },
    };
    const tenants = ["hintless", "broken", "fine"];
    const hints: Record<string, boolean> = {};
    const logs: [string, Record<string, unknown> | undefined][] = [];
    const gate = createMultiTenantConversationGate({
      resolveTenant: async (id) => ({
        allowed: true,
        tenantId: tenants[id - 1] ?? "",
        status: "active",
      }),
      readOverrides: async (tenantId) => overrides[tenantId] ?? {},
      runtimeFile: {
        shadow: true,
        maxExplanations: 5,
        commandHint: true,
        commandAliases: [],
        learnings: {},
      },
      depsForTenant: (runtime, tenantId) => {
        hints[tenantId] = runtime.commandHint;
        return fakeDeps(from("maintainer", "@lgtmoose help"), {}).deps;
      },
      log: (message, fields) => logs.push([message, fields]),
    });

    const result = await conversationBatch(
      gate,
      [1, 1, 2, 3].map((installationId, index) => ({
        messageId: `m-${index}`,
        body: JSON.stringify(job({ installationId, deliveryId: `d-${index}` })),
        attributes: { MessageGroupId: `acme/${index}#1` },
      })),
    );

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: "m-2" }]);
    expect(hints).toEqual({ hintless: false, fine: true });
    // Once for the tenant's two jobs, and by name.
    expect(logs.filter(([, fields]) => fields?.sections !== undefined)).toEqual([
      [expect.any(String), { tenantId: "hintless", sections: ["commandHint"] }],
    ]);
  });
});

describe("findings saved without their review comment ID (NIC-1815)", () => {
  /**
   * `ignore` in the thread of comment 900, whose finding was saved with no comment ID. The
   * thread's root is written by `rootAuthor`; the PR's review comments are `listed`.
   */
  function unlinkedThread(
    rootAuthor: string,
    listed: ListedReviewComment[] | "fail" = [ours(900)],
  ) {
    const findings = new Map<number, StoredFinding>();
    const reply = from("author", "@lgtmoose ignore", { threadRootId: 900 });
    const f = fakeDeps(reply, { findings });
    const github = f.deps.github.bind(f.deps);
    const reads: string[] = [];
    const links: { findingId: string; commentId: number }[] = [];
    f.deps.github = async (installationId) => ({
      ...(await github(installationId)),
      comment: async (_kind, _repo, id) => {
        reads.push(`comment ${id}`);
        return id === 900 ? from(rootAuthor, "Off by one", { authorIsBot: true }) : reply;
      },
      reviewComments: async () => {
        reads.push("review comments");
        if (listed === "fail") throw new Error("GitHub answered 502");
        return listed;
      },
    });
    f.deps.store.unlinkedFindings = async () => {
      reads.push("unlinked");
      return [
        { id: "f-1", tracked: true, reviewId: 55, path: "src/a.ts", side: "RIGHT", line: 10 },
      ];
    };
    f.deps.store.linkComments = async (linked) => {
      for (const link of linked) {
        links.push(link);
        findings.set(link.commentId, finding());
      }
      return linked.length;
    };
    return { ...f, reads, links };
  }
  const ours = (id: number): ListedReviewComment => ({
    id,
    pull_request_review_id: 55,
    path: "src/a.ts",
    side: "RIGHT",
    line: 10,
    user: { login: "lgtmoose[bot]", type: "Bot" },
  });
  const inThread = job({ kind: "review_comment", commentId: 901 });

  it("links the finding to our thread's root, then acts on it", async () => {
    const f = unlinkedThread("lgtmoose[bot]");
    expect(await handleConversation(f.deps, inThread)).toMatchObject({ ok: true });
    expect(f.links).toEqual([{ findingId: "f-1", commentId: 900 }]);
    expect(f.declined).toEqual(["f-1"]);
  });

  it("links nothing in a thread someone else started", async () => {
    for (const author of ["dev", "other[bot]"]) {
      const f = unlinkedThread(author);
      expect(await handleConversation(f.deps, inThread)).toMatchObject({ ok: false });
      expect(f.reads).not.toContain("review comments");
      expect(f.links).toEqual([]);
      expect(f.declined).toEqual([]);
    }
  });

  it("links nothing to another review's comment, or when the comments can't be read", async () => {
    const other = unlinkedThread("lgtmoose[bot]", [{ ...ours(900), pull_request_review_id: 54 }]);
    expect(await handleConversation(other.deps, inThread)).toMatchObject({ ok: false });
    expect(other.links).toEqual([]);
    const failed = unlinkedThread("lgtmoose[bot]", "fail");
    expect(await handleConversation(failed.deps, inThread)).toMatchObject({ ok: false });
    expect(failed.links).toEqual([]);
    expect(failed.logs.map((entry) => entry.message)).toContain(
      "findings not linked to their review comments",
    );
  });

  it("asks GitHub nothing when the PR has no unlinked finding", async () => {
    const f = unlinkedThread("lgtmoose[bot]");
    f.deps.store.unlinkedFindings = async () => {
      f.reads.push("unlinked");
      return [];
    };
    await handleConversation(f.deps, inThread);
    // The root is read once the lookup misses, to answer on our own thread (NIC-1816).
    expect(f.reads).toEqual(["comment 901", "unlinked", "comment 900"]);
  });
});

describe("our threads with no finding linked (NIC-1816)", () => {
  /**
   * `body` in the thread of comment 900, written by `rootAuthor`, which no finding is linked to.
   * With `relink`, the PR has an unlinked finding the re-link can't match to comment 900.
   */
  function ourThread(
    body: string,
    rootAuthor = "lgtmoose[bot]",
    options: { shadow?: boolean; relink?: boolean } = {},
  ) {
    const reply = from("dev", body, { threadRootId: 900 });
    const f = fakeDeps(reply, { shadow: options.shadow === true });
    const github = f.deps.github.bind(f.deps);
    const reads: string[] = [];
    f.deps.github = async (installationId) => ({
      ...(await github(installationId)),
      comment: async (_kind, _repo, id) => {
        reads.push(`comment ${id}`);
        return id === 900
          ? from(rootAuthor, "Off by one", { authorIsBot: rootAuthor.endsWith("[bot]") })
          : reply;
      },
      reviewComments: async () => {
        reads.push("review comments");
        return [];
      },
    });
    const added: unknown[] = [];
    f.deps.replies = {
      add: async (input) => {
        added.push(input);
        return true;
      },
      take: async () => [],
      finish: async () => {},
      failed: async () => {},
    };
    if (options.relink === true) {
      f.deps.store.unlinkedFindings = async () => [
        { id: "f-9", tracked: true, reviewId: 55, path: "src/a.ts", side: "RIGHT", line: 10 },
      ];
      f.deps.store.linkComments = async () => 0;
    }
    const warnings = () =>
      f.logs.filter(
        (entry) => entry.message === "warning: reply on our thread with no finding linked",
      );
    return { ...f, reads, added, warnings };
  }
  const inThread = job({ kind: "review_comment", commentId: 901 });
  const answer = unlinkedThreadReply("acme/shop", 12, {});

  it("names the organization in that answer, with several tenants (NIC-2509)", async () => {
    expect(answer).not.toContain("--org");
    // A reply, a command, and an `explain`: each its own way to the answer.
    for (const text of ["Is this still a problem?", "@lgtmoose ignore", "@lgtmoose explain"]) {
      const f = ourThread(text, "lgtmoose[bot]", { relink: true });
      f.deps.answers = { ...f.deps.answers, multiTenant: true };
      await handleConversation(f.deps, inThread);
      expect(f.replies[0]?.body).toContain(
        '`lgtmoose findings ack <id> declined --reason "…" --org acme`',
      );
    }
  });

  it("answers a reply on our thread with how to decline the finding, and warns", async () => {
    for (const relink of [false, true]) {
      const f = ourThread("Is this still a problem?", "lgtmoose[bot]", { relink });
      expect(await handleConversation(f.deps, inThread)).toEqual({
        action: "unlinked",
        replied: true,
      });
      expect(f.replies).toEqual([
        { kind: "review_comment", commentId: 901, body: `${answer}\n\n${REPLY_MARKER}` },
      ]);
      expect(f.added).toEqual([]);
      expect(f.queued).toEqual([]);
      expect(f.warnings()).toHaveLength(1);
      expect(f.warnings()[0]?.fields).toMatchObject({
        Component: "conversation",
        UnlinkedFindingThread: 1,
        repo: "acme/shop",
        prNumber: 12,
        commentId: 901,
        threadRootId: 900,
        _aws: {
          CloudWatchMetrics: [
            {
              Namespace: "LGTMoose",
              Dimensions: [["Component"]],
              Metrics: [{ Name: "UnlinkedFindingThread", Unit: "Count" }],
            },
          ],
        },
      });
      // The re-link was tried first, and found nothing to link.
      if (relink) expect(f.reads).toContain("review comments");
    }
  });

  it("leaves a trivial reply alone, however often it comes, and answers a later real one (NIC-1830)", async () => {
    for (const body of ["thanks", "Ok.", "👍"]) {
      const f = ourThread(body);
      const claimed: string[] = [];
      f.deps.store.claimCommentReply = async (_repo, _number, key) => {
        if (claimed.includes(key)) return false;
        claimed.push(key);
        return true;
      };
      // A retry or a redelivery of the comment does the same.
      for (let delivery = 0; delivery < 2; delivery += 1) {
        expect(await handleConversation(f.deps, inThread)).toEqual({
          action: "ignored",
          reason: "nothing to answer",
        });
      }
      expect(claimed).toEqual([]);
      expect(f.replies).toEqual([]);
      expect(f.reactions).toEqual([]);
      expect(f.added).toEqual([]);
      expect(f.queued).toEqual([]);
      // The thread still has no finding linked, which the alarm is about.
      expect(f.warnings()).toHaveLength(2);

      // The next reply in the thread, against the same store.
      const later = ourThread("Is this still a problem?");
      later.deps.store = f.deps.store;
      const next = job({ kind: "review_comment", commentId: 902 });
      expect(await handleConversation(later.deps, next)).toEqual({
        action: "unlinked",
        replied: true,
      });
      expect(later.replies.map((entry) => entry.commentId)).toEqual([902]);
      expect(claimed).toEqual(["review_comment:902"]);
    }
  });

  it("says where to find the finding's ID and how to decline it", () => {
    expect(answer).toBe(
      "I can't link this thread to one of my findings, so I can't act on replies here. " +
        "To decline the finding, find its ID on this pull request's page on the dashboard, " +
        "or with `lgtmoose findings acme/shop#12`. Then use Decline on the dashboard, or " +
        '`lgtmoose findings ack <id> declined --reason "…"`.',
    );
  });

  it("stays silent on a thread a person or another bot started", async () => {
    for (const author of ["dev", "other[bot]"]) {
      const f = ourThread("Is this still a problem?", author);
      expect(await handleConversation(f.deps, inThread)).toEqual({
        action: "ignored",
        reason: "not one of our findings' threads",
      });
      expect(f.replies).toEqual([]);
      expect(f.reactions).toEqual([]);
      expect(f.warnings()).toEqual([]);
    }
  });

  it("only logs the answer in shadow mode", async () => {
    const f = ourThread("Is this still a problem?", "lgtmoose[bot]", { shadow: true });
    expect(await handleConversation(f.deps, inThread)).toEqual({
      action: "unlinked",
      replied: false,
    });
    expect(f.replies).toEqual([]);
    expect(f.warnings()).toHaveLength(1);
    expect(f.logs.map((entry) => entry.message)).toContain(
      "shadow: unlinked thread reply not posted",
    );
  });

  it("answers ignore, remember and explain there once, instead of 'not my finding'", async () => {
    for (const body of [
      "@lgtmoose ignore",
      "@lgtmoose remember",
      "@lgtmoose explain",
      "@lgtmoose ignore\n@lgtmoose remember\n@lgtmoose explain",
    ]) {
      const f = ourThread(body);
      expect(await handleConversation(f.deps, inThread)).toMatchObject({
        action: "commands",
        ok: false,
        replied: true,
      });
      expect(f.reactions).toEqual(["901:confused"]);
      expect(f.replies).toEqual([
        { kind: "review_comment", commentId: 901, body: `${answer}\n\n${REPLY_MARKER}` },
      ]);
      expect(f.warnings()).toHaveLength(1);
    }
  });

  it("keeps the old answers to commands on a thread someone else started", async () => {
    const ignore = ourThread("@lgtmoose ignore", "dev");
    await handleConversation(ignore.deps, inThread);
    expect(ignore.replies.map((entry) => entry.body)).toEqual([
      `This thread isn't one of my findings.\n\n${REPLY_MARKER}`,
    ]);
    const explain = ourThread("@lgtmoose explain", "dev");
    await handleConversation(explain.deps, inThread);
    expect(explain.replies.map((entry) => entry.body)).toEqual([
      `I have no finding there.\n\n${REPLY_MARKER}`,
    ]);
    expect([...ignore.warnings(), ...explain.warnings()]).toEqual([]);
  });

  it("acts on a linked finding as before, without reading the thread's root", async () => {
    const f = ourThread("Is this still a problem?");
    f.deps.store.findingByComment = async (_repo, _number, id) =>
      id === 900 ? finding() : undefined;
    expect(await handleConversation(f.deps, inThread)).toEqual({ action: "reply", queued: true });
    expect(f.reads).toEqual(["comment 901"]);
    expect(f.replies).toEqual([]);
    expect(f.warnings()).toEqual([]);
  });
});

describe("each comment's reply posted once (NIC-1829)", () => {
  /** A store that claims each comment's reply once, as the drizzle store does. */
  function claiming(f: ReturnType<typeof fakeDeps>) {
    const claimed: string[] = [];
    f.deps.store.claimCommentReply = async (repo, number, key) => {
      const at = `${repo}#${number}#${key}`;
      if (claimed.includes(at)) return false;
      claimed.push(at);
      return true;
    };
    f.deps.store.commentReplyClaimed = async (repo, number, key) =>
      claimed.includes(`${repo}#${number}#${key}`);
    return claimed;
  }
  const ALREADY_RUN = { action: "ignored", reason: "an earlier job ran the comment's commands" };
  const help = () => fakeDeps(from("dev", "@lgtmoose help", { createdAt: "2026-11-15T00:00:03Z" }));

  it("posts no second reply when a job is retried after its reply was posted", async () => {
    const f = help();
    const claimed = claiming(f);
    let writes = 0;
    // The reply goes out, then moving comments_through fails: the job is retried.
    f.deps.store.commentsThrough = async () => {
      writes += 1;
      if (writes === 1) throw new Error("connection reset");
    };
    await expect(handleConversation(f.deps, job())).rejects.toThrow("connection reset");
    expect(await handleConversation(f.deps, job())).toEqual(ALREADY_RUN);
    expect(f.replies).toHaveLength(1);
    expect(claimed).toEqual(["acme/shop#12#comment:500"]);
    expect(writes).toBe(2);
    expect(f.logs.map((entry) => entry.message)).toContain("comment's commands already run");
  });

  it("asks for a new comment once when an edited one's job is retried (NIC-2278)", async () => {
    const thread = { threadRootId: 100, createdAt: "2026-11-15T00:00:03Z", edited: true };
    for (const body of ["@lgtmoose ignore", "This is intended: we retry later."]) {
      const f = fakeDeps(from("dev", body, thread), {
        permissions: { dev: "write" },
        findings: new Map([[100, finding()]]),
      });
      f.deps.replies = {
        add: async () => true,
        take: async () => [],
        finish: async () => {},
        failed: async () => {},
      };
      claiming(f);
      let writes = 0;
      f.deps.store.commentsThrough = async () => {
        writes += 1;
        if (writes === 1) throw new Error("connection reset");
      };
      const inThread = job({ kind: "review_comment" });
      await expect(handleConversation(f.deps, inThread)).rejects.toThrow("connection reset");
      await handleConversation(f.deps, inThread);
      expect(writes).toBe(2);
      expect(f.replies).toHaveLength(1);
      expect(f.declined).toEqual([]);
      expect(f.queued).toEqual([]);
    }
  });

  it("runs a comment's commands once when a second job follows (NIC-1869)", async () => {
    const thread = { threadRootId: 100, createdAt: "2026-11-15T00:00:03Z" };
    const ignore = fakeDeps(from("dev", "@lgtmoose ignore", thread), {
      permissions: { dev: "write" },
      findings: new Map([[100, finding()]]),
    });
    const pause = fakeDeps(from("dev", "@lgtmoose pause"), { permissions: { dev: "write" } });
    const review = fakeDeps(from("author", "@lgtmoose full review"));
    for (const f of [ignore, pause, review]) {
      claiming(f);
      const kind = f === ignore ? "review_comment" : "comment";
      expect(await handleConversation(f.deps, job({ kind }))).toMatchObject({ ok: true });
      // Someone resumes the PR before the reconciler's job for the `pause`.
      f.paused.set("acme/shop#12", undefined);
      const through = vi.fn(async () => {});
      f.deps.store.commentsThrough = through;
      expect(await handleConversation(f.deps, job({ kind, deliveryId: "reconcile-1" }))).toEqual(
        ALREADY_RUN,
      );
      expect(through).toHaveBeenCalledTimes(f === ignore ? 1 : 0);
      expect(f.reactions).toEqual(["500:+1"]);
      // Not "This finding is already declined."
      expect(f.replies).toEqual([]);
      expect(f.paused.get("acme/shop#12")).toBeUndefined();
    }
    expect(ignore.declined).toEqual(["f-1"]);
    expect(review.queued).toHaveLength(1);
  });

  it("runs the commands again when the job before stopped before they all ran", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose pause\n@lgtmoose full review"), {
      permissions: { dev: "write" },
    });
    const claimed = claiming(f);
    const { queue } = f.deps;
    f.deps.queue = {
      send: async () => {
        throw new Error("throttled");
      },
    };
    await expect(handleConversation(f.deps, job())).rejects.toThrow("throttled");
    expect(claimed).toEqual([]);
    f.deps.queue = queue;
    expect(await handleConversation(f.deps, job())).toMatchObject({ action: "commands", ok: true });
    expect(f.queued).toHaveLength(1);
    expect(claimed).toEqual(["acme/shop#12#comment:500"]);
  });

  it("posts one reply when the webhook's job and the reconciler's run together", async () => {
    const f = help();
    claiming(f);
    const results = await Promise.all([
      handleConversation(f.deps, job()),
      handleConversation(f.deps, job({ deliveryId: "reconcile:acme/shop#comment:500" })),
    ]);
    expect(results.map((result) => result.action === "commands" && result.replied)).toEqual([
      true,
      false,
    ]);
    expect(f.replies).toHaveLength(1);
  });

  it("claims an issue comment and a review comment with the same ID apart", async () => {
    const f = help();
    const claimed = claiming(f);
    await handleConversation(f.deps, job());
    await handleConversation(f.deps, job({ kind: "review_comment" }));
    expect(claimed).toEqual(["acme/shop#12#comment:500", "acme/shop#12#review_comment:500"]);
    expect(f.replies).toHaveLength(2);
  });

  it("gives the claim back when the post fails, so the retry posts the reply once", async () => {
    const f = help();
    const claimed = claiming(f);
    f.deps.store.releaseCommentReply = async (repo, number, key) => {
      const at = claimed.indexOf(`${repo}#${number}#${key}`);
      if (at >= 0) claimed.splice(at, 1);
    };
    const github = f.deps.github.bind(f.deps);
    let posts = 0;
    f.deps.github = async (installationId) => {
      const real = await github(installationId);
      return {
        ...real,
        reply: async (...args: Parameters<typeof real.reply>) => {
          posts += 1;
          if (posts === 1) throw new Error("GitHub answered 502");
          await real.reply(...args);
        },
      };
    };
    await expect(handleConversation(f.deps, job())).rejects.toThrow("GitHub answered 502");
    expect(claimed).toEqual([]);
    expect(await handleConversation(f.deps, job())).toMatchObject({ replied: true });
    expect(await handleConversation(f.deps, job())).toEqual(ALREADY_RUN);
    expect(posts).toBe(2);
    expect(f.replies).toHaveLength(1);
  });

  it("still throws the post's error when the claim can't be given back", async () => {
    const f = help();
    claiming(f);
    f.deps.store.releaseCommentReply = async () => {
      throw new Error("connection reset");
    };
    const github = f.deps.github.bind(f.deps);
    f.deps.github = async (installationId) => ({
      ...(await github(installationId)),
      reply: async () => {
        throw new Error("GitHub answered 502");
      },
    });
    await expect(handleConversation(f.deps, job())).rejects.toThrow("GitHub answered 502");
    expect(
      f.logs.find((entry) => entry.message === "comment reply claim not released")?.fields,
    ).toEqual({ repo: "acme/shop", prNumber: 12, commentId: 500, error: "connection reset" });
  });

  it("claims nothing in shadow mode", async () => {
    const f = fakeDeps(from("dev", "@lgtmoose help"), { shadow: true });
    const claimed = claiming(f);
    await handleConversation(f.deps, job());
    expect(claimed).toEqual([]);
    expect(f.replies).toEqual([]);
  });

  it("answers a reply on our thread with no finding linked once", async () => {
    const reply = from("dev", "Is this still a problem?", { threadRootId: 900 });
    const f = fakeDeps(reply);
    const github = f.deps.github.bind(f.deps);
    f.deps.github = async (installationId) => ({
      ...(await github(installationId)),
      comment: async (_kind, _repo, id) =>
        id === 900 ? from("lgtmoose[bot]", "Off by one", { authorIsBot: true }) : reply,
    });
    f.deps.replies = {
      add: async () => true,
      take: async () => [],
      finish: async () => {},
      failed: async () => {},
    };
    claiming(f);
    const inThread = job({ kind: "review_comment", commentId: 901 });
    expect(await handleConversation(f.deps, inThread)).toEqual({
      action: "unlinked",
      replied: true,
    });
    expect(await handleConversation(f.deps, inThread)).toEqual({
      action: "unlinked",
      replied: false,
    });
    expect(f.replies).toHaveLength(1);
  });
});

describe("a re-run of our check (NIC-2114)", () => {
  const rerun = (over: Partial<CheckRerunJob> = {}): CheckRerunJob => ({
    kind: "check_rerun",
    deliveryId: "d-9",
    installationId: 7,
    repo: "acme/shop",
    sha: HEAD,
    checkRunId: 5,
    actor: "author",
    receivedAt: "2026-11-15T00:00:04.000Z",
    ...over,
  });
  const UPDATED = "2026-11-15T00:00:01Z";

  /** `pulls`: what GitHub says of each PR the database has at the commit. */
  async function setup(
    options: Parameters<typeof fakeDeps>[1] & { incomplete?: boolean; ours?: boolean } = {},
    pulls: Record<number, Partial<PullInfo>> = { 12: {} },
  ) {
    const f = fakeDeps(from("nobody", ""), options);
    const github = await f.deps.github(7);
    const base = await github.pull("acme/shop", 12);
    const restored: (string | undefined)[] = [];
    f.deps.github = async () => ({
      ...github,
      pull: async (_repo, number) => ({ ...base, updatedAt: UPDATED, ...pulls[number] }),
      isOurCheck: async (_repo, sha, asked) =>
        (options.ours ?? true) && sha === HEAD && asked.checkRunId === 5,
      restoreCheck: async (_repo, _sha, note) => void restored.push(note),
    });
    f.deps.store.pullsAtHead = async (_repo, sha) =>
      sha === HEAD ? Object.keys(pulls).map(Number) : [];
    f.deps.store.incompleteReview = async () => options.incomplete ?? false;
    return { ...f, restored };
  }

  it("asks for the review the comment would, from whoever pressed it", async () => {
    const f = await setup();
    expect(await handleCheckRerun(f.deps, rerun({ tenantId: "t-1", githubRepoId: 4 }))).toEqual({
      action: "rerun",
      started: [12],
      notes: [],
    });
    expect(f.queued).toEqual([
      {
        kind: "pr_updated",
        requested: "review",
        deliveryId: "command-rerun-d-9-12-review",
        installationId: 7,
        tenantId: "t-1",
        githubRepoId: 4,
        repo: "acme/shop",
        prNumber: 12,
        headSha: HEAD,
        actor: "author",
        // When it was pressed, not when it's queued (NIC-2156).
        receivedAt: "2026-11-15T00:00:04.000Z",
        eventAt: UPDATED,
      },
    ]);
    expect(f.restored).toEqual([undefined]);
    // Nothing is posted on the PR.
    expect([f.reactions, f.replies]).toEqual([[], []]);
  });

  it("starts nothing on a reviewed commit, and says so on the check", async () => {
    const f = await setup({ reviewed: true });
    await handleCheckRerun(f.deps, rerun());
    expect(f.queued).toEqual([]);
    expect(f.restored).toEqual([
      "ccccccc is already reviewed. `@lgtmoose full review` reads the whole PR again, say after its rules or settings changed.",
    ]);
  });

  it("finishes the commit's review where it was incomplete", async () => {
    const f = await setup({ reviewed: true, incomplete: true });
    f.deps.store.openFindings = async () => [finding()];
    await handleCheckRerun(f.deps, rerun());
    expect(f.queued).toMatchObject([{ requested: "full_review", restOnly: true, actor: "author" }]);
    // Nobody asked for a full review, so nothing is said of one (NIC-2607).
    expect(f.restored).toEqual([undefined]);
    // One a spend cap cut short doesn't count as reviewed: `review` picks it up.
    const capped = await setup({ reviewed: false, incomplete: true });
    await handleCheckRerun(capped.deps, rerun());
    expect(capped.queued).toMatchObject([{ requested: "review" }]);
    expect(capped.queued[0]?.restOnly).toBeUndefined();
  });

  it("reads a file the commit's review skipped, also where that review's approval stands", async () => {
    const f = await setup({ reviewed: true, incomplete: false });
    f.deps.store.skippedUnread = async () => true;
    await handleCheckRerun(f.deps, rerun());
    expect(f.queued).toMatchObject([{ requested: "full_review", restOnly: true }]);
  });

  it("refuses who and what the comment would, and still restores the check", async () => {
    const reader = await setup();
    await handleCheckRerun(reader.deps, rerun({ actor: "reader" }));
    const labelled = await setup({}, { 12: { labels: ["skip-lgtmoose"] } });
    await handleCheckRerun(labelled.deps, rerun());
    const bot = await setup({ permissions: { "ci[bot]": "write" } });
    await handleCheckRerun(bot.deps, rerun({ actor: "ci[bot]", botActor: true }));
    expect([reader.queued, labelled.queued, bot.queued]).toEqual([[], [], []]);
    expect(reader.restored).toEqual([
      "Only the pull request's author or someone with write access can ask for a review.",
    ]);
    expect(labelled.restored).toEqual(["The pull request is labelled `skip-lgtmoose`."]);
    expect(bot.restored).toEqual(["Bots can't start a review this way."]);
  });

  it("never reviews a commit that isn't an open pull request's head now", async () => {
    const f = await setup({}, { 12: { open: false }, 13: { headSha: "e".repeat(40) } });
    expect(await handleCheckRerun(f.deps, rerun())).toMatchObject({ started: [] });
    expect(f.queued).toEqual([]);
    expect(f.restored).toEqual([
      "LGTMoose knows no open pull request with this commit as its head.",
    ]);
  });

  it("asks on each of two pull requests at the commit, by each one's own rules", async () => {
    const f = await setup({}, { 12: {}, 13: { author: "someone" }, 14: {} });
    expect(await handleCheckRerun(f.deps, rerun())).toEqual({
      action: "rerun",
      started: [12, 14],
      notes: [
        "#13: Only the pull request's author or someone with write access can ask for a review.",
      ],
    });
    expect(f.queued.map((queued) => queued.deliveryId)).toEqual([
      "command-rerun-d-9-12-review",
      "command-rerun-d-9-14-review",
    ]);
  });

  it("leaves a check that isn't ours alone", async () => {
    const f = await setup({ ours: false });
    expect(await handleCheckRerun(f.deps, rerun())).toEqual({
      action: "ignored",
      reason: "not our check",
    });
    expect([f.queued, f.restored]).toEqual([[], []]);
  });

  it("reads the PR's labels and time, and tells our check by the App's ID", async () => {
    const run = (id: number, app: number) => ({ id, status: "completed", app: { id: app } });
    const client = new GitHubClient({
      token: async () => "t",
      fetch: async (url) =>
        Response.json(
          (url as string).includes("/check-runs")
            ? { check_runs: [run(5, 1), run(6, 2)] }
            : {
                state: "open",
                head: { sha: HEAD },
                base: { sha: HEAD },
                user: { login: "author" },
                labels: [{ name: "skip-lgtmoose" }],
                updated_at: UPDATED,
              },
        ),
    });
    const github = githubConversation(
      client,
      async () => "lgtmoose",
      () => undefined,
      1,
    );
    expect(await github.pull("acme/shop", 12)).toMatchObject({
      labels: ["skip-lgtmoose"],
      updatedAt: UPDATED,
    });
    expect(await github.isOurCheck?.("acme/shop", HEAD, { checkRunId: 5 })).toBe(true);
    expect(await github.isOurCheck?.("acme/shop", HEAD, { checkRunId: 6 })).toBe(false);
  });

  it("reaches the handler from the conversation queue", async () => {
    const { conversationBatch } = await import("./conversation-lambda.js");
    const f = await setup();
    const records = [{ messageId: "m-1", body: JSON.stringify(rerun()) }];
    expect(await conversationBatch(f.deps, records)).toEqual({ batchItemFailures: [] });
    expect(f.queued).toHaveLength(1);
  });
});
