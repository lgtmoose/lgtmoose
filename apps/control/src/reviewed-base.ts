import type { ReviewRequest } from "@lgtmoose/core";
import { dispatchedExecutions, pullRequests, reviewRuns } from "@lgtmoose/db";
import { and, desc, eq, gt, inArray, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "./database.js";
import type { HeadRun } from "./ports.js";

/**
 * The latest posted review at `headSha` of the PR that `pull` picks, and the PR's base when it
 * started (NIC-2363). Undefined when none, or when it's from before the base was kept: whether the
 * base changed since can't be told then.
 */
export async function reviewedBaseAt(
  tx: Pick<Db, "select">,
  tenantId: string,
  pull: SQL | undefined,
  headSha: string,
): Promise<Required<HeadRun> | undefined> {
  const [row] = await tx
    .select({ runId: reviewRuns.id, baseSha: reviewRuns.baseSha })
    .from(reviewRuns)
    .innerJoin(pullRequests, eq(reviewRuns.pullRequestId, pullRequests.id))
    .where(
      and(
        eq(reviewRuns.tenantId, tenantId),
        pull,
        eq(reviewRuns.headSha, headSha),
        eq(reviewRuns.status, "succeeded"),
        // As `RunStore.headReview`: runs from before it was kept reviewed code.
        sql`coalesce(${reviewRuns.reviewsCode}, true)`,
      ),
    )
    .orderBy(desc(reviewRuns.createdAt))
    .limit(1);
  if (row === undefined || row.baseSha === null) return undefined;
  return { runId: row.runId, baseSha: row.baseSha };
}

/** The error a run is failed with when its execution was stopped outside LGTMoose (NIC-2608). */
export const EXECUTION_STOPPED = "Lgtmoose.ExecutionStopped";

/**
 * Whether a run after `reviewed` at the same head has a base change in hand: one still going, or
 * one turned away at `baseSha` to wait or by a cap, whose check says so. Not one a spend cap or
 * a size limit turned away that only answers (`ONLY_ANSWERS`, NIC-2390, NIC-2404): it writes no
 * check run. One from before its request was kept can't be told from a review, and has the change in
 * hand. So has a review stopped by hand at `baseSha` (NIC-2608): only a person asks for it again.
 */
export async function baseInHand(
  tx: Pick<Db, "select">,
  tenantId: string,
  reviewed: HeadRun,
  baseSha: string,
): Promise<boolean> {
  const earlier = tx
    .select({
      pullRequestId: reviewRuns.pullRequestId,
      headSha: reviewRuns.headSha,
      createdAt: reviewRuns.createdAt,
    })
    .from(reviewRuns)
    .where(and(eq(reviewRuns.tenantId, tenantId), eq(reviewRuns.id, reviewed.runId)))
    .as("earlier");
  const rows = await tx
    .select({ id: reviewRuns.id })
    .from(reviewRuns)
    .innerJoin(
      earlier,
      and(
        eq(reviewRuns.pullRequestId, earlier.pullRequestId),
        eq(reviewRuns.headSha, earlier.headSha),
        gt(reviewRuns.createdAt, earlier.createdAt),
      ),
    )
    .leftJoin(
      dispatchedExecutions,
      and(
        eq(dispatchedExecutions.tenantId, tenantId),
        eq(dispatchedExecutions.executionArn, reviewRuns.executionArn),
      ),
    )
    .where(
      and(
        eq(reviewRuns.tenantId, tenantId),
        or(
          inArray(reviewRuns.status, ["queued", "running"]),
          and(
            eq(reviewRuns.status, "failed"),
            eq(reviewRuns.error, EXECUTION_STOPPED),
            eq(reviewRuns.baseSha, baseSha),
            stoppedReview,
          ),
          and(
            eq(reviewRuns.status, "turned_away"),
            inArray(reviewRuns.turnedAway, [...LEAVES_CHECK]),
            eq(reviewRuns.baseSha, baseSha),
            or(
              notInArray(reviewRuns.turnedAway, ["spend_cap", "size_limit"]),
              isNull(reviewRuns.turnedAwayRequested),
              notInArray(reviewRuns.turnedAwayRequested, ONLY_ANSWERS),
            ),
          ),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

const { request } = dispatchedExecutions;

/**
 * Whether a stopped run was a review, from the request its execution was recorded with
 * (`recordedRequest`): a base change's or a review command's, else one that isn't for replies or
 * `explain`. A plan for those can say that it reviews code. A `verify_plan` has no request, as a
 * push has none: only its plan tells it apart, so one stopped before its plan counts as a review.
 */
const stoppedReview = sql`(
  ${request} -> 'baseChanged' is not null
  or ${request} -> 'command' is not null
  or (${request} -> 'conversation' is null and coalesce(${reviewRuns.reviewsCode}, true))
)`;

/** What a run is asked for that writes no check run on a reviewed head when a cap turns it away. */
const ONLY_ANSWERS: ReviewRequest[] = ["replies", "explain", "verify_plan"];

/** Why a turned-away run may have left a check run of its own on its head. */
export const LEAVES_CHECK: ReadonlySet<string> = new Set([
  "trigger",
  "checks",
  "spend_cap",
  "size_limit",
  "credentials_required",
]);
