import {
  verifyRunInputs,
  type ConversationDeps,
  type ConversationResult,
  type ReviewOutcome,
} from "./conversation.js";
import type { VerifyAfterReviewJob } from "./verify-after-review-job.js";
import { automaticRequestKey, requestAutomaticRun } from "./verify-auto.js";

/**
 * Why a review run isn't followed by a verify run, or undefined when it may be. Clean means it
 * reviewed the code, read all it set out to, posted live, left no blocking finding open and
 * flagged no prompt injection. One that a person must still approve counts as clean.
 */
export function notCleanReason(review: ReviewOutcome): string | undefined {
  if (review.status !== "succeeded") return "the review didn't succeed";
  // A run that only answers or decides again, such as the one a verify run asks for: no loop.
  if (!review.reviewsCode) return "the run reviewed no code";
  if (review.shadow) return "shadow mode";
  if (!review.complete) return "the review is incomplete";
  if (review.decision !== "approve" && review.decision !== "comment") return "not a clean review";
  if (review.blocking !== 0) return "blocking findings are open";
  if (review.holds.includes("prompt_injection")) return "a prompt injection was flagged";
  return undefined;
}

/**
 * Handles the job post queues after a clean review (NIC-1987). The job only names the review run:
 * its pull request, head, installation and outcome are read from the database here, so nothing the
 * message says can start a run for another commit. Throws only when recording or starting failed,
 * to be tried again; the job has a message group of its own, so that holds up nothing else.
 */
export async function handleVerifyAfterReview(
  deps: ConversationDeps,
  job: VerifyAfterReviewJob,
): Promise<ConversationResult> {
  const no = (reason: string): ConversationResult => ({
    action: "verify_after_review",
    started: false,
    reason,
  });
  if (deps.verifyRuns?.allowAfterReview !== true) return no("not allowed by the deployment");
  if (deps.shadow) return no("shadow mode");
  // No runner to start (docker compose): a command's run is recorded as blocked, and says so.
  if (deps.startVerifyRun === undefined) return no("no runner");
  const { store } = deps;
  const review = await store.reviewOutcome?.(job.reviewRunId);
  if (review === undefined) return no("no such review run");
  const notClean = notCleanReason(review);
  if (notClean !== undefined) return no(notClean);
  const { repo, prNumber, installationId, headSha } = review;
  if (installationId === undefined) return no("no installation recorded");
  const github = await deps.github(installationId);
  const verifiedApps = store.verifiedApps?.bind(store);
  if (github.latestActivity === undefined || verifiedApps === undefined)
    return no("not available here");
  const outcome = await requestAutomaticRun({
    ...verifyRunInputs(deps, github, {
      repo,
      prNumber,
      installationId,
      ...(job.tenantId === undefined ? {} : { tenantId: job.tenantId }),
    }),
    headSha,
    pull: () => github.pull(repo, prNumber),
    permission: (login) => github.permission(repo, login),
    latestActivity: async (branch) => github.latestActivity?.(repo, branch),
    alreadyRun: (sha) => verifiedApps(repo, prNumber, sha, automaticRequestKey(sha)),
  });
  return { action: "verify_after_review", ...outcome };
}
