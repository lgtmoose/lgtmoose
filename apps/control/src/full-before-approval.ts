import type { PullReader, PullTarget } from "@lgtmoose/pipeline";
import type { WorkflowJob } from "./job.js";
import type { ControlDeps, RunRecord } from "./ports.js";

/**
 * A large PR is approved only after a full review of its head (NIC-1643). An incremental run
 * reads only what moved since the last review, so after a run of fixes on a large PR the rest
 * was last read before them. A run that would approve such a head comments instead, and says to
 * ask for `full review`; that review, or a later full one at the head, decides.
 */

/** A PR changing at least `largeLines` lines is large; 0 turns it off, and unknown isn't. */
export function isLargePr(changedLines: number | undefined, largeLines: number): boolean {
  return largeLines > 0 && changedLines !== undefined && changedLines >= largeLines;
}

export interface FullReviewInput {
  /** The lines the PR changes (`PullRequest.changedLines`); undefined when GitHub didn't say. */
  changedLines: number | undefined;
  /** `review.full_before_approval_lines`. */
  largeLines: number;
  /** This run read the whole PR at its head: a first or full review, not a claims-only run. */
  fullRun: boolean;
  /**
   * Whether an earlier posted full review (kind `first` or `full`, code reviewed, not stopped by
   * a spend cap) read this head (`RunStore.fullReviewAt`). It counts only when it was complete
   * (NIC-1733): every planned file was read and nothing left the review incomplete. Undefined
   * when the store can't tell.
   */
  readBefore: boolean | undefined;
}

/**
 * Whether the run's decision must hold approval for a full review: a large PR, a run that isn't
 * a full review, and no full review of this head on record. Anything it can't tell (no line
 * count, a store that can't say) leaves the decision as it was.
 */
export function fullReviewRequired(input: FullReviewInput): boolean {
  if (!isLargePr(input.changedLines, input.largeLines) || input.fullRun) return false;
  return input.readBefore === false;
}

/**
 * Whether the approval we posted last still stands for this head: GitHub still has it as
 * APPROVED (it can be dismissed without a push) and it was submitted on this very commit, so a
 * repo that wants the latest push approved has it. Without a review ID (shadow mode) or a way
 * to read it, only a run at the same head counts; a failed read counts as not standing.
 */
export async function approvalStands(
  reader: PullReader,
  target: PullTarget,
  run: RunRecord,
  headSha: string,
): Promise<boolean> {
  if (run.lastReviewEvent !== "APPROVE") return false;
  if (run.lastReviewId === undefined || reader.review === undefined) {
    return run.lastReviewedSha === headSha;
  }
  try {
    const review = await reader.review(target, run.lastReviewId);
    return review.state === "APPROVED" && review.commitId === headSha;
  } catch {
    return false;
  }
}

/**
 * Whether the approval gate's own full review (`WorkflowJob.fullForApproval`) has nothing left to
 * do (NIC-1738): a complete full review of its head was posted since it was queued, such as one
 * someone asked for. False, so the run reviews, when:
 *
 * - it also carries a review someone asked for: a command, or a label;
 * - the PR's last review isn't on GitHub (a shadow run's) or isn't known to be of this head;
 * - that review was an approval that no longer stands, or can't be read: dismissed since, ending
 *   the run would leave the PR unapproved. Any other review decided on the whole PR already.
 */
export async function gateReviewDone(
  deps: Pick<ControlDeps, "runs" | "shadow">,
  reader: PullReader,
  target: PullTarget,
  job: WorkflowJob,
  run: RunRecord,
  headSha: string,
): Promise<boolean> {
  if (job.fullForApproval !== true || job.requested !== undefined) return false;
  if ((job.carriedLabels ?? []).length > 0) return false;
  if ((await deps.runs.fullReviewAt?.(run.pullRequestId, headSha)) !== true) return false;
  if (run.lastReviewedSha !== headSha || run.lastReviewEvent === undefined) return false;
  if (deps.shadow !== true && run.reviewLive !== true) return false;
  if (run.lastReviewEvent !== "APPROVE") return true;
  // Live, an approval with no ID can't be looked up: it may have been dismissed.
  if (deps.shadow !== true && run.lastReviewId === undefined) return false;
  return approvalStands(reader, target, run, headSha);
}
