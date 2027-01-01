import { reviewJobGroupId, type CheckRerunJob, type ReviewJob } from "@lgtmoose/core";
import { z } from "zod";

/**
 * The job post queues after a clean review. It only names the review run: the handler reads what
 * the run found, and on which pull request and head, from the database. The repository and number
 * are for the tenant gate, the message group and the log. Its kind is none of core's, so nothing
 * that turns a webhook into a job can make one.
 */
export const verifyAfterReviewSchema = z.strictObject({
  kind: z.literal("verify_after_review"),
  deliveryId: z.string().min(1),
  reviewRunId: z.uuid(),
  installationId: z.number().int().positive(),
  tenantId: z.string().min(1).optional(),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  githubRepoId: z.number().int().positive().optional(),
  prNumber: z.number().int().positive(),
  receivedAt: z.iso.datetime(),
});

export type VerifyAfterReviewJob = z.infer<typeof verifyAfterReviewSchema>;

/**
 * A conversation job's message group: its pull request's, so its comments are handled in order, or
 * a check re-run's commit. A clean review's verify job has its own: while a failed one is tried
 * again, it never holds up the pull request's reviews and comments.
 */
export function conversationGroupId(
  job: Pick<ReviewJob, "kind" | "repo" | "prNumber"> | CheckRerunJob | VerifyAfterReviewJob,
): string {
  if (job.kind === "check_rerun") return job.sha;
  const group = reviewJobGroupId(job);
  return job.kind === "verify_after_review" ? `${group}:verify` : group;
}

/** A review run that may be followed by an automatic verify run, as post tells it. */
export interface ReviewedClean {
  installationId: number;
  repo: string;
  prNumber: number;
}

/** Queues a finished review's job. Best effort: a failure is only logged, as the review is out. */
export async function queueVerifyAfterReview(
  deps: {
    queue: { send(job: VerifyAfterReviewJob): Promise<void> };
    log(message: string, fields?: Record<string, unknown>): void;
  },
  reviewRunId: string,
  review: ReviewedClean,
  tenantId?: string,
): Promise<void> {
  try {
    await deps.queue.send({
      kind: "verify_after_review",
      deliveryId: `verify-after-${reviewRunId}`,
      reviewRunId,
      installationId: review.installationId,
      ...(tenantId === undefined ? {} : { tenantId }),
      repo: review.repo,
      prNumber: review.prNumber,
      receivedAt: new Date().toISOString(),
    });
    deps.log("automatic verify run asked", { runId: reviewRunId });
  } catch (error) {
    deps.log("automatic verify run not asked", {
      runId: reviewRunId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
