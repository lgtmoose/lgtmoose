import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { Finding } from "@lgtmoose/core";
import {
  dispatchedExecutions,
  findingEvents,
  findings,
  pullRequestDispatches,
  pullRequests,
  resolveTenantForInstallation,
  reviewRuns,
  upsertTenantFromInstallation,
} from "@lgtmoose/db";
import { MIGRATIONS_FOLDER } from "@lgtmoose/db/migrate";
import { batchOutputSchema } from "@lgtmoose/pipeline";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recheckReasons, type RecheckEntry } from "./recheck.js";
import { drizzleFindingStore, drizzleRunStore } from "./aws.js";
import { drizzleConversationStore } from "./conversation-aws.js";
import { SKIPPED_UNREAD } from "./skipped-unread.js";

// The migrations create the vector extension (for learnings).
const client = new PGlite({ extensions: { vector } });
const db = drizzle(client);
const store = drizzleRunStore(db);
const findingStore = drizzleFindingStore(db);

// PGlite starts slowly, and more slowly while turbo runs other packages alongside.
beforeAll(async () => {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}, 60_000);

afterAll(async () => {
  await client.close();
});

function start(
  executionArn: string,
  number = 1,
  headSha = "a".repeat(40),
  eventAt?: Date,
  baseSha = "b".repeat(40),
) {
  return store.startRun({
    ...(eventAt === undefined ? {} : { eventAt }),
    installationId: 5,
    repo: "acme/shop",
    number,
    author: "dev",
    headSha,
    baseSha,
    executionArn,
  });
}

async function loaded(runId: string) {
  const run = await store.getRun(runId);
  if (run === undefined) throw new Error(`no run ${runId}`);
  return run;
}

async function runRow(runId: string) {
  const [row] = await db.select().from(reviewRuns).where(eq(reviewRuns.id, runId));
  return row;
}

describe("drizzleRunStore", () => {
  it("records a run queued before a rename under the repository's new name (NIC-2510)", async () => {
    const githubInstallationId = 7710;
    const { id: tenantId } = await upsertTenantFromInstallation(
      db,
      {
        githubInstallationId,
        login: "acme",
        accountType: "Organization",
        repositories: [{ id: 71, fullName: "acme/before" }],
      },
      () => new Date("2026-12-20T10:00:00Z"),
    );
    const tenantStore = drizzleRunStore(db, undefined, tenantId);
    const queued = (executionArn: string) =>
      tenantStore.startRun({
        installationId: githubInstallationId,
        repo: "acme/before",
        githubRepoId: 71,
        number: 1,
        author: "dev",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        executionArn,
      });
    const before = await queued("arn:before-1");
    expect(before.repo).toBe("acme/before");
    await resolveTenantForInstallation(db, {
      githubInstallationId,
      repo: "Acme/After",
      githubRepoId: 71,
      eventAt: new Date("2026-12-20T11:00:00Z"),
    });

    const after = await queued("arn:before-2");
    expect(after).toMatchObject({ pullRequestId: before.pullRequestId, repo: "Acme/After" });
    // A run under way, and a retry of its prepare step, find the new name too.
    expect((await tenantStore.getRun(before.runId))?.repo).toBe("Acme/After");
    expect(await queued("arn:before-1")).toMatchObject({ runId: before.runId, repo: "Acme/After" });
    const rows = await db
      .select({ repo: pullRequests.repo })
      .from(pullRequests)
      .where(eq(pullRequests.tenantId, tenantId));
    expect(rows).toEqual([{ repo: "Acme/After" }]);
  });

  it("keeps one record per PR, however a job spells the repo (NIC-2132)", async () => {
    const as = (repo: string, number: number, executionArn: string) =>
      store.startRun({
        installationId: 5,
        repo,
        number,
        author: "dev",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        executionArn,
      });
    const first = await as("Acme/Case", 1, "arn:case-1");
    const lower = await as("acme/case", 1, "arn:case-2");
    expect(lower.pullRequestId).toBe(first.pullRequestId);
    const rows = await db
      .select({ repo: pullRequests.repo, number: pullRequests.number })
      .from(pullRequests)
      .where(sql`lower(${pullRequests.repo}) = 'acme/case'`);
    // It keeps the spelling it was made with.
    expect(rows).toEqual([{ repo: "Acme/Case", number: 1 }]);
  });

  describe("a PR that already has two records (NIC-2132)", () => {
    const row = (repo: string, number: number, day: number, lastReviewedSha?: string) => ({
      installationId: 5,
      repo,
      number,
      author: "dev",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      updatedAt: new Date(Date.UTC(2026, 10, day)),
      ...(lastReviewedSha === undefined ? {} : { lastReviewedSha }),
    });
    /** Which record the next run takes, by the head reviewed on it. */
    const next = async (number: number, repo = "Acme/Two") => {
      const run = await store.startRun({
        installationId: 5,
        repo,
        number,
        author: "dev",
        headSha: "c".repeat(40),
        baseSha: "b".repeat(40),
        executionArn: `arn:two-${randomUUID()}`,
      });
      return run.lastReviewedSha;
    };

    it("takes the only reviewed one, run after run, whatever the job's spelling", async () => {
      await db
        .insert(pullRequests)
        .values([
          row("Acme/Two", 1, 1, "capitals"),
          row("acme/two", 1, 2),
          row("Acme/Two", 2, 2),
          row("acme/two", 2, 1, "lowercase"),
        ]);
      for (const repo of ["Acme/Two", "acme/two", "Acme/Two"]) {
        expect(await next(1, repo)).toBe("capitals");
        expect(await next(2, repo)).toBe("lowercase");
      }
    });

    it("stays on GitHub's spelling after a sample review reviewed the lowercase one", async () => {
      await db
        .insert(pullRequests)
        .values([row("Acme/Two", 3, 1, "pushes"), row("acme/two", 3, 2, "sample")]);
      expect(await next(3)).toBe("pushes");
    });

    it("stays on GitHub's spelling after a comment updates both at once", async () => {
      // The lowercase one has the lower ID, so a tie on the time would go to it.
      await db.insert(pullRequests).values([
        { ...row("Acme/Two", 4, 2, "pushes"), id: "00000000-0000-4000-8000-000000000002" },
        { ...row("acme/two", 4, 1, "sample"), id: "00000000-0000-4000-8000-000000000001" },
      ]);
      const at = new Date("2026-11-20T00:00:00Z");
      await drizzleConversationStore(db, () => at).commentsThrough?.("acme/two", 4, at);
      expect(await next(4)).toBe("pushes");
    });
  });

  it("reads a run for replies' duty carried onto an execution (NIC-1209)", async () => {
    expect(await store.carriesConversation?.("arn:carried")).toBe(false);
    const row = {
      executionArn: "arn:carried",
      repo: "acme/shop",
      number: 41,
      headSha: "a".repeat(40),
      eventAt: new Date(),
    };
    await db.insert(dispatchedExecutions).values(row);
    expect(await store.carriesConversation?.("arn:carried")).toBe(false);
    await db
      .update(dispatchedExecutions)
      .set({ mergedRequest: { command: { kind: "review", actor: "lead" }, labels: [] } })
      .where(eq(dispatchedExecutions.executionArn, "arn:carried"));
    expect(await store.carriesConversation?.("arn:carried")).toBe(false);
    await db
      .update(dispatchedExecutions)
      .set({ mergedRequest: { labels: [], conversation: true } })
      .where(eq(dispatchedExecutions.executionArn, "arn:carried"));
    expect(await store.carriesConversation?.("arn:carried")).toBe(true);
  });

  it("counts succeeded automatic reviews since the count was reset", async () => {
    const automatic = await start("arn:exec:auto-1", 90);
    const requested = await start("arn:exec:auto-full", 90, "c".repeat(40));
    await db
      .update(reviewRuns)
      .set({
        status: "succeeded",
        kind: "incremental",
        startedAt: new Date("2026-01-02T00:00:00Z"),
      })
      .where(eq(reviewRuns.id, automatic.runId));
    await db
      .update(reviewRuns)
      .set({ status: "succeeded", kind: "full", startedAt: new Date("2026-01-03T00:00:00Z") })
      .where(eq(reviewRuns.id, requested.runId));
    const failed = await start("arn:exec:auto-failed", 90, "f".repeat(40));
    await db
      .update(reviewRuns)
      .set({ status: "failed", kind: "incremental", startedAt: new Date("2026-01-04T00:00:00Z") })
      .where(eq(reviewRuns.id, failed.runId));
    expect(await store.automaticReviews("Acme/Shop", 90)).toBe(1);
    await store.resetAutomaticReviews("Acme/Shop", 90);
    expect(await store.automaticReviews("acme/shop", 90)).toBe(0);
    // The pause, read as it is now (any case of the repo name).
    expect(await store.paused("Acme/Shop", 90)).toBe(false);
    await db
      .update(pullRequestDispatches)
      .set({ pausedAt: new Date(), pausedBy: "lead" })
      .where(eq(pullRequestDispatches.number, 90));
    expect(await store.paused("Acme/Shop", 90)).toBe(true);
    expect(await store.paused("acme/shop", 91)).toBe(false);
    await db
      .update(pullRequestDispatches)
      .set({ pausedAt: null, pausedBy: null })
      .where(eq(pullRequestDispatches.number, 90));
    const later = await start("arn:exec:auto-2", 90, "d".repeat(40));
    await db
      .update(reviewRuns)
      .set({ status: "succeeded", kind: "first", startedAt: new Date("2099-01-01T00:00:00Z") })
      .where(eq(reviewRuns.id, later.runId));
    expect(await store.automaticReviews("acme/shop", 90)).toBe(1);
  });

  it("does not count the run that fulfills a review someone asked for", async () => {
    const head = "e".repeat(40);
    await store.armRequestedReview("Acme/Shop", 91, head);
    expect(await store.requestedReviewHead("acme/shop", 91)).toBe(head);
    const followUp = await start("arn:exec:auto-asked", 91, head);
    const other = await start("arn:exec:auto-other", 91, "f".repeat(40));
    await db
      .update(reviewRuns)
      .set({ status: "succeeded", kind: "incremental" })
      .where(eq(reviewRuns.id, followUp.runId));
    await db
      .update(reviewRuns)
      .set({ status: "succeeded", kind: "incremental" })
      .where(eq(reviewRuns.id, other.runId));
    expect(await store.automaticReviews("acme/shop", 91)).toBe(2);
    await store.noteRequestedRun("acme/shop", 91, followUp.runId);
    expect(await store.requestedReviewHead("acme/shop", 91)).toBeUndefined();
    expect(await store.automaticReviews("acme/shop", 91)).toBe(1);
    // A claims-only run, such as a verify run's decision (NIC-1396), reviews no code: never
    // counted, and the run fulfilling the request stays left out.
    const decision = await start("arn:exec:auto-decision", 91, "f".repeat(40));
    await store.setPlan(decision.runId, {
      filesTotal: 0,
      kind: "incremental",
      fromSha: "f".repeat(40),
      reviewsCode: false,
    });
    await db
      .update(reviewRuns)
      .set({ status: "succeeded" })
      .where(eq(reviewRuns.id, decision.runId));
    expect(await store.automaticReviews("acme/shop", 91)).toBe(1);
  });

  it("doesn't count a run that only answered on a head already reviewed (NIC-1621)", async () => {
    const [reviewed, pushed] = ["1".repeat(40), "2".repeat(40)];
    const add = async (
      arn: string,
      headSha: string,
      plan: { filesTotal: number; fromSha: string | undefined },
    ) => {
      const run = await start(`arn:exec:1621-${arn}`, 1621, headSha);
      const kind = plan.fromSha === undefined ? "first" : "incremental";
      // As prepare plans it: such a run isn't one kept from the code.
      await store.setPlan(run.runId, { ...plan, kind, reviewsCode: true });
      await store.succeedRun(run.runId, {
        filesDone: plan.filesTotal,
        costUsd: undefined,
        headSha,
        statusLabel: undefined,
        summaryCommentId: undefined,
        complete: true,
      });
      return run;
    };
    const counted = () => store.automaticReviews("acme/shop", 1621);

    const first = await add("first", reviewed, { filesTotal: 1, fromSha: undefined });
    expect(await counted()).toBe(1);
    // A reply or an `explain` on the reviewed head: nothing new to review.
    const answers = await add("answers", reviewed, { filesTotal: 0, fromSha: reviewed });
    expect(await counted()).toBe(1);
    // It still stands as the head's latest run that reviewed the code.
    expect(await store.headReview?.(first.pullRequestId, reviewed)).toEqual({
      runId: answers.runId,
      complete: true,
      baseSha: "b".repeat(40),
    });
    // One that also reviews files, left from a failed batch say, counts.
    await add("answers-and-reviews", reviewed, { filesTotal: 1, fromSha: reviewed });
    expect(await counted()).toBe(2);
    // So does a push with nothing to review, a merge of the base branch say.
    await add("push", pushed, { filesTotal: 0, fromSha: reviewed });
    expect(await counted()).toBe(3);
    // A run with no plan recorded can't be told apart: it counts, as before.
    const old = await start("arn:exec:1621-old", 1621, pushed);
    await db.update(reviewRuns).set({ status: "succeeded" }).where(eq(reviewRuns.id, old.runId));
    expect(await counted()).toBe(4);
  });

  it("records a running run with its execution ARN, once per execution", async () => {
    const run = await start("arn:exec:1");
    expect(await start("arn:exec:1")).toEqual(run);
    expect(await runRow(run.runId)).toMatchObject({
      status: "running",
      kind: "first",
      executionArn: "arn:exec:1",
    });
    expect(run.summaryCommentId).toBeUndefined();
  });

  it("records the result on the run and the PR, and the next run edits the same comment", async () => {
    const run = await start("arn:exec:2", 2);
    expect((await runRow(run.runId))?.repliesTakenAt).toBeNull();
    // Recorded as prepare takes the PR's replies (NIC-1288).
    await store.takingReplies(run.runId);
    expect((await runRow(run.runId))?.repliesTakenAt).toBeInstanceOf(Date);
    await store.setPlan(run.runId, { filesTotal: 3, kind: "first", fromSha: undefined });
    await store.succeedRun(run.runId, {
      filesDone: 3,
      costUsd: 0.12345,
      headSha: "a".repeat(40),
      statusLabel: "lgtmoose: changes requested",
      summaryCommentId: 77,
      review: { event: "REQUEST_CHANGES", id: 501, held: "Approval is held: a reason." },
    });
    expect(await runRow(run.runId)).toMatchObject({
      status: "succeeded",
      filesTotal: 3,
      filesDone: 3,
      costUsd: "0.1235",
    });
    const [pr] = await db.select().from(pullRequests).where(eq(pullRequests.id, run.pullRequestId));
    expect(pr).toMatchObject({ lastReviewedSha: "a".repeat(40), summaryCommentId: 77 });

    const next = await start("arn:exec:3", 2);
    expect(next).toMatchObject({
      pullRequestId: run.pullRequestId,
      summaryCommentId: 77,
      lastReviewedSha: "a".repeat(40),
      statusLabel: "lgtmoose: changes requested",
      lastReviewEvent: "REQUEST_CHANGES",
      lastReviewHeld: "Approval is held: a reason.",
    });
    expect(await runRow(next.runId)).toMatchObject({ kind: "incremental" });
    await store.setPlan(next.runId, { filesTotal: 1, kind: "full", fromSha: undefined });
    expect(await runRow(next.runId)).toMatchObject({ kind: "full", fromSha: null, filesTotal: 1 });

    // A run that posted no review keeps the last review's event and ID, but records its head.
    await store.succeedRun(next.runId, {
      filesDone: 0,
      costUsd: undefined,
      headSha: "c".repeat(40),
      statusLabel: "lgtmoose: changes requested",
      summaryCommentId: 77,
      review: undefined,
    });
    expect(await store.getRun(next.runId)).toMatchObject({
      lastReviewedSha: "c".repeat(40),
      lastReviewEvent: "REQUEST_CHANGES",
      lastReviewId: 501,
      lastReviewHeld: "Approval is held: a reason.",
    });
  });

  it("records reviewed files once and lists those of the PR's posted runs", async () => {
    const succeed = (runId: string) =>
      store.succeedRun(runId, {
        filesDone: 1,
        costUsd: undefined,
        headSha: "a".repeat(40),
        statusLabel: undefined,
        summaryCommentId: undefined,
        review: undefined,
      });
    const first = await start("arn:exec:files:1", 120);
    const second = await start("arn:exec:files:2", 120);
    const file = {
      path: "src/a.ts",
      blobSha: "c".repeat(40),
      baseBlobSha: undefined,
      depth: "full" as const,
    };
    await store.recordFiles(first.runId, [file]);
    await store.recordFiles(first.runId, [file]);
    await store.recordFiles(second.runId, [file, { ...file, path: "src/b.ts" }]);
    const unposted = await start("arn:exec:files:3", 120);
    await store.recordFiles(unposted.runId, [{ ...file, path: "src/unposted.ts" }]);
    const other = await start("arn:exec:files:4", 121);
    await store.recordFiles(other.runId, [{ ...file, path: "src/other.ts" }]);
    for (const run of [first, second, other]) await succeed(run.runId);

    const files = await store.reviewedFiles(first.pullRequestId);
    // Each with the head of the run that recorded it.
    expect(files.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "src/a.ts", blobSha: "c".repeat(40), depth: "full", reviewedAt: "a".repeat(40) },
      { path: "src/b.ts", blobSha: "c".repeat(40), depth: "full", reviewedAt: "a".repeat(40) },
    ]);

    // Only each path's latest posted record counts: after a fix (blob d) and a revert, the old
    // blob c isn't done any more. Its depth comes along.
    const fix = await start("arn:exec:files:5", 120);
    await store.recordFiles(fix.runId, [{ ...file, blobSha: "d".repeat(40), depth: "mechanical" }]);
    await succeed(fix.runId);
    await db
      .update(reviewRuns)
      .set({ createdAt: new Date(Date.UTC(2030, 0, 1)) })
      .where(eq(reviewRuns.id, fix.runId));
    expect(
      (await store.reviewedFiles(first.pullRequestId)).find((row) => row.path === "src/a.ts"),
    ).toEqual({
      path: "src/a.ts",
      blobSha: "d".repeat(40),
      depth: "mechanical",
      reviewedAt: "a".repeat(40),
    });
  });

  it("lists the runs since the last posted one that didn't post, newest first", async () => {
    const old = await start("arn:exec:unposted:1", 30);
    await store.supersedeRun(old.runId);
    const posted = await start("arn:exec:unposted:2", 30);
    await store.succeedRun(posted.runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha: "a".repeat(40),
      statusLabel: undefined,
      summaryCommentId: undefined,
      review: undefined,
    });
    const stopped = await start("arn:exec:unposted:3", 30);
    const failed = await start("arn:exec:unposted:4", 30);
    await store.failRun("arn:exec:unposted:4", "States.TaskFailed");
    const current = await start("arn:exec:unposted:5", 30);
    // Rows created in quick succession can share a timestamp: space them apart.
    for (const [i, run] of [old, posted, stopped, failed, current].entries()) {
      await db
        .update(reviewRuns)
        .set({ createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)) })
        .where(eq(reviewRuns.id, run.runId));
    }

    expect(await store.unpostedRuns(current.pullRequestId, current.runId, 3)).toEqual([
      failed.runId,
      stopped.runId,
    ]);
    expect(await store.unpostedRuns(current.pullRequestId, current.runId, 1)).toEqual([
      failed.runId,
    ]);
  });

  const posted = (sha: string, comment: number) => ({
    filesDone: 1,
    costUsd: undefined,
    headSha: sha,
    statusLabel: `label ${sha.slice(0, 1)}`,
    summaryCommentId: comment,
  });
  const prRow = async (id: string) =>
    (await db.select().from(pullRequests).where(eq(pullRequests.id, id)))[0];

  // NIC-1206: a claims-only recheck decides with the head's review's completeness.
  it("finds the head's latest posted review of the code, with its completeness", async () => {
    const head = "e".repeat(40);
    const first = await start("arn:exec:1206a", 1206, head);
    expect(await store.headReview?.(first.pullRequestId, head)).toBeUndefined();
    await store.setPlan(first.runId, { filesTotal: 2, kind: "first", fromSha: undefined });
    await store.succeedRun(first.runId, { ...posted(head, 12), complete: false });
    expect(await store.headReview?.(first.pullRequestId, head)).toEqual({
      runId: first.runId,
      complete: false,
      baseSha: "b".repeat(40),
    });
    // A later run that reviewed no code (a claims-only recheck) doesn't count.
    const recheck = await start("arn:exec:1206b", 1206, head);
    await store.setPlan(recheck.runId, {
      filesTotal: 0,
      kind: "incremental",
      fromSha: head,
      reviewsCode: false,
    });
    await store.succeedRun(recheck.runId, { ...posted(head, 12), complete: true });
    expect(await store.headReview?.(first.pullRequestId, head)).toEqual({
      runId: first.runId,
      complete: false,
      baseSha: "b".repeat(40),
    });
    expect(await store.headReview?.(first.pullRequestId, "f".repeat(40))).toBeUndefined();
  });

  it("keeps what deciding again on the head needs once its files expire (NIC-2408)", async () => {
    const kept = { mergeBase: "a".repeat(40), ticketGaps: 2, ticketsInjected: true };
    const facts = { baseRef: "main", configSha256: "f".repeat(64) };
    const head = "d".repeat(40);
    const run = await start("arn:exec:2408", 2408, head);
    // As a version from before the columns records it.
    await store.succeedRun(run.runId, { ...posted(head, 12), complete: true });
    expect(await store.headReview?.(run.pullRequestId, head)).not.toHaveProperty("kept");
    await store.succeedRun(run.runId, {
      ...posted(head, 12),
      complete: true,
      kept: { ...kept, ...facts },
    });
    expect(await store.headReview?.(run.pullRequestId, head)).toMatchObject({ kept });
  });

  // A review someone asked for on a draft takes the PR's head as each attempt finds it.
  it("records the head a retried prepare step reviews, not its first attempt's (NIC-2418)", async () => {
    const [then, now] = ["a".repeat(40), "c".repeat(40)];
    const first = await start("arn:exec:2418r", 24181, then);
    const again = await start("arn:exec:2418r", 24181, now, undefined, "e".repeat(40));
    expect(again).toMatchObject({ runId: first.runId, headSha: now });
    await store.setPlan(first.runId, { filesTotal: 1, kind: "full", fromSha: undefined });
    const facts = { mergeBase: "e".repeat(40), baseRef: "main", configSha256: "f".repeat(64) };
    const kept = { ...facts, ticketGaps: 0, ticketsInjected: false };
    await store.succeedRun(first.runId, { ...posted(now, 12), complete: true, kept });
    expect(await store.fullReviewsAt?.(first.pullRequestId, then)).toEqual([]);
    expect(await store.fullReviewsAt?.(first.pullRequestId, now)).toHaveLength(1);
    expect(await store.lastFullReview?.(first.pullRequestId)).toEqual({
      runId: first.runId,
      kept: { ...facts, headSha: now, baseSha: "e".repeat(40) },
    });
  });

  it("keeps what tells whether a full review counts at a later head (NIC-2418)", async () => {
    const head = "d".repeat(40);
    const { runId, pullRequestId } = await start("arn:exec:2418", 2418, head);
    const plan = { filesTotal: 1, kind: "first" as const, fromSha: undefined };
    await store.setPlan(runId, plan);
    const last = () => store.lastFullReview?.(pullRequestId);
    // As a version from before the columns records it.
    await store.succeedRun(runId, { ...posted(head, 12), complete: true });
    expect(await last()).toEqual({ runId });
    const facts = { mergeBase: "a".repeat(40), baseRef: "main", configSha256: "f".repeat(64) };
    const kept = { ...facts, ticketGaps: 0, ticketsInjected: false };
    await store.succeedRun(runId, { ...posted(head, 12), complete: true, kept });
    expect(await last()).toEqual({
      runId,
      kept: { ...facts, headSha: head, baseSha: "b".repeat(40) },
    });
    // None of them is guessed at.
    for (const missing of ["baseSha", "mergeBase", "baseRef", "configSha256"] as const) {
      const [row] = await db.select().from(reviewRuns).where(eq(reviewRuns.id, runId));
      await db
        .update(reviewRuns)
        .set({ [missing]: null })
        .where(eq(reviewRuns.id, runId));
      expect(await last()).toEqual({ runId });
      await db
        .update(reviewRuns)
        .set({ [missing]: row?.[missing] })
        .where(eq(reviewRuns.id, runId));
    }
  });

  it("says whether a full review read a head, for a large PR's approval (NIC-1643)", async () => {
    const head = "c".repeat(40);
    const rows = [
      // A claims-only run, a capped one, a failed one and an incremental one don't count. Nor
      // does one with a failed batch (NIC-1733), or one that recorded no completeness.
      { kind: "full", reviewsCode: false },
      { kind: "full", spendCap: "pr_cost" },
      { kind: "first", status: "failed" },
      { kind: "incremental" },
      { kind: "first", complete: false },
      { kind: "full", complete: null },
    ] as const;
    let pullRequestId = "";
    const add = async (
      i: number,
      row: (typeof rows)[number] | { kind: "first" | "full" | "incremental" },
    ) => {
      const run = await start(`arn:exec:1643-${i}`, 1643, head);
      pullRequestId = run.pullRequestId;
      await db
        .update(reviewRuns)
        .set({
          status: "status" in row ? row.status : "succeeded",
          kind: row.kind,
          reviewsCode: "reviewsCode" in row ? row.reviewsCode : true,
          spendCap: "spendCap" in row ? row.spendCap : null,
          complete: "complete" in row ? row.complete : true,
        })
        .where(eq(reviewRuns.id, run.runId));
      return run.runId;
    };
    for (const [i, row] of rows.entries()) await add(i, row);
    expect(await store.fullReviewsAt?.(pullRequestId, head)).toEqual([]);
    // The same test finds the one a later head is compared with (NIC-2116).
    expect(await store.lastFullReview?.(pullRequestId)).toBeUndefined();
    const first = await add(rows.length, { kind: "first" });
    expect(await store.lastFullReview?.(pullRequestId)).toEqual({ runId: first });
    const last = await add(rows.length + 1, { kind: "full" });
    await add(rows.length + 2, { kind: "incremental" });
    expect(await store.lastFullReview?.(pullRequestId)).toEqual({ runId: last });
    expect(await store.lastFullReview?.(randomUUID())).toBeUndefined();
    expect((await store.fullReviewsAt?.(pullRequestId, head))?.map((run) => run.runId)).toEqual([
      last,
      first,
    ]);
    expect(await store.fullReviewsAt?.(pullRequestId, "d".repeat(40))).toEqual([]);
  });

  it("gives the newest review with what it recorded, to finish it (NIC-2568)", async () => {
    const head = "a1".repeat(20);
    // A run for an earlier commit, before the review: the PR hasn't moved since.
    const before = await start("arn:exec:2568-0", 2568, "c1".repeat(20));
    await store.failRun("arn:exec:2568-0", "States.TaskFailed");
    const first = await start("arn:exec:2568-a", 2568, head);
    const { pullRequestId } = first;
    expect(before.pullRequestId).toBe(pullRequestId);
    const none = randomUUID();
    const newest = (except: string = none) => store.newestReview?.(pullRequestId, except);
    expect(await newest()).toBeUndefined();
    await store.setPlan(first.runId, { filesTotal: 2, kind: "first", fromSha: undefined });
    await store.recordShadow?.(first.runId, false);
    // As a version from before the columns records it: nothing is guessed at.
    await store.succeedRun(first.runId, posted(head, 12));
    const bare = {
      runId: first.runId,
      headSha: head,
      movedSince: false,
      kind: "first",
      shadow: false,
      capped: false,
      reviewsCode: true,
      baseSha: "b".repeat(40),
    };
    expect(await newest()).toEqual(bare);
    const facts = { mergeBase: "a".repeat(40), baseRef: "main", configSha256: "f".repeat(64) };
    const kept = { ...facts, ticketGaps: 0, ticketsInjected: false };
    await store.succeedRun(first.runId, { ...posted(head, 12), complete: false, kept });
    expect(await newest()).toEqual({ ...bare, ...facts, complete: false });
    await db
      .update(reviewRuns)
      .set({ spendCap: "pr_cost", shadow: true, reviewsCode: null })
      .where(eq(reviewRuns.id, first.runId));
    const { reviewsCode, ...unknown } = bare;
    expect(reviewsCode).toBe(true);
    expect(await newest()).toEqual({
      ...unknown,
      ...facts,
      complete: false,
      capped: true,
      shadow: true,
    });

    // One that failed or reviewed no code isn't the newest review; at another head, it counts as
    // the PR having moved.
    const failed = await start("arn:exec:2568-b", 2568, head);
    await store.failRun("arn:exec:2568-b", "States.TaskFailed");
    const answered = await start("arn:exec:2568-c", 2568, head);
    await store.setPlan(answered.runId, {
      filesTotal: 0,
      kind: "incremental",
      fromSha: undefined,
      reviewsCode: false,
    });
    await store.succeedRun(answered.runId, posted(head, 12));
    expect(await newest()).toMatchObject({ runId: first.runId, movedSince: false });
    const other = await start("arn:exec:2568-d", 2568, "d".repeat(40));
    expect(await newest()).toMatchObject({ runId: first.runId, movedSince: true });
    // Its own row is left out of both.
    expect(await newest(other.runId)).toMatchObject({ movedSince: false });
    expect(await newest(first.runId)).toBeUndefined();
    // Another PR's run is neither.
    await start("arn:exec:2568-e", 25680, "e".repeat(40));
    expect(await newest(other.runId)).toMatchObject({ runId: first.runId, movedSince: false });
    expect(failed.pullRequestId).toBe(pullRequestId);

    const files = [
      { path: "a.ts", blobSha: "1".repeat(40), baseBlobSha: undefined, depth: "full" as const },
      { path: "b.ts", blobSha: "2", baseBlobSha: "3", depth: "mechanical" as const },
    ];
    await store.recordFiles(first.runId, files);
    expect(await store.filesOf?.(first.runId)).toEqual(expect.arrayContaining(files));
    expect(await store.filesOf?.(first.runId)).toHaveLength(2);
    expect(await store.filesOf?.(failed.runId)).toEqual([]);
  });

  it("lists a commit's reviews, and marks a decision that left a skipped file unread (NIC-2604)", async () => {
    const head = "c".repeat(40);
    const result = {
      filesDone: 1,
      costUsd: undefined,
      headSha: head,
      statusLabel: undefined,
      summaryCommentId: 10,
    };
    const counts = { blocking: 0, should_fix: 0, nit: 0 };
    const first = await start("arn:exec:2604-a", 2604, head);
    const { pullRequestId } = first;
    expect(await store.reviewsAt?.(pullRequestId, head)).toEqual([]);
    expect(await store.skippedUnread?.(pullRequestId, head)).toBe(false);
    await store.succeedRun(first.runId, {
      ...result,
      complete: true,
      decision: { outcome: "approve", counts, holds: [] },
    });
    // One that only decided again is no review, but its decision is the newest.
    const again = await start("arn:exec:2604-b", 2604, head);
    await store.setPlan(again.runId, {
      filesTotal: 0,
      kind: "incremental",
      fromSha: undefined,
      reviewsCode: false,
    });
    const decision = { outcome: "comment" as const, counts, holds: ["incomplete" as const] };
    await store.succeedRun(again.runId, { ...result, decision, skippedUnread: true });
    expect((await runRow(again.runId))?.decisionHolds).toEqual(["incomplete", SKIPPED_UNREAD]);
    expect(await store.skippedUnread?.(pullRequestId, head)).toBe(true);
    expect(await store.reviewsAt?.(pullRequestId, head)).toEqual([
      { runId: first.runId, complete: true },
    ]);
    // Nor one that failed, or was of another commit.
    await start("arn:exec:2604-c", 2604, head);
    await store.failRun("arn:exec:2604-c", "States.TaskFailed");
    await start("arn:exec:2604-d", 2604, "d".repeat(40));
    const read = await start("arn:exec:2604-e", 2604, head);
    await store.succeedRun(read.runId, { ...result, decision, skippedUnread: true });
    expect(await store.reviewsAt?.(pullRequestId, head)).toEqual([
      { runId: read.runId, complete: false, skippedUnread: true },
      { runId: first.runId, complete: true },
    ]);
    expect(await store.reviewsAt?.(pullRequestId, "d".repeat(40))).toEqual([]);
  });

  it("counts a complete run that finished a full review as one, only once it says so (NIC-2568)", async () => {
    const head = "a2".repeat(20);
    const first = await start("arn:exec:2569-a", 2569, head);
    const { pullRequestId } = first;
    await store.setPlan(first.runId, { filesTotal: 2, kind: "first", fromSha: undefined });
    await store.succeedRun(first.runId, { ...posted(head, 12), complete: false });
    const rest = await start("arn:exec:2569-b", 2569, head);
    await store.setPlan(rest.runId, { filesTotal: 1, kind: "incremental", fromSha: head });
    const counted = async () =>
      (await store.fullReviewsAt?.(pullRequestId, head))?.map((run) => run.runId);
    // As a version from before the column posts it.
    await store.succeedRun(rest.runId, { ...posted(head, 12), complete: true });
    expect(await counted()).toEqual([]);
    expect(await store.lastFullReview?.(pullRequestId)).toBeUndefined();
    const done = { ...posted(head, 12), restOf: first.runId };
    await store.succeedRun(rest.runId, { ...done, complete: false });
    expect(await counted()).toEqual([]);
    await store.succeedRun(rest.runId, { ...done, complete: true });
    expect(await counted()).toEqual([rest.runId]);
    const last = { runId: rest.runId, restOf: first.runId };
    expect(await store.lastFullReview?.(pullRequestId)).toEqual(last);
    expect(await store.newestReview?.(pullRequestId, first.runId)).toMatchObject(last);
    await db.update(reviewRuns).set({ spendCap: "pr_cost" }).where(eq(reviewRuns.id, rest.runId));
    expect(await counted()).toEqual([]);
    await db.update(reviewRuns).set({ spendCap: null }).where(eq(reviewRuns.id, rest.runId));
    // With the review it finished gone, nothing says the whole PR was read.
    await db.delete(reviewRuns).where(eq(reviewRuns.id, first.runId));
    expect(await counted()).toEqual([]);
  });

  it("tells whether a later run at the head decided, or may have (NIC-2408)", async () => {
    const head = "d".repeat(40);
    const first = await start("arn:exec:2408s-a", 2409, head);
    const none = "0b6f6d8e-3c1a-4c3e-9a51-000000000000";
    const after = (runId: string, asking = none) =>
      store.decidedSince?.(first.pullRequestId, head, runId, asking);
    const since = () => after(first.runId);
    const decision = {
      outcome: "approve" as const,
      counts: { blocking: 0, should_fix: 0, nit: 0 },
      holds: [],
    };
    await store.succeedRun(first.runId, { ...posted(head, 12), decision });
    expect(await since()).toBe(false);
    // One still going, one turned away, one that only answered replies, one at another commit.
    const going = await start("arn:exec:2408s-b", 2409, head);
    const away = await start("arn:exec:2408s-c", 2409, head);
    await store.turnAwayRun(away.runId, "nothing_to_recheck");
    const answered = await start("arn:exec:2408s-d", 2409, head);
    await store.succeedRun(answered.runId, posted(head, 12));
    await start("arn:exec:2408s-e", 2409, "c".repeat(40));
    await store.failRun("arn:exec:2408s-e", "States.TaskFailed");
    expect(await since()).toBe(false);
    // One that failed may have posted its decision first.
    await store.failRun("arn:exec:2408s-b", "States.TaskFailed");
    expect(await since()).toBe(true);
    expect(await after(going.runId)).toBe(false);
    const again = await start("arn:exec:2408s-f", 2409, head);
    await store.succeedRun(again.runId, { ...posted(head, 12), decision });
    expect(await after(going.runId)).toBe(true);
    expect(await after(again.runId)).toBe(false);
    // The run that asks isn't later than itself, once its own first attempt recorded it.
    expect(await after(going.runId, again.runId)).toBe(false);
    expect(await after(first.runId, again.runId)).toBe(true);
    // A decision whose run is gone.
    expect(await after(none, again.runId)).toBe(true);
  });

  it("keeps each run's base, and tells whether a later run left the head unsettled (NIC-2363)", async () => {
    const head = "e".repeat(40);
    const reviewed = await start("arn:exec:2363a", 2363, head);
    const { pullRequestId } = reviewed;
    await store.setPlan(reviewed.runId, { filesTotal: 1, kind: "first", fromSha: undefined });
    await store.succeedRun(reviewed.runId, { ...posted(head, 12), complete: true });
    const read = () => store.headReview?.(pullRequestId, head);
    const settled = { runId: reviewed.runId, complete: true, baseSha: "b".repeat(40) };
    expect(await read()).toEqual(settled);
    expect(await store.fullReviewsAt?.(pullRequestId, head)).toEqual([
      { runId: reviewed.runId, baseSha: "b".repeat(40) },
    ]);
    // One that left the head's check run as it was, and one still going, change nothing.
    const quiet = await start("arn:exec:2363b", 2363, head);
    await store.turnAwayRun(quiet.runId, "not_a_trigger");
    const waiting = await start("arn:exec:2363c", 2363, head);
    expect(await read()).toEqual(settled);
    await store.turnAwayRun(waiting.runId, "trigger");
    expect(await read()).toEqual({ ...settled, unsettled: true });
    const decided = await start("arn:exec:2363d", 2363, head);
    await store.setPlan(decided.runId, {
      filesTotal: 0,
      kind: "incremental",
      fromSha: head,
      reviewsCode: false,
    });
    await store.succeedRun(decided.runId, { ...posted(head, 12), complete: true });
    expect(await read()).toEqual(settled);
    await start("arn:exec:2363e", 2363, head);
    await store.failRun("arn:exec:2363e", "States.TaskFailed");
    expect(await read()).toEqual({ ...settled, unsettled: true });
    // A size limit leaves the check run not passing (NIC-2363).
    const last = await start("arn:exec:2363f", 2363, head);
    await store.succeedRun(last.runId, { ...posted(head, 12), complete: true });
    expect(await read()).toEqual({ ...settled, runId: last.runId });
    const limited = await start("arn:exec:2363g", 2363, head);
    await store.turnAwayRun(limited.runId, "size_limit");
    expect(await read()).toEqual({ ...settled, runId: last.runId, unsettled: true });
    await db.delete(reviewRuns).where(eq(reviewRuns.id, limited.runId));
    await db.delete(reviewRuns).where(eq(reviewRuns.id, last.runId));
    // A prepare step run again goes by the base as it is then.
    const base = async (executionArn: string) =>
      (await db.select().from(reviewRuns).where(eq(reviewRuns.executionArn, executionArn)))[0]
        ?.baseSha;
    await start("arn:exec:2363a", 2363, head, undefined, "c".repeat(40));
    expect(await base("arn:exec:2363a")).toBe("c".repeat(40));
    // A run from before the base was kept has none.
    await db.update(reviewRuns).set({ baseSha: null }).where(eq(reviewRuns.id, reviewed.runId));
    expect(await read()).not.toHaveProperty("baseSha");
    expect(await store.fullReviewsAt?.(pullRequestId, head)).toEqual([{ runId: reviewed.runId }]);
  });

  it("records a run that posted even if it was superseded while posting", async () => {
    const run = await start("arn:exec:9", 9);
    await store.supersedeRun(run.runId);
    await store.succeedRun(run.runId, posted("a".repeat(40), 5));
    expect(await runRow(run.runId)).toMatchObject({ status: "succeeded" });
    expect(await prRow(run.pullRequestId)).toMatchObject({
      lastReviewedSha: "a".repeat(40),
      summaryCommentId: 5,
    });
  });

  it("leaves the PR to a newer run that already posted", async () => {
    const older = await start("arn:exec:10", 10);
    const newer = await start("arn:exec:11", 10);
    expect(await store.newerRunPosted(await loaded(older.runId))).toBe(false);
    await store.succeedRun(newer.runId, posted("b".repeat(40), 7));
    // The older run can tell before it writes the PR's summary or label.
    expect(await store.newerRunPosted(await loaded(older.runId))).toBe(true);
    expect(await store.newerRunPosted(await loaded(newer.runId))).toBe(false);
    await store.succeedRun(older.runId, posted("a".repeat(40), 6));
    expect(await runRow(older.runId)).toMatchObject({ status: "succeeded" });
    expect(await prRow(newer.pullRequestId)).toMatchObject({
      lastReviewedSha: "b".repeat(40),
      statusLabel: "label b",
      summaryCommentId: 7,
    });
    // A newer run posting after an older one does take the PR over.
    const newest = await start("arn:exec:12", 10);
    await store.succeedRun(newest.runId, posted("c".repeat(40), 7));
    expect(await prRow(newer.pullRequestId)).toMatchObject({ lastReviewedSha: "c".repeat(40) });
  });

  it("records what a run decided, quiet or not, and nothing for a covered run (NIC-1145)", async () => {
    const posted = await start("arn:exec:decided-1", 41);
    await store.succeedRun(posted.runId, {
      filesDone: 1,
      costUsd: undefined,
      headSha: "a".repeat(40),
      statusLabel: "lgtmoose: changes requested",
      summaryCommentId: undefined,
      review: { event: "COMMENT", id: 9 },
      decision: {
        outcome: "comment",
        counts: { blocking: 0, should_fix: 2, nit: 1 },
        holds: ["incomplete"],
      },
    });
    expect(await runRow(posted.runId)).toMatchObject({
      decision: "comment",
      decisionBlocking: 0,
      decisionShouldFix: 2,
      decisionNits: 1,
      decisionHolds: ["incomplete"],
      reviewEvent: "COMMENT",
    });
    // A quiet run posts no review but still decided: the decision, without a review event.
    const quiet = await start("arn:exec:decided-2", 42);
    await store.succeedRun(quiet.runId, {
      filesDone: 0,
      costUsd: undefined,
      headSha: "a".repeat(40),
      statusLabel: "lgtmoose: approved",
      summaryCommentId: undefined,
      decision: { outcome: "approve", counts: { blocking: 0, should_fix: 0, nit: 3 }, holds: [] },
    });
    expect(await runRow(quiet.runId)).toMatchObject({
      decision: "approve",
      decisionNits: 3,
      decisionHolds: [],
      reviewEvent: null,
      statusLabel: "lgtmoose: approved",
    });
    const covered = await start("arn:exec:decided-3", 43);
    await store.coverRun(covered.runId, { filesDone: 0, costUsd: undefined });
    expect(await runRow(covered.runId)).toMatchObject({ decision: null, decisionBlocking: null });
  });

  it("knows whether a head's newest decision counted another reviewer's comment (NIC-2270)", async () => {
    const head = "a".repeat(40);
    const conversation = drizzleConversationStore(db);
    const first = await start("arn:exec:others-1", 2270, head);
    const counted = async (shadow = false) => {
      const seen = await store.decisionStale?.(first.pullRequestId, head, shadow);
      // The command and the prepare step read it alike.
      expect(await conversation.decisionStale?.("acme/shop", 2270, head, shadow)).toBe(seen);
      return seen;
    };
    const decide = async (
      arn: string,
      others?: number,
      options: { outcome?: "skipped"; number?: number; shadow?: boolean } = {},
    ) => {
      const run = await start(`arn:exec:others-${arn}`, options.number ?? 2270, head);
      await store.recordShadow?.(run.runId, options.shadow === true);
      await store.succeedRun(run.runId, {
        ...posted(head, 2270),
        decision: {
          outcome: options.outcome ?? "comment",
          counts: { blocking: 0, should_fix: 1, nit: 0 },
          holds: [],
        },
        ...(others === undefined ? {} : { others }),
      });
      return run.runId;
    };
    expect(await counted()).toBe(false);
    await decide("1", 2);
    expect(await counted()).toBe(true);
    expect(await store.decisionStale?.(first.pullRequestId, "b".repeat(40), false)).toBe(false);
    // Nor another PR's at the same head, or one that decided nothing.
    await decide("other-pr", 0, { number: 2271 });
    await decide("2", 0, { outcome: "skipped" });
    expect(await counted()).toBe(true);
    const failed = await decide("failed", 0);
    await db.update(reviewRuns).set({ status: "failed" }).where(eq(reviewRuns.id, failed));
    expect(await counted()).toBe(true);
    await decide("3", 0);
    expect(await counted()).toBe(false);
    // Older code wrote no count: not known, as before.
    await decide("4", 1);
    await decide("5");
    expect(await counted()).toBe(false);
    // Made in shadow mode, it counts only there, also once a live run has decided since.
    await decide("6", 1, { shadow: true });
    expect([await counted(), await counted(true)]).toEqual([false, true]);
    await decide("7", 1);
    expect([await counted(), await counted(true)]).toEqual([false, true]);
  });

  it("backfills an older run's decision from the review it recorded (NIC-1145)", async () => {
    const reviewed = await start("arn:exec:backfill-1", 44);
    const quiet = await start("arn:exec:backfill-2", 45);
    const failed = await start("arn:exec:backfill-3", 46);
    // COMMENT, by its label: a comment, an approval with approving off, a skipped decision, and
    // a repository's own label (which can't be told apart).
    const commented = await start("arn:exec:backfill-4", 47);
    const approvedOff = await start("arn:exec:backfill-5", 48);
    const skipped = await start("arn:exec:backfill-6", 49);
    const custom = await start("arn:exec:backfill-7", 50);
    for (const [run, statusLabel] of [
      [commented, "Requires Changes"],
      [approvedOff, "Approved"],
      [skipped, null],
      [custom, "lgtm: needs work"],
    ] as const) {
      await db
        .update(reviewRuns)
        .set({ status: "succeeded", reviewEvent: "COMMENT", statusLabel })
        .where(eq(reviewRuns.id, run.runId));
    }
    await db
      .update(reviewRuns)
      .set({ status: "succeeded", reviewEvent: "REQUEST_CHANGES" })
      .where(eq(reviewRuns.id, reviewed.runId));
    await db.update(reviewRuns).set({ status: "succeeded" }).where(eq(reviewRuns.id, quiet.runId));
    await db
      .update(reviewRuns)
      .set({ status: "failed", reviewEvent: "APPROVE" })
      .where(eq(reviewRuns.id, failed.runId));
    // The migration's own backfill statement, run again on these rows.
    const migration = await readFile(join(MIGRATIONS_FOLDER, "0027_run-decisions.sql"), "utf8");
    const backfill = migration
      .split("--> statement-breakpoint")
      .map((part) => part.replace(/^--.*$/gm, "").trim())
      .find((part) => part.startsWith("UPDATE"));
    expect(backfill).toBeDefined();
    await db.execute(sql.raw(backfill ?? ""));
    expect(await runRow(reviewed.runId)).toMatchObject({
      decision: "request_changes",
      decisionBlocking: null,
    });
    expect(await runRow(quiet.runId)).toMatchObject({ decision: null });
    expect(await runRow(failed.runId)).toMatchObject({ decision: null });
    expect(await runRow(commented.runId)).toMatchObject({ decision: "comment" });
    expect(await runRow(approvedOff.runId)).toMatchObject({ decision: "approve" });
    expect(await runRow(skipped.runId)).toMatchObject({ decision: null });
    expect(await runRow(custom.runId)).toMatchObject({ decision: null });
  });

  it("marks a covered run covered, without touching its PR", async () => {
    const run = await start("arn:exec:15", 15);
    await store.coverRun(run.runId, { filesDone: 2, costUsd: 0.5 });
    expect(await runRow(run.runId)).toMatchObject({
      status: "covered",
      filesDone: 2,
      wrotePr: false,
    });
    expect(await prRow(run.pullRequestId)).toMatchObject({
      lastReviewedSha: null,
      statusLabel: null,
      summaryCommentId: null,
    });
  });

  it("lets the covering run finish when a newer run was covered by its review", async () => {
    // The older run posted its review, then failed on its check run; a newer run at the same
    // head found the review and was covered. The older run's retry must still finish.
    const older = await start("arn:exec:16", 16);
    const newer = await start("arn:exec:17", 16);
    await store.coverRun(newer.runId, { filesDone: 1, costUsd: undefined });
    expect(await store.newerRunPosted(await loaded(older.runId))).toBe(false);
    await store.succeedRun(older.runId, posted("a".repeat(40), 8));
    expect(await prRow(older.pullRequestId)).toMatchObject({ summaryCommentId: 8 });
  });

  it("orders a PR's runs by their event time, not by when their rows were made", async () => {
    // The later push's run was made first (its prepare was quicker).
    const later = await start("arn:exec:18", 18, "c".repeat(40), new Date("2026-11-14T00:00:02Z"));
    const earlier = await start(
      "arn:exec:19",
      18,
      "a".repeat(40),
      new Date("2026-11-14T00:00:01Z"),
    );
    await store.succeedRun(later.runId, posted("c".repeat(40), 9));
    // The earlier event's run defers to the later one, though its row is newer.
    expect(await store.newerRunPosted(await loaded(earlier.runId))).toBe(true);
    expect(await store.newerRunPosted(await loaded(later.runId))).toBe(false);
    await store.succeedRun(earlier.runId, posted("a".repeat(40), 9));
    expect(await prRow(later.pullRequestId)).toMatchObject({ lastReviewedSha: "c".repeat(40) });
    expect(await loaded(later.runId)).toMatchObject({ headSha: "c".repeat(40) });
  });

  it("records a covered run's PR outputs on the PR, unless a newer run posted", async () => {
    const run = await start("arn:exec:21", 21, "d".repeat(40), new Date("2026-11-14T00:00:05Z"));
    await store.coverRun(run.runId, {
      filesDone: 1,
      costUsd: undefined,
      pr: { headSha: "d".repeat(40), statusLabel: "label d", summaryCommentId: 12 },
    });
    expect(await runRow(run.runId)).toMatchObject({ status: "covered" });
    expect(await prRow(run.pullRequestId)).toMatchObject({
      lastReviewedSha: "d".repeat(40),
      statusLabel: "label d",
      summaryCommentId: 12,
    });
    // A run for a later event has posted: a covered run's outputs don't overwrite its record.
    const newer = await start("arn:exec:22", 21, "e".repeat(40), new Date("2026-11-14T00:00:09Z"));
    await store.succeedRun(newer.runId, posted("e".repeat(40), 13));
    const old = await start("arn:exec:23", 21, "d".repeat(40), new Date("2026-11-14T00:00:06Z"));
    await store.coverRun(old.runId, {
      filesDone: 1,
      costUsd: undefined,
      pr: { headSha: "d".repeat(40), statusLabel: "label d", summaryCommentId: 12 },
    });
    expect(await prRow(run.pullRequestId)).toMatchObject({ lastReviewedSha: "e".repeat(40) });
  });

  it("leaves the PR to a newer covered run that caught it up", async () => {
    // Heads go A → B → A: the run at A's second event is covered by A's review and catches the
    // PR up to A. The run at B, older by event time, finishes later and must leave the PR be.
    const atB = await start("arn:exec:24", 24, "b".repeat(40), new Date("2026-11-14T00:00:02Z"));
    const backAtA = await start(
      "arn:exec:25",
      24,
      "a".repeat(40),
      new Date("2026-11-14T00:00:03Z"),
    );
    await store.coverRun(backAtA.runId, {
      filesDone: 1,
      costUsd: undefined,
      pr: { headSha: "a".repeat(40), statusLabel: "label a", summaryCommentId: 14 },
    });
    expect(await runRow(backAtA.runId)).toMatchObject({ status: "covered", wrotePr: true });
    // The older run sees it before it writes the summary or label, and its record defers too.
    expect(await store.newerRunPosted(await loaded(atB.runId))).toBe(true);
    await store.succeedRun(atB.runId, posted("b".repeat(40), 14));
    expect(await prRow(atB.pullRequestId)).toMatchObject({
      lastReviewedSha: "a".repeat(40),
      statusLabel: "label a",
    });
    // The same goes for an older covered run.
    const coveredAtB = await start(
      "arn:exec:26",
      24,
      "b".repeat(40),
      new Date("2026-11-14T00:00:02.5Z"),
    );
    await store.coverRun(coveredAtB.runId, {
      filesDone: 1,
      costUsd: undefined,
      pr: { headSha: "b".repeat(40), statusLabel: "label b", summaryCommentId: 14 },
    });
    expect(await prRow(atB.pullRequestId)).toMatchObject({ lastReviewedSha: "a".repeat(40) });
    // A retry of the newer run that records without `pr` doesn't undo what it wrote.
    await store.coverRun(backAtA.runId, { filesDone: 1, costUsd: undefined });
    expect(await runRow(backAtA.runId)).toMatchObject({ wrotePr: true });
    expect(await store.newerRunPosted(await loaded(atB.runId))).toBe(true);
  });

  it("never counts a run as newer than itself, whatever its row time's precision", async () => {
    // No event time: the run's order is its row time, which Postgres keeps to the microsecond
    // and a Date read back only to the millisecond.
    const run = await start("arn:exec:27", 27);
    await db
      .update(reviewRuns)
      .set({ createdAt: sql`'2026-11-14T00:00:00.123456Z'::timestamptz` })
      .where(eq(reviewRuns.id, run.runId));
    await store.succeedRun(run.runId, posted("a".repeat(40), 15));
    expect(await prRow(run.pullRequestId)).toMatchObject({ lastReviewedSha: "a".repeat(40) });
    expect(await store.newerRunPosted(await loaded(run.runId))).toBe(false);
    // A later run in the same millisecond, though, is newer.
    const later = await start("arn:exec:28", 27);
    await db
      .update(reviewRuns)
      .set({ createdAt: sql`'2026-11-14T00:00:00.123789Z'::timestamptz` })
      .where(eq(reviewRuns.id, later.runId));
    await store.succeedRun(later.runId, posted("b".repeat(40), 15));
    expect(await store.newerRunPosted(await loaded(run.runId))).toBe(true);
  });

  it("leaves the PR's recorded label alone when a run records none", async () => {
    const run = await start("arn:exec:29", 29, "a".repeat(40), new Date("2026-11-14T00:00:01Z"));
    await store.succeedRun(run.runId, posted("a".repeat(40), 16));
    const covered = await start(
      "arn:exec:30",
      29,
      "a".repeat(40),
      new Date("2026-11-14T00:00:02Z"),
    );
    await store.coverRun(covered.runId, {
      filesDone: 1,
      costUsd: undefined,
      pr: { headSha: "a".repeat(40), statusLabel: undefined, summaryCommentId: 16 },
    });
    expect(await prRow(run.pullRequestId)).toMatchObject({ statusLabel: "label a" });
    // Nor does a posted run whose decision set no label (it was skipped).
    const next = await start("arn:exec:31", 29, "b".repeat(40), new Date("2026-11-14T00:00:03Z"));
    await store.succeedRun(next.runId, { ...posted("b".repeat(40), 16), statusLabel: undefined });
    expect(await prRow(run.pullRequestId)).toMatchObject({
      lastReviewedSha: "b".repeat(40),
      statusLabel: "label a",
    });
  });

  it("supersedes only a queued or running run", async () => {
    const failed = await start("arn:exec:13", 13);
    await store.failRun("arn:exec:13", "States.TaskFailed");
    await store.supersedeRun(failed.runId);
    expect(await runRow(failed.runId)).toMatchObject({ status: "failed" });
  });

  it("turns away only a queued or running run, with its reason (NIC-1221)", async () => {
    const run = await start("arn:exec:turned-1", 214);
    await store.turnAwayRun(run.runId, "checks");
    expect(await runRow(run.runId)).toMatchObject({ status: "turned_away", turnedAway: "checks" });
    // Finished: kept as it is, as by `supersedeRun` and `failRun`.
    await store.turnAwayRun(run.runId, "trigger");
    await store.supersedeRun(run.runId);
    await store.failRun("arn:exec:turned-1", "States.Timeout");
    expect(await runRow(run.runId)).toMatchObject({
      status: "turned_away",
      turnedAway: "checks",
      error: null,
    });
    const failed = await start("arn:exec:turned-2", 215);
    await store.failRun("arn:exec:turned-2", "States.TaskFailed");
    await store.turnAwayRun(failed.runId, "spend_cap");
    expect(await runRow(failed.runId)).toMatchObject({ status: "failed", turnedAway: null });
  });

  it("fails only an unfinished run of the execution", async () => {
    const run = await start("arn:exec:4", 4);
    // The run it failed, for the failure path to close its check run (NIC-1755).
    expect(await store.failRun("arn:exec:4", "States.TaskFailed")).toBe(run.runId);
    expect(await runRow(run.runId)).toMatchObject({ status: "failed", error: "States.TaskFailed" });

    const superseded = await start("arn:exec:5", 5);
    await store.supersedeRun(superseded.runId);
    // Ended already: kept as it is, and still named, for its check run.
    expect(await store.failRun("arn:exec:5", "States.Timeout")).toBe(superseded.runId);
    expect(await store.failRun("arn:exec:none", "States.Timeout")).toBeUndefined();
    expect(await runRow(superseded.runId)).toMatchObject({ status: "superseded", error: null });
  });

  it("returns nothing for an unknown run", async () => {
    expect(await store.getRun("00000000-0000-4000-8000-000000000000")).toBeUndefined();
  });
});

describe("drizzleFindingStore", () => {
  const sha = (c: string) => c.repeat(40);
  const finding = (title: string): Finding => ({
    rule_category: "correctness",
    severity: "blocking",
    path: "src/a.ts",
    line: 4,
    side: "RIGHT",
    title,
    body: "Body.",
    evidence: "code",
  });

  it("records findings, reopens outdated ones raised again, and leaves declined ones", async () => {
    const run = await start("arn:exec:findings:1", 40);
    const open = async () =>
      (await findingStore.trackedFindings(run.pullRequestId)).filter(
        (record) => record.status === "open",
      );
    await findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
      { finding: finding("First"), fingerprint: "fp1:a" },
      { finding: finding("Second"), fingerprint: "fp1:b" },
    ]);
    const saved = await open();
    expect(saved.map((record) => [record.fingerprint, record.raisedAtSha, record.line])).toEqual([
      ["fp1:a", sha("1"), 4],
      ["fp1:b", sha("1"), 4],
    ]);

    const [first, second] = saved;
    await findingStore.markOutdated([first?.id ?? ""], sha("2"));
    await db
      .update(findings)
      .set({ status: "declined" })
      .where(eq(findings.id, second?.id ?? ""));
    expect(await open()).toEqual([]);
    // Outdated ones are still tracked; declined ones aren't.
    expect(await findingStore.trackedFindings(run.pullRequestId)).toMatchObject([
      { fingerprint: "fp1:a", status: "outdated" },
    ]);

    // Only the declined one: no row changes, and nothing to record an event for.
    await findingStore.saveFindings(run.pullRequestId, run.runId, sha("3"), [
      { finding: finding("Second"), fingerprint: "fp1:b" },
    ]);
    expect(await open()).toEqual([]);

    await findingStore.saveFindings(run.pullRequestId, run.runId, sha("3"), [
      { finding: { ...finding("First"), line: 9 }, fingerprint: "fp1:a" },
      { finding: finding("Second"), fingerprint: "fp1:b" },
    ]);
    expect(await open()).toMatchObject([{ fingerprint: "fp1:a", raisedAtSha: sha("3"), line: 9 }]);

    // Outdated, then reopened in place when its line is back; reopening an open one is a no-op.
    await findingStore.markOutdated([first?.id ?? ""], sha("4"));
    await findingStore.reopen([first?.id ?? "", second?.id ?? ""], sha("5"));
    await findingStore.reopen([first?.id ?? ""], sha("5"));
    expect(await open()).toMatchObject([{ fingerprint: "fp1:a" }]);
    const events = await db
      .select({ type: findingEvents.type })
      .from(findingEvents)
      .where(eq(findingEvents.findingId, first?.id ?? ""));
    expect(events.map((event) => event.type).toSorted()).toEqual([
      "outdated",
      "outdated",
      "raised",
      "raised",
      "raised",
    ]);
  });

  // NIC-1202: why each open finding can't close yet, as the run that last considered it saw it.
  it("records why open findings can't close yet, by fingerprint, and reads it back", async () => {
    const run = await start("arn:exec:findings:blocker", 1202);
    await findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
      { finding: finding("Waits"), fingerprint: "fpb:a" },
      { finding: finding("Closed"), fingerprint: "fpb:b" },
    ]);
    const [, closed] = await findingStore.trackedFindings(run.pullRequestId);
    await db
      .update(findings)
      .set({ status: "declined" })
      .where(eq(findings.id, closed?.id ?? ""));
    await findingStore.setBlockers?.(
      run.pullRequestId,
      [
        { fingerprint: "fpb:a", blocker: { reason: "fix_not_named", detail: "claim" } },
        // Closed meanwhile: left as it is.
        { fingerprint: "fpb:b", blocker: { reason: "recheck_limit" } },
      ],
      sha("2"),
      new Date().toISOString(),
    );
    expect(await findingStore.trackedFindings(run.pullRequestId)).toMatchObject([
      { fingerprint: "fpb:a", blocker: { reason: "fix_not_named", detail: "claim" } },
    ]);
    const rows = await db
      .select({
        fingerprint: findings.fingerprint,
        blocker: findings.blocker,
        sha: findings.blockerSha,
        at: findings.blockerAt,
      })
      .from(findings)
      .where(eq(findings.pullRequestId, run.pullRequestId))
      .orderBy(findings.fingerprint);
    expect(rows.map(({ at, ...row }) => ({ ...row, at: at instanceof Date }))).toEqual([
      { fingerprint: "fpb:a", blocker: "fix_not_named", sha: sha("2"), at: true },
      { fingerprint: "fpb:b", blocker: null, sha: null, at: false },
    ]);
    // A later run's reason replaces it, detail and all.
    await findingStore.setBlockers?.(
      run.pullRequestId,
      [{ fingerprint: "fpb:a", blocker: { reason: "still_present" } }],
      sha("3"),
      new Date().toISOString(),
    );
    const [again] = await findingStore.trackedFindings(run.pullRequestId);
    expect(again?.blocker).toEqual({ reason: "still_present" });
    expect(again).toMatchObject({ blockerSha: sha("3"), blockerAt: expect.any(String) });
    // A person's decline said once is saved with no run's head, so later runs carry it.
    await findingStore.setBlockers?.(
      run.pullRequestId,
      [
        {
          fingerprint: "fpb:a",
          blocker: { reason: "needs_other_decline", detail: "blocking" },
          headless: true,
        },
      ],
      sha("4"),
      new Date().toISOString(),
    );
    const [held] = await findingStore.trackedFindings(run.pullRequestId);
    expect(held?.blocker).toEqual({ reason: "needs_other_decline", detail: "blocking" });
    expect(held?.blockerSha).toBeUndefined();
  });

  it("stamps a run's reasons with when it read the findings, and leaves newer answers", async () => {
    const run = await start("arn:exec:findings:blocker-at", 1203);
    await findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
      { finding: finding("Plain"), fingerprint: "fpt:plain" },
      { finding: finding("Claimed"), fingerprint: "fpt:claimed" },
      { finding: finding("Held"), fingerprint: "fpt:held" },
    ]);
    // The run read them at `readAt`, by the database's clock.
    const readAt = await findingStore.clock?.();
    if (readAt === undefined) throw new Error("no clock");
    const after = new Date(new Date(readAt).getTime() + 60_000);
    // Meanwhile someone marked one fixed, and `ignore` recorded another's reason.
    await db
      .update(findings)
      .set({ fixClaimedAt: after })
      .where(eq(findings.fingerprint, "fpt:claimed"));
    await db
      .update(findings)
      .set({ blocker: "needs_other_decline", blockerDetail: "blocking", blockerAt: after })
      .where(eq(findings.fingerprint, "fpt:held"));
    await findingStore.setBlockers?.(
      run.pullRequestId,
      ["fpt:plain", "fpt:claimed", "fpt:held"].map((fingerprint) => ({
        fingerprint,
        blocker: { reason: "no_related_change" as const },
      })),
      sha("2"),
      readAt,
    );
    const rows = await db
      .select({
        fingerprint: findings.fingerprint,
        blocker: findings.blocker,
        at: findings.blockerAt,
      })
      .from(findings)
      .where(eq(findings.pullRequestId, run.pullRequestId))
      .orderBy(findings.fingerprint);
    expect(rows).toEqual([
      { fingerprint: "fpt:claimed", blocker: null, at: null },
      { fingerprint: "fpt:held", blocker: "needs_other_decline", at: after },
      { fingerprint: "fpt:plain", blocker: "no_related_change", at: new Date(readAt) },
    ]);
  });

  // Round 2: the database's clock has microseconds; a claim is kept to the millisecond. One in
  // the same millisecond as the read may have come after it, so it counts as newer.
  it("compares a claim with the read time at the database's precision", async () => {
    const run = await start("arn:exec:findings:blocker-precision", 1204);
    await findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
      { finding: finding("Same ms"), fingerprint: "fpp:same" },
      { finding: finding("Before"), fingerprint: "fpp:before" },
    ]);
    const readAt = await findingStore.clock?.();
    if (readAt === undefined) throw new Error("no clock");
    // Kept to the microsecond, not cut to a JavaScript Date's millisecond.
    expect(readAt).toMatch(/\.\d{6}Z$/);
    await db.execute(
      sql`update findings set fix_claimed_at = date_trunc('milliseconds', ${readAt}::timestamptz) where fingerprint = 'fpp:same'`,
    );
    await db.execute(
      sql`update findings set fix_claimed_at = date_trunc('milliseconds', ${readAt}::timestamptz) - interval '1 millisecond' where fingerprint = 'fpp:before'`,
    );
    await findingStore.setBlockers?.(
      run.pullRequestId,
      ["fpp:same", "fpp:before"].map((fingerprint) => ({
        fingerprint,
        blocker: { reason: "no_related_change" as const },
      })),
      sha("2"),
      readAt,
    );
    const rows = await db.execute(
      sql`select fingerprint, blocker, blocker_at = ${readAt}::timestamptz as exact from findings where pull_request_id = ${run.pullRequestId} order by fingerprint`,
    );
    expect(rows.rows).toEqual([
      { fingerprint: "fpp:before", blocker: "no_related_change", exact: true },
      { fingerprint: "fpp:same", blocker: null, exact: null },
    ]);
  });

  it("keeps the comment ID and never lowers severity when a finding is saved again", async () => {
    const run = await start("arn:exec:findings:3", 42);
    const save = (severity: Finding["severity"], githubCommentId?: number) =>
      findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
        {
          finding: { ...finding("Kept"), severity },
          fingerprint: "fp1:kept",
          ...(githubCommentId === undefined ? {} : { githubCommentId }),
        },
      ]);
    const stored = async () =>
      (await findingStore.trackedFindings(run.pullRequestId)).map((record) => [
        record.severity,
        record.githubCommentId,
      ]);
    await save("should_fix", 501);
    expect(await stored()).toEqual([["should_fix", 501]]);
    await save("nit");
    expect(await stored()).toEqual([["should_fix", 501]]);
    await save("blocking", 502);
    expect(await stored()).toEqual([["blocking", 502]]);

    // Reopened from outdated without an inline comment: the old comment is on code that's gone,
    // so it no longer stands for the finding.
    const [record] = await findingStore.trackedFindings(run.pullRequestId);
    await findingStore.markOutdated([record?.id ?? ""], sha("2"));
    await save("blocking");
    expect(await stored()).toEqual([["blocking", undefined]]);
    // Reopened with one: that one.
    await findingStore.markOutdated([record?.id ?? ""], sha("3"));
    await save("blocking", 503);
    expect(await stored()).toEqual([["blocking", 503]]);
  });

  it("knows whether one of our findings was answered since the head's newest decision (NIC-2370)", async () => {
    const head = "a".repeat(40);
    const decide = async (arn: string, number = 2370) => {
      const run = await start(`arn:exec:answered-${arn}`, number, head);
      await store.recordShadow?.(run.runId, false);
      await store.succeedRun(run.runId, {
        filesDone: 1,
        costUsd: undefined,
        headSha: head,
        statusLabel: "Requires Changes",
        summaryCommentId: undefined,
        decision: {
          outcome: "request_changes",
          counts: { blocking: 1, should_fix: 0, nit: 0 },
          holds: [],
        },
      });
      return run;
    };
    const at = (minute: number) => new Date(Date.UTC(2030, 0, 1, 0, minute));
    const { runId, pullRequestId } = await decide("1");
    await db
      .update(reviewRuns)
      .set({ createdAt: at(10) })
      .where(eq(reviewRuns.id, runId));
    await findingStore.saveFindings(pullRequestId, runId, head, [
      { finding: finding("Answered"), fingerprint: "fp:answered" },
    ]);
    const [row] = await db.select().from(findings).where(eq(findings.pullRequestId, pullRequestId));
    const findingId = row?.id ?? "";
    const stale = async () => store.decisionStale?.(pullRequestId, head, false);
    type Event = (typeof findingEvents.$inferSelect)["type"];
    const cases: [Event, number, "blocking" | "should_fix" | "nit", boolean][] = [
      ["declined", 20, "blocking", true],
      ["declined", 20, "should_fix", true],
      ["resolved", 20, "blocking", true],
      ["dispute_answered", 20, "should_fix", true],
      // Open again since (NIC-2448).
      ["unresolved", 20, "blocking", true],
      ["unresolved", 20, "should_fix", true],
      // Before that decision's run; a nit, which never counted; not an answer that closes one.
      ["declined", 5, "blocking", false],
      ["declined", 20, "nit", false],
      ["unresolved", 5, "blocking", false],
      ["unresolved", 20, "nit", false],
      ["replied", 20, "blocking", false],
    ];
    for (const [type, minute, severity, expected] of cases) {
      await db.update(findings).set({ severity }).where(eq(findings.id, findingId));
      await db.delete(findingEvents).where(eq(findingEvents.findingId, findingId));
      await db
        .insert(findingEvents)
        .values({ findingId, type, actor: "human", createdAt: at(minute) });
      expect(await stale(), `${type} ${minute} ${severity}`).toBe(expected);
    }
    await db.update(findings).set({ severity: "blocking" }).where(eq(findings.id, findingId));
    await db
      .update(findingEvents)
      .set({ type: "declined" })
      .where(eq(findingEvents.findingId, findingId));
    expect(await stale()).toBe(true);
    // Another PR's decision at the same head isn't touched, and declining a verify finding
    // doesn't count (docs/verify.md).
    const other = await decide("other-pr", 2371);
    expect(await store.decisionStale?.(other.pullRequestId, head, false)).toBe(false);
    await db.update(findings).set({ source: "verify" }).where(eq(findings.id, findingId));
    expect(await stale()).toBe(false);
    // A verify run that raised or closed a blocking one at that head does (NIC-2403).
    for (const [type, sha, severity, expected] of [
      ["raised", head, "blocking", true],
      ["fixed", head, "blocking", true],
      ["raised", head, "should_fix", false],
      ["fixed", head, "should_fix", false],
      ["raised", "c".repeat(40), "blocking", false],
    ] as const) {
      await db.update(findings).set({ severity }).where(eq(findings.id, findingId));
      await db
        .update(findingEvents)
        .set({ type, sha })
        .where(eq(findingEvents.findingId, findingId));
      expect(await stale(), `${type} ${severity} at ${sha}`).toBe(expected);
    }
    await db
      .update(findings)
      .set({ source: "self", severity: "blocking" })
      .where(eq(findings.id, findingId));
    await db
      .update(findingEvents)
      .set({ type: "declined" })
      .where(eq(findingEvents.findingId, findingId));
    // Decided again since: up to date.
    const again = await decide("2");
    await db
      .update(reviewRuns)
      .set({ createdAt: at(30), finishedAt: at(40) })
      .where(eq(reviewRuns.id, again.runId));
    expect(await stale()).toBe(false);
  });

  it("says whether a finding stopped counting since a full review (NIC-2116)", async () => {
    const head = sha("a");
    const full = await start("arn:exec:2116", 2116, head);
    const pr = full.pullRequestId;
    const at = (minute: number) => new Date(Date.UTC(2030, 0, 1, 0, minute));
    await db
      .update(reviewRuns)
      .set({ createdAt: at(10), finishedAt: at(20) })
      .where(eq(reviewRuns.id, full.runId));
    await findingStore.saveFindings(pr, full.runId, head, [
      { finding: finding("Since"), fingerprint: "fp:since" },
    ]);
    const [row] = await db.select().from(findings).where(eq(findings.pullRequestId, pr));
    const id = row?.id ?? "";
    const other = sha("c");
    type Status = (typeof findings.$inferSelect)["status"];
    type Event = (typeof findingEvents.$inferSelect)["type"];
    const cases: [Status, Event, number, string, "blocking" | "should_fix" | "nit", boolean][] = [
      ["fixed", "fixed", 30, other, "blocking", true],
      ["fixed", "fixed", 30, other, "should_fix", true],
      ["fixed", "fixed", 30, head, "blocking", true],
      ["outdated", "outdated", 30, other, "blocking", true],
      ["disputed", "dispute_answered", 30, other, "blocking", true],
      ["shadow", "shadow_retired", 30, head, "blocking", true],
      // Closed at another head while the review ran; by the review itself; before it started.
      ["fixed", "fixed", 15, other, "blocking", true],
      ["fixed", "fixed", 15, head, "blocking", false],
      ["fixed", "fixed", 5, other, "blocking", false],
      // A mistake, on the very commit the review read.
      ["disputed", "dispute_answered", 30, head, "blocking", false],
      // Never held approval; retired and raised again as a nit, it may have been worse.
      ["fixed", "fixed", 30, other, "nit", false],
      ["shadow", "shadow_retired", 30, other, "nit", false],
      ["open", "shadow_retired", 30, other, "nit", true],
      // Open again, or settled by a person after we closed it.
      ["open", "fixed", 30, other, "blocking", false],
      ["declined", "fixed", 30, other, "blocking", false],
      ["declined", "shadow_retired", 30, other, "blocking", false],
      ["resolved_by_human", "shadow_retired", 30, other, "blocking", false],
      // An event that isn't the one its status is from.
      ["outdated", "dispute_answered", 30, other, "blocking", false],
    ];
    const since = async (of = pr) => {
      const counts = await findingStore.closedSinceFullReview?.(of, full.runId);
      // The same ones, by name (NIC-2610).
      expect(await findingStore.findingsToReread?.(of, full.runId)).toEqual(
        counts === true ? [{ id, path: "src/a.ts", why: "closed" }] : [],
      );
      return counts;
    };
    for (const [status, type, minute, eventSha, severity, counts] of cases) {
      await db.update(findings).set({ status, severity }).where(eq(findings.id, id));
      await db.delete(findingEvents).where(eq(findingEvents.findingId, id));
      await db
        .insert(findingEvents)
        .values({ findingId: id, type, actor: "self", sha: eventSha, createdAt: at(minute) });
      expect(await since(), `${status} ${type} ${minute} ${eventSha} ${severity}`).toBe(counts);
    }
    // Another PR's finding, and a verify run's.
    await db.update(findings).set({ status: "fixed" }).where(eq(findings.id, id));
    await db.update(findingEvents).set({ type: "fixed" }).where(eq(findingEvents.findingId, id));
    expect(await since()).toBe(true);
    expect(await since((await start("arn:exec:2117", 2117)).pullRequestId)).toBe(false);
    await db.update(findings).set({ source: "verify" }).where(eq(findings.id, id));
    expect(await since()).toBe(false);
  });

  it("names the findings whose files may need another look (NIC-2610)", async () => {
    const { runId, pullRequestId } = await start("arn:exec:2610-findings", 26101, sha("a"));
    await findingStore.saveFindings(pullRequestId, runId, sha("a"), [
      { finding: finding("Charge"), fingerprint: "fp:charge" },
      { finding: finding("Loop"), fingerprint: "fp:loop" },
    ]);
    const charge = eq(findings.fingerprint, "fp:charge");
    await db.update(findings).set({ ruleCategory: "money" }).where(charge);
    const [row] = await db.select().from(findings).where(charge);
    const id = row?.id ?? "";
    const named = (of = pullRequestId) => findingStore.findingsToReread?.(of, runId);
    const guarded = { id, path: "src/a.ts", why: "protected" };
    expect(await named()).toEqual([guarded]);
    // Whatever became of it. Closed twice, it's named once for that.
    await db.update(findings).set({ status: "fixed" }).where(charge);
    for (const n of [1, 2]) {
      const createdAt = new Date(Date.now() + n * 60_000);
      await db
        .insert(findingEvents)
        .values({ findingId: id, type: "fixed", actor: "self", sha: sha("c"), createdAt });
    }
    expect(await named()).toEqual([{ ...guarded, why: "closed" }, guarded]);
    await db.update(findings).set({ status: "declined" }).where(charge);
    expect(await named()).toEqual([guarded]);
    const other = await start("arn:exec:2610-findings-2", 26102);
    expect(await named(other.pullRequestId)).toEqual([]);
    const tenant = drizzleFindingStore(db, undefined, randomUUID());
    expect(await tenant.findingsToReread?.(pullRequestId, runId)).toEqual([]);
  });

  it("gives what the posted reviews since a full one read (NIC-2610)", async () => {
    const file = (path: string) => ({
      path,
      blobSha: "1".repeat(40),
      baseBlobSha: undefined,
      depth: "full" as const,
    });
    const at = (minute: number) => new Date(Date.UTC(2030, 0, 1, 0, minute));
    let minute = 0;
    const add = async (
      name: string,
      set: Partial<typeof reviewRuns.$inferInsert> = {},
      number = 2610,
    ) => {
      const run = await start(`arn:exec:2610-${name}`, number, sha(name.slice(0, 1)));
      await store.recordFiles(run.runId, [file(`src/${name}.ts`)]);
      minute += 1;
      await db
        .update(reviewRuns)
        .set({ status: "succeeded", shadow: false, createdAt: at(minute), ...set })
        .where(eq(reviewRuns.id, run.runId));
      return run;
    };
    await add("before");
    const full = await add("full");
    const pr = full.pullRequestId;
    const first = await add("a1");
    // Not posted, seen by nobody, without the code, and another PR's.
    await add("b1", { status: "failed" });
    await add("b2", { status: "superseded" });
    await add("b3", { shadow: true });
    await add("b4", { reviewsCode: false });
    await add("b5", {}, 2611);
    const last = await add("c1", { reviewsCode: null });
    const since = {
      runId: last.runId,
      headSha: sha("c"),
      files: [file("src/c1.ts")],
    };
    expect(await store.postedSince?.(pr, full.runId, 5)).toEqual({
      full: [file("src/full.ts")],
      later: [since, { runId: first.runId, headSha: sha("a"), files: [file("src/a1.ts")] }],
    });
    expect((await store.postedSince?.(pr, full.runId, 1))?.later).toEqual([since]);
    // A shadow run, another PR's or another tenant's is no full review here.
    const other = drizzleRunStore(db, undefined, randomUUID());
    expect(await other.postedSince?.(pr, full.runId, 5)).toBeUndefined();
    const elsewhere = await start("arn:exec:2610-x", 2612);
    expect(await store.postedSince?.(elsewhere.pullRequestId, full.runId, 5)).toBeUndefined();
    await db.update(reviewRuns).set({ shadow: true }).where(eq(reviewRuns.id, full.runId));
    expect(await store.postedSince?.(pr, full.runId, 5)).toBeUndefined();
  });

  describe("findings raised in shadow mode (NIC-1141)", () => {
    const number = 47;
    const run = async (arn: string, shadow: boolean) => {
      const started = await store.startRun({
        installationId: 5,
        repo: "acme/shop",
        number,
        author: "dev",
        headSha: sha("1"),
        baseSha: sha("b"),
        executionArn: arn,
      });
      await store.recordShadow?.(started.runId, shadow);
      return started;
    };
    const save = (runId: string, pr: string, title: string, githubCommentId?: number) =>
      findingStore.saveFindings(pr, runId, sha("1"), [
        {
          finding: finding(title),
          fingerprint: `fp:${title}`,
          ...(githubCommentId === undefined ? {} : { githubCommentId }),
        },
      ]);
    const row = async (title: string) =>
      (
        await db
          .select()
          .from(findings)
          .where(eq(findings.fingerprint, `fp:${title}`))
      )[0];
    const answer = (findingId: string, at: Date) =>
      db.insert(findingEvents).values({
        findingId,
        type: "replied",
        actor: "human",
        actorLogin: "dev",
        sha: sha("2"),
        createdAt: at,
      });

    it("records a run's mode, the latest attempt's", async () => {
      // Shadow until its post says otherwise: older code finishing a run never records it.
      const unrecorded = await store.startRun({
        installationId: 5,
        repo: "acme/shop",
        number: 48,
        author: "dev",
        headSha: sha("1"),
        baseSha: sha("b"),
        executionArn: "arn:exec:shadow:default",
      });
      expect((await runRow(unrecorded.runId))?.shadow).toBe(true);
      const started = await run("arn:exec:shadow:mode", true);
      // A later attempt, before the review is out, records its own (a deploy changed it).
      await store.recordShadow?.(started.runId, false);
      expect((await runRow(started.runId))?.shadow).toBe(false);
    });

    it("retires unposted, unanswered ones, and leaves the rest", async () => {
      const shadowRun = await run("arn:exec:shadow:1", true);
      const pr = shadowRun.pullRequestId;
      await save(shadowRun.runId, pr, "Shadow");
      await save(shadowRun.runId, pr, "Shadow outdated");
      await save(shadowRun.runId, pr, "Shadow answered");
      // Answered, then raised again in shadow mode: the answer was about the earlier finding.
      await save(shadowRun.runId, pr, "Answered before");
      // Live: outside the diff (no comment), or with one deleted on GitHub since (ID kept).
      const liveRun = await run("arn:exec:shadow:live", false);
      await save(liveRun.runId, pr, "Live outside diff");
      await save(liveRun.runId, pr, "Live", 901);

      const id = async (title: string) => (await row(title))?.id ?? "";
      await findingStore.markOutdated([await id("Shadow outdated")], sha("2"));
      await answer(await id("Shadow answered"), new Date(Date.now() + 60_000));
      await answer(await id("Answered before"), new Date(Date.now() - 60_000));

      const unposted = async () =>
        (await findingStore.trackedFindings(pr))
          .filter((record) => record.unpostedShadow === true)
          .map((record) => record.title)
          .toSorted();
      expect(await unposted()).toEqual(["Answered before", "Shadow", "Shadow outdated"]);

      expect(await findingStore.retireShadowFindings?.(pr, sha("3"))).toBe(3);
      // A retry retires none.
      expect(await findingStore.retireShadowFindings?.(pr, sha("3"))).toBe(0);
      // The note's count comes from what's stored: the same however often it's asked.
      expect(await findingStore.retiredShadowFindings?.(pr)).toHaveLength(3);
      expect(await findingStore.retiredShadowFindings?.(pr)).toHaveLength(3);

      for (const title of ["Shadow", "Shadow outdated", "Answered before"]) {
        expect((await row(title))?.status).toBe("shadow");
      }
      for (const title of ["Shadow answered", "Live outside diff", "Live"]) {
        expect((await row(title))?.status).toBe("open");
      }
      const events = await db
        .select({ type: findingEvents.type })
        .from(findingEvents)
        .where(eq(findingEvents.findingId, await id("Shadow")));
      expect(events.map((event) => event.type).toSorted()).toEqual(["raised", "shadow_retired"]);
      // The answered one is still tracked, and a recheck may close it.
      expect(await unposted()).toEqual([]);
      expect((await findingStore.trackedFindings(pr)).map((record) => record.title)).toContain(
        "Shadow answered",
      );
      // Retired isn't closed by a person: a review raising one again isn't dropped.
      expect(await findingStore.closedFindings(pr)).toEqual([]);

      // Raised again by a live run: open, with its comment, and no longer counted in the note.
      await save(liveRun.runId, pr, "Shadow", 902);
      expect(await row("Shadow")).toMatchObject({ status: "open", githubCommentId: 902 });
      expect(await unposted()).toEqual([]);
      expect(await findingStore.retiredShadowFindings?.(pr)).toHaveLength(2);
      // A retired one was never shown: raised again less severely, it takes the new severity.
      await findingStore.saveFindings(pr, liveRun.runId, sha("3"), [
        {
          finding: { ...finding("Shadow outdated"), severity: "nit" },
          fingerprint: "fp:Shadow outdated",
          githubCommentId: 903,
        },
      ]);
      expect(await row("Shadow outdated")).toMatchObject({ status: "open", severity: "nit" });
      expect(await findingStore.retiredShadowFindings?.(pr)).toHaveLength(1);

      // A full review that didn't review everything (a failed or capped batch, files left
      // unreviewed) doesn't count as one.
      const partial = await run("arn:exec:shadow:partial", false);
      await db
        .update(reviewRuns)
        .set({
          kind: "full",
          status: "succeeded",
          complete: false,
          finishedAt: new Date(Date.now() + 120_000),
        })
        .where(eq(reviewRuns.id, partial.runId));
      expect(await findingStore.retiredShadowFindings?.(pr)).toHaveLength(1);
      // A complete full review that finished since: none left to mention.
      const full = await run("arn:exec:shadow:full", false);
      await db
        .update(reviewRuns)
        .set({
          kind: "full",
          status: "succeeded",
          complete: true,
          finishedAt: new Date(Date.now() + 120_000),
        })
        .where(eq(reviewRuns.id, full.runId));
      expect(await findingStore.retiredShadowFindings?.(pr)).toHaveLength(0);
    });

    it("records whether the PR's review came from a live run", async () => {
      const shadowRun = await run("arn:exec:shadow:review", true);
      const succeed = (runId: string) =>
        store.succeedRun(runId, {
          filesDone: 0,
          costUsd: undefined,
          headSha: sha("1"),
          statusLabel: "LGTMoose: approved",
          summaryCommentId: undefined,
          review: { event: "APPROVE", id: undefined },
        });
      await succeed(shadowRun.runId);
      expect((await loaded(shadowRun.runId)).reviewLive).toBeUndefined();
      const liveRun = await run("arn:exec:live:review", false);
      await succeed(liveRun.runId);
      expect((await loaded(liveRun.runId)).reviewLive).toBe(true);
      // A label-only write (a covered run's) leaves it as the review it goes with.
      const covered = await run("arn:exec:shadow:covered-label", true);
      await store.coverRun(covered.runId, {
        filesDone: 0,
        costUsd: undefined,
        pr: { headSha: sha("1"), statusLabel: "LGTMoose: approved", summaryCommentId: undefined },
      });
      expect((await loaded(covered.runId)).reviewLive).toBe(true);
    });
  });

  it("takes a batch output's text, which Postgres would refuse as the model wrote it (NIC-2374)", async () => {
    const run = await start("arn:exec:findings:nul", 45);
    const save = (...raised: Finding[]) =>
      findingStore.saveFindings(
        run.pullRequestId,
        run.runId,
        sha("1"),
        raised.map((entry) => ({
          finding: entry,
          fingerprint: "fp1:nul",
          alsoAt: [{ path: entry.path, line: 9, side: "RIGHT" as const, severity: entry.severity }],
        })),
      );
    // A NUL is refused in `text`, and a lone surrogate in `jsonb` (the other places).
    const nul = { ...finding("A \u0000 in the title"), body: "A \u0000 in the body" };
    const surrogate = { ...finding("Cut"), path: "src/\ud83d.ts" };
    await expect(save(nul)).rejects.toThrow();
    await expect(save(surrogate)).rejects.toThrow();

    const stored = async (written: Finding) => {
      const { findings: parsed = [] } = batchOutputSchema.parse({
        version: 1,
        index: 0,
        findings: [written],
        transcriptKeys: [],
      });
      await save(...parsed);
      return findingStore.trackedFindings(run.pullRequestId);
    };
    expect(await stored(nul)).toMatchObject([
      { title: "A \ufffd in the title", body: "A \ufffd in the body" },
    ]);
    expect(await stored(surrogate)).toMatchObject([
      { path: "src/\ufffd.ts", alsoAt: [{ path: "src/\ufffd.ts" }] },
    ]);
  });

  it("keeps a finding's base-side name, unless a new one is given", async () => {
    const run = await start("arn:exec:findings:5", 44);
    const save = (basePath?: string) =>
      findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
        {
          finding: { ...finding("Based"), side: "LEFT" },
          fingerprint: "fp1:based",
          ...(basePath === undefined ? {} : { basePath }),
        },
      ]);
    const basePaths = async () =>
      (await findingStore.trackedFindings(run.pullRequestId)).map((record) => record.basePath);
    await save("src/total.ts");
    expect(await basePaths()).toEqual(["src/total.ts"]);
    await save();
    expect(await basePaths()).toEqual(["src/total.ts"]);
    await save("src/sum.ts");
    expect(await basePaths()).toEqual(["src/sum.ts"]);
  });

  it("follows review threads: resolved by a person, and open again when unresolved", async () => {
    const run = await start("arn:exec:findings:4", 43);
    await findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
      { finding: finding("Inline"), fingerprint: "fp1:inline", githubCommentId: 601 },
      { finding: finding("Other"), fingerprint: "fp1:other", githubCommentId: 602 },
      { finding: finding("In the body"), fingerprint: "fp1:body" },
    ]);
    const tracked = async () =>
      (await findingStore.trackedFindings(run.pullRequestId))
        .map((record) => record.fingerprint)
        .toSorted();
    const inline = (await findingStore.trackedFindings(run.pullRequestId)).find(
      (record) => record.fingerprint === "fp1:inline",
    );

    // 602's comment was deleted: not in the threads, left alone. 999 isn't ours.
    expect(
      await findingStore.syncThreads(
        run.pullRequestId,
        [
          { resolved: true, firstCommentId: 601 },
          { resolved: true, firstCommentId: 999 },
          { resolved: true, firstCommentId: undefined },
        ],
        sha("2"),
      ),
    ).toEqual({ resolved: 1, unresolved: 0 });
    expect(await tracked()).toEqual(["fp1:body", "fp1:other"]);
    expect(await findingStore.closedFindings(run.pullRequestId)).toMatchObject([
      { fingerprint: "fp1:inline", githubCommentId: 601 },
    ]);
    // Again: nothing more to do.
    expect(
      await findingStore.syncThreads(
        run.pullRequestId,
        [{ resolved: true, firstCommentId: 601 }],
        sha("3"),
      ),
    ).toEqual({ resolved: 0, unresolved: 0 });

    expect(
      await findingStore.syncThreads(
        run.pullRequestId,
        [{ resolved: false, firstCommentId: 601 }],
        sha("4"),
      ),
    ).toEqual({ resolved: 0, unresolved: 1 });
    expect(await tracked()).toEqual(["fp1:body", "fp1:inline", "fp1:other"]);

    const events = await db
      .select({ type: findingEvents.type, actor: findingEvents.actor, sha: findingEvents.sha })
      .from(findingEvents)
      .where(eq(findingEvents.findingId, inline?.id ?? ""));
    expect(events.filter((event) => event.actor === "human")).toEqual([
      { type: "resolved", actor: "human", sha: sha("2") },
      { type: "unresolved", actor: "human", sha: sha("4") },
    ]);

    // One we closed as fixed, whose thread GitHub wouldn't let us resolve (NIC-2654): a person
    // resolving it, or nobody doing so, leaves it fixed.
    expect(await findingStore.closeFixed?.(inline?.id ?? "", sha("5"))).toBe("closed");
    for (const resolved of [false, true]) {
      expect(
        await findingStore.syncThreads(
          run.pullRequestId,
          [{ resolved, firstCommentId: 601 }],
          sha("6"),
        ),
      ).toEqual({ resolved: 0, unresolved: 0 });
    }
    expect(await tracked()).toEqual(["fp1:body", "fp1:other"]);
  });

  // NIC-2353
  it("keeps what a recheck said until it's cleared or the finding is reopened", async () => {
    const run = await start("arn:exec:findings:recheck-reason", 2353);
    const save = () =>
      findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
        { finding: finding("Kept"), fingerprint: "fpr:a", githubCommentId: 2353 },
        { finding: finding("Other"), fingerprint: "fpr:b" },
      ]);
    await save();
    const reasons = async () =>
      (await findingStore.trackedFindings(run.pullRequestId)).map((row) => row.recheckReason);
    // A row without one, as an older version leaves it.
    expect(await reasons()).toEqual([undefined, undefined]);

    const set = async (texts: Record<string, string | null | undefined>, head: string) =>
      findingStore.setBlockers?.(
        run.pullRequestId,
        Object.entries(texts).map(([fingerprint, text]) => ({
          fingerprint,
          blocker: { reason: "still_present" as const },
          ...(text === undefined
            ? {}
            : { recheckReason: text === null ? null : { sha: head, text } }),
        })),
        head,
        new Date().toISOString(),
      );
    // Two with the same reason each keep their own words.
    await set({ "fpr:a": "One.", "fpr:b": "Two." }, sha("2"));
    const [one, two] = [
      { sha: sha("2"), text: "One." },
      { sha: sha("2"), text: "Two." },
    ];
    expect(await reasons()).toEqual([one, two]);
    // A run with nothing new leaves them; one that says "gone" clears its own.
    await set({ "fpr:a": undefined, "fpr:b": null }, sha("3"));
    expect(await reasons()).toEqual([one, undefined]);

    const again = async (reopen: () => Promise<unknown>) => {
      await set({ "fpr:a": "One." }, sha("2"));
      expect((await reasons())[0]).toEqual(one);
      await reopen();
      expect(await reasons()).toEqual([undefined, undefined]);
    };
    const id = (await findingStore.trackedFindings(run.pullRequestId))[0]?.id ?? "";
    await again(async () => {
      await findingStore.markOutdated([id], sha("3"));
      expect((await reasons())[0]).toEqual(one);
      await findingStore.reopen([id], sha("4"));
    });
    await again(async () => {
      for (const resolved of [true, false]) {
        await findingStore.syncThreads(
          run.pullRequestId,
          [{ resolved, firstCommentId: 2353 }],
          sha("4"),
        );
      }
    });
    await again(save);
  });

  // `jsonb` refuses a NUL and half a surrogate pair, which would fail the post step on every retry.
  it.each([
    ["a NUL", "Still\u0000there.\u0007", "Still there."],
    ["an emoji at the cut", `${"a".repeat(298)}😀${"b".repeat(50)}`, `${"a".repeat(298)}…`],
    ["a lone surrogate", "Still \ud83dthere\ude00.", "Still there."],
  ])("stores what a recheck said with %s", async (name, reason, text) => {
    const run = await start(`arn:exec:findings:recheck-${name}`, 23_530 + reason.length);
    await findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
      { finding: finding("Kept"), fingerprint: "fpr:odd" },
    ]);
    const said = recheckReasons(
      { targets: [{ id: "F1", findingId: "f0" } as RecheckEntry] },
      [{ id: "F1", confirmed: true, reason }],
      sha("2"),
    ).get("f0");
    await findingStore.setBlockers?.(
      run.pullRequestId,
      [
        {
          fingerprint: "fpr:odd",
          blocker: { reason: "still_present" },
          ...(said === undefined ? {} : { recheckReason: said }),
        },
      ],
      sha("2"),
      new Date().toISOString(),
    );
    const [row] = await findingStore.trackedFindings(run.pullRequestId);
    expect(row?.recheckReason).toEqual({ sha: sha("2"), text });
  });

  it("escalates an open finding's severity upwards only, with an event", async () => {
    const run = await start("arn:exec:findings:2", 41);
    await findingStore.saveFindings(run.pullRequestId, run.runId, sha("1"), [
      { finding: { ...finding("Minor"), severity: "nit" }, fingerprint: "fp1:nit" },
    ]);
    const [saved] = await findingStore.trackedFindings(run.pullRequestId);
    const id = saved?.id ?? "";
    const stored = async () =>
      (await findingStore.trackedFindings(run.pullRequestId)).map((record) => record.severity);

    await findingStore.escalate([{ id, severity: "should_fix" }], sha("2"));
    expect(await stored()).toEqual(["should_fix"]);
    // Never downwards, and not to the level it has.
    await findingStore.escalate([{ id, severity: "nit" }], sha("3"));
    await findingStore.escalate([{ id, severity: "should_fix" }], sha("4"));
    expect(await stored()).toEqual(["should_fix"]);
    // Only while open.
    await findingStore.markOutdated([id], sha("5"));
    await findingStore.escalate([{ id, severity: "blocking" }], sha("6"));
    expect(await stored()).toEqual(["should_fix"]);

    const events = await db
      .select({ type: findingEvents.type, sha: findingEvents.sha })
      .from(findingEvents)
      .where(eq(findingEvents.findingId, id));
    expect(events.filter((event) => event.type === "escalated")).toEqual([
      { type: "escalated", sha: sha("2") },
    ]);
  });
});
