import { STALE_RESERVATION_MS, pendingReplies, pullRequests, reviewRuns } from "@lgtmoose/db";
import { redactSensitive } from "@lgtmoose/learnings";
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNull,
  lt,
  ne,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db } from "./database.js";
import { MAX_JUDGE_ATTEMPTS, type PendingReply, type ReplyStore } from "./replies.js";

/** The longest reply body kept for the judge; a longer one is cut. */
export const MAX_REPLY_BODY = 4000;

/**
 * The run statuses of a run that will write nothing more (NIC-1210): what it took is free for
 * another run to take. A stopped run is superseded, and one whose retries ran out is failed. Not
 * `succeeded` or `covered`: post can record those and then be retried, still answering. A post
 * that ends frees what it left unanswered itself (`release`).
 */
const ENDED: (typeof reviewRuns.status.enumValues)[number][] = [
  "failed",
  "superseded",
  "turned_away",
];

/**
 * How long after a run started its claims lapse though it never ended (NIC-1210): one whose
 * execution died without its fail step stays `running`. The review workflow has no overall
 * timeout (each task bounds its own, see infra/cdk/lib/review-workflow.ts), so this is the bound
 * the reconciler already takes a run's batches to finish within (`STALE_RESERVATION_MS`).
 */
export const CLAIM_LAPSES_AFTER_MS = STALE_RESERVATION_MS;

/** The columns of `pending_replies`, or of an alias of it, that a claim reads. */
interface Row {
  id: AnyPgColumn;
  createdAt: AnyPgColumn;
  claimedBy: AnyPgColumn;
}

/** `pending_replies` in Postgres. */
export function drizzleReplyStore(db: Db, now: () => Date = () => new Date()): ReplyStore {
  const finish: ReplyStore["finish"] = async (ids, status, runId) => {
    if (ids.length === 0) return;
    await db
      .update(pendingReplies)
      .set({ status, updatedAt: now() })
      .where(
        and(
          inArray(pendingReplies.id, [...ids]),
          eq(pendingReplies.status, "pending"),
          runId === undefined ? undefined : eq(pendingReplies.claimedBy, runId),
        ),
      );
  };
  /** Rows of the PR's replies, or its explains of either kind. */
  const ofKind = (kind: AnyPgColumn, what: "reply" | "explain") =>
    what === "reply" ? eq(kind, "reply") : inArray(kind, ["explain", "explain_pr"]);
  /**
   * Whether the run that took a row has ended (NIC-1210), or started longer ago than a run can
   * last (`CLAIM_LAPSES_AFTER_MS`). False for a row no run took.
   */
  const ended = (table: Row, at: Date) =>
    exists(
      db
        .select({ id: reviewRuns.id })
        .from(reviewRuns)
        .where(
          and(
            eq(reviewRuns.id, table.claimedBy),
            or(
              inArray(reviewRuns.status, ENDED),
              lt(
                sql`coalesce(${reviewRuns.startedAt}, ${reviewRuns.createdAt})`,
                new Date(at.getTime() - CLAIM_LAPSES_AFTER_MS),
              ),
            ),
          ),
        ),
    );
  /**
   * Whether `runId` may take a row (NIC-1210): no run took it, the run that did has ended, or
   * this run did. Read on the row itself, so a concurrent update that waits on the row checks it
   * again against the row as the first one left it.
   */
  const claimable = (table: Row, runId: string, at: Date) =>
    or(isNull(table.claimedBy), eq(table.claimedBy, runId), ended(table, at));
  /** Whether a run other than `runId`, not ended, holds a row. */
  const heldElsewhere = (table: Row, runId: string, at: Date) =>
    and(ne(table.claimedBy, runId), not(ended(table, at)));
  /** `a`'s row came after `b`'s: by when it was made, then by ID, so a tie still orders. */
  const after = (a: Row, b: Row) => sql`(${a.createdAt}, ${a.id}) > (${b.createdAt}, ${b.id})`;
  /** `take`'s claim, in its transaction once it holds the PR's lock. */
  const claim = async (
    tx: Db,
    { pullRequestId, runId }: { pullRequestId: string; runId: string },
    limit: number,
    what: "reply" | "explain",
  ): Promise<PendingReply[]> => {
    const at = now();

    const newer = alias(pendingReplies, "newer");
    const others = alias(pendingReplies, "others");
    // Each finding's latest pending one, the oldest of those first: the earlier ones on a
    // finding are answered by answering it. None on a finding with one another run holds:
    // that run's judge is answering it, and this one waits until that run ends.
    const latest = tx
      .select({ id: pendingReplies.id })
      .from(pendingReplies)
      .where(
        and(
          eq(pendingReplies.pullRequestId, pullRequestId),
          eq(pendingReplies.status, "pending"),
          ofKind(pendingReplies.kind, what),
          claimable(pendingReplies, runId, at),
          notExists(
            db
              .select({ id: newer.id })
              .from(newer)
              .where(
                and(
                  eq(newer.findingId, pendingReplies.findingId),
                  eq(newer.status, "pending"),
                  ofKind(newer.kind, what),
                  after(newer, pendingReplies),
                ),
              ),
          ),
          notExists(
            db
              .select({ id: others.id })
              .from(others)
              .where(
                and(
                  eq(others.findingId, pendingReplies.findingId),
                  eq(others.status, "pending"),
                  ofKind(others.kind, what),
                  heldElsewhere(others, runId, at),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(pendingReplies.createdAt), asc(pendingReplies.id))
      .limit(limit);
    // One update claims them. A run taking them at the same time waits on the rows, then
    // finds them claimed by a run that hasn't ended, and leaves them.
    const rows = await tx
      .update(pendingReplies)
      .set({ claimedBy: runId, updatedAt: at })
      .where(
        and(
          inArray(pendingReplies.id, latest),
          eq(pendingReplies.status, "pending"),
          claimable(pendingReplies, runId, at),
        ),
      )
      .returning();
    if (rows.length === 0) return [];
    rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
    // The older ones on the findings it took, but those another run still holds.
    const taken = alias(pendingReplies, "taken");
    await tx
      .update(pendingReplies)
      .set({ status: "skipped", updatedAt: at })
      .where(
        and(
          eq(pendingReplies.pullRequestId, pullRequestId),
          eq(pendingReplies.status, "pending"),
          ofKind(pendingReplies.kind, what),
          claimable(pendingReplies, runId, at),
          exists(
            db
              .select({ id: taken.id })
              .from(taken)
              .where(
                and(
                  inArray(
                    taken.id,
                    rows.map((row) => row.id),
                  ),
                  eq(taken.findingId, pendingReplies.findingId),
                  after(taken, pendingReplies),
                ),
              ),
          ),
        ),
      );
    return rows.map((row): PendingReply => ({
      id: row.id,
      findingId: row.findingId,
      commentId: row.githubCommentId,
      author: row.author,
      body: row.body,
      attempts: row.attempts,
      ...(row.kind === "reply" ? {} : { kind: row.kind }),
    }));
  };
  return {
    async add({ repo, prNumber, findingId, commentId, author, body, kind = "reply" }) {
      const [pull] = await db
        .select({ id: pullRequests.id })
        .from(pullRequests)
        .where(
          and(
            sql`lower(${pullRequests.repo}) = ${repo.toLowerCase()}`,
            eq(pullRequests.number, prNumber),
          ),
        )
        .limit(1);
      if (pull === undefined) return false;
      // Redacted before it's stored: a reply can quote a credential.
      const text = redactSensitive(body.slice(0, MAX_REPLY_BODY)).text;
      const rows = await db
        .insert(pendingReplies)
        .values({
          pullRequestId: pull.id,
          findingId,
          githubCommentId: commentId,
          author,
          body: text,
          kind,
        })
        .onConflictDoNothing({ target: [pendingReplies.tenantId, pendingReplies.githubCommentId] })
        .returning({ id: pendingReplies.id });
      return rows.length > 0;
    },
    async take({ pullRequestId, runId }, limit, what = "reply") {
      if (limit <= 0) return [];
      // One take of a PR at a time: the next one sees what this one claimed, so it can't take
      // a newer reply on a finding this one took (its snapshot would miss the claim).
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`lgtmoose:replies:${pullRequestId}`}, 0))`,
        );
        return claim(tx, { pullRequestId, runId }, limit, what);
      });
    },
    async held({ pullRequestId, runId }) {
      const rows = await db
        .selectDistinct({ findingId: pendingReplies.findingId })
        .from(pendingReplies)
        .where(
          and(
            eq(pendingReplies.pullRequestId, pullRequestId),
            eq(pendingReplies.status, "pending"),
            eq(pendingReplies.kind, "reply"),
            heldElsewhere(pendingReplies, runId, now()),
          ),
        );
      return rows.map((row) => row.findingId);
    },
    async stillHeld(runId, commentIds) {
      if (commentIds.length === 0) return new Set();
      const rows = await db
        .select({ commentId: pendingReplies.githubCommentId })
        .from(pendingReplies)
        .where(
          and(
            inArray(pendingReplies.githubCommentId, [...commentIds]),
            eq(pendingReplies.status, "pending"),
            eq(pendingReplies.claimedBy, runId),
          ),
        );
      return new Set(rows.map((row) => row.commentId));
    },
    finish,
    async release(run) {
      await db
        .update(pendingReplies)
        .set({ claimedBy: null, updatedAt: now() })
        .where(
          and(
            "runId" in run
              ? eq(pendingReplies.claimedBy, run.runId)
              : inArray(
                  pendingReplies.claimedBy,
                  db
                    .select({ id: reviewRuns.id })
                    .from(reviewRuns)
                    .where(eq(reviewRuns.executionArn, run.executionArn)),
                ),
            eq(pendingReplies.status, "pending"),
          ),
        );
    },
    async failed(ids, runId) {
      if (ids.length === 0) return;
      await db
        .update(pendingReplies)
        .set({
          attempts: sql`${pendingReplies.attempts} + 1`,
          status: sql`case when ${pendingReplies.attempts} + 1 >= ${MAX_JUDGE_ATTEMPTS} then 'skipped'::pending_reply_status else ${pendingReplies.status} end`,
          updatedAt: now(),
        })
        .where(
          and(
            inArray(pendingReplies.id, [...ids]),
            eq(pendingReplies.status, "pending"),
            runId === undefined ? undefined : eq(pendingReplies.claimedBy, runId),
          ),
        );
    },
  };
}
