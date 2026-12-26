import { dispatchedExecutions, reviewRuns } from "@lgtmoose/db";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "./database.js";
import { executionName } from "./dispatch.js";
import { fullForApprovalDeliveryId } from "./reconcile.js";

/** A pull request of the repository, at the head it's asked about. */
export interface PullHead {
  pullRequestId: string;
  number: number;
  headSha: string;
}

/**
 * Those of `rows` whose head had a full review already, whatever became of it, so the reconciler
 * queues it none for its approval (NIC-1685), and a run held for one says so (NIC-2581).
 */
export async function fullReviewsTried<Row extends PullHead>(
  tx: Pick<Db, "select">,
  tenantId: string,
  repo: string,
  rows: readonly Row[],
): Promise<Set<Row>> {
  if (rows.length === 0) return new Set();
  // A first or full review at the head, also one that failed or that a spend cap stopped.
  const full = await tx
    .select({ pullRequestId: reviewRuns.pullRequestId, headSha: reviewRuns.headSha })
    .from(reviewRuns)
    .where(
      and(
        eq(reviewRuns.tenantId, tenantId),
        inArray(
          reviewRuns.pullRequestId,
          rows.map((row) => row.pullRequestId),
        ),
        inArray(reviewRuns.kind, ["first", "full"]),
      ),
    );
  const read = new Set(full.map((row) => `${row.pullRequestId}@${row.headSha}`));
  const tried = new Set(rows.filter((row) => read.has(`${row.pullRequestId}@${row.headSha}`)));
  const unread = rows.filter((row) => !tried.has(row));
  if (unread.length === 0) return tried;
  // The full review queued for the head before, once the dispatcher recorded its execution
  // (it records it before it starts it, and keeps the row if the start throws), whatever
  // became of it: its run is `incremental` until it plans, so one turned away (for CI, a
  // spend cap or access) or failed while cloning isn't a full run above (NIC-1685). Until
  // a row is recorded (deferred by the pooled queue, or refused as `blocked` behind a
  // review running at the head), the head is still listed and queued again each sweep.
  // The execution is named after the head's delivery ID, under the state machine's ARN.
  const recorded = await tx
    .select({ executionArn: dispatchedExecutions.executionArn })
    .from(dispatchedExecutions)
    .where(
      and(
        eq(dispatchedExecutions.tenantId, tenantId),
        eq(dispatchedExecutions.repo, repo.toLowerCase()),
        inArray(
          dispatchedExecutions.number,
          unread.map((row) => row.number),
        ),
        inArray(
          dispatchedExecutions.headSha,
          unread.map((row) => row.headSha),
        ),
      ),
    );
  for (const row of unread) {
    const deliveryId = fullForApprovalDeliveryId(repo, row.number, row.headSha);
    const name = executionName(repo, row.number, row.headSha, deliveryId);
    if (recorded.some((execution) => execution.executionArn.endsWith(`:${name}`))) tried.add(row);
  }
  return tried;
}
