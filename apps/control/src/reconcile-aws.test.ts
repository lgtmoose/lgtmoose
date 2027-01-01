import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { TurnedAwayReason } from "@lgtmoose/core";
import {
  findings,
  pendingReplies,
  postgresSpend,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  tenants,
  type Database,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { GitHubClient } from "@lgtmoose/poster";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleRunStore } from "./aws.js";
import { conversationBatch } from "./conversation-lambda.js";
import {
  dispatchBatch,
  executionName,
  parseQueuedJob,
  type QueueRecord,
  type WorkflowInput,
} from "./dispatch.js";
import { drizzleDispatchStore, executionArnOf } from "./dispatch-aws.js";
import { drizzleConversationStore } from "./conversation-aws.js";
import {
  handleConversation,
  type ConversationDeps,
  type ConversationGitHub,
} from "./conversation.js";
import {
  MAX_COMMENTS_QUEUED,
  fullForApprovalDeliveryId,
  reconcile,
  type ReconcileQueue,
} from "./reconcile.js";
import { drizzleReconcileStore, installationGitHub, sqsReconcileQueue } from "./reconcile-aws.js";
import { SKIPPED_UNREAD } from "./skipped-unread.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const runs = drizzleRunStore(db);
const store = drizzleReconcileStore(db);

beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

const X = "1".repeat(40);
const Y = "2".repeat(40);

/** Gives `tied` one event time, after the other runs', recorded a minute apart in the order given. */
async function shareEventTime(...tied: { runId: string }[]) {
  const at = Date.parse("2026-11-15T10:00:00Z");
  for (const [i, run] of tied.entries()) {
    await db
      .update(reviewRuns)
      .set({ eventAt: new Date(at), createdAt: new Date(at + (i + 1) * 60_000) })
      .where(eq(reviewRuns.id, run.runId));
  }
}

async function startRun(number: number, headSha: string, executionArn: string, eventAt: Date) {
  return runs.startRun({
    installationId: 5,
    repo: "Acme/Shop",
    number,
    author: "dev",
    headSha,
    baseSha: "b".repeat(40),
    executionArn,
    eventAt,
  });
}

describe("drizzleReconcileStore", () => {
  it("reads the reviewed record of a PR that has two, whichever was made last (NIC-2132)", async () => {
    const row = { installationId: 5, author: "dev", baseSha: "b".repeat(40) };
    const record = { ...row, repo: "Acme/Twice", headSha: Y, lastReviewedSha: Y };
    const stray = { ...row, repo: "acme/twice", headSha: X };
    await db.insert(pullRequests).values([
      { ...record, number: 1 },
      { ...stray, number: 1 },
      { ...stray, number: 2 },
      { ...record, number: 2 },
    ]);
    const read = await store.pullRequests("Acme/Twice");
    expect([1, 2].map((number) => read.get(number)?.lastReviewedSha)).toEqual([Y, Y]);
  });

  it("restores a PR's record to the run posted at a head it went back to", async () => {
    const x = await startRun(1, X, "arn:x", new Date("2026-11-14T10:00:00Z"));
    // X was reviewed live, Y in shadow mode (NIC-1141).
    await runs.recordShadow?.(x.runId, false);
    await runs.succeedRun(x.runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha: X,
      statusLabel: "LGTM",
      summaryCommentId: 10,
      review: { event: "APPROVE", id: 100 },
    });
    const y = await startRun(1, Y, "arn:y", new Date("2026-11-14T11:00:00Z"));
    await runs.recordShadow?.(y.runId, true);
    await runs.succeedRun(y.runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha: Y,
      statusLabel: "Requires Changes",
      summaryCommentId: 10,
      review: { event: "REQUEST_CHANGES", id: 200 },
    });

    // Looked up without regard to case.
    const recorded = (await store.pullRequests("acme/shop")).get(1);
    expect(recorded).toMatchObject({
      headSha: Y,
      lastReviewedSha: Y,
      statusLabel: "Requires Changes",
    });
    const before = await db
      .select()
      .from(pullRequests)
      .where(eq(pullRequests.id, recorded?.id ?? ""));
    expect(before[0]?.reviewShadow).toBe(true);
    const posted = await store.postedRunAt(recorded?.id ?? "", X);
    expect(posted).toEqual({
      runId: x.runId,
      headSha: X,
      statusLabel: "LGTM",
      reviewEvent: "APPROVE",
      reviewId: 100,
      shadow: false,
    });
    if (posted === undefined || recorded === undefined) throw new Error("not found");

    // Not while the record has moved on from the head it was read at.
    expect(await store.restore(recorded.id, X, posted)).toBe(false);
    expect(await store.restore(recorded.id, Y, posted)).toBe(true);
    const [row] = await db.select().from(pullRequests).where(eq(pullRequests.id, recorded.id));
    expect(row).toMatchObject({
      headSha: X,
      lastReviewedSha: X,
      statusLabel: "LGTM",
      lastReviewEvent: "APPROVE",
      lastReviewId: 100,
      summaryCommentId: 10,
      // X's review was live, so it's on GitHub and a live run may go by it.
      reviewShadow: false,
    });
  });

  it("restores the held sentence of the review the run posted (NIC-1800)", async () => {
    const HELD_X = "Approval is held: reason X.";
    const HELD_Y = "Approval is held: reason Y.";
    const post = async (headSha: string, arn: string, eventAt: string, held?: string) => {
      const run = await startRun(3, headSha, arn, new Date(eventAt));
      await runs.succeedRun(run.runId, {
        filesDone: 1,
        costUsd: undefined,
        headSha,
        statusLabel: "Ready for Review",
        summaryCommentId: 10,
        review: { event: "COMMENT", id: 300, ...(held === undefined ? {} : { held }) },
      });
      return run;
    };
    const x = await post(X, "arn:3x", "2026-11-14T10:00:00Z", HELD_X);
    const y = await post(Y, "arn:3y", "2026-11-14T11:00:00Z", HELD_Y);
    const goBackTo = async (headSha: string, from: string) => {
      const posted = await store.postedRunAt(x.pullRequestId, headSha);
      if (posted === undefined) throw new Error("not found");
      expect(await store.restore(x.pullRequestId, from, posted)).toBe(true);
      // As the next run's post step reads it.
      return (await runs.getRun(y.runId))?.lastReviewHeld;
    };
    expect(await goBackTo(X, Y)).toBe(HELD_X);

    // A run from before it was kept has none recorded: restored as none, as before.
    await db.update(reviewRuns).set({ reviewHeld: null }).where(eq(reviewRuns.id, y.runId));
    expect(await goBackTo(Y, X)).toBeUndefined();

    // A review without one is restored as none too, not as the sentence recorded before it.
    const Z = "3".repeat(40);
    await post(Z, "arn:3z", "2026-11-14T12:00:00Z");
    expect(await goBackTo(X, Z)).toBe(HELD_X);
    expect(await goBackTo(Z, X)).toBeUndefined();
  });

  it("restores the run recorded last of two that share an event time (NIC-2162)", async () => {
    // A review of X, then a full review of it asked for: ordered with the PR's newest event.
    const post = async (arn: string, statusLabel: string, event: "APPROVE" | "REQUEST_CHANGES") => {
      const run = await startRun(4, X, arn, new Date("2026-11-14T10:00:00Z"));
      await runs.succeedRun(run.runId, {
        filesDone: 1,
        costUsd: undefined,
        headSha: X,
        statusLabel,
        summaryCommentId: 10,
        review: { event, id: event === "APPROVE" ? 400 : 401 },
      });
      return run;
    };
    const first = await post("arn:4a", "LGTM", "APPROVE");
    const full = await post("arn:4b", "Requires Changes", "REQUEST_CHANGES");
    await shareEventTime(first, full);
    expect(await store.postedRunAt(first.pullRequestId, X)).toMatchObject({
      runId: full.runId,
      statusLabel: "Requires Changes",
      reviewId: 401,
    });
  });

  it("finds no posted run for a head whose runs didn't post", async () => {
    const run = await startRun(2, X, "arn:2x", new Date("2026-11-14T10:00:00Z"));
    await runs.failRun("arn:2x", "boom");
    expect(await store.postedRunAt(run.pullRequestId, X)).toBeUndefined();
    const [row] = await db.select().from(reviewRuns).where(eq(reviewRuns.id, run.runId));
    expect(row?.statusLabel).toBeNull();
  });
});

describe("drizzleReconcileStore.waitingOnCredentials", () => {
  it("lists PRs whose newest run was turned away for their author's credentials", async () => {
    const start = (number: number, head: string, arn: string, at: string) =>
      runs.startRun({
        installationId: 5,
        repo: "Acme/Gate",
        number,
        author: "dev",
        authorId: 583231,
        headSha: head,
        baseSha: "b".repeat(40),
        executionArn: arn,
        eventAt: new Date(at),
      });
    // PR 1: turned away for credentials, its newest run.
    const one = await start(1, X, "arn:gate-1", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(one.runId, "credentials_required");
    // PR 2: turned away, then a newer run for another reason.
    const two = await start(2, X, "arn:gate-2a", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(two.runId, "credentials_required");
    const later = await start(2, Y, "arn:gate-2b", "2026-11-14T11:00:00Z");
    await runs.turnAwayRun(later.runId, "checks");
    // PR 9: turned away, then a push its trigger turned away (`label_once` used the label up):
    // still waiting, carried to the push's head.
    const nine = await start(9, X, "arn:gate-9a", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(nine.runId, "credentials_required");
    const push = await start(9, Y, "arn:gate-9b", "2026-11-14T11:00:00Z");
    await runs.turnAwayRun(push.runId, "trigger");
    // PR 10: label_once, then a push its trigger turned away, then a run for replies the gate
    // turned away on that head: still waiting, carried to the newest run's head.
    const ten = await start(10, X, "arn:gate-10a", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(ten.runId, "credentials_required");
    const tenPush = await start(10, Y, "arn:gate-10b", "2026-11-14T11:00:00Z");
    await runs.turnAwayRun(tenPush.runId, "trigger");
    const tenReply = await start(10, Y, "arn:gate-10c", "2026-11-14T12:00:00Z");
    await runs.turnAwayRun(tenReply.runId, "conversation_credentials");
    // PR 3: a bot's, skipped.
    const three = await start(3, X, "arn:gate-3", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(three.runId, "bot_or_fork");

    // PR 4: turned away for credentials, then a run for replies the gate turned away: still
    // waiting, on the earlier run.
    const four = await start(4, X, "arn:gate-4a", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(four.runId, "credentials_required");
    const reply = await start(4, X, "arn:gate-4b", "2026-11-14T11:00:00Z");
    await runs.turnAwayRun(reply.runId, "conversation_credentials");
    // PR 5: only a run for replies, turned away: its replies wait, not its review.
    const five = await start(5, X, "arn:gate-5", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(five.runId, "conversation_credentials");
    // PR 6: turned away, then a run superseded by a newer one that isn't recorded yet: still
    // waiting, on the turned-away run.
    const six = await start(6, X, "arn:gate-6a", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(six.runId, "credentials_required");
    const stale = await start(6, Y, "arn:gate-6b", "2026-11-14T11:00:00Z");
    await runs.supersedeRun(stale.runId);
    // PR 8: a review command on its reviewed head, turned away with the comment only: its
    // replies wait, not its review.
    const eight = await start(8, X, "arn:gate-8", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(eight.runId, "credentials_reviewed_head");
    // PR 7: waiting, but not among the open PRs asked about.
    const seven = await start(7, X, "arn:gate-7", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(seven.runId, "credentials_required");

    const waiting = await store.waitingOnCredentials?.("acme/gate", [1, 2, 3, 4, 5, 6, 8, 9, 10]);
    expect([...(waiting ?? new Map()).keys()].sort((a, b) => a - b)).toEqual([
      1, 4, 5, 6, 8, 9, 10,
    ]);
    expect(waiting?.get(10)).toMatchObject({
      runId: ten.runId,
      headSha: X,
      carriedTo: Y,
      waitsFor: "review",
    });
    // PR 6's newer run was superseded on another head: carried there too.
    expect(waiting?.get(6)?.carriedTo).toBe(Y);
    // PR 4's newer run is on the same head: nothing to carry.
    expect(waiting?.get(4)?.carriedTo).toBeUndefined();
    expect(waiting?.get(9)).toMatchObject({
      runId: nine.runId,
      headSha: X,
      carriedTo: Y,
      waitsFor: "review",
    });
    expect(waiting?.get(1)?.carriedTo).toBeUndefined();
    expect(waiting?.get(8)).toMatchObject({ runId: eight.runId, waitsFor: "replies" });
    expect(waiting?.get(4)).toMatchObject({ runId: four.runId, waitsFor: "review" });
    expect(waiting?.get(5)).toMatchObject({ runId: five.runId, waitsFor: "replies" });
    expect(waiting?.get(6)).toMatchObject({ runId: six.runId, waitsFor: "review" });
    expect(waiting?.get(1)).toMatchObject({
      runId: one.runId,
      headSha: X,
      authorId: 583231,
      waitsFor: "review",
    });
    expect(await store.waitingOnCredentials?.("acme/gate", [])).toEqual(new Map());
    // The run's event time, as the runs are ordered.
    expect(waiting?.get(1)?.since).toEqual(new Date("2026-11-14T10:00:00Z"));
    // PR 3's head was skipped as a bot's or a fork's: handled, not waiting.
    expect(await store.skippedHeads?.("acme/gate", [1, 2, 3, 4, 5, 6, 8])).toEqual(
      new Map([[3, X]]),
    );
    expect(await store.skippedHeads?.("acme/gate", [])).toEqual(new Map());
  });

  it("keeps the turned-away run's job, and lists a run queued again no more", async () => {
    const start = (number: number, arn: string, at: string) =>
      runs.startRun({
        installationId: 5,
        repo: "Acme/Requeue",
        number,
        author: "dev",
        authorId: 583231,
        headSha: X,
        baseSha: "b".repeat(40),
        executionArn: arn,
        eventAt: new Date(at),
      });
    const one = await start(1, "arn:rq-1", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(one.runId, "credentials_required", {
      kind: "pr_updated",
      requested: "full_review",
      actor: "lead",
    });
    // PR 2: its review queued again, then a run for replies turned away: the replies still wait.
    const two = await start(2, "arn:rq-2a", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(two.runId, "credentials_required", { kind: "pr_labeled" });
    const reply = await start(2, "arn:rq-2b", "2026-11-14T11:00:00Z");
    await runs.turnAwayRun(reply.runId, "conversation_credentials");
    // PR 3: queued again, and nothing since.
    const three = await start(3, "arn:rq-3", "2026-11-14T10:00:00Z");
    await runs.turnAwayRun(three.runId, "credentials_required");

    const before = await store.waitingOnCredentials?.("acme/requeue", [1, 2, 3]);
    expect(before?.get(1)).toMatchObject({
      kind: "pr_updated",
      requested: "full_review",
      actor: "lead",
    });
    expect(before?.get(2)).toMatchObject({
      runId: two.runId,
      waitsFor: "review",
      kind: "pr_labeled",
    });
    expect(before?.get(3)).not.toHaveProperty("kind");

    await store.credentialsRequeued?.(two.runId);
    await store.credentialsRequeued?.(three.runId);
    const after = await store.waitingOnCredentials?.("acme/requeue", [1, 2, 3]);
    expect([...(after ?? new Map()).keys()].sort((a, b) => a - b)).toEqual([1, 2]);
    expect(after?.get(2)).toMatchObject({ runId: reply.runId, waitsFor: "replies" });
    await store.credentialsRequeued?.(reply.runId);
    const done = await store.waitingOnCredentials?.("acme/requeue", [1, 2, 3]);
    expect([...(done ?? new Map()).keys()]).toEqual([1]);
    // Stamped at the store's own clock.
    const at = new Date("2026-11-20T08:00:00Z");
    await drizzleReconcileStore(db, () => at).credentialsRequeued?.(one.runId);
    const [row] = await db.select().from(reviewRuns).where(eq(reviewRuns.id, one.runId));
    expect(row?.credentialsRequeuedAt).toEqual(at);
  });

  it("records whether a PR is out of review, and reads it back", async () => {
    const run = await runs.startRun({
      installationId: 5,
      repo: "Acme/Drafts",
      number: 1,
      author: "dev",
      authorId: 583231,
      headSha: X,
      baseSha: "b".repeat(40),
      executionArn: "arn:draft-1",
      eventAt: new Date("2026-11-14T10:00:00Z"),
    });
    expect((await store.pullRequests("acme/drafts")).get(1)).not.toHaveProperty("outOfReview");
    await store.markOutOfReview?.(run.pullRequestId, true);
    expect((await store.pullRequests("acme/drafts")).get(1)).toMatchObject({ outOfReview: true });
    await store.markOutOfReview?.(run.pullRequestId, false);
    expect((await store.pullRequests("acme/drafts")).get(1)).not.toHaveProperty("outOfReview");
    // Only the numbers asked for are read, and none for an empty list.
    expect([...(await store.pullRequests("acme/drafts", [2])).keys()]).toEqual([]);
    expect([...(await store.pullRequests("acme/drafts", [1])).keys()]).toEqual([1]);
    expect((await store.pullRequests("acme/drafts", [])).size).toBe(0);
    // Closed: a candidate when it isn't among the open numbers, up to the limit.
    expect(await store.closedCandidates?.("ACME/drafts", [1], 5)).toEqual([]);
    expect(await store.closedCandidates?.("ACME/drafts", [], 5)).toEqual([1]);
    expect(await store.closedCandidates?.("ACME/drafts", [], 0)).toEqual([]);
    // Marked in one write, only the numbers given, and only once.
    expect(await store.markClosedOutOfReview?.("ACME/drafts", { numbers: [] })).toBe(0);
    expect(await store.markClosedOutOfReview?.("ACME/drafts", { numbers: [2] })).toBe(0);
    expect(await store.markClosedOutOfReview?.("ACME/drafts", { numbers: [1] })).toBe(1);
    expect((await store.pullRequests("acme/drafts")).get(1)).toMatchObject({ outOfReview: true });
    expect(await store.markClosedOutOfReview?.("acme/drafts", { numbers: [1] })).toBe(0);
    expect(await store.closedCandidates?.("acme/drafts", [], 5)).toEqual([]);
  });
});

// NIC-1659: the PRs whose approval waits only for a full review of their head.
describe("drizzleReconcileStore.heldForFullReview", () => {
  const REPO = "Acme/Held";
  const HOLD = ["full_review_required"] as const;
  type Holds = readonly (
    | "full_review_required"
    | "prompt_injection"
    | "incomplete"
    | "approve_disabled"
    | "draft"
    | "human_approval_required"
  )[];

  /** `fullReviewTried` of each PR at a head. */
  const tried = (...heads: [number, string][]) =>
    Promise.all(
      heads.map(async ([number, head]) => {
        const [pull] = await db
          .select({ id: pullRequests.id })
          .from(pullRequests)
          .where(and(eq(pullRequests.repo, REPO), eq(pullRequests.number, number)));
        return runs.fullReviewTried?.(pull?.id ?? "", head);
      }),
    );

  function runsOf(store: ReturnType<typeof drizzleRunStore>) {
    let at = Date.parse("2026-11-14T10:00:00Z");
    const start = (number: number, head: string) => {
      at += 60_000;
      return store.startRun({
        installationId: 5,
        repo: REPO,
        number,
        author: "dev",
        headSha: head,
        baseSha: "b".repeat(40),
        executionArn: `arn:held-${number}-${at}`,
        eventAt: new Date(at),
      });
    };
    const succeed = async (
      number: number,
      head: string,
      holds: Holds,
      kind: "first" | "incremental" | "full" = "incremental",
    ) => {
      const run = await start(number, head);
      await store.setPlan(run.runId, { filesTotal: 1, kind, fromSha: undefined });
      await store.succeedRun(run.runId, {
        filesDone: 1,
        costUsd: undefined,
        headSha: head,
        statusLabel: undefined,
        summaryCommentId: 10,
        review: { event: "COMMENT", id: 1 },
        decision: { outcome: "comment", counts: { blocking: 0, should_fix: 0, nit: 0 }, holds },
      });
      return run;
    };
    return { start, succeed };
  }

  it("lists a PR whose newest run is held only for a full review of its head", async () => {
    const { start, succeed } = runsOf(runs);
    // PR 1: first reviewed at Y, then held at X.
    await succeed(1, Y, [], "first");
    await succeed(1, X, HOLD);
    // PR 2: a full review of X failed before the run that's held.
    const failed = await start(2, X);
    await runs.setPlan(failed.runId, { filesTotal: 1, kind: "full", fromSha: undefined });
    await runs.failRun(failed.executionArn ?? "", "boom");
    await succeed(2, X, HOLD);
    // PR 3: a full review of X a spend cap stopped, then the held run.
    const capped = await succeed(3, X, ["incomplete"], "full");
    await db.update(reviewRuns).set({ spendCap: "pr_cost" }).where(eq(reviewRuns.id, capped.runId));
    await succeed(3, X, HOLD);
    // PR 4: held, then a run on X still running (the full review, say).
    await succeed(4, X, HOLD);
    await start(4, X);
    // PR 5: held for something else too.
    await succeed(5, X, ["full_review_required", "prompt_injection"]);
    // PR 10: held with `gate.approve: false`, which every decision there names: still held.
    await succeed(10, X, ["approve_disabled", "full_review_required"]);
    // PR 12: with a file its review skipped unread too (NIC-2604), under a standing approval.
    const marked = await succeed(12, X, HOLD);
    await db
      .update(reviewRuns)
      .set({ decisionHolds: [...HOLD, SKIPPED_UNREAD] })
      .where(eq(reviewRuns.id, marked.runId));
    // PR 11: a person needs to approve it (NIC-1983): no full review would change that.
    await succeed(11, X, ["human_approval_required"]);
    // PR 6: held, on a paused PR.
    await succeed(6, X, HOLD);
    await db.insert(pullRequestDispatches).values([
      { repo: REPO.toLowerCase(), number: 6, lastEventAt: new Date(), pausedAt: new Date() },
      // Paused once and resumed: not paused now.
      { repo: REPO.toLowerCase(), number: 1, lastEventAt: new Date(), pausedAt: null },
    ]);
    // PR 7: held at X, then reviewed at a newer head Y.
    await succeed(7, X, HOLD);
    await succeed(7, Y, []);
    // PR 8: held, but not among the PRs asked for.
    await succeed(8, X, HOLD);
    // PR 9: held at Y after X had a full review: only X was read in full.
    await succeed(9, X, [], "full");
    await succeed(9, Y, HOLD);

    const store = drizzleReconcileStore(db);
    // Looked up without regard to case.
    expect(
      await store.heldForFullReview?.("acme/held", [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12]),
    ).toEqual(
      new Map([
        [1, X],
        [9, Y],
        [10, X],
        [12, X],
      ]),
    );
    expect(await store.heldForFullReview?.("acme/held", [])).toEqual(new Map());
    // A run held at these says whether one is still queued by the same rule (NIC-2581).
    expect(await tried([1, X], [2, X], [3, X], [9, X], [9, Y])).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    expect(await runs.fullReviewTried?.("00000000-0000-4000-8000-000000000000", X)).toBe(false);
  });

  it("lists a PR whose newest decision is held as a draft, with its head (NIC-2113)", async () => {
    const { start, succeed } = runsOf(runs);
    await succeed(50, X, ["draft"]);
    // A run still going has decided nothing.
    await start(50, X);
    await succeed(51, X, ["draft"]);
    await succeed(51, X, []);
    const held = await drizzleReconcileStore(db).heldAsDraft?.("acme/held", [50, 51]);
    expect(held).toEqual(new Map([[50, X]]));
  });

  it("goes by the run recorded last of those that share an event time (NIC-2162)", async () => {
    const { start, succeed } = runsOf(runs);
    // PR 60: first reviewed at Y. X waited for CI, then was reviewed with that event's time, and
    // held.
    await succeed(60, Y, [], "first");
    const waited = await start(60, X);
    await runs.turnAwayRun(waited.runId, "checks");
    await shareEventTime(waited, await succeed(60, X, HOLD));
    // PR 61: held, then decided again without the hold.
    await shareEventTime(await succeed(61, X, HOLD), await succeed(61, X, []));
    const store = drizzleReconcileStore(db);
    expect(await store.heldForFullReview?.("acme/held", [60, 61])).toEqual(new Map([[60, X]]));

    // PR 62: held as a draft, then decided once ready. PR 63: the other way round.
    await shareEventTime(await succeed(62, X, ["draft"]), await succeed(62, X, []));
    await shareEventTime(await succeed(63, X, []), await succeed(63, X, ["draft"]));
    expect(await store.heldAsDraft?.("acme/held", [62, 63])).toEqual(new Map([[63, X]]));
  });

  // NIC-1685: its run is `incremental` until it plans, so the execution says it was queued.
  it("leaves out a head whose queued full review ended before it planned", async () => {
    const { start, succeed } = runsOf(runs);
    const dispatch = drizzleDispatchStore(db);
    const STATE_MACHINE = "arn:aws:states:us-east-1:000000000000:stateMachine:review";
    const fullFor = (number: number, head: string, deliveryId?: string) =>
      dispatch.record(REPO, number, {
        executionArn: executionArnOf(
          STATE_MACHINE,
          executionName(
            REPO,
            number,
            head,
            deliveryId ?? fullForApprovalDeliveryId(REPO, number, head),
          ),
        ),
        headSha: head,
        eventAt: new Date(),
      });
    // PR 30: held; its full review was turned away for CI, then a later run at X held again.
    await succeed(30, X, HOLD);
    await fullFor(30, X);
    const waited = await start(30, X);
    await runs.turnAwayRun(waited.runId, "checks");
    await succeed(30, X, HOLD);
    // PR 31: held; its full review failed while cloning, then held again.
    await succeed(31, X, HOLD);
    await fullFor(31, X);
    const cloning = await start(31, X);
    await runs.failRun(cloning.executionArn ?? "", "clone failed");
    await succeed(31, X, HOLD);
    // PR 32: held at Y; the full review started was X's, an older head.
    await fullFor(32, X);
    await succeed(32, Y, HOLD);
    // PR 33: held; an execution for X that isn't its full review (a push's, say).
    await succeed(33, X, HOLD);
    await fullFor(33, X, "push-delivery");

    expect(await drizzleReconcileStore(db).heldForFullReview?.(REPO, [30, 31, 32, 33])).toEqual(
      new Map([
        [32, Y],
        [33, X],
      ]),
    );
    expect(await tried([30, X], [31, X], [32, Y], [33, X])).toEqual([true, true, false, false]);
  });

  it("finds a reviewed head whose base is another, until a run has it in hand (NIC-2363)", async () => {
    const { start, succeed } = runsOf(runs);
    const store = drizzleReconcileStore(db);
    const [WAS, NOW] = ["b".repeat(40), "c".repeat(40)];
    const run = await succeed(63, X, [], "first");
    const before = (base: string) => store.baseBefore?.(run.pullRequestId, X, base);
    const reviewed = { runId: run.runId, baseSha: WAS };
    expect(await before(WAS)).toBeUndefined();
    expect(await before(NOW)).toEqual(reviewed);
    // One going has it; one that failed doesn't, nor one turned away on the base from before.
    const going = await start(63, X);
    expect(await before(NOW)).toBeUndefined();
    await runs.failRun(going.executionArn ?? "", "boom");
    const waited = await start(63, X);
    await runs.turnAwayRun(waited.runId, "trigger");
    expect(await before(NOW)).toEqual(reviewed);
    await db.update(reviewRuns).set({ baseSha: NOW }).where(eq(reviewRuns.id, waited.runId));
    expect(await before(NOW)).toBeUndefined();
    // Of another head, or from before the base was kept: not known.
    expect(await store.baseBefore?.(run.pullRequestId, Y, NOW)).toBeUndefined();
    await db.update(reviewRuns).set({ baseSha: null }).where(eq(reviewRuns.id, run.runId));
    expect(await before("d".repeat(40))).toBeUndefined();
  });

  it("leaves the change to be reviewed when a cap turned away a run that only answers (NIC-2390)", async () => {
    const { start, succeed } = runsOf(runs);
    const store = drizzleReconcileStore(db);
    const NOW = "c".repeat(40);
    const reviewedThen = async (number: number, reason: TurnedAwayReason, requested?: string) => {
      const reviewed = await succeed(number, X, [], "first");
      const run = await start(number, X);
      await db.update(reviewRuns).set({ baseSha: NOW }).where(eq(reviewRuns.id, run.runId));
      await runs.turnAwayRun(run.runId, reason, requested === undefined ? {} : { requested });
      return { reviewed, before: () => store.baseBefore?.(run.pullRequestId, X, NOW) };
    };

    // A size limit too (NIC-2404).
    for (const [first, reason] of [
      [700, "spend_cap"],
      [710, "size_limit"],
    ] as const) {
      for (const [i, requested] of ["replies", "explain", "verify_plan"].entries()) {
        const { reviewed, before } = await reviewedThen(first + i, reason, requested);
        const was = { runId: reviewed.runId, baseSha: "b".repeat(40) };
        expect(await before(), `${reason} ${requested}`).toEqual(was);
        // The review of the change, turned away for the cap too, has it in hand.
        const review = await start(first + i, X);
        await db.update(reviewRuns).set({ baseSha: NOW }).where(eq(reviewRuns.id, review.runId));
        await runs.turnAwayRun(review.runId, reason);
        expect(await before(), `${reason} ${requested}`).toBeUndefined();
      }
      // A review does, whoever asked, and so does a run from before the request was kept.
      for (const [i, requested] of [undefined, "review", "full_review"].entries()) {
        const { before } = await reviewedThen(first + 5 + i, reason, requested);
        expect(await before(), `${reason} ${requested}`).toBeUndefined();
      }
    }
    // Turned away for something else, the request changes nothing.
    const { before } = await reviewedThen(78, "credentials_required", "replies");
    expect(await before()).toBeUndefined();
  });

  it("queues the head's full review once, though it ended before it planned", async () => {
    const { start, succeed } = runsOf(runs);
    const dispatch = drizzleDispatchStore(db);
    const sent: Parameters<ReconcileQueue["send"]>[0][] = [];
    const sweep = () =>
      reconcile({
        github: {
          installations: async () => [{ id: 5, account: "acme" }],
          forInstallation: async () => ({
            repositories: async () => [{ repo: REPO }],
            openPulls: async () => [
              {
                number: 40,
                headSha: X,
                baseSha: "b".repeat(40),
                baseRef: "main",
                author: "dev",
                authorIsBot: false,
                draft: false,
                labels: [],
                updatedAt: "2026-11-14T10:00:00Z",
              },
            ],
            pullOpen: async () => true,
            statusLabels: async () => [],
            humanComments: async () => [],
            syncLabel: async () => ({ ok: true }),
          }),
        },
        store: drizzleReconcileStore(db),
        queue: { send: async (job) => void sent.push(job) },
        allowedOrgs: ["acme"],
        shadow: true,
        lookbackMs: 86_400_000,
        now: () => new Date("2026-11-14T12:00:00Z"),
        log: () => {},
      });
    await succeed(40, X, HOLD);
    expect(await sweep()).toMatchObject({ fullReviewsQueued: 1, errors: 0 });
    const [job] = sent;
    expect(job).toMatchObject({ fullForApproval: true, prNumber: 40, headSha: X });
    // The dispatcher starts it; CI turns its run away before it plans, and a later run at X is
    // held again.
    await dispatch.record(REPO, 40, {
      executionArn: executionArnOf(
        "arn:aws:states:us-east-1:000000000000:stateMachine:review",
        executionName(REPO, 40, X, job?.deliveryId),
      ),
      headSha: X,
      eventAt: new Date(),
    });
    const waited = await start(40, X);
    await runs.turnAwayRun(waited.runId, "checks");
    await succeed(40, X, HOLD);

    expect(await sweep()).toMatchObject({ fullReviewsQueued: 0, errors: 0 });
    expect(sent).toHaveLength(1);
  });

  it("reads only its own tenant's PRs", async () => {
    const [other] = await db
      .insert(tenants)
      .values({
        githubInstallationId: 7001,
        login: "held-other",
        accountType: "Organization",
        plan: "pro",
        status: "active",
      })
      .returning();
    if (other === undefined) throw new Error("no tenant");
    const { succeed } = runsOf(drizzleRunStore(db, undefined, other.id));
    await succeed(20, X, HOLD);

    expect(await drizzleReconcileStore(db).heldForFullReview?.("acme/held", [20])).toEqual(
      new Map(),
    );
    expect(
      await drizzleReconcileStore(db, undefined, other.id).heldForFullReview?.(
        "acme/held",
        [1, 20],
      ),
    ).toEqual(new Map([[20, X]]));
  });
});

describe("drizzleReconcileStore.pendingReply", () => {
  it("is capped only while the PR's newest run was turned away for a spend cap (NIC-2389)", async () => {
    const at = new Date("2026-11-15T10:00:00Z");
    const first = await startRun(80, X, "arn:capped-1", at);
    const [finding] = await db
      .insert(findings)
      .values({
        pullRequestId: first.pullRequestId,
        fingerprint: "capped",
        raisedAtSha: X,
        severity: "should_fix",
        ruleCategory: "correctness",
        path: "a.ts",
        line: 1,
        title: "T",
        body: "B",
      })
      .returning();
    const [reply] = await db
      .insert(pendingReplies)
      .values({
        pullRequestId: first.pullRequestId,
        findingId: finding?.id ?? "",
        githubCommentId: 8001,
        author: "dev",
        body: "Intended.",
      })
      .returning();
    const later = drizzleReconcileStore(db, () => new Date(Date.now() + 3_600_000));
    const waiting = () => later.pendingReply?.(first.pullRequestId);
    const plain = { id: reply?.id, attempts: 0, kind: "reply" };

    expect(await waiting()).toEqual(plain);
    await runs.turnAwayRun(first.runId, "spend_cap");
    expect(await waiting()).toEqual({ ...plain, capped: true });
    // Another PR's runs say nothing about this one.
    await startRun(81, X, "arn:capped-other", at);
    expect(await waiting()).toEqual({ ...plain, capped: true });
    // Its retry runs, then fails or is turned away for something else: no longer a cap's. Newest by
    // when it started: a retry's event time can be older.
    await startRun(80, X, "arn:capped-2", new Date("2026-11-15T09:00:00Z"));
    expect(await waiting()).toEqual(plain);
    await runs.failRun("arn:capped-2", "boom");
    expect(await waiting()).toEqual(plain);
    const other = await startRun(80, X, "arn:capped-3", at);
    await runs.turnAwayRun(other.runId, "checks");
    expect(await waiting()).toEqual(plain);
  });
});

/** The sweeps, the runs, the replies and the ledger are all real; what a run did is recorded here. */
describe("a reply waiting under a spend cap while runs decide again (NIC-2407)", () => {
  const day = (n: number) => new Date(`2026-11-${n}T12:00:00Z`);
  let last = 90;

  async function waitingReply() {
    const number = (last += 1);
    let clock = day(20).getTime();
    /** The PR's next run, a minute after the one before. */
    const start = async (name: string) => {
      const run = await startRun(number, X, `arn:${number}-${name}`, new Date(clock));
      clock += 60_000;
      await db
        .update(reviewRuns)
        .set({ createdAt: new Date(clock) })
        .where(eq(reviewRuns.id, run.runId));
      return run;
    };
    const succeed = async (name: string, reviewsCode: boolean, reserved = false) => {
      const { runId } = await start(name);
      await runs.setPlan(runId, { reviewsCode, filesTotal: 0, kind: "full", fromSha: undefined });
      if (reserved) {
        const target = { repo: "acme/shop", prNumber: number };
        const batch = { costUsd: 0.01, batches: 1, dispatched: [{ index: 0, tier: "fast" }] };
        await postgresSpend(db as unknown as Database).reserve(runId, target, day(20), () => batch);
      }
      await runs.succeedRun(runId, {
        filesDone: 0,
        costUsd: undefined,
        headSha: X,
        statusLabel: undefined,
        summaryCommentId: 10,
        decision: {
          outcome: "comment",
          counts: { blocking: 0, should_fix: 0, nit: 0 },
          holds: [],
        },
      });
    };
    const turnAway = async (name: string) =>
      runs.turnAwayRun((await start(name)).runId, "spend_cap", { requested: "replies" });

    const { pullRequestId } = await start("first");
    await runs.failRun(`arn:${number}-first`, "boom");
    const [finding] = await db
      .insert(findings)
      .values({
        pullRequestId,
        fingerprint: `waiting-${number}`,
        raisedAtSha: X,
        severity: "blocking",
        ruleCategory: "correctness",
        path: "a.ts",
        line: 1,
        title: "T",
        body: "B",
      })
      .returning();
    await db.insert(pendingReplies).values({
      pullRequestId,
      findingId: finding?.id ?? "",
      githubCommentId: number * 100,
      author: "dev",
      body: "Intended.",
      createdAt: day(10),
    });

    const seen = new Set<string>();
    /** The runs for replies two sweeps on `at`'s day start: a delivery starts one run, ever. */
    const sweep = async (at: Date) => {
      let started = 0;
      const pull = {
        number,
        headSha: X,
        baseSha: "b".repeat(40),
        baseRef: "main",
        author: "dev",
        authorIsBot: false,
        draft: false,
        labels: [],
        updatedAt: at.toISOString(),
      };
      for (let i = 0; i < 2; i += 1) {
        const counts = await reconcile({
          github: {
            installations: async () => [{ id: 5, account: "acme" }],
            forInstallation: async () => ({
              repositories: async () => [{ repo: "Acme/Shop" }],
              openPulls: async () => [pull],
              pullOpen: async () => true,
              statusLabels: async () => [],
              humanComments: async () => [],
              syncLabel: async () => ({ ok: true }),
            }),
          },
          store: drizzleReconcileStore(db, () => at),
          queue: {
            send: async (job) => {
              const name = executionName(job.repo, job.prNumber, X, job.deliveryId);
              if (job.requested === "replies" && !seen.has(name)) started += 1;
              seen.add(name);
            },
          },
          allowedOrgs: ["acme"],
          shadow: true,
          lookbackMs: 86_400_000,
          now: () => at,
          log: () => {},
        });
        expect(counts.errors).toBe(0);
      }
      return started;
    };
    return { start, succeed, turnAway, sweep, pullRequestId };
  }

  it("is asked for each day, until the cap has room", async () => {
    const { succeed, turnAway, sweep, pullRequestId } = await waitingReply();
    await turnAway("reply");
    expect(await sweep(day(20))).toBe(1);
    await turnAway("day-20");
    // A verify run failed, then passed: `review` decided again each time, past the cap.
    for (const [n, name] of [
      [21, "failed"],
      [22, "passed"],
    ] as const) {
      await succeed(name, false);
      expect(await sweep(day(n)), name).toBe(1);
      await turnAway(`day-${n}`);
      await succeed(`${name}-again`, false);
      expect(await sweep(day(n)), name).toBe(0);
    }
    // The cap reset: the run asked for judges it, and nothing more is asked for.
    expect(await sweep(day(23))).toBe(1);
    await succeed("judged", false, true);
    await db
      .update(pendingReplies)
      .set({ status: "judged" })
      .where(eq(pendingReplies.pullRequestId, pullRequestId));
    expect(await sweep(day(24))).toBe(0);
  });

  it.each([
    ["reviewed the code", true, false],
    ["had room for a batch", false, true],
  ])("isn't asked for each day after a run that %s", async (_, reviewsCode, reserved) => {
    const { succeed, turnAway, sweep } = await waitingReply();
    await turnAway("reply");
    await succeed("later", reviewsCode, reserved);
    const started = [await sweep(day(21)), await sweep(day(22)), await sweep(day(23))];
    expect(started).toEqual([1, 0, 0]);
  });

  it("isn't asked for each day when no cap ever turned its runs away", async () => {
    const { succeed, sweep } = await waitingReply();
    await succeed("decided", false);
    expect([await sweep(day(21)), await sweep(day(22))]).toEqual([1, 0]);
  });
});

describe("closed PRs", () => {
  it("lists candidates most recently updated first, and marks all but the ones excepted", async () => {
    const ids = new Map<number, string>();
    for (const number of [1, 2, 3]) {
      const run = await runs.startRun({
        installationId: 5,
        repo: "acme/closed",
        number,
        author: "dev",
        authorId: 583231,
        headSha: X,
        baseSha: "b".repeat(40),
        executionArn: `arn:closed-${number}`,
        eventAt: new Date("2026-11-14T10:00:00Z"),
      });
      ids.set(number, run.pullRequestId);
    }
    // #2 was updated last, then #3, then #1.
    const at = (number: number, time: string) =>
      db
        .update(pullRequests)
        .set({ updatedAt: new Date(time) })
        .where(eq(pullRequests.id, ids.get(number) ?? ""));
    await at(1, "2026-11-14T10:00:00Z");
    await at(3, "2026-11-14T11:00:00Z");
    await at(2, "2026-11-14T12:00:00Z");
    expect(await store.closedCandidates?.("acme/closed", [], 5)).toEqual([2, 3, 1]);
    expect(await store.closedCandidates?.("acme/closed", [3], 1)).toEqual([2]);
    expect(await store.markClosedOutOfReview?.("acme/closed", { except: [2] })).toBe(2);
    expect(await store.closedCandidates?.("acme/closed", [], 5)).toEqual([2]);
    expect(await store.markClosedOutOfReview?.("acme/closed", { except: [] })).toBe(1);
    expect(await store.closedCandidates?.("acme/closed", [], 5)).toEqual([]);
  });
});

describe("PRs reopened after the close recorded for them (NIC-2717)", () => {
  const REPO = "acme/reopened";
  const CLOSED = new Date("2026-11-14T10:00:00Z");
  const LATER = "2026-11-14T10:00:01Z";
  const dispatch = drizzleDispatchStore(db);
  const rowOf = async (number: number, repo = REPO) => {
    const [row] = await db
      .select()
      .from(pullRequestDispatches)
      .where(and(eq(pullRequestDispatches.repo, repo), eq(pullRequestDispatches.number, number)));
    return row;
  };
  /** A PR the dispatcher saw at `X`, and then closed at `CLOSED`. */
  async function closed(number: number, repo = REPO) {
    await dispatch.advance(repo, number, new Date("2026-11-14T09:00:00Z"), false, X);
    await dispatch.advance(repo, number, CLOSED, true);
  }

  it("clears the close of a PR GitHub updated since, and nothing else of its record", async () => {
    await closed(1);
    const before = await rowOf(1);
    const at = new Date("2026-11-14T11:00:00Z");
    const open = [{ number: 1, updatedAt: LATER }];
    expect(await drizzleReconcileStore(db, () => at).clearClosed?.("Acme/Reopened", open)).toBe(1);
    expect(await rowOf(1)).toEqual({ ...before, closedAt: null, updatedAt: at });
    // Once: a PR not recorded closed isn't written again.
    expect(await store.clearClosed?.(REPO, open)).toBe(0);
    expect((await rowOf(1))?.updatedAt).toEqual(at);
  });

  it("keeps a close GitHub's list doesn't show is over", async () => {
    await closed(2);
    // The list was read before it closed, or in the same second.
    for (const updatedAt of ["2026-11-14T09:59:59Z", "2026-11-14T10:00:00Z"]) {
      expect(await store.clearClosed?.(REPO, [{ number: 2, updatedAt }])).toBe(0);
    }
    // Reopened at `LATER` and listed, and then closed again before the write.
    await dispatch.advance(REPO, 2, new Date("2026-11-14T10:00:05Z"), true);
    expect(await store.clearClosed?.(REPO, [{ number: 2, updatedAt: LATER }])).toBe(0);
    // Not listed: a list cut short, or none open.
    expect(await store.clearClosed?.(REPO, [{ number: 3, updatedAt: LATER }])).toBe(0);
    expect(await store.clearClosed?.(REPO, [])).toBe(0);
    // A time that can't be read clears none of them.
    await expect(
      store.clearClosed?.(REPO, [
        { number: 2, updatedAt: "2026-11-14T12:00:00Z" },
        { number: 3, updatedAt: "soon" },
      ]),
    ).rejects.toThrow();
    expect((await rowOf(2))?.closedAt).toEqual(new Date("2026-11-14T10:00:05Z"));
  });

  it("leaves another repository's and another tenant's PR of that number", async () => {
    await closed(4);
    await closed(4, "acme/other");
    const tenantId = "7b0c7c55-1d2b-4c1e-9a43-6b0f2d6f1a27";
    await db
      .insert(tenants)
      .values({ id: tenantId, login: "reopened-beta", accountType: "Organization" });
    const open = [{ number: 4, updatedAt: LATER }];
    expect(
      await drizzleReconcileStore(db, () => new Date(), tenantId).clearClosed?.(REPO, open),
    ).toBe(0);
    expect(await store.clearClosed?.(REPO, open)).toBe(1);
    expect((await rowOf(4, "acme/other"))?.closedAt).toEqual(CLOSED);
  });

  it("keeps the close of a PR whose review still waits for CI, so its checks start nothing", async () => {
    await closed(5);
    await db
      .update(pullRequestDispatches)
      .set({ checksWaitSha: X, checksWaitSince: CLOSED })
      .where(and(eq(pullRequestDispatches.repo, REPO), eq(pullRequestDispatches.number, 5)));
    expect(await store.clearClosed?.(REPO, [{ number: 5, updatedAt: LATER }])).toBe(0);
    expect((await rowOf(5))?.closedAt).toEqual(CLOSED);
  });

  it("starts, repeats and stops nothing, and the next push and close do as before", async () => {
    await closed(6);
    const started: string[] = [];
    const stopped: string[] = [];
    const send = async (kind: string, eventAt: string, headSha: string) => {
      const job = {
        kind,
        deliveryId: `${kind}-${eventAt}`,
        installationId: 5,
        repo: REPO,
        prNumber: 6,
        headSha,
        actor: "dev",
        receivedAt: eventAt,
        eventAt,
      };
      await dispatchBatch(
        {
          executions: {
            arnOf: (name) => name,
            start: async (name) => {
              started.push(name);
              return { started: true };
            },
            status: async () => "RUNNING",
            deliveryOf: async () => undefined,
            stop: async (arn) => void stopped.push(arn),
          },
          store: dispatch,
          deadLetter: async () => {
            throw new Error("not a job");
          },
          log: () => {},
        },
        [{ messageId: job.deliveryId, body: JSON.stringify(job) }],
      );
    };
    expect(await store.clearClosed?.(REPO, [{ number: 6, updatedAt: LATER }])).toBe(1);
    // Delivered again: the push from before the close is still older than the PR's newest event.
    await send("pr_updated", "2026-11-14T09:00:00.000Z", X);
    expect([started, stopped]).toEqual([[], []]);
    await send("pr_updated", "2026-11-14T10:30:00.000Z", Y);
    expect(started).toHaveLength(1);
    await send("pr_closed", "2026-11-14T10:40:00.000Z", Y);
    expect(stopped).toEqual(started);
    expect((await rowOf(6))?.closedAt).toEqual(new Date("2026-11-14T10:40:00Z"));
  });
});

describe("sqsReconcileQueue", () => {
  it("sends a job the dispatcher accepts, in the PR's message group", async () => {
    const sent: { input: Record<string, unknown> }[] = [];
    const queue = sqsReconcileQueue(
      {
        send: async (command: { input: Record<string, unknown> }) => {
          sent.push(command);
          return {};
        },
      } as never,
      "https://sqs/jobs.fifo",
    );
    const github = installationGitHub(new GitHubClient({ token: async () => "t" }));
    await reconcile({
      github: {
        installations: async () => [{ id: 3, account: "acme" }],
        forInstallation: async () => ({
          ...github,
          repositories: async () => [{ repo: "acme/shop" }],
          openPulls: async () => [
            {
              number: 4,
              headSha: X,
              baseSha: Y,
              baseRef: "main",
              author: "dev",
              authorIsBot: false,
              draft: false,
              labels: [],
              updatedAt: "2026-11-14T10:00:00Z",
            },
          ],
        }),
      },
      store: {
        pullRequests: async () => new Map(),
        postedRunAt: async () => undefined,
        restore: async () => false,
      },
      queue,
      allowedOrgs: ["acme"],
      shadow: true,
      lookbackMs: 3_600_000,
      now: () => new Date("2026-11-14T10:30:00Z"),
      log: () => {},
    });
    expect(sent).toHaveLength(1);
    const input = sent[0]?.input ?? {};
    expect(input).toMatchObject({
      QueueUrl: "https://sqs/jobs.fifo",
      MessageGroupId: "acme/shop#4",
    });
    expect(parseQueuedJob(String(input.MessageBody))).toMatchObject({
      kind: "pr_opened",
      prNumber: 4,
      headSha: X,
    });
  });
});

/** A fetch that answers each path from `replies`, and records what was asked. */
function fakeFetch(replies: Record<string, { status?: number; body: unknown }>) {
  const asked: string[] = [];
  const fetchFn = (async (input: string | URL) => {
    const url = new URL(String(input));
    const key = `${url.pathname}${url.search}`;
    asked.push(key);
    const reply = Object.entries(replies).find(([path]) => key.startsWith(path))?.[1];
    if (reply === undefined)
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
  return { fetchFn, asked };
}

describe("installationGitHub", () => {
  it("reads open PRs and skips archived repositories", async () => {
    const { fetchFn } = fakeFetch({
      "/installation/repositories": {
        body: {
          repositories: [
            { id: 1, full_name: "acme/shop" },
            { id: 2, full_name: "acme/old", archived: true },
          ],
        },
      },
      "/repos/acme/shop/pulls": {
        body: [
          {
            number: 4,
            head: { sha: X },
            base: { sha: Y, ref: "main" },
            user: { login: "renovate[bot]", type: "Bot" },
            draft: false,
            labels: [{ name: "LGTM" }],
            updated_at: "2026-11-14T10:00:00Z",
          },
        ],
      },
    });
    const github = installationGitHub(new GitHubClient({ token: async () => "t", fetch: fetchFn }));
    expect(await github.repositories()).toEqual([{ repo: "acme/shop", githubRepoId: 1 }]);
    expect(await github.openPulls("acme/shop")).toEqual([
      {
        number: 4,
        headSha: X,
        baseSha: Y,
        baseRef: "main",
        author: "renovate[bot]",
        authorIsBot: true,
        draft: false,
        labels: ["LGTM"],
        updatedAt: "2026-11-14T10:00:00Z",
      },
    ]);
  });

  it("reads a merge base, and none for a commit GitHub no longer has (NIC-2363)", async () => {
    const compare = (base: string) => `/repos/acme/shop/compare/${base}...${X}`;
    const [GONE, BUSY] = ["c".repeat(40), "d".repeat(40)];
    const { fetchFn } = fakeFetch({
      [compare(Y)]: { body: { merge_base_commit: { sha: Y } } },
      [compare(GONE)]: { status: 404, body: { message: "Not Found" } },
      [compare(BUSY)]: { status: 500, body: { message: "Server Error" } },
    });
    const github = installationGitHub(new GitHubClient({ token: async () => "t", fetch: fetchFn }));
    expect(await github.mergeBase?.("acme/shop", Y, X)).toBe(Y);
    expect(await github.mergeBase?.("acme/shop", GONE, X)).toBeUndefined();
    await expect(github.mergeBase?.("acme/shop", BUSY, X)).rejects.toThrow();
  });

  it("reads whether a PR is open on its own, and one GitHub doesn't find as closed", async () => {
    const { fetchFn } = fakeFetch({
      "/repos/acme/shop/pulls/4": { body: { number: 4, state: "open" } },
      "/repos/acme/shop/pulls/5": { body: { number: 5, state: "closed" } },
      "/repos/acme/shop/pulls/6": { status: 500, body: { message: "Server Error" } },
    });
    const github = installationGitHub(new GitHubClient({ token: async () => "t", fetch: fetchFn }));
    expect(await github.pullOpen("acme/shop", 4)).toBe(true);
    expect(await github.pullOpen("acme/shop", 5)).toBe(false);
    expect(await github.pullOpen("acme/shop", 7)).toBe(false);
    await expect(github.pullOpen("acme/shop", 6)).rejects.toThrow();
  });

  it("reads the status labels from the base's config, with defaults when it has none", async () => {
    const yaml = "labels:\n  approved: Ship it\n";
    const { fetchFn, asked } = fakeFetch({
      [`/repos/acme/shop/contents/.lgtmoose.yaml?ref=${X}`]: {
        body: { content: Buffer.from(yaml).toString("base64"), encoding: "base64" },
      },
    });
    const github = installationGitHub(new GitHubClient({ token: async () => "t", fetch: fetchFn }));
    expect(await github.statusLabels("acme/shop", X)).toContain("Ship it");
    expect(await github.statusLabels("acme/shop", Y)).toEqual([
      "Ready for Review",
      "Requires Changes",
      "Approved",
    ]);
    expect(asked).toHaveLength(2);
  });

  it("reads the review settings from the same config read as the status labels", async () => {
    const yaml = "review:\n  trigger: label\n  label: ready\n";
    const { fetchFn, asked } = fakeFetch({
      [`/repos/acme/shop/contents/.lgtmoose.yaml?ref=${X}`]: {
        body: { content: Buffer.from(yaml).toString("base64"), encoding: "base64" },
      },
    });
    const github = installationGitHub(new GitHubClient({ token: async () => "t", fetch: fetchFn }));
    expect(await github.reviewSettings?.("acme/shop", X)).toMatchObject({
      trigger: "label",
      label: "ready",
    });
    await github.statusLabels("acme/shop", X);
    expect(asked).toHaveLength(1);
  });

  it("lists the comments by people that may matter made after a time, oldest first", async () => {
    const since = new Date("2026-11-14T10:00:00Z");
    const alice = { login: "alice" };
    const body = "@lgtmoose review";
    const { fetchFn, asked } = fakeFetch({
      "/repos/acme/shop/issues/4/comments": {
        body: [
          // Edited after `since`, but made before it.
          { id: 1, created_at: "2026-11-14T09:00:00Z", user: alice, body },
          { id: 6, created_at: "2026-11-14T13:00:00Z", user: alice, body },
          { id: 5, created_at: "2026-11-14T13:00:00Z", user: alice, body },
          { id: 2, created_at: "2026-11-14T11:00:00Z", user: alice, body },
          { id: 7, created_at: "2026-11-14T14:00:00Z", user: alice, body: "any update?" },
          { id: 8, created_at: "2026-11-14T14:00:00Z", user: alice, body: null },
          {
            id: 3,
            created_at: "2026-11-14T13:00:00Z",
            user: { login: "lgtmoose[bot]", type: "Bot" },
            body,
          },
        ],
      },
      "/repos/acme/shop/pulls/4/comments": {
        body: [
          // A reply may answer a finding; one that starts a thread can't.
          { id: 4, created_at: "2026-11-14T12:00:00Z", user: alice, body: "ok", in_reply_to_id: 3 },
          { id: 9, created_at: "2026-11-14T12:00:00Z", user: alice, body: "why?" },
        ],
      },
    });
    const github = installationGitHub(new GitHubClient({ token: async () => "t", fetch: fetchFn }));
    const comments = await github.humanComments("acme/shop", 4, since);
    expect(comments.map(({ id }) => id)).toEqual([2, 4, 5, 6]);
    expect(comments[1]).toEqual({
      id: 4,
      kind: "review_comment",
      author: "alice",
      createdAt: "2026-11-14T12:00:00Z",
    });
    expect(asked).toHaveLength(2);
  });

  it("takes for a person's no comment by a login the gateway knows as a bot (NIC-2527)", async () => {
    const at = (minute: number) => `2026-11-14T11:0${minute}:00Z`;
    const body = "@lgtmoose review";
    const { fetchFn } = fakeFetch({
      "/repos/acme/shop/issues/4/comments": {
        body: [
          { id: 1, created_at: at(1), user: { login: "alice", type: "User" }, body },
          { id: 2, created_at: at(2), user: { login: "snyk-bot", type: "User" }, body },
        ],
      },
      "/repos/acme/shop/pulls/4/comments": { body: [] },
    });
    const github = installationGitHub(new GitHubClient({ token: async () => "t", fetch: fetchFn }));
    const since = new Date("2026-11-14T10:00:00Z");
    expect(await github.humanComments("acme/shop", 4, since)).toMatchObject([{ id: 1 }]);
  });
});

describe("a missed comment on a PR none of whose comments was handled (NIC-2527)", () => {
  const REPO = "acme/quiet";
  const NOW = "2026-11-14T12:00:00Z";

  /**
   * Sweeps over one open PR, recorded at `recordedAt` with no comment handled, whose comments on
   * GitHub were written at `issue` (IDs from 1) and, on review threads, `review` (IDs from 101).
   */
  async function quiet(
    number: number,
    recordedAt: string,
    comments: { issue?: string[]; review?: string[]; updatedAt?: string },
  ) {
    await db.insert(pullRequests).values({
      installationId: 5,
      repo: REPO,
      number,
      author: "dev",
      headSha: X,
      baseSha: Y,
      lastReviewedSha: X,
      createdAt: new Date(recordedAt),
    });
    const listed = (first: number, times: string[] = []) => ({
      body: times.map((created_at, i) => ({
        id: first + i,
        created_at,
        user: { login: "alice", type: "User" },
        body: "@lgtmoose help",
      })),
    });
    const { fetchFn, asked } = fakeFetch({
      "/installation/repositories": { body: { repositories: [{ id: 1, full_name: REPO }] } },
      [`/repos/${REPO}/pulls?`]: {
        body: [
          {
            number,
            head: { sha: X },
            base: { sha: Y, ref: "main" },
            user: { login: "dev", type: "User" },
            updated_at: comments.updatedAt ?? "2026-11-14T11:59:00Z",
          },
        ],
      },
      [`/repos/${REPO}/issues/${number}/comments`]: listed(1, comments.issue),
      [`/repos/${REPO}/pulls/${number}/comments`]: listed(101, comments.review),
    });
    const github = installationGitHub(new GitHubClient({ token: async () => "t", fetch: fetchFn }));
    return async () => {
      const sent: Parameters<ReconcileQueue["send"]>[0][] = [];
      asked.length = 0;
      const counts = await reconcile({
        github: {
          installations: async () => [{ id: 5, account: "acme" }],
          forInstallation: async () => github,
        },
        store: drizzleReconcileStore(db),
        queue: { send: async (job) => void sent.push(job) },
        allowedOrgs: ["acme"],
        shadow: true,
        lookbackMs: 86_400_000,
        now: () => new Date(NOW),
        log: () => {},
      });
      expect(counts.errors).toBe(0);
      return {
        sent,
        jobs: sent.map(({ kind, commentId }) => [kind, commentId]),
        reads: asked.filter((path) => path.includes("/comments")).length,
      };
    };
  }

  it("queues nothing for the old comments of PRs recorded before an upgrade", async () => {
    // Long before, with comments older than the lookback window.
    const old = ["2026-11-02T09:00:00Z", "2026-11-13T11:59:59Z"];
    const long = await quiet(1, "2026-11-01T09:00:00Z", { issue: old, review: old });
    expect(await long()).toMatchObject({ jobs: [], reads: 2 });
    // Within it, with one handled before there was a record to keep its time on.
    const before = { issue: ["2026-11-14T08:59:59Z"], review: ["2026-11-14T08:00:00Z"] };
    const recent = await quiet(2, "2026-11-14T09:00:00Z", before);
    expect(await recent()).toMatchObject({ jobs: [], reads: 2 });
  });

  it("queues one missed since, of both kinds, until it's handled", async () => {
    const missed = "2026-11-14T10:00:00Z";
    const issue = await quiet(3, "2026-11-14T09:00:00Z", { issue: [missed] });
    expect(await issue()).toMatchObject({ jobs: [["comment", 1]], reads: 2 });
    const review = await quiet(4, "2026-11-01T09:00:00Z", { review: [missed] });
    expect(await review()).toMatchObject({ jobs: [["review_comment", 101]], reads: 2 });

    await drizzleConversationStore(db).commentsThrough?.(REPO, 3, new Date(missed));
    expect((await issue()).jobs).toEqual([]);
  });

  it("answers one once when the webhook's job answered it but its time wasn't stored", async () => {
    const createdAt = "2026-11-14T10:00:00Z";
    const sweep = await quiet(6, "2026-11-14T09:00:00Z", { issue: [createdAt] });
    const replies: string[] = [];
    const github: Partial<ConversationGitHub> = {
      slug: async () => "lgtmoose",
      comment: async () => ({
        body: "@lgtmoose help",
        author: "alice",
        authorIsBot: false,
        createdAt,
      }),
      react: async () => {},
      reply: async (_kind, _repo, _number, _id, body) => void replies.push(body),
    };
    const conversation = drizzleConversationStore(db);
    const deps = {
      github: async () => github,
      store: conversation,
      shadow: false,
      log: () => {},
    } as unknown as ConversationDeps;

    // The sweep read the PR as the webhook's job was at work: the job it queued runs after it.
    const [job] = (await sweep()).sent;
    if (job === undefined) throw new Error("no job queued");
    const unstored = { ...conversation, commentsThrough: () => Promise.reject(new Error("down")) };
    const webhook = { ...job, deliveryId: "webhook-1" };
    await expect(handleConversation({ ...deps, store: unstored }, webhook)).rejects.toThrow("down");
    expect(replies).toHaveLength(1);
    // Its time isn't stored, so it's queued again too.
    expect((await sweep()).jobs).toEqual([["comment", 1]]);
    expect(await handleConversation(deps, job)).toMatchObject({ action: "ignored" });
    expect(replies).toHaveLength(1);
    expect((await sweep()).jobs).toEqual([]);
  });

  it("makes no request for a PR not updated within the lookback window", async () => {
    const updatedAt = "2026-11-13T11:00:00Z";
    const sweep = await quiet(5, "2026-11-01T09:00:00Z", { issue: [updatedAt], updatedAt });
    expect(await sweep()).toMatchObject({ jobs: [], reads: 0 });
  });
});

describe("every missed comment, handled as its webhook would have been (NIC-2533)", () => {
  const REPO = "acme/outage";
  const SM = "arn:aws:states:us-east-1:000000000000:stateMachine:review";
  const at = (second: number) => new Date(Date.UTC(2026, 10, 14, 10, 0, second)).toISOString();
  let last = 0;

  /**
   * A PR with these comments by its author, one a second (IDs from 1), all missed with the push of
   * its head `X`, and both queues as SQS FIFO or compose run them: one job at a time, a failed one
   * holding the later ones.
   */
  async function outage(bodies: string[]) {
    last += 1;
    const number = last;
    await db.insert(pullRequests).values({
      installationId: 5,
      repo: REPO,
      number,
      author: "alice",
      headSha: Y,
      baseSha: Y,
      createdAt: new Date("2026-11-14T09:00:00Z"),
    });
    const comments = bodies.map((body, i) => ({ id: i + 1, body, created_at: at(i) }));
    const { fetchFn } = fakeFetch({
      [`/repos/${REPO}/issues/${number}/comments`]: {
        body: comments.map((comment) => ({ ...comment, user: { login: "alice", type: "User" } })),
      },
      [`/repos/${REPO}/pulls/${number}/comments`]: { body: [] },
    });
    const listing = installationGitHub(
      new GitHubClient({ token: async () => "t", fetch: fetchFn }),
    );
    const jobs: unknown[] = [];
    const conversations: unknown[] = [];
    const executions = new Map<string, { input: WorkflowInput; status: string }>();
    const handled: string[] = [];
    /** Comments whose job fails. */
    const failing = new Set<number>();
    const github: Partial<ConversationGitHub> = {
      slug: async () => "lgtmoose",
      comment: async (_kind, _repo, id) => {
        if (failing.has(id)) throw new Error("GitHub answered 502");
        const comment = comments[id - 1];
        if (comment === undefined) return undefined;
        const { body, created_at: createdAt } = comment;
        return { body, author: "alice", authorIsBot: false, createdAt };
      },
      pull: async () => ({ headSha: X, author: "alice", open: true }),
      permission: async () => "write",
      react: async (_kind, _repo, id, content) => void handled.push(`${id}:${content}`),
      reply: async (_kind, _repo, _number, id) => void handled.push(`${id}:reply`),
    };
    const conversation = {
      github: async () => github,
      store: drizzleConversationStore(db),
      queue: { send: async (job: unknown) => void jobs.push(job) },
      shadow: false,
      log: () => {},
    } as unknown as ConversationDeps;
    const nameOf = (arn: string) => arn.slice(arn.lastIndexOf(":") + 1);
    const dispatchStore = drizzleDispatchStore(db);
    const record = (job: unknown, i: number): QueueRecord => ({
      messageId: String(i),
      body: JSON.stringify(job),
      attributes: { MessageGroupId: `${REPO}#${number}` },
    });
    /** Takes `queue`'s jobs in one batch and keeps the failed ones, in order. */
    async function take(
      queue: unknown[],
      batch: (
        records: QueueRecord[],
      ) => Promise<{ batchItemFailures: { itemIdentifier: string }[] }>,
    ) {
      const taken = queue.splice(0);
      const { batchItemFailures } = await batch(taken.map(record));
      queue.unshift(
        ...batchItemFailures.map(({ itemIdentifier }) => taken[Number(itemIdentifier)]),
      );
    }
    return {
      jobs,
      conversations,
      handled,
      failing,
      sweep: () =>
        reconcile({
          github: {
            installations: async () => [{ id: 5, account: "acme" }],
            forInstallation: async () => ({
              ...listing,
              repositories: async () => [{ repo: REPO }],
              openPulls: async () => [
                {
                  number,
                  headSha: X,
                  baseSha: Y,
                  baseRef: "main",
                  author: "alice",
                  authorIsBot: false,
                  draft: false,
                  labels: [],
                  updatedAt: "2026-11-14T11:00:00Z",
                },
              ],
            }),
          },
          store: drizzleReconcileStore(db),
          queue: { send: async (job) => void jobs.push(job) },
          allowedOrgs: ["acme"],
          shadow: true,
          lookbackMs: 86_400_000,
          now: () => new Date("2026-11-14T12:00:00Z"),
          log: () => {},
        }),
      /** The webhooks' jobs for the push and the comments, as the gateway queues them. */
      webhooks: () => {
        const pushedAt = "2026-11-14T09:59:00.000Z";
        jobs.push({
          kind: "pr_updated",
          deliveryId: `webhook-${number}-push`,
          installationId: 5,
          repo: REPO,
          prNumber: number,
          headSha: X,
          actor: "alice",
          receivedAt: pushedAt,
          eventAt: pushedAt,
        });
        for (const { id, created_at: eventAt } of comments) {
          jobs.push({
            kind: "comment",
            deliveryId: `webhook-${number}-${id}`,
            installationId: 5,
            repo: REPO,
            prNumber: number,
            actor: "alice",
            commentId: id,
            receivedAt: eventAt,
            eventAt,
          });
        }
      },
      /** One round of the dispatcher and of the conversation handler. */
      round: async () => {
        await take(jobs, (records) =>
          dispatchBatch(
            {
              executions: {
                arnOf: (name) => executionArnOf(SM, name),
                start: async (name, input) => {
                  if (executions.has(name)) return { started: false };
                  executions.set(name, { input, status: "RUNNING" });
                  return { started: true };
                },
                status: async (arn) => executions.get(nameOf(arn))?.status,
                deliveryOf: async () => undefined,
                stop: async (arn) => {
                  const execution = executions.get(nameOf(arn));
                  if (execution !== undefined) execution.status = "ABORTED";
                },
              },
              store: dispatchStore,
              deadLetter: async () => {},
              conversation: { send: async (job) => void conversations.push(job) },
              log: () => {},
            },
            records,
          ),
        );
        await take(conversations, (records) => conversationBatch(conversation, records));
      },
      through: async () =>
        (await drizzleReconcileStore(db).pullRequests(REPO, [number])).get(number)?.commentsThrough,
      paused: () => dispatchStore.paused(REPO, number),
      /** The reviews still running: a push's, or the command's that took its place. */
      reviews: () =>
        [...executions.values()]
          .filter(({ status }) => status === "RUNNING")
          .map(({ input }) => (input.requested === undefined ? "push" : input.deliveryId)),
    };
  }

  it.each([
    [["review", "review"], "command-1-review", false],
    [["pause", "resume"], "push", false],
    [["resume", "pause"], "push", true],
    [["full review", "review"], "command-1-full", false],
    [["pause", "review"], "command-2-review", true],
  ])("does for %j what their webhooks do", async (commands, review, paused) => {
    const bodies = [...commands.map((command) => `@lgtmoose ${command}`), "any update?"];
    const [pass, hooks] = [await outage(bodies), await outage(bodies)];
    expect(await pass.sweep()).toMatchObject({
      missedHeads: 1,
      missedComments: commands.length,
      errors: 0,
    });
    hooks.webhooks();
    for (const side of [pass, hooks]) {
      for (let i = 0; i < 3; i += 1) await side.round();
      expect(side.jobs).toEqual([]);
      expect(side.reviews()).toEqual([review]);
      expect(await side.paused()).toBe(paused);
    }
    expect(pass.handled).toEqual(hooks.handled);
  });

  it("holds the later ones, and the time, behind one that fails, and runs each once", async () => {
    const pr = await outage(["@lgtmoose pause", "@lgtmoose resume"]);
    pr.failing.add(1);
    await pr.sweep();
    await pr.round();
    expect(pr.handled).toEqual([]);
    expect(await pr.through()).toBeUndefined();
    // The next sweep and late webhooks queue them again, behind the ones waiting.
    await pr.sweep();
    pr.webhooks();
    pr.failing.clear();
    for (let i = 0; i < 3; i += 1) await pr.round();
    expect(pr.conversations).toEqual([]);
    expect(pr.handled).toEqual(["1:+1", "2:+1"]);
    expect(await pr.paused()).toBe(false);
    expect(await pr.through()).toEqual(new Date(at(1)));
    expect(await pr.sweep()).toMatchObject({ missedComments: 0 });
  });

  it("gets to those past the limit in the next sweep", async () => {
    const pr = await outage(
      Array.from({ length: MAX_COMMENTS_QUEUED + 2 }, () => "@lgtmoose help"),
    );
    expect(await pr.sweep()).toMatchObject({ missedComments: MAX_COMMENTS_QUEUED });
    for (let i = 0; i < 2; i += 1) await pr.round();
    expect(await pr.sweep()).toMatchObject({ missedComments: 2 });
    for (let i = 0; i < 2; i += 1) await pr.round();
    expect(pr.handled.filter((entry) => entry.endsWith("reply"))).toHaveLength(
      MAX_COMMENTS_QUEUED + 2,
    );
  });
});
