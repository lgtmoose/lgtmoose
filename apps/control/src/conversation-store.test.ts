import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import {
  findingEvents,
  findings,
  pendingReplies,
  pullRequestDispatches,
  pullRequests,
  reviewRuns,
  verifyRuns,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import type { ListedReviewComment } from "@lgtmoose/poster";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleConversationStore } from "./conversation-aws.js";
import { drizzleDispatchStore } from "./dispatch-aws.js";
import { relinkFindings } from "./relink.js";
import { SKIPPED_UNREAD } from "./skipped-unread.js";

// The migrations create the vector extension (for learnings).
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = drizzleConversationStore(db);
const dispatch = drizzleDispatchStore(db);
const T1 = new Date("2026-11-15T00:00:01.000Z");

// PGlite starts slowly, and more slowly while turbo runs other packages alongside.
beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

async function pull(number: number) {
  const [row] = await db
    .insert(pullRequests)
    .values({
      installationId: 1,
      repo: "Acme/Shop",
      number,
      author: "dev",
      headSha: "h",
      baseSha: "b",
    })
    .returning({ id: pullRequests.id });
  if (row === undefined) throw new Error("no pull request");
  return row.id;
}

async function finding(
  pullRequestId: string,
  commentId: number,
  options: {
    line?: number;
    startLine?: number;
    status?: "open" | "declined";
    source?: "self" | "bot";
    fixClaimedAt?: Date;
    fixClaimCheckedSha?: string;
    raisedAtSha?: string;
  } = {},
) {
  const [row] = await db
    .insert(findings)
    .values({
      pullRequestId,
      fingerprint: `f${commentId}`,
      ruleCategory: "correctness",
      severity: "should_fix",
      path: "src/a.ts",
      line: options.line ?? 10,
      startLine: options.startLine ?? null,
      side: "RIGHT",
      title: "Off by one",
      body: "The loop skips the last item.",
      raisedAtSha: options.raisedAtSha ?? "h",
      source: options.source ?? "self",
      status: options.status ?? "open",
      githubCommentId: commentId,
      fixClaimedAt: options.fixClaimedAt ?? null,
      fixClaimCheckedSha: options.fixClaimCheckedSha ?? null,
    })
    .returning({ id: findings.id });
  if (row === undefined) throw new Error("no finding");
  return row.id;
}

describe("drizzleConversationStore", () => {
  it("pauses and resumes a PR, also one the dispatcher hasn't seen, without moving its events", async () => {
    expect(await dispatch.paused("acme/shop", 40)).toBe(false);
    await store.setPaused("Acme/Shop", 40, "maint");
    expect(await dispatch.paused("acme/shop", 40)).toBe(true);
    // Any job is newer than a PR paused before its first one.
    expect((await dispatch.latest("acme/shop", 40))?.eventAt.getTime()).toBe(0);
    await dispatch.advance("acme/shop", 40, T1, false);
    expect(await dispatch.paused("acme/shop", 40)).toBe(true);
    await store.setPaused("acme/shop", 40, undefined);
    expect(await dispatch.paused("ACME/shop", 40)).toBe(false);
    const [dispatchRow] = await db
      .select()
      .from(pullRequestDispatches)
      .where(eq(pullRequestDispatches.number, 40));
    expect(dispatchRow?.reviewCountResetAt).toBeInstanceOf(Date);
    expect(dispatchRow?.reviewRequestHead).toBeNull();
    expect(dispatchRow?.excludedAutomaticRunId).toBeNull();
    expect(await dispatch.latest("acme/shop", 40)).toEqual({ eventAt: T1, closed: false });
  });

  it("says which head was reviewed last, from the PR's record (NIC-2199)", async () => {
    expect(await store.lastReviewedHead("acme/shop", 70)).toBeUndefined();
    const id = await pull(70);
    expect(await store.lastReviewedHead("acme/shop", 70)).toBeUndefined();
    await db.update(pullRequests).set({ lastReviewedSha: "h2" }).where(eq(pullRequests.id, id));
    // A second row, by the lowercase name, isn't the record.
    await db.insert(pullRequests).values({
      installationId: 1,
      repo: "acme/shop",
      number: 70,
      author: "dev",
      headSha: "h1",
      baseSha: "b",
      lastReviewedSha: "h1",
    });
    expect(await store.lastReviewedHead("acme/shop", 70)).toBe("h2");
    expect(await store.lastReviewedHead("acme/shop", 71)).toBeUndefined();
  });

  it("finds the PRs at a commit, and whether its newest decision was incomplete (NIC-2114)", async () => {
    const sha = "9".repeat(40);
    await dispatch.advance("acme/shop", 61, T1, false, sha);
    await dispatch.advance("acme/shop", 60, T1, false, sha);
    await dispatch.advance("acme/shop", 62, T1, false, "8".repeat(40));
    await dispatch.advance("acme/other", 63, T1, false, sha);
    expect(await store.pullsAtHead?.("Acme/Shop", sha)).toEqual([60, 61]);

    const pullRequestId = await pull(60);
    const run = async (minute: number, holds: string[] | null, headSha = sha) => {
      await db.insert(reviewRuns).values({
        pullRequestId,
        headSha,
        kind: "first",
        status: "succeeded",
        decisionHolds: holds,
        finishedAt: new Date(T1.getTime() + minute * 60_000),
      });
    };
    const incomplete = () => store.incompleteReview?.("acme/shop", 60, sha);
    const skipped = () => store.skippedUnread?.("Acme/Shop", 60, sha);
    expect(await incomplete()).toBe(false);
    await run(1, ["incomplete"]);
    expect(await incomplete()).toBe(true);
    // A run with no decision recorded, or on another commit, says nothing about it.
    await run(2, null);
    await run(3, [], "8".repeat(40));
    expect(await incomplete()).toBe(true);
    // Nor that a file its review skipped is unread (NIC-2604).
    expect(await skipped()).toBe(false);
    await run(4, []);
    expect(await incomplete()).toBe(false);
    await run(5, ["incomplete", SKIPPED_UNREAD]);
    expect([await incomplete(), await skipped()]).toEqual([true, true]);
    await run(6, null);
    await run(7, [], "8".repeat(40));
    expect(await skipped()).toBe(true);
    // Beside an approval that stands.
    await run(8, [SKIPPED_UNREAD]);
    expect([await incomplete(), await skipped()]).toEqual([false, true]);
    await run(9, []);
    expect(await skipped()).toBe(false);
  });

  it("says whether the newest review of a commit left files unread (NIC-2560)", async () => {
    const sha = "9".repeat(40);
    const pullRequestId = await pull(64);
    let minute = 0;
    const run = async (over: Partial<typeof reviewRuns.$inferInsert>) => {
      minute += 1;
      await db.insert(reviewRuns).values({
        pullRequestId,
        headSha: sha,
        kind: "first",
        status: "succeeded",
        reviewsCode: true,
        createdAt: new Date(T1.getTime() + minute * 60_000),
        ...over,
      });
    };
    const unread = () => store.filesUnread?.("Acme/Shop", 64, sha);
    expect(await unread()).toBe(false);
    await run({ filesTotal: 5, filesDone: 2 });
    expect(await unread()).toBe(true);
    // One that only decided again, failed, or was on another commit read nothing here.
    await run({ filesTotal: 0, filesDone: 0, reviewsCode: false });
    await run({ filesTotal: 5, filesDone: 5, status: "failed" });
    await run({ filesTotal: 5, filesDone: 5, headSha: "8".repeat(40) });
    expect(await unread()).toBe(true);
    await run({ filesTotal: 5, filesDone: 5 });
    expect(await unread()).toBe(false);
    // From before the total was kept.
    await run({ filesDone: 0 });
    expect(await unread()).toBe(false);
  });

  it("finds our finding by its comment, or by place within its span", async () => {
    const id = await pull(41);
    const single = await finding(id, 801, { line: 10 });
    const span = await finding(id, 802, { line: 20, startLine: 15 });
    await finding(id, 803, { line: 30, source: "bot" });
    expect((await store.findingByComment("acme/shop", 41, 801))?.id).toBe(single);
    expect(await store.findingByComment("acme/shop", 41, 803)).toBeUndefined();
    expect(await store.findingByComment("acme/shop", 42, 801)).toBeUndefined();
    expect((await store.findingsAt("acme/shop", 41, "src/a.ts", 10)).map((row) => row.id)).toEqual([
      single,
    ]);
    expect((await store.findingsAt("acme/shop", 41, "src/a.ts", 17)).map((row) => row.id)).toEqual([
      span,
    ]);
    expect(await store.findingsAt("acme/shop", 41, "src/a.ts", 11)).toEqual([]);
    expect(await store.findingsAt("acme/shop", 41, "src/a.ts", 30)).toEqual([]);
  });

  // NIC-1815: findings saved before NIC-1814 have no comment ID; their run's review links them.
  it("lists unlinked findings with their run's review, and links each to a comment once", async () => {
    const id = await pull(46);
    const other = await pull(47);
    const run = async (pullRequestId: string, reviewId: number | null) => {
      const [row] = await db
        .insert(reviewRuns)
        .values({ pullRequestId, headSha: "h", kind: "first", status: "succeeded", reviewId })
        .returning({ id: reviewRuns.id });
      if (row === undefined) throw new Error("no run");
      return row.id;
    };
    const posted = await run(id, 55);
    const shadow = await run(id, null);
    const unlinked = async (
      pullRequestId: string,
      fingerprint: string,
      runId: string | null,
      status: "open" | "outdated" | "fixed" = "open",
    ) => {
      const [row] = await db
        .insert(findings)
        .values({
          pullRequestId,
          runId,
          fingerprint,
          ruleCategory: "correctness",
          severity: "should_fix",
          path: "src/a.ts",
          line: 12,
          side: "LEFT",
          title: "Off by one",
          body: "The loop skips the last item.",
          raisedAtSha: "h",
          status,
        })
        .returning({ id: findings.id });
      if (row === undefined) throw new Error("no finding");
      return row.id;
    };
    const open = await unlinked(id, "u1", posted);
    const outdated = await unlinked(id, "u2", posted, "outdated");
    const fixed = await unlinked(id, "u3", posted, "fixed");
    await unlinked(id, "u4", shadow);
    await unlinked(id, "u5", null);
    const elsewhere = await unlinked(other, "u6", await run(other, 56));
    await finding(id, 700);

    const listed = await store.unlinkedFindings?.("acme/shop", 46);
    expect(listed?.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(
      [
        { id: open, tracked: true },
        { id: outdated, tracked: true },
        { id: fixed, tracked: false },
      ]
        .map((entry) => ({ ...entry, reviewId: 55, path: "src/a.ts", side: "LEFT", line: 12 }))
        .toSorted((a, b) => a.id.localeCompare(b.id)),
    );

    // Never a closed finding, a comment another finding on the PR has, or two for one comment.
    expect(
      await store.linkComments?.(
        [
          { findingId: fixed, commentId: 901 },
          { findingId: open, commentId: 700 },
          { findingId: outdated, commentId: 902 },
          { findingId: open, commentId: 902 },
          { findingId: elsewhere, commentId: 700 },
        ],
        [open, outdated, elsewhere],
      ),
    ).toBe(2);
    const ids = async () =>
      new Map(
        (
          await db.select({ id: findings.id, commentId: findings.githubCommentId }).from(findings)
        ).map((row) => [row.id, row.commentId]),
      );
    let stored = await ids();
    expect([
      stored.get(fixed),
      stored.get(open),
      stored.get(outdated),
      stored.get(elsewhere),
    ]).toEqual([null, null, 902, 700]);
    // One already linked is never overwritten.
    expect(await store.linkComments?.([{ findingId: outdated, commentId: 903 }], [outdated])).toBe(
      0,
    );
    stored = await ids();
    expect(stored.get(outdated)).toBe(902);
  });

  // NIC-1821: a finding in the review's body has no comment, so the PR's are listed for it once.
  it("tries a finding once per review, again after a failed, too early or replaced try", async () => {
    const id = await pull(48);
    const run = async (reviewId: number, minutesAgo: number) => {
      const [row] = await db
        .insert(reviewRuns)
        .values({
          pullRequestId: id,
          headSha: "h",
          kind: "first",
          status: "succeeded",
          reviewId,
          finishedAt: new Date(Date.now() - minutesAgo * 60_000),
        })
        .returning({ id: reviewRuns.id });
      if (row === undefined) throw new Error("no run");
      return row.id;
    };
    const old = await run(60, 30);
    const saved = async (fingerprint: string, line: number, runId: string) => {
      const [row] = await db
        .insert(findings)
        .values({
          pullRequestId: id,
          runId,
          fingerprint,
          ruleCategory: "correctness",
          severity: "should_fix",
          path: "src/a.ts",
          line,
          side: "RIGHT",
          title: "Off by one",
          body: "The loop skips the last item.",
          raisedAtSha: "h",
        })
        .returning({ id: findings.id });
      if (row === undefined) throw new Error("no finding");
      return row.id;
    };
    let lists = 0;
    let listed: ListedReviewComment[] | "fail" = "fail";
    const relink = () =>
      relinkFindings({
        unlinked: async () => (await store.unlinkedFindings?.("acme/shop", 48)) ?? [],
        comments: async () => {
          lists += 1;
          if (listed === "fail") throw new Error("GitHub answered 502");
          return listed;
        },
        bot: async () => "lgtmoose[bot]",
        link: async (links, tried) => (await store.linkComments?.(links, tried)) ?? 0,
      });
    const comment = (commentId: number, reviewId: number, line: number): ListedReviewComment => ({
      id: commentId,
      pull_request_review_id: reviewId,
      path: "src/a.ts",
      side: "RIGHT",
      line,
      user: { login: "lgtmoose[bot]", type: "Bot" },
    });
    const inline = await saved("t1", 10, old);
    const inBody = await saved("t2", 40, old);

    // A failed list marks nothing: the finding with a comment is linked by the next try.
    await expect(relink()).rejects.toThrow("502");
    listed = [comment(950, 60, 10)];
    expect(await relink()).toBe(1);
    expect((await store.findingByComment("acme/shop", 48, 950))?.id).toBe(inline);
    // The one in the body was tried: nothing is listed for it again, but it keeps its place.
    expect(await relink()).toBe(0);
    expect(lists).toBe(2);
    expect(await store.unlinkedFindings?.("acme/shop", 48)).toMatchObject([
      { id: inBody, tracked: false },
    ]);

    // Posted again by a later run: tried in that review, again while it's too new to be sure.
    const fresh = await run(61, 1);
    await db.update(findings).set({ runId: fresh }).where(eq(findings.id, inBody));
    expect(await relink()).toBe(0);
    listed = [comment(950, 60, 10), comment(951, 61, 40)];
    expect(await relink()).toBe(1);
    expect(lists).toBe(4);
    expect((await store.findingByComment("acme/shop", 48, 951))?.id).toBe(inBody);

    // A review with nothing inline: one list, then none.
    await saved("t3", 70, old);
    expect(await relink()).toBe(0);
    expect(await relink()).toBe(0);
    expect(lists).toBe(5);
    // Only a finding left without a comment is marked.
    const marks = await db
      .select({ fingerprint: findings.fingerprint, review: findings.relinkTriedReviewId })
      .from(findings)
      .where(eq(findings.pullRequestId, id));
    expect(Object.fromEntries(marks.map((row) => [row.fingerprint, row.review]))).toEqual({
      t1: null,
      t2: 60,
      t3: 60,
    });
  });

  it("declines an open finding once, with the person's event", async () => {
    const id = await pull(43);
    const open = await finding(id, 811);
    const closed = await finding(id, 812, { status: "declined" });
    expect(await store.decline(open, "maint", 9001)).toBe(true);
    expect(await store.decline(open, "maint", 9002)).toBe(false);
    expect(await store.decline(closed, "maint", 9003)).toBe(false);
    const [row] = await db
      .select({ status: findings.status })
      .from(findings)
      .where(eq(findings.id, open));
    expect(row?.status).toBe("declined");
    const events = await db.select().from(findingEvents).where(eq(findingEvents.findingId, open));
    expect(events).toEqual([
      expect.objectContaining({
        type: "declined",
        actor: "human",
        actorLogin: "maint",
        githubCommentId: 9001,
      }),
    ]);
  });

  // NIC-1202: a held `ignore` by the PR's author is the open finding's reason it can't close yet.
  it("records a held decline on an open finding only", async () => {
    const id = await pull(1202);
    const open = await finding(id, 821);
    const closed = await finding(id, 822, { status: "declined" });
    // Marked fixed and waiting for a recheck: that's its state, not the author's decline.
    const claimed = await finding(id, 823, { fixClaimedAt: new Date("2026-11-28T10:00:00Z") });
    // A claim a recheck already checked at its head isn't waiting: the decline is its reason.
    const checked = await finding(id, 824, {
      fixClaimedAt: new Date("2026-11-28T10:00:00Z"),
      fixClaimCheckedSha: "c".repeat(40),
    });
    // Checked at an older head: a push since makes it waiting for a recheck again.
    const stale = await finding(id, 825, {
      fixClaimedAt: new Date("2026-11-28T10:00:00Z"),
      fixClaimCheckedSha: "b".repeat(40),
    });
    for (const findingId of [open, closed, claimed, checked, stale]) {
      await store.heldDecline?.(
        findingId,
        { reason: "needs_other_decline", detail: "protected" },
        "c".repeat(40),
      );
    }
    const rows = await db
      .select({ id: findings.id, blocker: findings.blocker, detail: findings.blockerDetail })
      .from(findings)
      .where(eq(findings.pullRequestId, id));
    expect(rows.find((row) => row.id === open)).toMatchObject({
      blocker: "needs_other_decline",
      detail: "protected",
    });
    expect(rows.find((row) => row.id === closed)).toMatchObject({ blocker: null });
    expect(rows.find((row) => row.id === claimed)).toMatchObject({ blocker: null });
    expect(rows.find((row) => row.id === checked)).toMatchObject({
      blocker: "needs_other_decline",
    });
    expect(rows.find((row) => row.id === stale)).toMatchObject({ blocker: null });
  });

  // NIC-2273: the author's resolved thread, claimed once per head.
  it("claims a finding fixed, once until a recheck settles it, and not again at that head", async () => {
    const id = await pull(2273);
    const head = "c".repeat(40);
    const open = await finding(id, 2301);
    const row = async () =>
      (await db.select().from(findings).where(eq(findings.id, open)))[0] ?? expect.fail();
    const claim = (at = head) => store.claimFix?.(open, "dev", at);

    expect(await claim()).toBe(true);
    const first = await row();
    expect(first).toMatchObject({ status: "open", fixClaimedBy: "dev" });
    // Resolved again before a recheck, or once one couldn't settle it: that claim stands.
    await db.update(findings).set({ fixClaimCheckedSha: head }).where(eq(findings.id, open));
    expect(await claim()).toBe(false);
    expect(await row()).toMatchObject({
      fixClaimedAt: first.fixClaimedAt,
      fixClaimCheckedSha: head,
    });
    const events = await db.select().from(findingEvents).where(eq(findingEvents.findingId, open));
    expect(events.map((event) => [event.type, event.actorLogin])).toEqual([["fix_claimed", "dev"]]);

    // The recheck found it still there: not claimed again at this head, but after a push it is.
    const settled = {
      fixClaimedAt: null,
      fixClaimedBy: null,
      fixClaimCheckedSha: null,
      blocker: "still_present",
      blockerDetail: "recheck",
      blockerSha: head,
      blockerAt: new Date(Date.now() + 60_000),
    };
    await db.update(findings).set(settled).where(eq(findings.id, open));
    expect(await claim()).toBe(false);
    expect(await claim("d".repeat(40))).toBe(true);

    // Found still there, but never claimed: a claim looks further than that check did.
    const unclaimed = await finding(id, 2302);
    await db.update(findings).set(settled).where(eq(findings.id, unclaimed));
    expect(await store.claimFix?.(unclaimed, "dev", head)).toBe(true);
    const closed = await finding(id, 2303, { status: "declined" });
    expect(await store.claimFix?.(closed, "dev", head)).toBe(false);
  });

  it("says whether a head was reviewed", async () => {
    const id = await pull(44);
    await db
      .insert(reviewRuns)
      .values({ pullRequestId: id, headSha: "h1", kind: "first", status: "succeeded" });
    expect(await store.reviewedHead("Acme/Shop", 44, "h1")).toBe(true);
    expect(await store.reviewedHead("Acme/Shop", 44, "h2")).toBe(false);
    // And on which base, once that was kept (NIC-2363).
    expect(await store.reviewedBase?.("Acme/Shop", 44, "h1")).toBeUndefined();
    await db.update(reviewRuns).set({ baseSha: "b1" }).where(eq(reviewRuns.pullRequestId, id));
    expect(await store.reviewedBase?.("Acme/Shop", 44, "h1")).toMatchObject({ baseSha: "b1" });
  });

  // NIC-1206: a `review` of a reviewed head rechecks the claims no recheck has checked there.
  it("says whether a fix claim waits for a recheck at the head", async () => {
    const head = "c".repeat(40);
    const pending = (shadow = false) => store.pendingFixClaims?.("acme/shop", 1206, head, shadow);
    const id = await pull(1206);
    // Raised at a full commit, as every run records it.
    const at = (commentId: number, options: Parameters<typeof finding>[2] = {}) =>
      finding(id, commentId, { raisedAtSha: "a".repeat(40), ...options });
    await at(831);
    await at(832, { status: "declined", fixClaimedAt: T1 });
    await at(833, { source: "bot", fixClaimedAt: T1 });
    await at(834, { fixClaimedAt: T1, fixClaimCheckedSha: head });
    // Unclaimed, closed, another reviewer's, or checked at this head already: none waits.
    expect(await pending()).toBe(false);
    // Checked at an older head: a recheck at this one takes it again.
    const stale = await at(835, { fixClaimedAt: T1, fixClaimCheckedSha: "b".repeat(40) });
    expect(await pending()).toBe(true);
    await db.delete(findings).where(eq(findings.id, stale));
    expect(await pending()).toBe(false);
    const live = await at(836, { fixClaimedAt: T1 });
    expect(await pending()).toBe(true);
    expect(await store.pendingFixClaims?.("acme/shop", 1207, head, false)).toBe(false);

    // Claims the recheck can't take don't count either: a reply waiting for the judge (which
    // answers it instead), an unplaced finding, one raised at no full commit, or an unanswered
    // shadow one.
    const [reply] = await db
      .insert(pendingReplies)
      .values({
        pullRequestId: id,
        findingId: live,
        githubCommentId: 99_001,
        author: "dev",
        body: "Fixed.",
      })
      .returning({ id: pendingReplies.id });
    expect(await pending()).toBe(false);
    const unplaced = await at(837, { fixClaimedAt: T1 });
    await db.update(findings).set({ line: null }).where(eq(findings.id, unplaced));
    const shortSha = await at(838, { fixClaimedAt: T1 });
    await db.update(findings).set({ raisedAtSha: "abc1234" }).where(eq(findings.id, shortSha));
    const [shadowRun] = await db
      .insert(reviewRuns)
      .values({
        pullRequestId: id,
        headSha: head,
        kind: "first",
        status: "succeeded",
        shadow: true,
      })
      .returning({ id: reviewRuns.id });
    const shadow = await at(839, { fixClaimedAt: T1 });
    await db
      .update(findings)
      .set({ runId: shadowRun?.id ?? null, githubCommentId: null })
      .where(eq(findings.id, shadow));
    expect(await pending()).toBe(false);
    // In shadow mode the recheck takes an unanswered shadow finding: its claim counts.
    expect(await pending(true)).toBe(true);
    await db.delete(findings).where(eq(findings.id, shadow));
    expect(await pending(true)).toBe(false);
    // The judge answered the reply: the claim waits for a recheck again.
    await db
      .update(pendingReplies)
      .set({ status: "judged" })
      .where(eq(pendingReplies.id, reply?.id ?? ""));
    expect(await pending()).toBe(true);
  });

  it("lists our open and outdated findings on a PR, an unposted shadow one only in shadow mode (NIC-1817)", async () => {
    const id = await pull(1817);
    const open = await finding(id, 851);
    const outdated = await finding(id, 852);
    await db.update(findings).set({ status: "outdated" }).where(eq(findings.id, outdated));
    await finding(id, 853, { status: "declined" });
    await finding(id, 854, { source: "bot" });
    await finding(await pull(1818), 855);
    const [shadowRun] = await db
      .insert(reviewRuns)
      .values({ pullRequestId: id, headSha: "h", kind: "first", status: "succeeded", shadow: true })
      .returning({ id: reviewRuns.id });
    const shadow = await finding(id, 856);
    await db
      .update(findings)
      .set({ runId: shadowRun?.id ?? null, githubCommentId: null })
      .where(eq(findings.id, shadow));
    const ids = async (mode: boolean) =>
      ((await store.openFindings?.("Acme/Shop", 1817, mode)) ?? []).map((row) => row.id).sort();
    expect(await ids(false)).toEqual([open, outdated].sort());
    expect(await ids(true)).toEqual([open, outdated, shadow].sort());
    expect((await store.openFindings?.("acme/shop", 1817, false))?.[0]).toMatchObject({
      path: "src/a.ts",
    });
  });

  it("claims a PR's handle hint once, also on one the dispatcher hasn't seen (NIC-1119)", async () => {
    const claim = (repo: string, number: number, claimant = "c1") => {
      if (store.claimHandleHint === undefined) throw new Error("no claimHandleHint");
      return store.claimHandleHint(repo, number, claimant);
    };
    // Two comments at once: one of them claims it.
    const both = await Promise.all([claim("Acme/Shop", 51, "a"), claim("acme/shop", 51, "b")]);
    expect(both.filter((result) => result === "claimed")).toHaveLength(1);
    expect(await claim("Acme/Shop", 51, "c")).toBe("other-pending");
    // Another PR has its own.
    expect(await claim("Acme/Shop", 52)).toBe("claimed");
    // A PR the dispatcher already tracks keeps its event time.
    await dispatch.advance("Acme/Shop", 53, T1, false);
    expect(await claim("Acme/Shop", 53)).toBe("claimed");
    const [row] = await db
      .select()
      .from(pullRequestDispatches)
      .where(eq(pullRequestDispatches.number, 53));
    expect(row?.lastEventAt.toISOString()).toBe(T1.toISOString());
    expect(row?.handleHintAt).toBeInstanceOf(Date);
    // Only its own claimant gives it back, after a failed post; then it can be claimed again.
    await store.releaseHandleHint?.("Acme/Shop", 53, "someone-else");
    expect(await claim("Acme/Shop", 53, "c2")).toBe("other-pending");
    await store.releaseHandleHint?.("Acme/Shop", 53, "c1");
    expect(await claim("Acme/Shop", 53, "c2")).toBe("claimed");
    // A posted hint is never given back.
    await store.handleHintPosted?.("Acme/Shop", 53);
    await store.releaseHandleHint?.("Acme/Shop", 53, "c2");
    expect(await claim("Acme/Shop", 53, "c3")).toBe("other-posted");
  });

  it("releases only the claim it made, never a later one by the same claimant (NIC-1119)", async () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 10, 22, 14, 0, seconds));
    let clock = at(0);
    // Two attempts of comment 500, in two Lambdas: each has its own store.
    const first = drizzleConversationStore(db, () => clock);
    const second = drizzleConversationStore(db, () => clock);
    expect(await first.claimHandleHint?.("Acme/Shop", 81, "500")).toBe("claimed");
    // The first attempt stalls; after two minutes the second claims it again and is posting.
    clock = at(150);
    expect(await second.claimHandleHint?.("Acme/Shop", 81, "500")).toBe("claimed");
    // The first attempt's post then fails: its release leaves the second's claim alone.
    await first.releaseHandleHint?.("Acme/Shop", 81, "500");
    expect(await first.claimHandleHint?.("Acme/Shop", 81, "600")).toBe("other-pending");
    const [row] = await db
      .select()
      .from(pullRequestDispatches)
      .where(eq(pullRequestDispatches.number, 81));
    expect(row?.handleHintAt?.toISOString()).toBe(at(150).toISOString());
  });

  it("lets a stale unposted hint claim be taken again, never a posted one (NIC-1119)", async () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 22, 12, minutes));
    let clock = at(0);
    const timed = drizzleConversationStore(db, () => clock);
    const claim = (number: number, claimant: string) => {
      if (timed.claimHandleHint === undefined) throw new Error("no claimHandleHint");
      return timed.claimHandleHint("Acme/Shop", number, claimant);
    };
    // Claimed by comment 1, then its Lambda died before posting: a fresh claim holds against
    // another comment.
    expect(await claim(61, "1")).toBe("claimed");
    clock = at(10);
    expect(await claim(61, "2")).toBe("other-pending");
    // Past the stale time, another comment may post it.
    clock = at(16);
    expect(await claim(61, "2")).toBe("claimed");
    // Once posted, it's never claimed again, by anyone; its claimant hears it's theirs.
    expect(await claim(62, "1")).toBe("claimed");
    await timed.handleHintPosted?.("Acme/Shop", 62);
    clock = at(59);
    expect(await claim(62, "2")).toBe("other-posted");
    expect(await claim(62, "1")).toBe("mine-posted");
  });

  it("lets the claimant's retry claim an unposted hint again after two minutes (NIC-1119)", async () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 10, 22, 13, 0, seconds));
    let clock = at(0);
    const timed = drizzleConversationStore(db, () => clock);
    const claim = (claimant: string) => {
      if (timed.claimHandleHint === undefined) throw new Error("no claimHandleHint");
      return timed.claimHandleHint("Acme/Shop", 71, claimant);
    };
    // Comment 500 claims it; the post is never made.
    expect(await claim("500")).toBe("claimed");
    // An overlapping delivery of 500 may still be posting: it waits. Another comment can't
    // take it either.
    clock = at(30);
    expect(await claim("500")).toBe("mine-pending");
    expect(await claim("501")).toBe("other-pending");
    // Past two minutes, comment 500's retry claims it, and posts it.
    clock = at(150);
    expect(await claim("500")).toBe("claimed");
    await timed.handleHintPosted?.("Acme/Shop", 71);
    expect(await claim("500")).toBe("mine-posted");
    const [row] = await db
      .select()
      .from(pullRequestDispatches)
      .where(eq(pullRequestDispatches.number, 71));
    expect(row).toMatchObject({ handleHintClaimant: "500", handleHintPosted: true });
  });

  it("claims each comment's reply once, keeping the newest 50 (NIC-1829)", async () => {
    const claim = (number: number, key: string, repo = "Acme/Shop") => {
      if (store.claimCommentReply === undefined) throw new Error("no claimCommentReply");
      return store.claimCommentReply(repo, number, key);
    };
    // Two jobs for one comment at once, on a PR the dispatcher hasn't seen: one of them claims it.
    const both = await Promise.all([
      claim(91, "comment:500"),
      claim(91, "comment:500", "acme/shop"),
    ]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect(await claim(91, "comment:500")).toBe(false);
    // Another comment, the same ID of the other kind, or another PR: each its own.
    expect(await claim(91, "comment:501")).toBe(true);
    expect(await claim(91, "review_comment:500")).toBe(true);
    expect(await claim(92, "comment:500")).toBe(true);
    // A PR the dispatcher already tracks keeps its event time and its hint.
    await dispatch.advance("Acme/Shop", 93, T1, false);
    expect(await store.claimHandleHint?.("Acme/Shop", 93, "1")).toBe("claimed");
    expect(await claim(93, "comment:1")).toBe(true);
    const [row] = await db
      .select()
      .from(pullRequestDispatches)
      .where(eq(pullRequestDispatches.number, 93));
    expect(row?.lastEventAt.toISOString()).toBe(T1.toISOString());
    expect(row?.handleHintClaimant).toBe("1");
    // Past 50 claims on one PR, the oldest is dropped; the newest still hold.
    for (let id = 2; id <= 51; id += 1) expect(await claim(93, `comment:${id}`)).toBe(true);
    const [full] = await db
      .select()
      .from(pullRequestDispatches)
      .where(eq(pullRequestDispatches.number, 93));
    expect(full?.repliedComments).toHaveLength(50);
    expect(full?.repliedComments?.[0]).toBe("comment:2");
    expect(await claim(93, "comment:51")).toBe(false);
    expect(await claim(93, "comment:1")).toBe(true);
  });

  it("gives back only the released comment's reply claim (NIC-1829)", async () => {
    const claim = (key: string) => {
      if (store.claimCommentReply === undefined) throw new Error("no claimCommentReply");
      return store.claimCommentReply("Acme/Shop", 94, key);
    };
    const claimed = (number: number, key: string) =>
      store.commentReplyClaimed?.("acme/shop", number, key);
    expect(await claimed(94, "comment:500")).toBe(false);
    expect(await claim("comment:500")).toBe(true);
    expect(await claim("comment:501")).toBe(true);
    expect(await claimed(94, "comment:500")).toBe(true);
    expect(await claimed(94, "review_comment:500")).toBe(false);
    expect(await claimed(95, "comment:500")).toBe(false);
    // The post of 500 failed: its retry may claim it again; 501's claim holds.
    await store.releaseCommentReply?.("acme/shop", 94, "comment:500");
    expect(await claimed(94, "comment:500")).toBe(false);
    expect(await claim("comment:501")).toBe(false);
    expect(await claim("comment:500")).toBe(true);
    expect(await claim("comment:500")).toBe(false);
    // A PR with no row, or a key it never claimed: nothing to give back.
    await store.releaseCommentReply?.("Acme/Shop", 95, "comment:1");
    await store.releaseCommentReply?.("Acme/Shop", 94, "comment:9");
    const [row] = await db
      .select()
      .from(pullRequestDispatches)
      .where(eq(pullRequestDispatches.number, 94));
    expect(row?.repliedComments).toEqual(["comment:501", "comment:500"]);
  });

  it("records an accepted verify run once per request, with its environment's name only (NIC-1319)", async () => {
    const run = {
      repo: "Acme/Web",
      prNumber: 7,
      headSha: "h".repeat(40),
      baseRef: "main",
      configSha: "b".repeat(40),
      requestedBy: "maint",
      requestKey: "900",
      environment: "staging",
      app: "",
      setup: {
        image: "node24",
        start: { commands: ["pnpm dev"] },
        ready: { port: 3000 },
        readyTimeoutMinutes: 10,
        environment: "staging",
        hosts: [],
      },
      blocking: false,
      status: "blocked" as const,
      reason: "runner not deployed",
    };
    const first = await store.recordVerifyRun?.(run);
    // A redelivery of the same comment records nothing new, and gets the first one's ID (to
    // start its workflow again, NIC-1357); another comment records another run.
    expect(await store.recordVerifyRun?.(run)).toBe(first);
    // The store lowercases the repository, so a redelivery in another case is the same run.
    expect(await store.recordVerifyRun?.({ ...run, repo: "acme/WEB" })).toBe(first);
    const other = await store.recordVerifyRun?.({ ...run, requestKey: "review-5" });
    expect(other).not.toBe(first);
    const rows = await db.select().from(verifyRuns).where(eq(verifyRuns.prNumber, 7));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      repo: "acme/web",
      status: "blocked",
      reason: "runner not deployed",
      environment: "staging",
      setup: run.setup,
    });
    expect(rows.map((row) => row.app)).toEqual(["", ""]);
  });

  it("records a run per app for one request, each once (NIC-1873)", async () => {
    const run = {
      repo: "acme/apps",
      prNumber: 8,
      headSha: "h".repeat(40),
      baseRef: "main",
      configSha: "b".repeat(40),
      requestedBy: "maint",
      requestKey: "901",
      environment: "staging",
      app: "web",
      setup: {
        image: "node24",
        start: { commands: ["pnpm dev"] },
        ready: { port: 3000 },
        readyTimeoutMinutes: 10,
        environment: "staging",
        hosts: [],
      },
      blocking: false,
      status: "queued" as const,
    };
    const web = await store.recordVerifyRun?.(run);
    const api = await store.recordVerifyRun?.({ ...run, app: "api" });
    const single = await store.recordVerifyRun?.({ ...run, app: "" });
    expect(new Set([web, api, single]).size).toBe(3);
    // A redelivery records nothing new for any of them.
    expect(await store.recordVerifyRun?.(run)).toBe(web);
    expect(await store.recordVerifyRun?.({ ...run, app: "api" })).toBe(api);
    expect(await store.recordVerifyRun?.({ ...run, app: "" })).toBe(single);
    const rows = await db.select().from(verifyRuns).where(eq(verifyRuns.prNumber, 8));
    expect(rows.map((row) => row.app).sort()).toEqual(["", "api", "web"]);
  });

  it("gives the apps with a run at a head, a blocked one left out (NIC-1987)", async () => {
    const head = "a".repeat(40);
    const run = {
      repo: "acme/verified",
      prNumber: 9,
      headSha: head,
      baseRef: "main",
      configSha: "b".repeat(40),
      requestedBy: "maint",
      requestKey: "902",
      environment: "staging",
      app: "web",
      setup: {
        image: "node24",
        start: { commands: ["pnpm dev"] },
        ready: { port: 3000 },
        readyTimeoutMinutes: 10,
        environment: "staging",
        hosts: [],
      },
      blocking: false,
      status: "queued" as const,
    };
    const ran = async (sha = head, key = `auto-${sha}`) =>
      [...((await store.verifiedApps?.("Acme/Verified", 9, sha, key)) ?? [])].sort();
    expect(await ran()).toEqual([]);
    await store.recordVerifyRun?.(run);
    await store.recordVerifyRun?.({ ...run, app: "api", status: "blocked", reason: "no runner" });
    await store.recordVerifyRun?.({ ...run, app: "docs", requestKey: `auto-${head}` });
    await store.recordVerifyRun?.({ ...run, app: "old", headSha: "f".repeat(40) });
    await store.recordVerifyRun?.({ ...run, app: "other", prNumber: 10 });
    // The same request's own rows aren't counted: handled again, it finds and starts them.
    expect(await ran()).toEqual(["web"]);
    expect(await ran(head, "another")).toEqual(["docs", "web"]);
    expect(await ran("f".repeat(40))).toEqual(["old"]);
  });

  it("reads what a review run ended as, and nothing for an unknown one (NIC-1987)", async () => {
    const pullRequestId = await pull(1987);
    const [row] = await db
      .insert(reviewRuns)
      .values({
        pullRequestId,
        baseSha: "b",
        headSha: "a".repeat(40),
        kind: "first",
        status: "succeeded",
        reviewsCode: true,
        complete: true,
        decision: "comment",
        decisionBlocking: 0,
        decisionHolds: ["human_approval_required"],
      })
      .returning({ id: reviewRuns.id });
    if (row === undefined) throw new Error("no review run");
    expect(await store.reviewOutcome?.(row.id)).toMatchObject({
      repo: expect.stringMatching(/^acme\/shop$/i),
      prNumber: 1987,
      installationId: 1,
      headSha: "a".repeat(40),
      status: "succeeded",
      reviewsCode: true,
      complete: true,
      decision: "comment",
      blocking: 0,
      holds: ["human_approval_required"],
    });
    expect(await store.reviewOutcome?.("00000000-0000-4000-8000-000000000000")).toBeUndefined();
  });
});
