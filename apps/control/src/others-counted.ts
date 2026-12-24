import { pullRequests, reviewRuns } from "@lgtmoose/db";
import { and, desc, eq, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import type { Db } from "./database.js";

/**
 * Whether the newest decision at `headSha` on the PR that `pull` picks counted another reviewer's
 * comment (NIC-2270). A run from before the count was kept isn't known to have: false. So is a head
 * with any decision made in shadow mode, unless `shadow`, the deployment's mode now: a live run
 * retires that review's unposted findings (`unpostedShadow`), and would decide without them.
 */
export async function othersCountedAt(
  tx: Pick<Db, "select">,
  tenantId: string,
  pull: SQL | undefined,
  headSha: string,
  shadow: boolean,
): Promise<boolean> {
  const [newest] = await tx
    .select({
      others: reviewRuns.decisionOthers,
      shadowed: sql<boolean>`bool_or(${reviewRuns.shadow}) over ()`,
    })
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
  return (newest?.others ?? 0) > 0 && (shadow || newest?.shadowed === false);
}
