import { pullRequests, reviewRuns } from "@lgtmoose/db";
import { and, desc, eq, isNotNull, ne, type SQL } from "drizzle-orm";
import type { Db } from "./database.js";

/**
 * Whether the newest decision at `headSha` on the PR that `pull` picks counted another reviewer's
 * comment (NIC-2270). A run from before the count was kept isn't known to have: false.
 */
export async function othersCountedAt(
  tx: Pick<Db, "select">,
  tenantId: string,
  pull: SQL | undefined,
  headSha: string,
): Promise<boolean> {
  const [newest] = await tx
    .select({ others: reviewRuns.decisionOthers })
    .from(reviewRuns)
    .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
    .where(
      and(
        eq(reviewRuns.tenantId, tenantId),
        pull,
        eq(reviewRuns.headSha, headSha),
        eq(reviewRuns.status, "succeeded"),
        isNotNull(reviewRuns.decision),
        ne(reviewRuns.decision, "skipped"),
      ),
    )
    .orderBy(desc(reviewRuns.finishedAt))
    .limit(1);
  return (newest?.others ?? 0) > 0;
}
