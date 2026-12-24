import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { findingEvents, findings, pendingReplies, pullRequests, reviewRuns } from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzleFindingStore } from "./aws.js";
import { drizzleConversationStore } from "./conversation-aws.js";
import { CLAIM_LAPSES_AFTER_MS, drizzleReplyStore } from "./replies-aws.js";

const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const replies = drizzleReplyStore(db);
const findingStore = drizzleFindingStore(db);
const conversation = drizzleConversationStore(db);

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

async function finding(pullRequestId: string, commentId: number) {
  const [row] = await db
    .insert(findings)
    .values({
      pullRequestId,
      fingerprint: `f${commentId}`,
      ruleCategory: "correctness",
      severity: "should_fix",
      path: "src/a.ts",
      line: 10,
      side: "RIGHT",
      title: "Off by one",
      body: "The loop skips the last item.",
      raisedAtSha: "h",
      source: "self",
      githubCommentId: commentId,
    })
    .returning({ id: findings.id });
  if (row === undefined) throw new Error("no finding");
  return row.id;
}

/** A run of the PR, to take replies (NIC-1210). */
async function runOf(
  pullRequestId: string,
  status: (typeof reviewRuns.status.enumValues)[number] = "running",
) {
  const [row] = await db
    .insert(reviewRuns)
    .values({ pullRequestId, headSha: "h", kind: "comments", status })
    .returning({ id: reviewRuns.id });
  if (row === undefined) throw new Error("no run");
  return { pullRequestId, runId: row.id };
}

describe("drizzleReplyStore", () => {
  it("adds a reply to the reviewed record of a PR that has two (NIC-2132)", async () => {
    const [stray, record] = await db
      .insert(pullRequests)
      .values(
        ["Acme/Twice", "acme/twice"].map((repo, i) => ({
          installationId: 1,
          repo,
          number: 1,
          author: "dev",
          headSha: "h",
          baseSha: "b",
          ...(i === 0 ? {} : { lastReviewedSha: "h" }),
        })),
      )
      .returning({ id: pullRequests.id });
    expect(stray).toBeDefined();
    const findingId = await finding(record?.id ?? "", 6901);
    const reply = { prNumber: 1, author: "dev", findingId, commentId: 69, body: "no" };
    expect(await replies.add({ ...reply, repo: "Acme/Twice" })).toBe(true);
    const rows = await db
      .select({ pullRequestId: pendingReplies.pullRequestId })
      .from(pendingReplies)
      .where(eq(pendingReplies.githubCommentId, 69));
    expect(rows).toEqual([{ pullRequestId: record?.id }]);
  });

  it("records a reply once, redacted, and hands out each finding's latest", async () => {
    const prId = await pull(70);
    const a = await finding(prId, 7001);
    const b = await finding(prId, 7002);
    const base = { repo: "acme/shop", prNumber: 70, author: "dev" };
    expect(await replies.add({ ...base, findingId: a, commentId: 1, body: "first" })).toBe(true);
    expect(await replies.add({ ...base, findingId: a, commentId: 1, body: "again" })).toBe(false);
    expect(await replies.recorded?.(1)).toBe(true);
    expect(await replies.recorded?.(2)).toBe(false);
    await replies.add({
      ...base,
      findingId: a,
      commentId: 2,
      body: "second, password = hunter22",
    });
    await replies.add({ ...base, findingId: b, commentId: 3, body: "on b" });
    // Unknown PR: nothing recorded.
    expect(
      await replies.add({ ...base, prNumber: 999, findingId: a, commentId: 4, body: "x" }),
    ).toBe(false);
    // A second apart, in the order they were added (NIC-1371): PGlite's clock counts in
    // milliseconds, so rows added one after another can share a time, and a tie goes by ID.
    for (const [commentId, second] of [
      [1, 1],
      [2, 2],
      [3, 3],
    ] as const) {
      await db
        .update(pendingReplies)
        .set({ createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, second)) })
        .where(eq(pendingReplies.githubCommentId, commentId));
    }

    const run = await runOf(prId);
    const taken = await replies.take(run, 10);
    expect(taken.map((reply) => reply.commentId).sort((a, b) => a - b)).toEqual([2, 3]);
    expect(taken.find((reply) => reply.commentId === 2)?.body).not.toContain("hunter22");
    const [first] = await db
      .select({ status: pendingReplies.status })
      .from(pendingReplies)
      .where(eq(pendingReplies.githubCommentId, 1));
    expect(first?.status).toBe("skipped");
    expect(await replies.take(run, 1)).toHaveLength(1);
  });

  it("lets two runs that take together answer each reply and explain once (NIC-1210)", async () => {
    const prId = await pull(76);
    const a = await finding(prId, 7601);
    const b = await finding(prId, 7602);
    const base = { repo: "acme/shop", prNumber: 76, author: "dev" };
    await replies.add({ ...base, findingId: a, commentId: 761, body: "first" });
    await replies.add({ ...base, findingId: a, commentId: 762, body: "second" });
    await replies.add({ ...base, findingId: b, commentId: 763, body: "on b" });
    await replies.add({ ...base, findingId: a, commentId: 764, body: "explain", kind: "explain" });
    await replies.add({ ...base, findingId: b, commentId: 765, body: "why", kind: "explain_pr" });
    const one = await runOf(prId);
    const two = await runOf(prId);
    const taken = await Promise.all([
      replies.take(one, 10),
      replies.take(two, 10),
      replies.take(two, 10, "explain"),
      replies.take(one, 10, "explain"),
    ]);
    const ids = taken.flat().map((reply) => reply.commentId);
    expect(ids.sort((x, y) => x - y)).toEqual([762, 763, 764, 765]);
    // Each by the run that took it.
    const rows = await db
      .select({
        commentId: pendingReplies.githubCommentId,
        status: pendingReplies.status,
        claimedBy: pendingReplies.claimedBy,
      })
      .from(pendingReplies)
      .where(eq(pendingReplies.pullRequestId, prId));
    const by = new Map(rows.map((row) => [row.commentId, row]));
    expect(by.get(761)?.status).toBe("skipped");
    for (const [index, run] of [one, two, two, one].entries()) {
      for (const reply of taken[index] ?? []) {
        expect(by.get(reply.commentId)?.claimedBy).toBe(run.runId);
      }
    }
  });

  it("takes what's unclaimed, its own again, and an ended run's, never a live run's (NIC-1210)", async () => {
    const prId = await pull(77);
    const a = await finding(prId, 7701);
    const b = await finding(prId, 7702);
    const base = { repo: "acme/shop", prNumber: 77, author: "dev" };
    await replies.add({ ...base, findingId: a, commentId: 771, body: "on a" });
    await replies.add({ ...base, findingId: b, commentId: 772, body: "on b" });
    const first = await runOf(prId);
    const second = await runOf(prId);
    expect((await replies.take(first, 1)).map((reply) => reply.commentId)).toEqual([771]);
    // The rest is still free.
    expect((await replies.take(second, 10)).map((reply) => reply.commentId)).toEqual([772]);
    // A retried prepare gets its own back; the other run's stay its own.
    expect((await replies.take(first, 10)).map((reply) => reply.commentId)).toEqual([771]);
    expect(await replies.held?.(second)).toEqual([a]);
    expect(await replies.held?.(first)).toEqual([b]);

    // A newer reply on a finding a live run holds waits for that run to end: two judges never
    // answer one finding at once. The older one stays the live run's, not skipped under it.
    await replies.add({ ...base, findingId: a, commentId: 773, body: "and again" });
    expect((await replies.take(second, 10)).map((reply) => reply.commentId)).toEqual([772]);
    const status = async (commentId: number) =>
      (
        await db
          .select({ status: pendingReplies.status })
          .from(pendingReplies)
          .where(eq(pendingReplies.githubCommentId, commentId))
      )[0]?.status;
    expect(await status(771)).toBe("pending");

    // A run that ended (stopped, crashed or finished) frees what it took and didn't answer.
    await db.update(reviewRuns).set({ status: "failed" }).where(eq(reviewRuns.id, first.runId));
    expect(await replies.held?.(second)).toEqual([]);
    const third = await runOf(prId);
    expect((await replies.take(third, 10)).map((reply) => reply.commentId)).toEqual([773]);
    // The older one on `a`, freed, is skipped by the take of the newer.
    expect(await status(771)).toBe("skipped");
    expect(await replies.held?.(third)).toEqual([b]);
    await db
      .update(reviewRuns)
      .set({ status: "superseded" })
      .where(eq(reviewRuns.id, second.runId));
    expect((await replies.take(third, 10)).map((reply) => reply.commentId)).toEqual([772, 773]);
  });

  it("frees what a run took once it started longer ago than a run can last (NIC-1210)", async () => {
    const prId = await pull(78);
    const a = await finding(prId, 7801);
    await replies.add({
      repo: "acme/shop",
      prNumber: 78,
      author: "dev",
      findingId: a,
      commentId: 781,
      body: "x",
    });
    const stuck = await runOf(prId);
    expect(await replies.take(stuck, 10)).toHaveLength(1);
    const other = await runOf(prId);
    expect(await replies.take(other, 10)).toEqual([]);
    // Its execution died without failing it: still `running`, started past the bound.
    await db
      .update(reviewRuns)
      .set({ startedAt: new Date(Date.now() - CLAIM_LAPSES_AFTER_MS - 60_000) })
      .where(eq(reviewRuns.id, stuck.runId));
    expect(await replies.held?.(other)).toEqual([]);
    expect((await replies.take(other, 10)).map((reply) => reply.commentId)).toEqual([781]);
  });

  it("keeps a run's claims through its post's retries, and frees the rest when it ends (NIC-1210)", async () => {
    const prId = await pull(80);
    const a = await finding(prId, 8001);
    const b = await finding(prId, 8002);
    const base = { repo: "acme/shop", prNumber: 80, author: "dev" };
    await replies.add({ ...base, findingId: a, commentId: 801, body: "on a" });
    await replies.add({ ...base, findingId: b, commentId: 802, body: "on b" });
    const first = await runOf(prId);
    const taken = await replies.take(first, 10);
    expect(await replies.stillHeld?.(first.runId, [801, 802])).toEqual(new Set([801, 802]));
    // Post recorded it succeeded, then failed and is retried: it still holds what it took.
    await db.update(reviewRuns).set({ status: "succeeded" }).where(eq(reviewRuns.id, first.runId));
    const second = await runOf(prId);
    expect(await replies.take(second, 10)).toEqual([]);
    expect((await replies.held?.(second))?.sort()).toEqual([a, b].sort());
    // The retry answers 802 and fails to judge 801, marking with the run; then its post ends.
    const [on801, on802] = taken;
    await replies.finish([on802?.id ?? ""], "judged", first.runId);
    await replies.failed([on801?.id ?? ""], first.runId);
    await replies.release?.({ runId: first.runId });
    // What it left unanswered is free again; what it answered stays answered.
    const again = await replies.take(second, 10);
    expect(again.map((reply) => [reply.commentId, reply.attempts])).toEqual([[801, 1]]);
    // Its late writes now change nothing another run holds.
    await replies.finish([on801?.id ?? ""], "judged", first.runId);
    await replies.failed([on801?.id ?? ""], first.runId);
    expect(await replies.stillHeld?.(first.runId, [801, 802])).toEqual(new Set());
    const rows = await db
      .select({
        commentId: pendingReplies.githubCommentId,
        status: pendingReplies.status,
        attempts: pendingReplies.attempts,
      })
      .from(pendingReplies)
      .where(eq(pendingReplies.pullRequestId, prId));
    expect(rows.sort((x, y) => x.commentId - y.commentId)).toEqual([
      { commentId: 801, status: "pending", attempts: 1 },
      { commentId: 802, status: "judged", attempts: 0 },
    ]);
  });

  it("frees a run's claims by its execution when that fails, whatever its status (NIC-1210)", async () => {
    const prId = await pull(82);
    const a = await finding(prId, 8201);
    await replies.add({
      repo: "acme/shop",
      prNumber: 82,
      author: "dev",
      findingId: a,
      commentId: 821,
      body: "x",
    });
    const first = await runOf(prId);
    await db
      .update(reviewRuns)
      .set({ executionArn: "arn:first" })
      .where(eq(reviewRuns.id, first.runId));
    expect(await replies.take(first, 10)).toHaveLength(1);
    // Post recorded it succeeded, then its retries ran out.
    await db.update(reviewRuns).set({ status: "succeeded" }).where(eq(reviewRuns.id, first.runId));
    const second = await runOf(prId);
    expect(await replies.take(second, 10)).toEqual([]);
    await replies.release?.({ executionArn: "arn:other" });
    expect(await replies.take(second, 10)).toEqual([]);
    await replies.release?.({ executionArn: "arn:first" });
    expect((await replies.take(second, 10)).map((reply) => reply.commentId)).toEqual([821]);
  });

  it("orders replies made at the same moment by ID (NIC-1210)", async () => {
    const prId = await pull(81);
    const a = await finding(prId, 8101);
    const base = { repo: "acme/shop", prNumber: 81, author: "dev", findingId: a };
    await replies.add({ ...base, commentId: 811, body: "one" });
    await replies.add({ ...base, commentId: 812, body: "two" });
    const at = new Date("2026-12-01T00:00:00Z");
    await db
      .update(pendingReplies)
      .set({ createdAt: at })
      .where(eq(pendingReplies.pullRequestId, prId));
    const rows = await db
      .select({ id: pendingReplies.id, commentId: pendingReplies.githubCommentId })
      .from(pendingReplies)
      .where(eq(pendingReplies.pullRequestId, prId));
    const last = rows.sort((x, y) => (x.id < y.id ? -1 : 1)).at(-1);
    // One latest, the other skipped, rather than both taken.
    const taken = await replies.take(await runOf(prId), 10);
    expect(taken.map((reply) => reply.commentId)).toEqual([last?.commentId]);
  });

  it("marks replies judged, and skips one after too many failed runs", async () => {
    const prId = await pull(71);
    const a = await finding(prId, 7101);
    const b = await finding(prId, 7102);
    const base = { repo: "acme/shop", prNumber: 71, author: "dev" };
    await replies.add({ ...base, findingId: a, commentId: 11, body: "is this right?" });
    await replies.add({ ...base, findingId: b, commentId: 12, body: "fixed" });
    const run = await runOf(prId);
    const [one, two] = await replies.take(run, 10);
    if (one === undefined || two === undefined) throw new Error("expected two replies");
    await replies.finish([one.id], "judged");
    await replies.failed([two.id]);
    await replies.failed([two.id]);
    expect((await replies.take(run, 10)).map((reply) => reply.attempts)).toEqual([2]);
    await replies.failed([two.id]);
    expect(await replies.take(run, 10)).toEqual([]);
  });

  it("keeps explains apart from replies", async () => {
    const prId = await pull(79);
    const a = await finding(prId, 7901);
    const base = { repo: "acme/shop", prNumber: 79, author: "dev", findingId: a };
    await replies.add({ ...base, commentId: 21, body: "is this right?" });
    await replies.add({ ...base, commentId: 22, body: "@lgtmoose explain", kind: "explain" });
    await replies.add({
      ...base,
      commentId: 23,
      body: "@lgtmoose explain src/a.ts:1",
      kind: "explain_pr",
    });
    // A second apart, in the order they were asked (NIC-1366): PGlite's clock counts in
    // milliseconds, so rows added one after another can share a time, and a tie goes by ID.
    for (const [commentId, second] of [
      [21, 1],
      [22, 2],
      [23, 3],
    ] as const) {
      await db
        .update(pendingReplies)
        .set({ createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, second)) })
        .where(eq(pendingReplies.githubCommentId, commentId));
    }
    const run = await runOf(prId);
    expect((await replies.take(run, 10)).map((reply) => [reply.commentId, reply.kind])).toEqual([
      [21, undefined],
    ]);
    // Each finding's latest explain, of either kind.
    expect(
      (await replies.take(run, 10, "explain")).map((reply) => [reply.commentId, reply.kind]),
    ).toEqual([[23, "explain_pr"]]);
    const [skipped] = await db
      .select({ status: pendingReplies.status })
      .from(pendingReplies)
      .where(eq(pendingReplies.githubCommentId, 22));
    expect(skipped?.status).toBe("skipped");
  });
});

describe("finding store, for replies", () => {
  it("closes an open finding once, with an event naming the reply", async () => {
    const prId = await pull(72);
    const id = await finding(prId, 7201);
    expect(
      await findingStore.closeForReply?.(id, "declined", { login: "lead", commentId: 9 }, "h2"),
    ).toBe(true);
    expect(
      await findingStore.closeForReply?.(id, "fixed", { login: "lead", commentId: 9 }, "h2"),
    ).toBe(false);
    const events = await db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    expect(events).toMatchObject([
      { type: "declined", actor: "human", actorLogin: "lead", githubCommentId: 9, sha: "h2" },
    ]);
    // Declined after a reply: raised again, it's dropped like any declined finding.
    expect((await findingStore.closedFindings(prId)).map((row) => row.id)).toEqual([id]);
  });

  it("closes a finding on the recheck's word, and says whose close it was after", async () => {
    const prId = await pull(91);
    const ours = await finding(prId, 7301);
    expect(await findingStore.closeFixed?.(ours, "h2")).toBe("closed");
    // Asked again by this run's retry: ours, at this commit. At another commit, it isn't.
    expect(await findingStore.closeFixed?.(ours, "h2")).toBe("ours");
    expect(await findingStore.closeFixed?.(ours, "h3")).toBe("theirs");
    const events = await db.select().from(findingEvents).where(eq(findingEvents.findingId, ours));
    expect(events).toMatchObject([{ type: "fixed", actor: "self", sha: "h2" }]);

    // Closed as fixed on a person's reply, which the judge checked: not the recheck's.
    const theirs = await finding(prId, 7302);
    await findingStore.closeForReply?.(theirs, "fixed", { login: "dev", commentId: 8 }, "h2");
    expect(await findingStore.closeFixed?.(theirs, "h2")).toBe("theirs");
  });

  it("closes an outdated finding on the recheck's word (NIC-1124)", async () => {
    const prId = await pull(92);
    const id = await finding(prId, 7311);
    await findingStore.markOutdated([id], "h2");
    expect((await findingStore.trackedFindings(prId)).find((row) => row.id === id)?.status).toBe(
      "outdated",
    );
    expect(await findingStore.closeFixed?.(id, "h3")).toBe("closed");
    const [row] = await db.select().from(findings).where(eq(findings.id, id));
    expect(row?.status).toBe("fixed");
    const events = await db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    expect(events.map((event) => [event.type, event.sha])).toEqual([
      ["outdated", "h2"],
      ["fixed", "h3"],
    ]);
    // Marking it outdated after the close (post records findings after the recheck) leaves it
    // fixed: only open ones go outdated.
    await findingStore.markOutdated([id], "h3");
    const [after] = await db.select().from(findings).where(eq(findings.id, id));
    expect(after?.status).toBe("fixed");
  });

  it("reopens a fixed finding the reviewer raises again, and never drops the re-raise", async () => {
    const prId = await pull(75);
    const id = await finding(prId, 7501);
    await findingStore.closeForReply?.(id, "fixed", { login: "dev", commentId: 8 }, "h2");
    expect(await findingStore.fixedCommentIds?.(prId)).toEqual([7501]);
    // Not among the closed findings, whose re-raises are dropped.
    expect(await findingStore.closedFindings(prId)).toEqual([]);
    const [row] = await db.select().from(findings).where(eq(findings.id, id));
    if (row === undefined) throw new Error("no finding");
    await findingStore.saveFindings(prId, undefined as unknown as string, "h3", [
      {
        fingerprint: row.fingerprint,
        finding: {
          rule_category: row.ruleCategory,
          severity: row.severity,
          path: "src/a.ts",
          line: 10,
          side: "RIGHT",
          title: row.title,
          body: row.body,
          evidence: "x",
        },
      },
    ]);
    expect((await findingStore.trackedFindings(prId)).map((tracked) => tracked.id)).toEqual([id]);
    const events = await db.select().from(findingEvents).where(eq(findingEvents.findingId, id));
    expect(events.map((event) => event.type)).toEqual(["fixed", "raised"]);
  });

  it("knows which disputes it answered", async () => {
    const prId = await pull(73);
    const id = await finding(prId, 7301);
    const other = await finding(prId, 7302);
    await findingStore.recordReply?.(id, "dispute_answered", 5, "h");
    await findingStore.recordReply?.(other, "replied", 6, "h");
    expect(await findingStore.disputesAnswered?.([id, other])).toEqual(new Set([id]));
  });

  it("moves comments_through forward only", async () => {
    await pull(74);
    const later = new Date("2026-11-15T02:00:00.000Z");
    const earlier = new Date("2026-11-15T01:00:00.000Z");
    await conversation.commentsThrough?.("acme/shop", 74, later);
    await conversation.commentsThrough?.("acme/shop", 74, earlier);
    const [row] = await db
      .select({ through: pullRequests.commentsThrough })
      .from(pullRequests)
      .where(eq(pullRequests.number, 74));
    expect(row?.through?.toISOString()).toBe(later.toISOString());
  });
});
