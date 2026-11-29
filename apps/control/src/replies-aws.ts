import { pendingReplies, pullRequests } from "@lgtmoose/db";
import { redactSensitive } from "@lgtmoose/learnings";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./database.js";
import { MAX_JUDGE_ATTEMPTS, type PendingReply, type ReplyStore } from "./replies.js";

/** The longest reply body kept for the judge; a longer one is cut. */
export const MAX_REPLY_BODY = 4000;

/** `pending_replies` in Postgres. */
export function drizzleReplyStore(db: Db, now: () => Date = () => new Date()): ReplyStore {
  const finish: ReplyStore["finish"] = async (ids, status) => {
    if (ids.length === 0) return;
    await db
      .update(pendingReplies)
      .set({ status, updatedAt: now() })
      .where(and(inArray(pendingReplies.id, [...ids]), eq(pendingReplies.status, "pending")));
  };
  /** The PR's pending replies (or explains), each finding's latest; and the older ones. */
  const waiting = async (
    pullRequestId: string,
    what: "reply" | "explain",
  ): Promise<{ kept: PendingReply[]; superseded: string[] }> => {
    const rows = await db
      .select()
      .from(pendingReplies)
      .where(
        and(
          eq(pendingReplies.pullRequestId, pullRequestId),
          eq(pendingReplies.status, "pending"),
          what === "reply"
            ? eq(pendingReplies.kind, "reply")
            : inArray(pendingReplies.kind, ["explain", "explain_pr"]),
        ),
      )
      .orderBy(asc(pendingReplies.createdAt));
    // Each finding's latest reply only: the earlier ones on it are answered by answering it.
    const latest = new Map<string, (typeof rows)[number]>();
    for (const row of rows) latest.set(row.findingId, row);
    const ids = new Set([...latest.values()].map((row) => row.id));
    return {
      kept: rows
        .filter((row) => ids.has(row.id))
        .map((row): PendingReply => ({
          id: row.id,
          findingId: row.findingId,
          commentId: row.githubCommentId,
          author: row.author,
          body: row.body,
          attempts: row.attempts,
          ...(row.kind === "reply" ? {} : { kind: row.kind }),
        })),
      superseded: rows.filter((row) => !ids.has(row.id)).map((row) => row.id),
    };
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
        .onConflictDoNothing({ target: pendingReplies.githubCommentId })
        .returning({ id: pendingReplies.id });
      return rows.length > 0;
    },
    async take(pullRequestId, limit, what = "reply") {
      const { kept, superseded } = await waiting(pullRequestId, what);
      if (superseded.length > 0) await finish(superseded, "skipped");
      return kept.slice(0, limit);
    },
    async pending(pullRequestId, limit, what = "reply") {
      return (await waiting(pullRequestId, what)).kept.slice(0, limit);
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
