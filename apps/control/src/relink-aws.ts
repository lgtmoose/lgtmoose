import { findings, pullRequests, reviewRuns, withTenant } from "@lgtmoose/db";
import { and, eq, inArray, isNotNull, isNull, lt, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "./database.js";
import type { CommentLink, UnlinkedFinding } from "./relink.js";

/** A PR by its row, or by repository (any case) and number. */
export type PullKey = { id: string } | { repo: string; number: number };

/**
 * The PR's own findings with no review comment ID whose run posted a review (NIC-1815), at the
 * place that run saved them, any status. Placeless findings aren't listed.
 */
export async function unlinkedFindings(
  db: Db,
  tenantId: string,
  pull: PullKey,
): Promise<UnlinkedFinding[]> {
  return withTenant(db, tenantId, async (tx) => {
    const rows = await tx
      .select({
        id: findings.id,
        status: findings.status,
        triedReviewId: findings.relinkTriedReviewId,
        reviewId: reviewRuns.reviewId,
        path: findings.path,
        side: findings.side,
        line: findings.line,
      })
      .from(findings)
      .innerJoin(
        reviewRuns,
        and(eq(reviewRuns.tenantId, findings.tenantId), eq(reviewRuns.id, findings.runId)),
      )
      .innerJoin(
        pullRequests,
        and(
          eq(pullRequests.tenantId, findings.tenantId),
          eq(pullRequests.id, findings.pullRequestId),
        ),
      )
      .where(
        and(
          eq(findings.tenantId, tenantId),
          "id" in pull
            ? eq(pullRequests.id, pull.id)
            : and(
                sql`lower(${pullRequests.repo}) = ${pull.repo.toLowerCase()}`,
                eq(pullRequests.number, pull.number),
              ),
          eq(findings.source, "self"),
          isNull(findings.githubCommentId),
          isNotNull(reviewRuns.reviewId),
        ),
      );
    return rows.flatMap((row) =>
      row.reviewId === null || row.path === null || row.side === null || row.line === null
        ? []
        : [
            {
              id: row.id,
              tracked:
                (row.status === "open" || row.status === "outdated") &&
                row.triedReviewId !== row.reviewId,
              reviewId: row.reviewId,
              path: row.path,
              side: row.side,
              line: row.line,
            },
          ],
    );
  });
}

/**
 * Stores each finding's review comment ID (NIC-1815): only on an open or outdated finding that
 * still has none, and only when no finding on its PR has that comment. Returns how many it stored.
 * Marks the `tried` ones left without as tried for their run's review (NIC-1821), unless the run
 * finished in the last 10 minutes: GitHub may list its comments late.
 */
export async function linkFindingComments(
  db: Db,
  tenantId: string,
  links: readonly CommentLink[],
  tried: readonly string[],
): Promise<number> {
  if (tried.length === 0) return 0;
  const holder = alias(findings, "holder");
  return withTenant(db, tenantId, async (tx) => {
    let linked = 0;
    for (const { findingId, commentId } of links) {
      const rows = await tx
        .update(findings)
        .set({ githubCommentId: commentId })
        .where(
          and(
            eq(findings.tenantId, tenantId),
            eq(findings.id, findingId),
            isNull(findings.githubCommentId),
            inArray(findings.status, ["open", "outdated"]),
            notExists(
              tx
                .select({ id: holder.id })
                .from(holder)
                .where(
                  and(
                    eq(holder.tenantId, findings.tenantId),
                    eq(holder.pullRequestId, findings.pullRequestId),
                    eq(holder.githubCommentId, commentId),
                  ),
                ),
            ),
          ),
        )
        .returning({ id: findings.id });
      linked += rows.length;
    }
    await tx
      .update(findings)
      .set({ relinkTriedReviewId: sql`${reviewRuns.reviewId}` })
      .from(reviewRuns)
      .where(
        and(
          eq(findings.tenantId, tenantId),
          inArray(findings.id, [...tried]),
          isNull(findings.githubCommentId),
          eq(reviewRuns.tenantId, findings.tenantId),
          eq(reviewRuns.id, findings.runId),
          lt(reviewRuns.finishedAt, sql`now() - interval '10 minutes'`),
        ),
      );
    return linked;
  });
}
