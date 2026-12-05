import { pendingReplies, pullRequests, reviewRuns } from "@lgtmoose/db";
import { redactSensitive } from "@lgtmoose/learnings";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db } from "./database.js";
import { MAX_JUDGE_ATTEMPTS, type PendingReply, type ReplyStore } from "./replies.js";

/** The longest reply body kept for the judge; a longer one is cut. */
export const MAX_REPLY_BODY = 4000;

/**
 * The run statuses of a run that has ended: what it took is free for another run to take
 * (NIC-1210). A stopped or crashed run is superseded or failed, so it frees its own.
 */
const ENDED: (typeof reviewRuns.status.enumValues)[number][] = [
  "succeeded",
  "failed",
  "superseded",
  "covered",
  "turned_away",
];

/** `pending_replies` in Postgres. */
export function drizzleReplyStore(db: Db, now: () => Date = () => new Date()): ReplyStore {
  const finish: ReplyStore["finish"] = async (ids, status) => {
    if (ids.length === 0) return;
    await db
      .update(pendingReplies)
      .set({ status, updatedAt: now() })
      .where(and(inArray(pendingReplies.id, [...ids]), eq(pendingReplies.status, "pending")));
  };
  /** Rows of the PR's replies, or its explains of either kind. */
  const ofKind = (kind: AnyPgColumn, what: "reply" | "explain") =>
    what === "reply" ? eq(kind, "reply") : inArray(kind, ["explain", "explain_pr"]);
  /**
   * Whether `runId` may take a row (NIC-1210): no run took it, the run that did has ended, or
   * this run did. Read on the row itself, so a concurrent update that waits on the row checks it
   * again against the row as the first one left it.
   */
  const claimable = (table: typeof pendingReplies, runId: string) =>
    or(
      isNull(table.claimedBy),
      eq(table.claimedBy, runId),
      exists(
        db
          .select({ id: reviewRuns.id })
          .from(reviewRuns)
          .where(and(eq(reviewRuns.id, table.claimedBy), inArray(reviewRuns.status, ENDED))),
      ),
    );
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
        .onConflictDoNothing({ target: pendingReplies.githubCommentId })
        .returning({ id: pendingReplies.id });
      return rows.length > 0;
    },
    async take({ pullRequestId, runId }, limit, what = "reply") {
      if (limit <= 0) return [];
      const newer = alias(pendingReplies, "newer");
      // Each finding's latest pending one, the oldest of those first: the earlier ones on a
      // finding are answered by answering it.
      const latest = db
        .select({ id: pendingReplies.id })
        .from(pendingReplies)
        .where(
          and(
            eq(pendingReplies.pullRequestId, pullRequestId),
            eq(pendingReplies.status, "pending"),
            ofKind(pendingReplies.kind, what),
            claimable(pendingReplies, runId),
            notExists(
              db
                .select({ id: newer.id })
                .from(newer)
                .where(
                  and(
                    eq(newer.findingId, pendingReplies.findingId),
                    eq(newer.status, "pending"),
                    ofKind(newer.kind, what),
                    gt(newer.createdAt, pendingReplies.createdAt),
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(pendingReplies.createdAt))
        .limit(limit);
      // One update claims them. A run taking them at the same time waits on the rows, then
      // finds them claimed by a run that hasn't ended, and leaves them.
      const rows = await db
        .update(pendingReplies)
        .set({ claimedBy: runId, updatedAt: now() })
        .where(
          and(
            inArray(pendingReplies.id, latest),
            eq(pendingReplies.status, "pending"),
            claimable(pendingReplies, runId),
          ),
        )
        .returning();
      if (rows.length === 0) return [];
      rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      // The older ones on the findings it took, but those another run still holds.
      const taken = alias(pendingReplies, "taken");
      await db
        .update(pendingReplies)
        .set({ status: "skipped", updatedAt: now() })
        .where(
          and(
            eq(pendingReplies.pullRequestId, pullRequestId),
            eq(pendingReplies.status, "pending"),
            ofKind(pendingReplies.kind, what),
            claimable(pendingReplies, runId),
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
                    gt(taken.createdAt, pendingReplies.createdAt),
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
    },
    async held({ pullRequestId, runId }) {
      const rows = await db
        .selectDistinct({ findingId: pendingReplies.findingId })
        .from(pendingReplies)
        .innerJoin(reviewRuns, eq(reviewRuns.id, pendingReplies.claimedBy))
        .where(
          and(
            eq(pendingReplies.pullRequestId, pullRequestId),
            eq(pendingReplies.status, "pending"),
            eq(pendingReplies.kind, "reply"),
            ne(pendingReplies.claimedBy, runId),
            notInArray(reviewRuns.status, ENDED),
          ),
        );
      return rows.map((row) => row.findingId);
    },
    finish,
    async failed(ids) {
      if (ids.length === 0) return;
      await db
        .update(pendingReplies)
        .set({
          attempts: sql`${pendingReplies.attempts} + 1`,
          status: sql`case when ${pendingReplies.attempts} + 1 >= ${MAX_JUDGE_ATTEMPTS} then 'skipped'::pending_reply_status else ${pendingReplies.status} end`,
          updatedAt: now(),
        })
        .where(and(inArray(pendingReplies.id, [...ids]), eq(pendingReplies.status, "pending")));
    },
  };
}
