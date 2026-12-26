import { pullRequests, reviewRuns } from "@lgtmoose/db";
import { and, desc, eq, isNotNull, type SQL } from "drizzle-orm";
import type { Db } from "./database.js";

/**
 * Kept in `review_runs.decision_holds` beside a decision's own holds when a file of the commit is
 * unread because an earlier review of it skipped the file, and the plan no longer does (NIC-2604).
 * A decision it holds has `incomplete` too, which is all a version from before it goes by: such a
 * version shows no reason it doesn't know, and its `review` reads the whole commit again.
 */
export const SKIPPED_UNREAD = "skipped_file_unread";

/** The decision's own holds, without that mark. */
export const ownHolds = (holds: readonly string[]): string[] =>
  holds.filter((hold) => hold !== SKIPPED_UNREAD);

/** Whether the newest decision at `headSha` of the PR that `pull` picks has that mark. */
export async function skippedUnreadAt(
  tx: Pick<Db, "select">,
  tenantId: string,
  pull: SQL | undefined,
  headSha: string,
): Promise<boolean> {
  const [newest] = await tx
    .select({ holds: reviewRuns.decisionHolds })
    .from(reviewRuns)
    .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
    .where(
      and(
        eq(reviewRuns.tenantId, tenantId),
        pull,
        eq(reviewRuns.headSha, headSha),
        eq(reviewRuns.status, "succeeded"),
        isNotNull(reviewRuns.decisionHolds),
      ),
    )
    .orderBy(desc(reviewRuns.finishedAt))
    .limit(1);
  return newest?.holds?.includes(SKIPPED_UNREAD) === true;
}
