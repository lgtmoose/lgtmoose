import type { Repo } from "@lgtmoose/git";
import type {
  PreparedReview,
  PullReader,
  PullRequest,
  PullTarget,
  ReviewedBlob,
} from "@lgtmoose/pipeline";
import { sameDiff } from "./base-change.js";
import { configSha256, rulesChanged } from "./full-before-approval.js";
import type { ControlDeps, NewestReview, RunRecord } from "./ports.js";

/**
 * Finishing an incomplete review (NIC-2568): the run reads only the files that review missed, and
 * the two count as one review. What the earlier one read counts only while nothing that decides
 * what is reviewed, or how strictly, is different. When anything differs or can't be told, the run
 * reads everything, as `full review` always does.
 */

/** The review a run finishes, as its manifest keeps it for the post step (`stillFinishes`). */
export interface RestOf {
  runId: string;
  /**
   * The first or full review its chain started from: with one, the run counts as a full review once
   * it's complete. Left out when the chain started from another kind, which may have counted
   * reviews of earlier commits.
   */
  root?: string;
}

/** An incomplete review that may be finished, and what it read. */
export interface Unfinished {
  review: NewestReview;
  files: ReviewedBlob[];
}

/** Why the run reads everything, for the log and the summary. */
export interface StartOver {
  because: string;
}

/**
 * The first or full review a run that finishes `review` stands on. A chain that starts from any
 * other kind, or from one a spend cap kept from trying the whole pull request, has none.
 */
export function rootOf(review: NewestReview): string | undefined {
  if (review.restOf !== undefined) return review.restOf;
  const whole = review.kind === "first" || review.kind === "full";
  return whole && !review.capped ? review.runId : undefined;
}

/**
 * The PR's newest review, when a run at `pr`'s head may finish it. It must be of this very head,
 * with no run for another head since: findings on the files it read may have been closed there.
 */
export async function unfinishedReview(
  deps: Pick<ControlDeps, "runs" | "shadow" | "log">,
  run: Pick<RunRecord, "runId" | "pullRequestId">,
  pr: Pick<PullRequest, "headSha" | "baseRef">,
): Promise<Unfinished | StartOver> {
  try {
    const review = await deps.runs.newestReview?.(run.pullRequestId, run.runId);
    if (review === undefined) return { because: "no earlier review of this commit is on record" };
    if (review.headSha !== pr.headSha || review.movedSince) {
      return { because: "the last review was of another commit" };
    }
    if (review.reviewsCode !== true || review.complete !== false) {
      return { because: "the last review of this commit wasn't recorded as incomplete" };
    }
    if (review.shadow !== (deps.shadow === true)) {
      return { because: "shadow mode was turned on or off since" };
    }
    if (review.baseRef !== pr.baseRef) return { because: "the base branch is another one" };
    const files = (await deps.runs.filesOf?.(review.runId)) ?? [];
    if (files.length === 0) return { because: "the last review of this commit read no file" };
    return { review, files: files.map((file) => ({ ...file, reviewedAt: review.headSha })) };
  } catch (error) {
    return unread(deps, run, error);
  }
}

/**
 * Why the plan can't finish that review, or undefined when it can: the merge base, the repository's
 * config and the rule files on the base are those it went by, every file the PR changes now was
 * read by it, is planned here or is skipped by this plan, and it left something to read.
 */
export async function restDiffers(
  deps: Pick<ControlDeps, "log">,
  repo: Repo,
  run: Pick<RunRecord, "runId">,
  { review }: Unfinished,
  planned: PreparedReview,
): Promise<StartOver | undefined> {
  const { pr, config } = planned;
  if (review.mergeBase !== planned.mergeBase) {
    return { because: "the pull request's changes differ with its base" };
  }
  if (review.configSha256 !== configSha256(config)) {
    return { because: "the repository's config changed" };
  }
  if (review.baseSha === undefined) return { because: "the last review didn't record its base" };
  try {
    await repo.fetchCommits([review.baseSha]);
    if (await rulesChanged(repo, review.baseSha, pr.baseSha, config)) {
      return { because: "rules for reviewers changed on the base branch" };
    }
  } catch (error) {
    return unread(deps, run, error);
  }
  if (!coversPr(planned)) return { because: "a changed file isn't accounted for" };
  const left = planned.jobs.some((job) => job.prompt !== undefined && job.files.length > 0);
  return left ? undefined : { because: "the last review of this commit missed no file" };
}

/**
 * Whether every file the PR changes, as the clone shows it now, is one the earlier review read
 * (`unchanged`), or one this plan reads, has as done, or skips.
 */
export function coversPr(
  planned: Pick<PreparedReview, "kind" | "prFiles" | "unchanged" | "plan">,
): boolean {
  if (planned.kind !== "incremental" || planned.prFiles === undefined) return false;
  const known = new Set([
    ...planned.unchanged.map((file) => file.path),
    ...planned.plan.files.map((entry) => entry.file.path),
    ...planned.plan.skipped.map((entry) => entry.file.path),
  ]);
  return planned.prFiles.every((file) => known.has(file.path));
}

/**
 * Whether the review this run finishes still counts as the run posts: it's still the PR's newest,
 * and neither the head, the base branch nor the diff has changed. Asked once the head's claim is
 * held, so no other run posts there in between.
 */
export async function stillFinishes(
  deps: Pick<ControlDeps, "runs" | "store" | "shadow" | "log">,
  reader: PullReader,
  target: PullTarget,
  run: Pick<RunRecord, "runId" | "pullRequestId">,
  rest: RestOf,
  prepared: Pick<PullRequest, "headSha" | "baseSha" | "baseRef">,
): Promise<boolean> {
  const newest = await deps.runs.newestReview?.(run.pullRequestId, run.runId);
  if (
    newest?.runId !== rest.runId ||
    newest.movedSince ||
    newest.shadow !== (deps.shadow === true)
  ) {
    return false;
  }
  const now = await reader.pull(target);
  if (now.headSha !== prepared.headSha || now.baseRef !== prepared.baseRef) return false;
  return sameDiff(deps, reader, target, { runId: run.runId, baseSha: prepared.baseSha }, now);
}

function unread(
  deps: Pick<ControlDeps, "log">,
  run: Pick<RunRecord, "runId">,
  error: unknown,
): StartOver {
  deps.log("the last review can't be compared with", {
    runId: run.runId,
    error: error instanceof Error ? error.message : String(error),
  });
  return { because: "the last review of this commit couldn't be compared with" };
}
