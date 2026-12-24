import { findingEvents, findings, pullRequests, reviewRuns } from "@lgtmoose/db";
import { and, desc, eq, gt, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import type { Db } from "./database.js";

/**
 * Whether the newest decision at `headSha` on the PR that `pull` picks may be out of date: it
 * counted another reviewer's comment (NIC-2270; a run from before the count was kept isn't known
 * to have), or since its run started, one of our blocking or should-fix findings was declined,
 * resolved or answered as a mistake (NIC-2370). An answer that run counted itself is asked about
 * once more, for nothing. False for a head with any decision made in shadow mode, unless `shadow`,
 * the deployment's mode now: a live run retires that review's unposted findings
 * (`unpostedShadow`), and would decide without them.
 */
export async function decisionStaleAt(
  tx: Pick<Db, "select">,
  tenantId: string,
  pull: SQL | undefined,
  headSha: string,
  shadow: boolean,
): Promise<boolean> {
  const [newest] = await tx
    .select({
      pullRequestId: reviewRuns.pullRequestId,
      createdAt: reviewRuns.createdAt,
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
  if (newest === undefined || !(shadow || newest.shadowed === false)) return false;
  if ((newest.others ?? 0) > 0) return true;
  const [answered] = await tx
    .select({ id: findingEvents.id })
    .from(findingEvents)
    .innerJoin(findings, eq(findingEvents.findingId, findings.id))
    .where(
      and(
        eq(findingEvents.tenantId, tenantId),
        eq(findings.tenantId, tenantId),
        eq(findings.pullRequestId, newest.pullRequestId),
        eq(findings.source, "self"),
        ne(findings.severity, "nit"),
        inArray(findingEvents.type, ["declined", "resolved", "dispute_answered"]),
        gt(findingEvents.createdAt, newest.createdAt),
      ),
    )
    .limit(1);
  return answered !== undefined;
}
