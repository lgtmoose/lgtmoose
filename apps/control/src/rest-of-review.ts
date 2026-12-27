import type { Repo } from "@lgtmoose/git";
import type {
  PreparedReview,
  PullReader,
  PullRequest,
  PullTarget,
  ReviewedBlob,
} from "@lgtmoose/pipeline";
import { sameDiff } from "./base-change.js";
import { factsOf, isLargePr, rulesDiffer, type ReviewRules } from "./full-before-approval.js";
import { largeLinesOf } from "./large-pr.js";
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
  /** The first or full review its chain started from: once it's complete, the run counts as it. */
  root: string;
}

/** An incomplete review that may be finished, and what it read. */
export interface Unfinished {
  review: NewestReview;
  /** `RestOf.root`. */
  root: string;
  files: ReviewedBlob[];
  /** Only a large PR's: a small one needs no full review, and is picked up as before. */
  largeOnly: boolean;
}

/** Why the run reads everything, for the log and the summary. */
export interface StartOver {
  because: string;
}

/**
 * The first or full review a run that finishes `review` stands on. A chain that starts from any
 * other kind has none: that one counted reviews of earlier commits, by the rules of their time.
 * One a spend cap stopped has it too (NIC-2581): it planned every file, and a file whose batch
 * didn't run isn't among those it read.
 */
export function rootOf(review: NewestReview): string | undefined {
  if (review.restOf !== undefined) return review.restOf;
  const whole = review.kind === "first" || review.kind === "full";
  return whole ? review.runId : undefined;
}

/**
 * The PR's newest review, when a run at `pr`'s head may finish it. It must be of this very head,
 * with no run for another head since: findings on the files it read may have been closed there.
 * No finding of an earlier commit may be waiting on whether this one fixed it, since a run that
 * reads only what's left doesn't check those again. One of this commit isn't: nothing changed
 * since it was raised.
 *
 * `pickup`: for a plain `review`, only one that a spend cap stopped (NIC-2581).
 */
export async function unfinishedReview(
  deps: Pick<ControlDeps, "runs" | "findings" | "shadow" | "log">,
  run: Pick<RunRecord, "runId" | "pullRequestId">,
  pr: Pick<PullRequest, "headSha">,
  pickup: boolean,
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
    if (pickup && !review.capped) {
      return { because: "no spend cap stopped the last review of this commit" };
    }
    if (review.shadow !== (deps.shadow === true)) {
      return { because: "shadow mode was turned on or off since" };
    }
    const root = rootOf(review);
    if (root === undefined) {
      return { because: "the last review of this commit wasn't a first or full review" };
    }
    const waiting = (await deps.findings.trackedFindings(run.pullRequestId)).some(
      (finding) =>
        finding.severity !== "nit" &&
        finding.raisedAtSha !== pr.headSha &&
        // A live run retires these before it decides, as the recheck knows.
        (deps.shadow === true || finding.unpostedShadow !== true),
    );
    if (waiting) return { because: "a finding of an earlier commit may be fixed since" };
    const files = (await deps.runs.filesOf?.(review.runId)) ?? [];
    if (files.length === 0) return { because: "the last review of this commit read no file" };
    return {
      review,
      root,
      files: files.map((file) => ({ ...file, reviewedAt: review.headSha })),
      largeOnly: pickup || (review.capped && review.restOf === undefined),
    };
  } catch (error) {
    return unread(deps, run, error);
  }
}

/**
 * Why the plan can't finish that review, or undefined when it can: the base branch, the repository's
 * config and the rule files on the base (`rulesDiffer`) and the merge base are those it went by, every file the PR changes now was
 * read by it, is planned here or is skipped by this plan, and it left something to read.
 */
export async function restDiffers(
  deps: Pick<ControlDeps, "log" | "fullBeforeApproval">,
  repo: Repo,
  run: Pick<RunRecord, "runId">,
  { review, largeOnly }: Unfinished,
  planned: PreparedReview,
): Promise<StartOver | undefined> {
  const { pr, config } = planned;
  const largeLines = largeLinesOf(config.review, deps.fullBeforeApproval);
  if (largeOnly && !isLargePr(pr.changedLines, largeLines)) {
    return { because: "a spend cap stopped the last review of this commit" };
  }
  try {
    const because = await rulesDiffer(repo, review, planned);
    if (because !== undefined) return { because };
  } catch (error) {
    return unread(deps, run, error);
  }
  if (review.mergeBase !== planned.mergeBase) {
    return { because: "the pull request's changes differ with its base" };
  }
  if (!coversPr(planned)) return { because: "a changed file isn't accounted for" };
  const left = planned.jobs.some((job) => job.prompt !== undefined && job.files.length > 0);
  return left ? undefined : { because: "the last review of this commit missed no file" };
}

/**
 * Those of `earlier` that went by the rules a run at `pr`'s base goes by (NIC-2594). A run that
 * never posted is taken whole or left out whole. One whose rules differ, or can't be compared,
 * is left out, so its files are read again. The merge base may be another one: each file's own
 * versions on both sides are compared later (`covers` in the pipeline).
 */
export async function sameRules<Earlier extends { runId: string; review: PreparedReview }>(
  deps: Pick<ControlDeps, "log">,
  repo: Repo,
  run: Pick<RunRecord, "runId">,
  now: Parameters<typeof rulesDiffer>[2],
  earlier: readonly Earlier[],
): Promise<Earlier[]> {
  const kept: Earlier[] = [];
  for (const one of earlier) {
    let differs: string | undefined;
    try {
      const then: ReviewRules = factsOf(one.review);
      differs = await rulesDiffer(repo, then, now);
    } catch (error) {
      differs = error instanceof Error ? error.message : String(error);
    }
    if (differs === undefined) kept.push(one);
    else {
      deps.log("an unposted run's work is read again", {
        runId: run.runId,
        earlier: one.runId,
        reason: differs,
      });
    }
  }
  return kept;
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
